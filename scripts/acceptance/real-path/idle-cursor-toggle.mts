import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchRealPath, requireHeadless, REPO, siteAddress, sleep, until, type Json } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();

const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-idle-cursor-toggle`);
await mkdir(out, { recursive: true });

const PAGE_HTML = (label: string) => `<!doctype html><meta charset="utf-8"><title>${label}</title>
<style>body{margin:40px;font:14px -apple-system,"PingFang SC",sans-serif}#tap{margin-top:120px;padding:10px 18px}</style>
<script>addEventListener("pageshow", event => window.fromCache = event.persisted)</script>
<h1>${label}</h1>
<label><input type="checkbox" id="agree">我已核对</label><button id="tap" onclick="window.taps=(window.taps||0)+1">点击测试</button>`;

const site = createServer((req, res) => {
  const path = req.url ?? "/";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE_HTML(path === "/second" ? "第二页" : "第一页"));
});

await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
const port = siteAddress(site).port;
const origin = `http://127.0.0.1:${port}`;

const TASK = "我核对后，帮我点一下点击测试按钮";
const model = await startScriptedModel([{
  match: "[HANDOFF BOUNDARY]",
  steps: [
    { tool: { name: "click", args: { target: "#tap", label: "点击测试" } }, delayMs: 1200 },
    { tool: { name: "hover", args: { target: "#tap", label: "点击测试" } }, delayMs: 1200 },
    { text: "已经点好了。" },
  ],
}, {
  match: TASK,
  steps: [
    { tool: { name: "tabs", args: { action: "active" } } },
    { tool: { name: "snapshot", args: {} } },
    { tool: { name: "hover", args: { target: "#agree", label: "核对" } } },
    { tool: { name: "hand_to_user", args: { ask: "请勾选我已核对。", targets: ["#agree"] } } },
  ],
}]);

