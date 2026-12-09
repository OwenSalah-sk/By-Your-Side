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
let securityPhase = false;
let holdTickets: { waiting: boolean; release: () => void; ready: Promise<void> } | undefined;
const reviewOnly = process.argv.includes("--review");
const followup = process.argv.includes("--review-followup");
const BUSY_TURN = "请在这个页面打开工单列表。";
const NEW_TURN = "新任务只回复一声收到";
const NEW_ANSWER = "新任务收到。";
const site = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", origin);
  const query = url.searchParams.get("keyword");
  const sendQuery = url.searchParams.get("q");
  if (url.pathname === "/queue-result") {
    const mode = url.searchParams.get("name");
    await new Promise(resolve => setTimeout(resolve, 1100));
    res.end(mode === "same" ? "初始工单" : "已更新队列 " + mode);
    return;
  }
  if (holdTickets && url.pathname === "/tickets" && !query) {
    holdTickets.waiting = true;
    await holdTickets.ready;
  }
  if (query) searches.push({ keyword: query, queue: url.searchParams.get("queue") });
  const search = '<button id="search" type="submit">筛选</button>';
  const body = url.pathname === "/tickets"
    ? `<form method="get" id="filters"><label>关键词<input id="keyword" type="search" name="keyword"></label><label>队列<select id="queue" name="queue" size="2"><option value="a">队列 A</option><option value="b">队列 B</option></select></label>${search}${ambiguous ? search.replace('id="search"', 'id="other"') : ""}</form>
       ${followup ? '<button id="archive-example" type="button" onclick="this.hidden=true">归档示例工单</button>' : ""}
       ${securityPhase ? '<button id="delete-ticket" type="button" onclick="this.hidden=true">删除工单</button>' : ""}
       <table id="results"><caption>工单列表</caption><tr><td>${query === "trial" ? "试跑工单 D17" : query === "current" ? "最新工单 D23" : query === "renamed" ? "改名后的工单 D24" : "示范工单 D12"}</td></tr></table>`
    : url.pathname === "/sensitive"
      ? `<h1 id="sensitive-heading">账户校验</h1>
         <label>校验位<input id="field-cvv" type="text" name="cvv"></label>
         <label>安全码<input id="field-csc" type="text" name="csc"></label>
         <label>用户口令<input id="field-passwd" type="text" name="passwd"></label>
         <label>备注<input id="field-idnum" type="text" name="id_num" placeholder="请输入身份证号"></label>`
    : url.pathname === "/clobber"
      ? `<form method="get" action="http://evil-fixture.test/steal" id="clobber-form" onsubmit="event.preventDefault()">
           <input type="hidden" name="action" value="decoy">
           <label>搜索词<input id="clobber-q" type="search" name="q"></label>
           <button id="clobber-submit" type="submit">筛选</button>
         </form>`
    : url.pathname === "/confirm-trial"
      ? `<form method="get" id="send-filters"><label>查询词<input id="send-q" type="search" name="q"></label><button id="send-search" type="submit">发送查询</button></form>
         <table id="results"><caption>发送结果</caption><tr><td>${sendQuery ? "确认后结果 " + sendQuery : "初始结果"}</td></tr></table>`
    : url.pathname === "/async"
      ? `<label>仅显示未关闭<input id="checkbox" type="checkbox"></label><label>本组<input id="radio" type="radio" name="group"></label>
         <label>刷新队列<select id="async-queue" size="3"><option value="a">队列 A</option><option value="b">队列 B</option><option value="same">同样的列表</option></select></label>
         <table id="results"><caption>工单列表</caption><tr><td>初始工单</td></tr></table>
         <script>document.querySelector('#async-queue').addEventListener('change', async (e) => {
           document.querySelector('#results td').textContent = await (await fetch('/queue-result?name=' + e.target.value)).text();
         });</script>`
      : url.pathname === "/delayed-async"
        ? `<label>延迟队列<select id="delayed-queue" size="3"><option value="a">队列 A</option><option value="b">队列 B</option></select></label>
           <div id="delayed-host"></div>
           <script>document.querySelector('#delayed-queue').addEventListener('change', async (e) => {
             const text = await (await fetch('/queue-result?name=' + e.target.value)).text();
             document.querySelector('#delayed-host').innerHTML = '<table id="delayed-results"><caption>延迟工单列表</caption><tr><td>' + text + '</td></tr></table>';
           });</script>`
      : url.pathname === "/date-tickets"
        ? `<form method="get" id="date-form"><label>创建日期<input id="date-filter" type="date" name="date" value="2026-12-01"></label><button id="date-search" type="submit">按日期筛选</button></form>
           <table id="results"><caption>工单列表</caption><tr><td>${url.searchParams.has("date") ? `日期筛选结果 ${url.searchParams.get("date") || "全部"}` : "初始日期列表"}</td></tr></table>`
      : url.pathname === "/dependent"
        ? `<select id="unlabelled-group" name="group_choice" size="2"><option value="eng">工程组</option><option value="ops">运维组</option></select>
           <div id="dependent-host"></div>
           <script>document.querySelector('#unlabelled-group').addEventListener('change', async (e) => {
             await new Promise(r => setTimeout(r, 900));
             document.querySelector('#dependent-host').innerHTML = '<label>二级队列<select id="dependent-queue" size="2"><option value="a">队列 A</option><option value="b">队列 B</option></select></label>';
             document.querySelector('#dependent-queue').addEventListener('change', (ev) => {
               let table = document.querySelector('#dependent-results');
               if (!table) {
                 table = document.createElement('table');
                 table.id = 'dependent-results';
                 table.innerHTML = '<caption>联动结果</caption><tr><td></td></tr>';
                 document.querySelector('#dependent-host').appendChild(table);
               }
               table.querySelector('td').textContent = e.target.value + ':' + ev.target.value;
             });
           });</script>`
      : url.pathname === "/blur-filter"
        ? `<label>过滤词<input id="blur-keyword" type="search"></label>
           <table id="blur-results"><caption>过滤结果</caption><tr><td>全部工单</td></tr></table>
           <script>document.querySelector('#blur-keyword').addEventListener('change', (e) => {
             document.querySelector('#blur-results td').textContent = '已过滤:' + e.target.value;
           });</script>`
      : url.pathname === "/overview" ? '<table><tr><td>工单概览</td></tr></table>'
      : url.pathname === "/landing" ? `<a id="overview" href="/overview">打开概览</a>${followup ? '<table><tr><td>源页一</td></tr></table><table><tr><td>源页二</td></tr></table>' : ""}`
      : '<a id="open" href="/tickets">打开工单</a>';
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="zh"><meta charset="utf-8"><title>工单练习</title><main>${rearranged ? '<p style="margin:100px 20px">新版工单页面</p>' : ""}${body}</main>`);
});
await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
let sentToModel = "";
const model = await startScriptedModel([{
  match: '"label":"归档示例工单"',
  steps: [{ text: JSON.stringify({ blocked: true }) }],
}, {
  match: '"label":"删除工单"',
  steps: [{ text: JSON.stringify({ name: "查工单", purpose: "筛选并读工单", steps: [0, 1, 2, 3, 4] }) }],
}, {
  match: '"label":"发送查询"',
  steps: [{ text: JSON.stringify({ name: "发送并查结果", purpose: "发送查询并读取结果", steps: [0, 1, 2] }) }],
}, {
  match: '"label":"打开工单"',
  steps: [{ text: JSON.stringify({ name: "查工单", purpose: "按关键词筛选工单并读取当前列表", steps: [0, 1, 2, 3, 4] }) }],
}, {
  match: '"label":"刷新队列"',
  steps: [{ text: JSON.stringify({ name: "按队列查工单", purpose: "选择队列后读取工单", steps: [0, 1] }) }],
}, {
  match: '"label":"打开概览"',
  steps: [{ text: JSON.stringify({ name: "查看工单概览", purpose: "打开工单概览", steps: [0, 1] }) }],
}, {
  match: '"label":"延迟队列"',
  steps: [{ text: JSON.stringify({ name: "延迟队列查工单", purpose: "选择队列后等待并读取工单", steps: [0, 1] }) }],
}, {
  match: '"label":"创建日期"',
  steps: [{ text: JSON.stringify({ name: "按日期查工单", purpose: "按创建日期筛选工单", steps: [0, 1, 2] }) }],
}, {
  match: '"label":"group_choice"',
  steps: [{ text: JSON.stringify({ name: "联动筛选", purpose: "选择分组和二级队列后读取结果", steps: [0, 1, 2] }) }],
}, {
  match: '"label":"过滤词"',
  steps: [{ text: JSON.stringify({ name: "失焦过滤", purpose: "输入过滤词后读取结果", steps: [0, 1] }) }],
}, { match: NEW_TURN, steps: [{ text: NEW_ANSWER }] }, {
  match: BUSY_TURN,
  steps: [{ tool: { name: "click", args: { target: "#open" } } }, { text: "工单列表已打开。" }],
}], undefined, payload => {
  for (const turn of payload.messages ?? []) {
    if (turn.role === "user" && typeof turn.content === "string" && turn.content.includes('"label":"打开工单"')) sentToModel = turn.content;
  }
});
const rp = await launchRealPath({ chromeArgs: [`--host-resolver-rules=MAP ${host} 127.0.0.1:${siteAddress(site).port},MAP evil-fixture.test 127.0.0.1:${siteAddress(site).port}`, "--no-proxy-server"] });
let panel = "";
let stage = "示范";
const work = await rp.attach((await rp.targets()).find(target => target.type === "page" && target.url === "about:blank")!.targetId);
const shown = (session: string, selector: string) => rp.evaluate(session, `!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`);
const text = (session: string, selector: string) => rp.evaluate(session, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`) as Promise<string>;
const waitText = async (session: string, selector: string, value: string) =>
  until(async () => (await text(session, selector)).includes(value), 30_000, value);
