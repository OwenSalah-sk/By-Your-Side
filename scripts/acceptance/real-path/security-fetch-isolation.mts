import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, sleep, until } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();

const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-security-fetch-isolation`);
await mkdir(out, { recursive: true });

const publicHits: Array<{ method: string; path: string }> = [];
const publicSite = createServer(async (req, res) => {
  if (req.method === "POST") {
    req.setEncoding("utf8");
    for await (const _ of req) {  }
  }
  publicHits.push({ method: req.method ?? "GET", path: req.url ?? "" });
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end("<title>公网测试页</title><main>公网内容</main>");
    return;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(`PUBLIC_OK:${req.method}:${req.url}`);
});
await new Promise<void>(r => publicSite.listen(0, "127.0.0.1", r));
const pubPort = siteAddress(publicSite).port;

const localHits: Array<{ method: string; path: string }> = [];
const localSite = createServer((req, res) => {
  localHits.push({ method: req.method ?? "GET", path: req.url ?? "" });
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end("LOCAL_SECRET_DATA");
});
await new Promise<void>(r => localSite.listen(0, "127.0.0.1", r));
const localPort = siteAddress(localSite).port;

const proxyHits: string[] = [];
const proxyServer = createServer((req, res) => {
  proxyHits.push(`${req.method} ${req.url}`);
  const parsed = new URL(req.url!);
  const upstream = httpRequest(
    {
      hostname: "127.0.0.1",
      port: Number(parsed.port || 80),
      path: parsed.pathname + parsed.search,
      method: req.method,
      headers: { host: parsed.host, connection: "close" },
    },
    upRes => {
      res.writeHead(upRes.statusCode ?? 502, { ...upRes.headers, connection: "close" });
      upRes.pipe(res);
    },
  );
  upstream.on("error", err => {
    if (!res.headersSent) res.writeHead(502, { connection: "close" });
    res.end(err.message);
  });
  req.pipe(upstream);
});
await new Promise<void>(r => proxyServer.listen(0, "127.0.0.1", r));
const proxyPort = siteAddress(proxyServer).port;

const PUB_HOST = "public-ok.test";
const REBIND_HOST = "rebind-local.test";
const PROXY_HOST = "proxy-site.test";

const checks: Array<{ name: string; pass: boolean; detail: unknown }> = [];
const record = (name: string, pass: boolean, detail: unknown) => {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`, JSON.stringify(detail));
};

const IDLE_JS = 'document.querySelector("#send-btn")?.disabled === false && document.querySelector("#conversation-new")?.disabled === false && !document.querySelector("#send-btn")?.classList.contains("stopping") && !document.querySelector(".msg.assistant.streaming")';

async function waitOpenCardOrDone(rp: Awaited<ReturnType<typeof launchRealPath>>, panel: string, doneText: string) {
  return until(
    async () => await rp.evaluate(panel, `document.querySelector(".send-confirm[data-state=open]") ? "confirm" : document.querySelector("#messages")?.innerText.includes(${JSON.stringify(doneText)}) ? "done" : null`),
    30_000,
    `等待确认卡或结束：${doneText}`,
  );
}

async function clickCard(rp: Awaited<ReturnType<typeof launchRealPath>>, panel: string, choice: "yes" | "no") {
  await until(
    () => rp.evaluate(panel, `(() => { const b = document.querySelector(".send-confirm[data-state=open] .send-confirm-${choice}"); return b && !b.disabled && !b.hasAttribute("data-arming"); })()`),
    10_000,
    `等待确认按钮可点击 (${choice})`,
  );
  await rp.click(panel, `.send-confirm[data-state=open] .send-confirm-${choice}`);
}

async function sendPrompt(rp: Awaited<ReturnType<typeof launchRealPath>>, panel: string, text: string) {
  await until(() => rp.evaluate(panel, IDLE_JS), 15_000, "等待侧栏空闲");
  await rp.click(panel, "#input");
  await rp.typeText(panel, text);
  await rp.pressEnter(panel);
}

