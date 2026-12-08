import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, until } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();
const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-demonstrated-skills`);
await mkdir(out, { recursive: true });
const host = "tickets-fixture.test";
const origin = `http://${host}`;
const searches: Array<{ keyword: string; queue: string | null }> = [];
let rearranged = false;
let ambiguous = false;
const site = createServer((req, res) => {
  const url = new URL(req.url ?? "/", origin);
  const query = url.searchParams.get("keyword");
  if (query) searches.push({ keyword: query, queue: url.searchParams.get("queue") });
  const search = '<button id="search" type="submit">筛选</button>';
  const body = url.pathname === "/tickets"
    ? `<form method="get" id="filters"><label>关键词<input id="keyword" type="search" name="keyword"></label><label>队列<select id="queue" name="queue" size="2"><option value="a">队列 A</option><option value="b">队列 B</option></select></label>${search}${ambiguous ? search.replace('id="search"', 'id="other"') : ""}</form>
       <table id="results"><caption>工单列表</caption><tr><td>${query === "trial" ? "试跑工单 D17" : query === "current" ? "最新工单 D23" : query === "renamed" ? "改名后的工单 D24" : "示范工单 D12"}</td></tr></table>`
    : '<a id="open" href="/tickets">打开工单</a>';
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="zh"><meta charset="utf-8"><title>工单练习</title><main>${rearranged ? '<p style="margin:100px 20px">新版工单页面</p>' : ""}${body}</main>`);
});
await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
let sentToModel = "";
const model = await startScriptedModel([{
  match: '"label":"打开工单"',
  steps: [{ text: JSON.stringify({ name: "查工单", purpose: "按关键词筛选工单并读取当前列表", steps: [0, 1, 2, 3, 4] }) }],
}], undefined, payload => {
  for (const turn of payload.messages ?? []) {
    if (turn.role === "user" && typeof turn.content === "string" && turn.content.includes('"label":"打开工单"')) sentToModel = turn.content;
  }
});
const rp = await launchRealPath({ chromeArgs: [`--host-resolver-rules=MAP ${host} 127.0.0.1:${siteAddress(site).port}`, "--no-proxy-server"] });
let panel = "";
let stage = "示范";
const work = await rp.attach((await rp.targets()).find(target => target.type === "page" && target.url === "about:blank")!.targetId);
const shown = (session: string, selector: string) => rp.evaluate(session, `!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`);
const text = (session: string, selector: string) => rp.evaluate(session, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`) as Promise<string>;
const waitText = async (session: string, selector: string, value: string) =>
  until(async () => (await text(session, selector)).includes(value), 30_000, value);
const clickLabel = async (label: string) => {
  const n = await until(async () => {
    const index = await rp.evaluate(panel, `[...document.querySelectorAll(".pskill-sheet button")].findIndex(x => x.textContent===${JSON.stringify(label)} && !x.disabled)`) as number;
    return index >= 0 ? { index } : undefined;
  }, 12_000, label);
  await rp.evaluate(panel, `document.querySelectorAll(".pskill-sheet button")[${n.index}].dataset.testClick="true"`);
  await rp.click(panel, '[data-test-click="true"]');
  await rp.evaluate(panel, 'document.querySelector("[data-test-click]")?.removeAttribute("data-test-click")');
};
const go = async (path: string) => {
  await rp.cdp.send("Page.navigate", { url: origin + path }, work);
  await until(() => rp.evaluate(work, `location.pathname + location.search === ${JSON.stringify(path)} && document.readyState === "complete"`), 15_000, path);
};
const setText = async (selector: string, value: string) => {
  await rp.evaluate(panel, `document.querySelector(${JSON.stringify(selector)}).select()`);
  await rp.typeText(panel, value);
};
const openSlash = async () => {
  await rp.focusForTyping(panel, "#input");
  await rp.typeText(panel, "/");
  await until(() => shown(panel, "#pskill-menu"), 12_000, "技能菜单");
};
const openManage = async () => {
  await openSlash();
  await rp.click(panel, ".pskill-manage-entry");
  await until(() => shown(panel, ".pskill-sheet"), 12_000, "我的技能");
};
const run = async (value: string, expected: string) => {
  await openSlash();
  await until(() => shown(panel, "#pskill-menu .pskill-op"), 12_000, "当前站点的已保存技能出现");
  await rp.click(panel, "#pskill-menu .pskill-op");
  await setText('.pskill-clarify input[name="p2"]', value);
  await setText('.pskill-clarify input[name="p3"]', "队列 B");
  await rp.click(panel, ".pskill-clarify button.primary");
  await until(async () => String(await rp.evaluate(panel, '[...document.querySelectorAll(".msg.skill-operation-result")].at(-1)?.textContent')).includes(expected), 25_000, expected);
};

try {
  await go("/home");
  const panelTarget = await rp.openSidePanel();
  panel = await rp.attach(panelTarget);
  await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, inproc_fast_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })})`);
  const ready = () => rp.evaluate(panel, '["#conversation-new","#send-btn"].every(s => document.querySelector(s)?.disabled === false)');
  await until(ready, 45_000, "会话和按钮就绪");
  await openManage();
  await rp.screenshot(panel, join(out, "before.png"));
  await clickLabel("示范操作");
  await waitText(panel, ".pskill-sheet .pskill-note", "正在示范");
  await rp.screenshot(panel, join(out, "recording.png"));
  await rp.click(work, "#open");
  await until(() => shown(work, "#keyword"), 15_000, "同站跨页继续录制");
  await rp.focusForTyping(work, "#keyword");
  await rp.typeText(work, "demonstration-private-example");
  await rp.click(work, "#queue option:nth-child(2)");
  await until(() => rp.evaluate(work, 'document.querySelector("#queue")?.value === "b"'), 10_000, "选择队列 B");
  await rp.click(work, "#search");
  await until(() => rp.evaluate(work, "location.search.includes('demonstration-private-example')"), 12_000, "示范查询完成");
  await clickLabel("点选结果区域");
  await waitText(panel, ".pskill-sheet .pskill-note", "请在网页上点一下");
  await rp.click(work, "#results td");
  await clickLabel("结束示范");
  await waitText(panel, ".pskill-sheet ol", "读取");
  assert.deepEqual(JSON.parse(sentToModel).map((step: { action: string }) => step.action), ["click", "fill", "select", "click", "read"]);
  assert(!sentToModel.includes("demonstration-private-example"), "示范中的输入值不发给模型");
  assert(JSON.parse(sentToModel).some((step: { action: string; label: string }) => step.action === "select" && step.label === "队列"));
  await rp.screenshot(panel, join(out, "review.png"));
  await rp.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] }, panel);
  await rp.screenshot(panel, join(out, "review-dark.png"));
  await rp.cdp.send("Emulation.setEmulatedMedia", { features: [] }, panel);
  await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "trial");
  await setText(".pskill-sheet .pskill-field:nth-of-type(3) input", "队列 B");
  await clickLabel("试跑");
  await waitText(panel, ".pskill-sheet pre", "试跑工单 D17");
  await clickLabel("保存技能");
  await waitText(panel, ".pskill-sheet", "查工单");

  rearranged = true;
  await go("/home");
  await clickLabel("关闭");
  await run("current", "最新工单 D23");
  assert.deepEqual(searches.at(-1), { keyword: "current", queue: "b" });
  await rp.screenshot(panel, join(out, "run.png"));

  await openManage();
  await rp.click(panel, "[data-package-config]");
  await setText("[data-package-form] input[type=text], [data-package-form] input:not([type])", "复查工单");
  await clickLabel("保存配置");
  await waitText(panel, ".pskill-sheet", "复查工单");
  assert.equal(await rp.evaluate(panel, 'document.querySelectorAll(".pskill-sheet [data-package-config]").length'), 1);
  await clickLabel("关闭");
  await rp.cdp.send("Target.closeTarget", { targetId: panelTarget });
  await until(async () => !(await rp.targets()).some(target => target.targetId === panelTarget), 12_000, "原侧栏已经关闭");
  panel = await rp.attach(await rp.openSidePanel());
  await until(ready, 30_000, "重开侧栏");
  await go("/home");
  await run("renamed", "改名后的工单 D24");
  await waitText(panel, ".skill-operation-result strong", "复查工单");

  ambiguous = true;
  await go("/home");
  const before = searches.length;
  await run("blocked", "2 个元素");
  assert.equal(searches.length, before, "匹配到多个同名按钮时未提交");
  await rp.screenshot(panel, join(out, "ambiguous.png"));
  await rp.click(panel, ".skill-operation-result button.pskill-btn");
  await waitText(panel, ".pskill-sheet .pskill-note", "请在网页上点一下正确的控件");
  await rp.click(work, "#search");
  await waitText(panel, ".pskill-sheet .pskill-note", "已更新这一步");
  await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "trial");
  await setText(".pskill-sheet .pskill-field:nth-of-type(3) input", "队列 B");
  await clickLabel("试跑");
  await waitText(panel, ".pskill-sheet pre", "试跑工单 D17");
  await clickLabel("更新技能");
  await waitText(panel, ".pskill-sheet", "复查工单");
  await clickLabel("关闭");
  await go("/home");
  await run("renamed", "改名后的工单 D24");
  stage = "打开第二个窗口";
  const firstUrl = String(await rp.evaluate(work, "location.href"));
  const openPanels = new Set((await rp.targets()).filter(target => target.url.includes("/sidepanel.html")).map(target => target.targetId));
  const secondUrl = origin + "/home?window=second";
  const secondWindow = Number(await rp.evaluate(panel, `chrome.windows.create({url:${JSON.stringify(secondUrl)},focused:false}).then(window => window.id)`));
  const secondPage = await rp.attach((await until(async () => (await rp.targets()).find(target => target.url === secondUrl), 15_000, "第二个窗口")).targetId);
  const panelUrl = `chrome-extension://${rp.extensionId}/sidepanel.html?window=${secondWindow}`;
  await rp.evaluate(panel, `chrome.windows.create({url:${JSON.stringify(panelUrl)},type:"popup",width:480,height:750,focused:false}).then(() => true)`);
  const secondPanel = await until(async () => (await rp.targets()).find(target => target.url === panelUrl), 15_000, "绑定第二个窗口的扩展面板");
  panel = await rp.attach(secondPanel.targetId);
  await rp.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, panel);
  await until(ready, 30_000, "第二个窗口的面板就绪");
  assert((await rp.targets()).some(target => openPanels.has(target.targetId)), "第一个窗口的侧栏仍然打开");
  stage = "运行第二个窗口的技能";
  await run("second", "示范工单 D12");
  assert.equal(await rp.evaluate(work, "location.href"), firstUrl, "第二个窗口运行时原窗口页面保持原状");
  assert.equal(await rp.evaluate(secondPage, 'new URL(location.href).searchParams.get("keyword")'), "second");
  console.log("PASS 跨页点击、填写、选择，换条件读新结果，改名重开后运行，重名时修正目标，双窗口各自运行");
} catch (error) {
  console.error(`失败阶段：${stage}`, (await rp.targets()).filter(target => target.type === "page").map(target => ({ targetId: target.targetId, title: target.title })));
  if (panel) await rp.screenshot(panel, join(out, "failure-panel.png")).catch(() => {});
  await rp.screenshot(work, join(out, "failure-page.png")).catch(() => {});
  throw error;
} finally {
  console.log(`证据：${out}`);
  await rp.close();
  await rp.remove();
  await model.close();
  await new Promise<void>(done => site.close(() => done()));
}