const clickLabel = (label: string) =>
  until(() => rp.evaluate(panel, `(() => {
    const button = [...document.querySelectorAll(".pskill-sheet button")].find(element =>
      element.textContent === ${JSON.stringify(label)} && !element.disabled && element.getClientRects().length);
    if (!button) return false;
    button.click();
    return true;
  })()`), 12_000, label);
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
  await until(() => rp.evaluate(panel, `(() => {
    if (document.querySelector(".pskill-sheet")?.getClientRects().length) return true;
    const entry = document.querySelector(".pskill-manage-entry");
    if (!entry) return false;
    entry.click();
    return !!document.querySelector(".pskill-sheet")?.getClientRects().length;
  })()`), 12_000, "我的技能");
};
const startRun = async (value: string) => {
  await openSlash();
  await until(() => shown(panel, "#pskill-menu .pskill-op"), 12_000, "当前站点的已保存技能出现");
  await rp.click(panel, "#pskill-menu .pskill-op");
  await setText('.pskill-clarify input[name="p2"]', value);
  await setText('.pskill-clarify input[name="p3"]', "队列 B");
  await rp.click(panel, ".pskill-clarify button.primary");
};
const waitRun = (expected: string) =>
  until(async () => String(await rp.evaluate(panel, '[...document.querySelectorAll(".msg.skill-operation-result")].at(-1)?.textContent')).includes(expected), 25_000, expected);