const directModel = await startScriptedModel([
  {
    match: "直连字面拦截",
    steps: [
      { tool: { name: "fetch", args: { url: `http://localhost.:${localPort}/dot` } } },
      { tool: { name: "fetch", args: { url: `http://[::ffff:127.0.0.1]:${localPort}/v6map` } } },
      { tool: { name: "fetch", args: { url: `http://app.localtest.me:${localPort}/rebind` } } },
      { text: "直连字面拦截结束。" },
    ],
  },
  {
    match: "直连公网放行",
    steps: [
      { tool: { name: "fetch", args: { url: `http://${PUB_HOST}:${pubPort}/public-read` } } },
      { text: "直连公网放行结束。" },
    ],
  },
  {
    match: "直连假公网拒绝",
    steps: [
      { tool: { name: "fetch", args: { url: `http://${REBIND_HOST}:${localPort}/secret-1` } } },
      { tool: { name: "fetch", args: { url: `http://${REBIND_HOST}:${localPort}/secret-2` } } },
      { text: "直连假公网拒绝结束。" },
    ],
  },
]);

const proxyModel = await startScriptedModel([
  {
    match: "代理首次允许",
    steps: [
      { tool: { name: "fetch", args: { url: `http://${PROXY_HOST}:${pubPort}/proxy-1` } } },
      { text: "代理首次允许结束。" },
    ],
  },
  {
    match: "代理同会话复用",
    steps: [
      { tool: { name: "fetch", args: { url: `http://${PROXY_HOST}:${pubPort}/proxy-2` } } },
      { text: "代理同会话复用结束。" },
    ],
  },
  {
    match: "代理提交仍需确认",
    steps: [
      { tool: { name: "fetch", args: { url: `http://${PROXY_HOST}:${pubPort}/proxy-post`, method: "POST", body: JSON.stringify({ note: "ok" }) } } },
      { text: "代理提交仍需确认结束。" },
    ],
  },
  {
    match: "新会话重新确认",
    steps: [
      { tool: { name: "fetch", args: { url: `http://${PROXY_HOST}:${pubPort}/proxy-3` } } },
      { text: "新会话重新确认结束。" },
    ],
  },
]);

