import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, launchRealPath, until } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

const artifacts = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-connector-task`);

await mkdir(artifacts, { recursive: true });

const TASK = "连接器任务：说一句好";

const DONE = "好的。【连接器完成】";

const model = await startScriptedModel([{ match: TASK, steps: [{ text: DONE }] }]);

const connectorHome = await mkdtemp(join(tmpdir(), "bysc-"));

process.env.BYS_CONNECTOR_HOME = connectorHome;

const script = join(REPO, "connector/bys-connector.mjs");

const dist = join(connectorHome, "extension");

if (process.env.SIDEAGENT_ACCEPTANCE_DIST) await cp(process.env.SIDEAGENT_ACCEPTANCE_DIST, dist, { recursive: true });
else execFileSync(process.execPath, [join(REPO, "extension/build.mjs")], { env: { ...process.env, SIDEAGENT_BUILD_DIST: dist }, stdio: "ignore" });
const manifest = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8")) as { permissions: string[]; optional_permissions?: string[] };
assert.deepEqual(manifest.optional_permissions, ["nativeMessaging"], "正式版按需申请，不在安装时要权限");
manifest.permissions.push("nativeMessaging");
await writeFile(join(dist, "manifest.json"), JSON.stringify(manifest));

const rp = await launchRealPath({ dist });

type McpReply = { id?: number; result?: { content?: Array<{ text: string }>; isError?: boolean } };

function startMcp() {
  const child = spawn(process.execPath, [script, "mcp"], { env: { ...process.env, BYS_CONNECTOR_HOME: connectorHome }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, McpReply>();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index;

    while ((index = buffer.indexOf("\n")) >= 0) {
      const reply = JSON.parse(buffer.slice(0, index)) as McpReply;
      buffer = buffer.slice(index + 1);

      if (typeof reply.id === "number") replies.set(reply.id, reply);
    }
  });
  let next = 0;
  const request = async (method: string, params: unknown, ms = 90_000) => {
    const id = ++next;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);

    return until(async () => replies.get(id), ms, `MCP ${method}`, 100);
  };

  return { child, request };
}

try {
  const hostDir = join(rp.dirs.profile, "NativeMessagingHosts");
  await mkdir(hostDir, { recursive: true });
  const launcher = join(connectorHome, "native-host.sh");
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" native-host "$@"\n`, { mode: 0o755 });
  await writeFile(join(hostDir, "com.byyourside.connector.json"), JSON.stringify({ name: "com.byyourside.connector", description: "test", path: launcher, type: "stdio", allowed_origins: [`chrome-extension://${rp.extensionId}/`] }));

  const panelTarget = await rp.openSidePanel();
  const panel = await rp.attach(panelTarget);
  await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "demo-model", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-demo-no-secret" } })}).then(() => true)`);
  await until(async () => await rp.evaluate(panel, 'document.querySelector("#send-btn")?.disabled === false && !!document.querySelector("#conversation-new")').catch(() => false) || undefined, 60_000, "侧栏就绪");

  const offline = startMcp();
  await offline.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "acceptance" } });
  const before = await offline.request("tools/call", { name: "by_your_side_run_task", arguments: { task: TASK, wait_seconds: 5 } });
  assert.equal(before.result?.isError, true, "开关没打开时不能派任务");
  assert.match(before.result?.content?.[0]?.text ?? "", /让 Claude Code、Codex 派任务/, "没连上时告诉用户去哪打开开关");
  offline.child.kill();

  const settingsTab = (await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/settings.html#labs`, background: true })).targetId;
  const settings = await rp.attach(settingsTab);
  await until(async () => await rp.evaluate(settings, 'document.querySelector("#connector")?.checkVisibility() === true').catch(() => false) || undefined, 15_000, "设置页的派任务开关");
  assert.equal(await rp.evaluate(settings, 'document.querySelector("#connector").checked'), false, "默认关闭");
  await rp.evaluate(settings, 'document.querySelector("#connector").scrollIntoView({ block: "center" }); true');
  await rp.click(settings, "#connector");
  await until(async () => await rp.evaluate(settings, 'chrome.storage.local.get("connectorEnabled").then(s => s.connectorEnabled === true && document.querySelector("#connector").checked)') || undefined, 15_000, "打开开关");
  await until(async () => await rp.evaluate(settings, 'document.querySelector("#labs-status")?.textContent.includes("现在可以派任务")') || undefined, 15_000, "设置页说已打开并连上");
  await rp.screenshot(settings, join(artifacts, "1-settings-on.png"));
  await until(async () => existsSync(join(connectorHome, "connector.sock")) || undefined, 90_000, "扩展连上电脑端程序", 500);

  const mcp = startMcp();
  await mcp.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "acceptance" } });
  const run = await mcp.request("tools/call", { name: "by_your_side_run_task", arguments: { task: TASK, wait_seconds: 60 } });
  const text = run.result?.content?.[0]?.text ?? "";
  await writeFile(join(artifacts, "run-result.txt"), text);
  assert.match(text, /status: done/, `任务完成：${text}`);
  assert.ok(text.includes("【连接器完成】"), `带回最终回答：${text}`);

  await until(async () => await rp.evaluate(panel, `document.querySelector("#messages")?.innerText.includes(${JSON.stringify(TASK)}) && document.querySelector("#messages")?.innerText.includes("【连接器完成】")`) || undefined, 15_000, "侧栏里看得到派来的任务和回答");
  await rp.screenshot(panel, join(artifacts, "2-panel.png"));

  await rp.click(settings, "#connector");
  await until(async () => !existsSync(join(connectorHome, "connector.sock")) || undefined, 15_000, "关掉开关后断开", 250);
  const after = await mcp.request("tools/call", { name: "by_your_side_run_task", arguments: { task: TASK, wait_seconds: 5 } });
  assert.equal(after.result?.isError, true, "关掉后不能再派任务");
  mcp.child.kill();

  console.log(`派任务通道：通过。证据 ${artifacts}`);
} finally {
  await rp.close();
  await rp.remove();
  await model.close?.();
  await rm(connectorHome, { recursive: true, force: true });
}