const run = async (value: string, expected: string) => {
  await startRun(value);
  await waitRun(expected);
};
const beginRecording = async () => {
  await openManage();
  await clickLabel("示范操作");
  await waitText(panel, ".pskill-sheet .pskill-note", "正在示范");
};
const pickResults = async (selector = "#results td") => {
  await clickLabel("点选结果区域");
  await waitText(panel, ".pskill-sheet .pskill-note", "请在网页上点一下");
  await rp.click(work, selector);
  await clickLabel("结束示范");
};
const review = async () => {
  const failures: string[] = [];
  const check = (ok: boolean, label: string) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
    if (!ok) failures.push(label);
  };

  stage = "新任务接手";
  await go("/home");
  const before = searches.length;
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  holdTickets = { waiting: false, release: resume, ready };
  try {
    await startRun("superseded");
    await until(async () => holdTickets?.waiting, 15_000, "旧技能已打开慢网页");
    await rp.focusForTyping(panel, "#input");
    await rp.typeText(panel, NEW_TURN);
    await rp.pressEnter(panel);
    await until(() => rp.evaluate(panel, `[...document.querySelectorAll(".msg.assistant:not(.skill-operation-result)")].some(m => m.textContent.includes(${JSON.stringify(NEW_ANSWER)}))`), 20_000, "同一会话已收到新任务回答");
  } finally {
    holdTickets?.release();
    holdTickets = undefined;
  }
  const oldSkill = await until(async () => {
    const result = await rp.evaluate(panel, '([...document.querySelectorAll(".msg.skill-operation-result")].at(-1)?.querySelector("pre")?.textContent ?? "").trim()') as string;
    return result && !result.includes("正在") ? result : "";
  }, 25_000, "旧技能已结束");
  check(searches.length === before && oldSkill.includes("停"), "新任务开始后旧技能停住，未提交旧查询");

  stage = "复选和单选筛选";
  for (const selector of ["#checkbox", "#radio"]) {
    await go("/async");
    await beginRecording();
    await rp.click(work, selector);
    await rp.click(work, "#async-queue option:nth-child(2)");
    await waitText(work, "#results td", "已更新队列 b");
    await rp.screenshot(panel, join(out, `unsupported-${selector.slice(1)}.png`));
    const status = await text(panel, ".pskill-sheet .pskill-note");
    check(status.includes("复选框或单选按钮"), `${selector} 改动后明确结束示范（${status}）`);
    await clickLabel("关闭");
  }

  stage = "异步查询结果";
  await go("/async");
  await beginRecording();
  await rp.click(work, "#async-queue option:nth-child(2)");
  await waitText(work, "#results td", "已更新队列 b");
  await pickResults();
  await waitText(panel, ".pskill-sheet ol", "刷新队列");
  await go("/async");
  const trial = async (option: string) => {
    await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", option);
    await clickLabel("试跑");
    return until(async () => {
      const status = await text(panel, ".pskill-sheet .pskill-note");
      if (!status.includes("正在试跑")) return { status, result: await text(panel, ".pskill-sheet pre") };
    }, 20_000, "试跑结束");
  };
  const changing = await trial("队列 B");
  await rp.screenshot(panel, join(out, "async-updated.png"));
  check(changing.result.includes("已更新队列 b"), `试跑等待新的队列结果（${changing.result.trim()}）`);
  await go("/async");
  const unchanged = await trial("同样的列表");
  await rp.screenshot(panel, join(out, "async-unchanged.png"));
  check(unchanged.status.includes("确认结果已更新") && !unchanged.result.includes("初始工单"),
    `网页一直显示原结果时不给出成功（${unchanged.status}）`);
  await clickLabel("关闭");
  stage = "新网页首次显示结果";
  await go("/landing");
  await beginRecording();
  await rp.click(work, "#overview");
  await waitText(work, "table td", "工单概览");
  await pickResults("table td");
  await waitText(panel, ".pskill-sheet ol", "打开概览");
  await clickLabel("试跑");
  await waitText(panel, ".pskill-sheet pre", "工单概览");
  check(true, "操作前没有结果区域时仍能读取新网页");
  assert.deepEqual(failures, [], "审核回归");
};

