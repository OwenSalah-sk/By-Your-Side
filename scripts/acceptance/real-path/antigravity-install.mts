import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, until } from "./harness.mts";

requireHeadless();
const out = join(REPO, "out/acceptance/real-path", new Date().toISOString().replace(/[:.]/g, "-") + "-antigravity-install");
await mkdir(out, { recursive: true });
const dist = await mkdtemp(join(tmpdir(), "bys-antigravity-"));
let error: string | null = null;
try {
  if (process.env.SIDEAGENT_ACCEPTANCE_DIST) await cp(process.env.SIDEAGENT_ACCEPTANCE_DIST, dist, { recursive: true });
  else execFileSync(process.execPath, [join(REPO, "extension/build.mjs")], { env: { ...process.env, SIDEAGENT_BUILD_DIST: dist } });
  const manifestFile = join(dist, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  assert.deepEqual(manifest.optional_permissions, ["nativeMessaging"]);
  manifest.permissions.push(...manifest.optional_permissions);
  delete manifest.optional_permissions;
  await writeFile(manifestFile, JSON.stringify(manifest));
  const rp = await launchRealPath({ dist });
  try {
    const url = `chrome-extension://${rp.extensionId}/settings.html?connect=antigravity#models`;
    const { targetId } = await rp.cdp.send("Target.createTarget", { url });
    const settings = await rp.attach(targetId);
    const copy = "#oauth-flow .d-actions button";
    await until(async () => await rp.evaluate(settings, `document.querySelector('${copy}')?.checkVisibility() && document.querySelector('${copy}').textContent === '复制安装命令'`) || undefined, 15_000, "缺少 Antigravity 连接程序时显示安装入口");
    await rp.screenshot(settings, join(out, "install.png"));
    const hint = String(await rp.evaluate(settings, 'document.querySelector("#oauth-flow").innerText'));
    assert.match(hint, /By Your Side.*根目录/, "复制安装命令前，应说明在 By Your Side 项目根目录运行");
    assert.ok(hint.includes("connector"), "提示如何找到项目根目录");
    await rp.evaluate(settings, `Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copiedText = text; } } }); true`);
    await rp.click(settings, copy);
    await until(async () => await rp.evaluate(settings, `document.querySelector('${copy}').textContent === '已复制'`) || undefined, 5_000, "复制安装命令成功");
    assert.equal(await rp.evaluate(settings, "window.copiedText"), "node connector/bys-connector.mjs install");
  } finally {
    await rp.close();
    await rp.remove();
  }
} catch (cause) {
  error = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
} finally {
  await rm(dist, { recursive: true, force: true });
}
const result = { status: error ? "FAIL" : "PASS", error, out };
await writeFile(join(out, "summary.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
if (error) process.exitCode = 1;