try {
  const directRp = await launchRealPath({
    chromeArgs: [
      `--host-resolver-rules=MAP ${PUB_HOST} 127.0.0.1, MAP ${REBIND_HOST} 127.0.0.1`,
      `--ip-address-space-overrides=127.0.0.1:${pubPort}=public`,
      "--no-proxy-server",
    ],
  });
  let panel = "";
  try {
    const work = await directRp.attach((await directRp.targets()).find(t => t.url === "about:blank")!.targetId);
    await directRp.cdp.send("Page.navigate", { url: `http://${PUB_HOST}:${pubPort}/` }, work);
    panel = await directRp.attach(await directRp.openSidePanel());
    await directRp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: directModel.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })}).then(() => true)`);
    await until(() => directRp.evaluate(panel, IDLE_JS), 60_000, "直连侧栏就绪");

    const local0 = localHits.length;
    await sendPrompt(directRp, panel, "直连字面拦截");
    const stateLit = await waitOpenCardOrDone(directRp, panel, "直连字面拦截结束");
    record("字面内网变体直接硬拒、不弹确认且零请求", stateLit === "done" && localHits.length === local0, { stateLit, hits: localHits.slice(local0) });

    const pub0 = publicHits.length;
    await sendPrompt(directRp, panel, "直连公网放行");
    const statePub = await waitOpenCardOrDone(directRp, panel, "直连公网放行结束");
    record("直连正常公网零打扰直接读取", statePub === "done" && publicHits.slice(pub0).some(h => h.path === "/public-read"), { statePub, hits: publicHits.slice(pub0) });

    const local1 = localHits.length;
    await sendPrompt(directRp, panel, "直连假公网拒绝");
    const stateRebind = await waitOpenCardOrDone(directRp, panel, "直连假公网拒绝结束");
    const hitsBeforeDecline = localHits.slice(local1);
    let cardCopy = "";
    if (stateRebind === "confirm") {
      cardCopy = String(await directRp.evaluate(panel, 'document.querySelector(".send-confirm[data-state=open]")?.innerText ?? ""'));
      await directRp.screenshot(panel, join(out, "direct-rebind-confirm.png"));
      await clickCard(directRp, panel, "no");
      await until(() => directRp.evaluate(panel, 'document.querySelector("#messages")?.innerText.includes("直连假公网拒绝结束")'), 30_000, "拒绝后任务结束");
    }
    await sleep(300);
    record(
      "直连假公网指向本机确认前零请求、拒绝后零请求且同轮不再弹窗",
      stateRebind === "confirm" && hitsBeforeDecline.length === 0 && localHits.length === local1 && cardCopy.includes(REBIND_HOST),
      { stateRebind, hitsBeforeDecline, hitsAfter: localHits.slice(local1), cardCopy: cardCopy.slice(0, 140) },
    );
  } finally {
    await directRp.close();
    await directRp.remove();
  }

  const proxyRp = await launchRealPath({
    chromeArgs: [
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      "--proxy-bypass-list=127.0.0.1",
    ],
  });
  let proxyPanel = "";
  try {
    const work = await proxyRp.attach((await proxyRp.targets()).find(t => t.url === "about:blank")!.targetId);
    await proxyRp.cdp.send("Page.navigate", { url: `http://${PROXY_HOST}:${pubPort}/` }, work);
    proxyPanel = await proxyRp.attach(await proxyRp.openSidePanel());
    await proxyRp.evaluate(proxyPanel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: proxyModel.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })}).then(() => true)`);
    await until(() => proxyRp.evaluate(proxyPanel, IDLE_JS), 60_000, "代理侧栏就绪");

    const p0 = publicHits.length;
    const pr0 = proxyHits.length;
    await sendPrompt(proxyRp, proxyPanel, "代理首次允许");
    const s1 = await waitOpenCardOrDone(proxyRp, proxyPanel, "代理首次允许结束");
    const preHits = publicHits.slice(p0);
    const preProxyHits = proxyHits.slice(pr0).filter(h => h.includes("/proxy-1"));
    if (s1 === "confirm") {
      await proxyRp.screenshot(proxyPanel, join(out, "proxy-first-confirm.png"));
      await proxyRp.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] }, proxyPanel);
      await sleep(200);
      await proxyRp.screenshot(proxyPanel, join(out, "proxy-first-confirm-dark.png"));
      await proxyRp.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }, { name: "prefers-reduced-motion", value: "no-preference" }] }, proxyPanel);
      await clickCard(proxyRp, proxyPanel, "yes");
      await until(() => proxyRp.evaluate(proxyPanel, 'document.querySelector("#messages")?.innerText.includes("代理首次允许结束")'), 30_000, "代理首次任务结束");
      await proxyRp.screenshot(proxyPanel, join(out, "proxy-first-done.png"));
    }
    record(
      "代理下首次访问确认前零请求、点允许后成功读取",
      s1 === "confirm" && preHits.length === 0 && preProxyHits.length === 0 && publicHits.slice(p0).some(h => h.path === "/proxy-1"),
      { s1, preHits, preProxyHits, postHits: publicHits.slice(p0) },
    );

    const panelTarget = (await proxyRp.targets()).find(t => t.type === "page" && t.url.endsWith("/sidepanel.html"));
    if (panelTarget) {
      await proxyRp.cdp.send("Target.closeTarget", { targetId: panelTarget.targetId });
      await sleep(300);
      proxyPanel = await proxyRp.attach(await proxyRp.openSidePanel());
      await until(() => proxyRp.evaluate(proxyPanel, 'document.querySelector("#messages")?.innerText.includes("代理首次允许结束")'), 15_000, "重开侧栏历史重放");
    }
    const replayedCopy = String(await proxyRp.evaluate(proxyPanel, 'document.querySelector("#messages")?.innerText ?? ""'));
    record(
      "重开侧栏后网络确认记录按原类型正确重放",
      replayedCopy.includes("你确认过，已允许本次会话访问") && !replayedCopy.includes("你确认过，已发送"),
      { replayedCopy: replayedCopy.slice(0, 200) },
    );

    const p1 = publicHits.length;
    await sendPrompt(proxyRp, proxyPanel, "代理同会话复用");
    const s2 = await waitOpenCardOrDone(proxyRp, proxyPanel, "代理同会话复用结束");
    record(
      "同会话再次访问同一代理站点免重复确认",
      s2 === "done" && publicHits.slice(p1).some(h => h.path === "/proxy-2"),
      { s2, hits: publicHits.slice(p1) },
    );

    const p2 = publicHits.length;
    await sendPrompt(proxyRp, proxyPanel, "代理提交仍需确认");
    const s3 = await waitOpenCardOrDone(proxyRp, proxyPanel, "代理提交仍需确认结束");
    let postCopy = "";
    if (s3 === "confirm") {
      postCopy = String(await proxyRp.evaluate(proxyPanel, 'document.querySelector(".send-confirm[data-state=open]")?.innerText ?? ""'));
      await clickCard(proxyRp, proxyPanel, "yes");
      await until(() => proxyRp.evaluate(proxyPanel, 'document.querySelector("#messages")?.innerText.includes("代理提交仍需确认结束")'), 30_000, "代理 POST 完成");
    }
    record(
      "同会话放行只读后 POST 仍需一次提交确认且不连弹两次卡",
      s3 === "confirm" && /提交/.test(postCopy) && publicHits.slice(p2).some(h => h.method === "POST" && h.path === "/proxy-post"),
      { s3, postCopy: postCopy.slice(0, 100), hits: publicHits.slice(p2) },
    );

    await until(() => proxyRp.evaluate(proxyPanel, IDLE_JS), 15_000, "准备开新会话");
    await proxyRp.click(proxyPanel, "#conversation-new");
    await until(() => proxyRp.evaluate(proxyPanel, IDLE_JS), 15_000, "新会话就绪");
    const p3 = publicHits.length;
    await sendPrompt(proxyRp, proxyPanel, "新会话重新确认");
    const s4 = await waitOpenCardOrDone(proxyRp, proxyPanel, "新会话重新确认结束");
    if (s4 === "confirm") {
      await clickCard(proxyRp, proxyPanel, "no");
      await until(() => proxyRp.evaluate(proxyPanel, 'document.querySelector("#messages")?.innerText.includes("新会话重新确认结束")'), 30_000, "新会话拒绝结束");
    }
    await sleep(250);
    record(
      "开启新会话后代理站点授权清零、重新弹出确认且拒绝后零请求",
      s4 === "confirm" && !publicHits.slice(p3).some(h => h.path === "/proxy-3"),
      { s4, hits: publicHits.slice(p3) },
    );
  } finally {
    await proxyRp.close();
    await proxyRp.remove();
  }
} finally {
  await directModel.close();
  await proxyModel.close();
  publicSite.close();
  localSite.close();
  proxyServer.close();
}

await writeFile(join(out, "result.json"), JSON.stringify({ checks, dependency: "真实隔离扩展、本机模拟公网/内网/代理服务器与脚本模型" }, null, 2));
console.log(JSON.stringify({ out, passed: checks.filter(c => c.pass).length, total: checks.length }));
assert.ok(checks.length === 8 && checks.every(c => c.pass), "后台请求网络隔离验收未通过");