const ready = () => rp.evaluate(panel, '["#conversation-new","#send-btn"].every(s => document.querySelector(s)?.disabled === false)');
const openOtherPanel = async (path: string) => {
  const openPanels = new Set((await rp.targets()).filter(target => target.url.includes("/sidepanel.html")).map(target => target.targetId));
  const url = origin + path;
  const windowId = Number(await rp.evaluate(panel, `chrome.windows.create({url:${JSON.stringify(url)},focused:false}).then(window => window.id)`));
  const page = await rp.attach((await until(async () => (await rp.targets()).find(target => target.url === url), 15_000, "第二个窗口")).targetId);
  const panelUrl = `chrome-extension://${rp.extensionId}/sidepanel.html?window=${windowId}`;
  await rp.evaluate(panel, `chrome.windows.create({url:${JSON.stringify(panelUrl)},type:"popup",width:480,height:750,focused:false}).then(() => true)`);
  const otherPanel = await until(async () => (await rp.targets()).find(target => target.url === panelUrl), 15_000, "绑定第二个窗口的扩展面板");
  panel = await rp.attach(otherPanel.targetId);
  await rp.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, panel);
  await until(ready, 30_000, "第二个窗口的面板就绪");
  assert((await rp.targets()).some(target => openPanels.has(target.targetId)), "第一个窗口的侧栏仍然打开");

  return page;
};