const checks: Array<{ name: string; pass: boolean; actual: Json }> = [];
const check = (name: string, pass: boolean, actual: Json) => {
  checks.push({ name, pass, actual });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`, JSON.stringify(actual));
};

let rp: Awaited<ReturnType<typeof launchRealPath>> | undefined;

try {
  rp = await launchRealPath();
  const siteTarget = (await rp.cdp.send("Target.createTarget", { url: `${origin}/` })).targetId as string;
  const page = await rp.attach(siteTarget);
  const panel = await rp.attach(await rp.openSidePanel());
  await until(async () => (await rp!.evaluate(panel, "typeof chrome !== 'undefined' && !!chrome.scripting")) || undefined, 10_000, "扩展侧栏权限");

  const tabId = await rp.evaluate(panel, `chrome.tabs.query({}).then(ts => ts.find(t => t.url?.startsWith("${origin}/"))?.id ?? null)`) as number | null;
  assert(tabId, "应找到本轮隔离网页的 tabId");

  const isolated = <T,>(body: string) => rp!.evaluate(
    panel,
    `chrome.scripting.executeScript({target:{tabId:${tabId}},world:"ISOLATED",func:()=>{${body}}}).then(rs=>rs[0]?.result)`,
  ) as Promise<T>;

  const snapshot = () => isolated<{ state: { hidden: boolean; resting: boolean } | null; hidden: boolean; bodies: number }>(
    "return { state: window.__sideagent?.cursorState?.() ?? null, hidden: window.__sideagent?.cursorHidden?.() ?? true, bodies: window.__sideagent?.cursorBodies?.() ?? 0 };",
  );

  await until(async () => {
    const s = await snapshot();
    return s.bodies === 1 && !s.hidden && s.state?.resting ? s : undefined;
  }, 15_000, "默认开启时显示待机光标");
  check("默认开启时网页右下角显示待机光标", true, await snapshot());

  await rp.screenshot(page, join(out, "idle-on.png"));
  const settingsTarget = (await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/settings.html#web`, background: true })).targetId as string;
  const settings = await rp.attach(settingsTarget);
  const settings2Target = (await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/settings.html#web`, background: true })).targetId as string;
  const settings2 = await rp.attach(settings2Target);

  const hasToggle = await until(
    async () => (await rp!.evaluate(settings, "Boolean(document.querySelector('#idle-cursor'))")) || undefined,
    5_000,
    "设置页存在 #idle-cursor 开关",
  ).catch(() => false);
  assert(hasToggle, "设置页应存在待机鼠标开关 (#idle-cursor)");

  const initialChecked = await rp.evaluate(settings, "document.querySelector('#idle-cursor').checked") as boolean;
  assert.equal(initialChecked, true, "开关默认应为开启状态");

  await rp.evaluate(settings, "document.querySelector('#idle-cursor').scrollIntoView({ block: 'center' }); true");
  await rp.click(settings, "#idle-cursor");
  await until(
    async () => (await rp!.evaluate(settings, 'chrome.storage.local.get("sideagent_idle_cursor").then(s => s.sideagent_idle_cursor === false)')) || undefined,
    5_000,
    "关闭设置已保存",
  );
  await until(
    async () => (await rp!.evaluate(settings2, "document.querySelector('#idle-cursor').checked === false")) || undefined,
    5_000,
    "另一设置窗口同步关闭状态",
  );
  await rp.screenshot(settings, join(out, "01-settings-off.png"));

  const afterOff = await until(async () => {
    const s = await snapshot();
    return s.bodies === 0 && s.hidden && s.state?.hidden === true ? s : undefined;
  }, 5_000, "关闭后已打开页面立即隐藏待机光标");
  await rp.screenshot(page, join(out, "idle-off.png"));
  check("关闭开关后已打开页面立即隐藏待机光标并跨窗口同步", true, afterOff);

  await rp.cdp.send("Page.navigate", { url: `${origin}/second` }, page);
  await until(async () => (await rp!.evaluate(page, "location.pathname === '/second' && document.readyState === 'complete'")) || undefined, 10_000, "打开第二页");
  await until(async () => (await isolated<boolean>("return Boolean(window.__sideagent?.cursor);")) || undefined, 10_000, "新页内容脚本就位");
  await sleep(600);
  const freshSnap = await snapshot();
  assert.equal(freshSnap.bodies, 0, "关闭状态下新开网页不显示待机光标");
  assert.equal(freshSnap.hidden, true, "关闭状态下新开网页 cursorHidden 应为 true");
  check("关闭状态下新开网页不显示待机光标", true, freshSnap);

  const { currentIndex, entries } = await rp.cdp.send("Page.getNavigationHistory", {}, page);
  await rp.cdp.send("Page.navigate", { url: `${origin}/away` }, page);
  await until(async () => await rp!.evaluate(page, "location.pathname === '/away' && document.readyState === 'complete'") || undefined, 10_000, "离开第二页");
  await rp.cdp.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex].id }, page);
  await until(async () => await rp!.evaluate(page, "location.pathname === '/second' && typeof window.fromCache === 'boolean'") || undefined, 10_000, "后退回第二页");
  const fromCache = await rp.evaluate(page, "window.fromCache");
  assert.equal(fromCache, true, "浏览器应从往返缓存恢复第二页");
  await until(async () => await isolated<boolean>("return !!window.__sideagent?.cursor;") || undefined, 10_000, "后退后扩展已就绪");
  const bfSnap = await snapshot();
  assert.equal(bfSnap.bodies, 0, "关闭状态下后退不显示待机光标");
  check("关闭状态下从往返缓存恢复仍不显示待机光标", true, { fromCache, ...bfSnap });

  await rp.cdp.send("Target.activateTarget", { targetId: siteTarget });
  await rp.evaluate(
    panel,
    `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })}).then(() => true)`,
  );
  await until(
    async () => (await rp!.evaluate(panel, 'document.querySelector("#conversation-new")?.disabled === false && document.querySelector("#send-btn")?.disabled === false')) || undefined,
    60_000,
    "侧栏就绪",
  );
  await rp.click(panel, "#input");
  await rp.typeText(panel, TASK);
  await rp.pressEnter(panel);

  await until(async () => await rp!.evaluate(panel, 'document.querySelector(".handoff-card button")?.innerText.includes("交还")') || undefined, 30_000, "等待用户核对并交还");
  assert.equal(await rp.evaluate(page, "window.taps || 0"), 0, "交还前助手不得继续操作");
  await rp.screenshot(panel, join(out, "handoff.png"));
  await rp.click(page, "#agree");
  assert.equal(await rp.evaluate(page, "document.querySelector('#agree').checked"), true);
  await rp.click(panel, ".handoff-card button");
  await until(async () => await rp!.evaluate(panel, '!!document.querySelector(".handoff-done")') || undefined, 10_000, "用户已交还");
  let visibleWhileActing = false;
  const answered = () => rp!.evaluate(panel, '[...document.querySelectorAll("#messages .msg.assistant")].some(m => m.textContent.includes("已经点好了"))') as Promise<boolean>;

  for (const deadline = Date.now() + 60_000; Date.now() < deadline && !(await answered()); await sleep(80)) {
    const s = await snapshot();
    if (!visibleWhileActing && s.bodies > 0 && !s.hidden && s.state && !s.state.resting) {
      const opacity = await isolated<number>(`
        const overlay = document.querySelector('[data-sideagent-overlay="cursor"]');
        const cursor = chrome.dom.openOrClosedShadowRoot(overlay).querySelector('.cursor:not(.rest):not(.hidden)');
        if (!cursor) return 0;
        return Promise.allSettled(cursor.getAnimations().map(animation => animation.finished))
          .then(() => Number(getComputedStyle(cursor).opacity));
      `);
      if (!opacity) continue;
      visibleWhileActing = true;
      await rp.screenshot(page, join(out, "acting.png"));
    }
  }

  await until(async () => (await answered()) || undefined, 5_000, "助手完成点击任务");
  const taps = await rp.evaluate(page, "window.taps || 0") as number;
  assert.equal(taps, 1, "助手应实际点击到按钮");
  assert.equal(visibleWhileActing, true, "交还后实际执行操作时，助手鼠标不能透明");
  check("关闭待机光标后，用户核对并交还，助手恢复操作时鼠标可见", true, { visibleWhileActing, taps });

  const afterTask = await until(async () => {
    const s = await snapshot();
    return s.bodies === 0 && s.hidden && s.state?.hidden === true ? s : undefined;
  }, 10_000, "操作结束后光标收起隐藏");
  check("操作结束后待机光标自动隐藏", true, afterTask);

  await rp.click(settings, "#idle-cursor");
  await until(
    async () => (await rp!.evaluate(settings, 'chrome.storage.local.get("sideagent_idle_cursor").then(s => s.sideagent_idle_cursor === true)')) || undefined,
    5_000,
    "重新开启已保存",
  );
  const afterOn = await until(async () => {
    const s = await snapshot();
    return s.bodies === 1 && !s.hidden && s.state?.resting === true ? s : undefined;
  }, 5_000, "重新开启后待机光标恢复显示");
  check("重新开启开关后已打开页面立即恢复待机光标", true, afterOn);
} catch (error) {
  check("流程完成", false, String(error));
  process.exitCode = 1;
} finally {
  await writeFile(join(out, "result.json"), JSON.stringify({ status: checks.every(c => c.pass) ? "pass" : "fail", checks }, null, 2));
  if (rp) { await rp.close(); await rp.remove(); }
  await model.close();
  await new Promise<void>(resolve => site.close(() => resolve()));
}

console.log(JSON.stringify({ status: checks.every(c => c.pass) ? "pass" : "fail", out }));