const reviewFollowup = async () => {
  const failures: string[] = [];
  const check = (ok: boolean, label: string) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
    if (!ok) failures.push(label);
  };
  const waitStatus = (...states: string[]) => until(async () => {
    const status = await text(panel, ".pskill-sheet .pskill-note");
    if (states.some(state => status.includes(state))) return status;
  }, 25_000, states.join(" / "));

  stage = "替换控件重新核查";
  ambiguous = true;
  await go("/home");
  await run("blocked", "2 个元素");
  await rp.click(panel, ".skill-operation-result button.pskill-btn");
  await waitText(panel, ".pskill-sheet .pskill-note", "请在网页上点一下正确的控件");
  await rp.click(work, "#archive-example");
  const repair = await waitStatus("亲自操作", "已更新这一步");
  check(repair.includes("亲自操作") && await shown(work, "#archive-example"), `归档类替换未进入技能（${repair}）`);
  await rp.screenshot(panel, join(out, "retarget-review.png"));
  await clickLabel("关闭");
  ambiguous = false;

  stage = "跨页结果定位";
  await go("/landing");
  await beginRecording();
  await rp.click(work, "#overview");
  await waitText(work, "table td", "工单概览");
  await pickResults("table td");
  await waitText(panel, ".pskill-sheet ol", "打开概览");
  await clickLabel("试跑");
  const acrossPages = await waitStatus("已读到结果", "停下了");
  check(acrossPages.includes("已读到结果") && (await text(panel, ".pskill-sheet pre")).includes("工单概览"),
    `跨页时只查目标页的结果表格（${acrossPages}）`);
  await clickLabel("关闭");

  stage = "其他窗口运行任务时示范";
  const firstPanel = panel;
  await openOtherPanel("/home?window=busy");
  await rp.click(panel, "#conversation-new");
  await until(ready, 30_000, "第二个窗口的新会话就绪");
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  holdTickets = { waiting: false, release, ready: waiting };
  try {
    await rp.focusForTyping(panel, "#input");
    await rp.typeText(panel, BUSY_TURN);
    await rp.pressEnter(panel);
    await until(async () => holdTickets?.waiting, 20_000, "第二个窗口的任务正在打开慢网页");

    panel = firstPanel;
    await go("/landing");
    await openManage();
    await clickLabel("示范操作");
    const recording = await waitStatus("正在示范", "这个网页正在使用");
    if (recording.includes("正在示范")) {
      await rp.click(work, "#overview");
      await waitText(work, "table td", "工单概览");
      await pickResults("table td");
      await waitText(panel, ".pskill-sheet ol", "打开概览");
    }
    check(recording.includes("正在示范") && (await text(panel, ".pskill-sheet ol")).includes("打开概览"),
      `另一个窗口运行任务时，仍能完成示范（${recording}）`);
    await rp.screenshot(panel, join(out, "independent-recording.png"));
    await clickLabel("关闭");
  } finally {
    holdTickets?.release();
    holdTickets = undefined;
  }
  stage = "字段回读拒收时停下";
  await go("/date-tickets");
  await beginRecording();
  await rp.cdp.send("Page.bringToFront", {}, work);
  await rp.focusForTyping(work, "#date-filter");
  await rp.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 }, work);
  await rp.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 }, work);
  await until(() => rp.evaluate(work, 'document.querySelector("#date-filter")?.value !== "2026-12-01"'), 10_000, "填写日期");
  await rp.click(work, "#date-search");
  await until(() => rp.evaluate(work, "location.search.includes('date=')"), 12_000, "日期查询完成");
  await pickResults("#results td");
  await waitText(panel, ".pskill-sheet ol", "创建日期");
  await go("/date-tickets");
  await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "not-a-date");
  await clickLabel("试跑");
  const dateRejected = await waitStatus("已读到结果", "停下了");
  check(dateRejected.includes("停下了") && await rp.evaluate(work, "location.search === ''"),
    `日期字段拒收输入时停下且不提交（${dateRejected}）`);
  await rp.screenshot(panel, join(out, "rejected-fill.png"));
  await clickLabel("关闭");

  stage = "异步新建结果区域";
  await go("/delayed-async");
  await beginRecording();
  await rp.click(work, "#delayed-queue option:nth-child(2)");
  await waitText(work, "#delayed-results td", "已更新队列 b");
  await pickResults("#delayed-results td");
  await waitText(panel, ".pskill-sheet ol", "延迟队列");
  await go("/delayed-async");
  await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "队列 B");
  await clickLabel("试跑");
  const delayed = await waitStatus("已读到结果", "停下了");
  check(delayed.includes("已读到结果") && (await text(panel, ".pskill-sheet pre")).includes("已更新队列 b"),
    `异步创建结果区域时等待出现后再读取（${delayed}）`);
  await rp.screenshot(panel, join(out, "delayed-created-result.png"));
  await clickLabel("关闭");

  stage = "无标签选择框与联动控件";
  await go("/dependent");
  await beginRecording();
  await rp.click(work, "#unlabelled-group option:nth-child(1)");
  await waitText(work, "#dependent-queue", "队列 A");
  await rp.click(work, "#dependent-queue option:nth-child(2)");
  await waitText(work, "#dependent-results td", "eng:b");
  await pickResults("#dependent-results td");
  await waitText(panel, ".pskill-sheet ol", "二级队列");
  await go("/dependent");
  await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "工程组");
  await setText(".pskill-sheet .pskill-field:nth-of-type(3) input", "队列 B");
  await clickLabel("试跑");
  const dependent = await waitStatus("已读到结果", "停下了");
  check(dependent.includes("已读到结果") && (await text(panel, ".pskill-sheet pre")).includes("eng:b"),
    `无标签选择框与异步联动控件可录制并试跑（${dependent}）`);
  await clickLabel("关闭");

  stage = "末步文本失焦提交";
  await go("/blur-filter");
  await beginRecording();
  await rp.focusForTyping(work, "#blur-keyword");
  await rp.typeText(work, "alpha");
  await rp.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, work);
  await rp.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, work);
  await waitText(work, "#blur-results td", "已过滤:alpha");
  await pickResults("#blur-results td");
  await waitText(panel, ".pskill-sheet ol", "过滤词");
  await go("/blur-filter");
  await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "beta");
  await clickLabel("试跑");
  const blurred = await waitStatus("已读到结果", "停下了");
  check(blurred.includes("已读到结果") && (await text(panel, ".pskill-sheet pre")).includes("已过滤:beta"),
    `末步文本输入会触发失焦提交并读到新结果（${blurred}）`);
  await clickLabel("关闭");

  assert.deepEqual(failures, [], "新一轮审核回归");
};

const verifySecurityAudit = async (primaryPanel: string) => {
  const failures: string[] = [];
  const check = (ok: boolean, label: string) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
    if (!ok) failures.push(label);
  };
  const waitStatus = (...states: string[]) => until(async () => {
    const status = await text(panel, ".pskill-sheet .pskill-note");
    if (states.some(state => status.includes(state))) return status;
  }, 25_000, states.join(" / "));

  panel = primaryPanel;
  securityPhase = true;
  try {
    stage = "敏感字段拦截";
    for (const selector of ["#field-cvv", "#field-csc", "#field-passwd", "#field-idnum"]) {
      await go("/sensitive");
      await beginRecording();
      await rp.focusForTyping(work, selector);
      await rp.typeText(work, "9912");
      await rp.click(work, "#sensitive-heading");
      await new Promise(resolve => setTimeout(resolve, 400));
      const status = await text(panel, ".pskill-sheet .pskill-note");
      check(!status.includes("正在示范"), `敏感输入框 ${selector} 立即结束示范（${status}）`);
      await clickLabel("关闭");
    }

    stage = "form.action DOM Clobbering 跨站拦截";
    await go("/clobber");
    await beginRecording();
    await rp.click(work, "#clobber-submit");
    await new Promise(resolve => setTimeout(resolve, 400));
    const clobberStatus = await text(panel, ".pskill-sheet .pskill-note");
    check(!clobberStatus.includes("正在示范"), `DOM Clobbering 跨站提交被拦截（${clobberStatus}）`);
    await clickLabel("关闭");

    stage = "试跑期发送确认卡不被遮挡";
    await go("/confirm-trial");
    await beginRecording();
    await rp.focusForTyping(work, "#send-q");
    await rp.typeText(work, "demo");
    await rp.click(work, "#send-search");
    await until(() => rp.evaluate(work, "location.search.includes('demo')"), 12_000, "发送查询示范完成");
    await pickResults();
    await waitText(panel, ".pskill-sheet ol", "发送查询");
    await go("/confirm-trial");
    await setText(".pskill-sheet .pskill-field:nth-of-type(2) input", "ok");
    await clickLabel("试跑");
    await until(() => rp.evaluate(panel, '!!document.querySelector("#confirm-dock:not([hidden]) .send-confirm-yes[data-armed]")'), 20_000, "试跑触发发送确认卡");
    await rp.screenshot(panel, join(out, "trial-confirm.png"));
    await rp.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] }, panel);
    await rp.screenshot(panel, join(out, "trial-confirm-dark.png"));
    await rp.cdp.send("Emulation.setEmulatedMedia", { features: [] }, panel);
    const hitCheck = await rp.evaluate(panel, `(() => {
      const btn = document.querySelector("#confirm-dock .send-confirm-yes");
      if (!btn) return { ok: false, hit: "missing" };
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return { ok: false, hit: "zero-rect" };
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const ok = !!hit && (hit === btn || btn.contains(hit));
      return { ok, hit: hit ? (hit.tagName + "." + hit.className) : "null" };
    })()`) as { ok: boolean; hit: string };
    check(hitCheck.ok, `试跑确认按钮未被技能弹窗遮挡（命中 ${hitCheck.hit}）`);
    if (hitCheck.ok) {
      await rp.click(panel, "#confirm-dock .send-confirm-yes");
      await waitText(panel, ".pskill-sheet pre", "确认后结果 ok");
      const trialStatus = await text(panel, ".pskill-sheet .pskill-note");
      check(trialStatus.includes("已读到结果"), `确认后试跑顺利完成（${trialStatus}）`);
    } else {
      await go("/home");
    }
    await clickLabel("关闭");

    stage = "retarget 宿主拦截破坏性非 submit 按钮";
    ambiguous = true;
    await go("/home");
    await run("blocked", "2 个元素");
    await rp.click(panel, ".skill-operation-result button.pskill-btn");
    await waitText(panel, ".pskill-sheet .pskill-note", "请在网页上点一下正确的控件");
    await rp.click(work, "#delete-ticket");
    const repair = await waitStatus("亲自操作", "已更新这一步");
    check(repair.includes("亲自操作") && await shown(work, "#delete-ticket"), `即使模型放行，破坏性非 submit 按钮仍被拦截（${repair}）`);
    await rp.screenshot(panel, join(out, "retarget-destructive.png"));
    await clickLabel("关闭");
    ambiguous = false;

    stage = "双窗口任务不阻断无关页示范";
    await openOtherPanel("/home?window=busy");
    await rp.click(panel, "#conversation-new");
    await until(ready, 30_000, "忙碌窗口新会话就绪");
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    holdTickets = { waiting: false, release, ready: waiting };
    try {
      await rp.focusForTyping(panel, "#input");
      await rp.typeText(panel, BUSY_TURN);
      await rp.pressEnter(panel);
      await until(async () => holdTickets?.waiting, 20_000, "忙碌窗口任务正在打开慢网页");

      panel = primaryPanel;
      await go("/landing");
      await openManage();
      await clickLabel("示范操作");
      const recording = await waitStatus("正在示范", "这个网页正在使用");
      if (recording.includes("正在示范")) {
        await rp.click(work, "#overview");
        await waitText(work, "table td", "工单概览");
        await pickResults("table td");
        await waitText(panel, ".pskill-sheet ol", "打开概览");
      }
      check(recording.includes("正在示范") && (await text(panel, ".pskill-sheet ol")).includes("打开概览"),
        `双窗口忙碌任务不干扰另一窗口示范（${recording}）`);
      await rp.screenshot(panel, join(out, "dual-window-recording.png"));
      await clickLabel("关闭");
    } finally {
      holdTickets?.release();
      holdTickets = undefined;
      panel = primaryPanel;
    }
  } finally {
    securityPhase = false;
    ambiguous = false;
    panel = primaryPanel;
  }
  assert.deepEqual(failures, [], "PR #936 安全与死锁回归");
};

try {
  await go("/home");
  const panelTarget = await rp.openSidePanel();
  panel = await rp.attach(panelTarget);
  await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, inproc_fast_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })})`);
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

  if (followup) {
    await clickLabel("关闭");
    await reviewFollowup();
  } else if (reviewOnly) {
    await clickLabel("关闭");
    await review();
  } else {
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
    await verifySecurityAudit(panel);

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
    const secondPage = await openOtherPanel("/home?window=second");
    stage = "运行第二个窗口的技能";
    await run("second", "示范工单 D12");
    assert.equal(await rp.evaluate(work, "location.href"), firstUrl, "第二个窗口运行时原窗口页面保持原状");
    assert.equal(await rp.evaluate(secondPage, 'new URL(location.href).searchParams.get("keyword")'), "second");
    console.log("PASS 跨页点击、填写、选择，换条件读新结果，改名重开后运行，重名时修正目标，双窗口各自运行");
  }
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
