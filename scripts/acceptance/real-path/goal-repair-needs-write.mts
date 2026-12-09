import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, until } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();

const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-goal-repair-needs-write`);
await mkdir(out, { recursive: true });

const tracesExpr = `new Promise(r=>{const o=indexedDB.open('sideagent-diagnostics');o.onsuccess=()=>{const db=o.result;const q=db.transaction('trace-lines').objectStore('trace-lines').getAll();q.onsuccess=()=>{r(q.result.map(x=>JSON.parse(x.line)));db.close();};};o.onerror=()=>r([]);})`;

type TraceRow = { type: string; runId?: string; data?: Record<string, unknown> };

const evidence: unknown[] = [];
let failure = "";

async function runNeedsWriteFastStop(): Promise<void> {
  const task = "把青松填到名称栏。";
  const first = "名称栏还没填，剩下的是把青松填写进去。";
  const doneReply = "已把青松填到名称栏。";
  const site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html;charset=utf-8" })
      .end(`<title>整理资料</title><input id="name" aria-label="名称">`);
  });
  await new Promise<void>(r => site.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${siteAddress(site).port}/`;

  const model = await startScriptedModel([
    { match: "USER REQUEST:", steps: [{ text: '{"problems":[]}' }] },
    { match: `"lastReply":"${doneReply}`, steps: [{ text: '{"status":"done","remaining":null}' }] },
    {
      match: '"lastReply"',
      steps: [{
        text: JSON.stringify({
          status: "continue",
          repair: "complete_task",
          needsWrite: true,
          verificationSubject: "answer",
          evidence: `「${first}」`,
          items: [{ text: "填写名称", done: false }],
          remaining: "把青松填到名称栏",
          finding: "名称栏目前仍是空的",
          correction: "请把青松填进名称栏。",
        }),
      }],
    },
    { match: "继续：把青松填到名称栏", steps: [{ tool: { name: "fill", args: { target: "#name", value: "青松", label: "名称" } } }, { text: doneReply }] },
    { match: task, steps: [{ tool: { name: "navigate", args: { url } } }, { text: first }] },
  ]);

  const rp = await launchRealPath();
  let panel = "";
  try {
    panel = await rp.attach(await rp.openSidePanel());
    await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })}).then(()=>true)`);
    await until(() => rp.evaluate(panel, `document.querySelector('#conversation-new')?.disabled===false&&document.querySelector('#send-btn')?.disabled===false`), 60_000, "ready");
    await rp.click(panel, "#input");
    await rp.typeText(panel, task);
    await rp.pressEnter(panel);

    await until(async () => {
      const rows = await rp.evaluate(panel, tracesExpr) as TraceRow[];
      return rows.some(row => row.type === "goal_check" && row.data?.status === "open" && row.data?.cause === "needs_write_continuation");
    }, 60_000, "needsWrite fast-stop settled");

    const rowsAfterStop = await rp.evaluate(panel, tracesExpr) as TraceRow[];
    const goalCheckPrompts = model.requests.filter(r => r.rule === "[GOAL CHECK]").length;
    assert.equal(goalCheckPrompts, 0, "needsWrite must stop without entering read-only goal-check loop");

    const target = (await rp.targets()).find(t => t.url === url);
    assert.ok(target, "working page exists");
    const work = await rp.attach(target.targetId);
    const valBefore = await rp.evaluate(work, `document.querySelector('#name').value`);
    assert.equal(valBefore, "", "no write happens before user clicks continue");

    await until(() => rp.evaluate(panel, `!!document.querySelector('.notice-continue-btn')`), 10_000, "continue button shown");
    await rp.screenshot(panel, join(out, "needs-write-light.png"));
    await rp.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] }, panel);
    await rp.screenshot(panel, join(out, "needs-write-dark.png"));
    await rp.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, panel);

    await rp.click(panel, ".notice-continue-btn");
    await until(async () => {
      const rows = await rp.evaluate(panel, tracesExpr) as TraceRow[];
      return rows.some(row => row.type === "goal_check" && row.data?.status === "done");
    }, 60_000, "continued run done");

    const valAfter = await rp.evaluate(work, `document.querySelector('#name').value`);
    const btnLeft = await rp.evaluate(panel, `document.querySelectorAll('.notice-continue-btn').length`);
    assert.equal(valAfter, "青松", "clicking continue button executes write with user authority");
    assert.equal(btnLeft, 0, "continue button retires after click");
    await rp.screenshot(panel, join(out, "needs-write-after-click.png"));
    evidence.push({ scenario: "needsWrite", goalCheckPrompts, valBefore, valAfter, btnLeft, factChecksAfterStop: rowsAfterStop.filter(r => r.type === "fact_check").length });
  } finally {
    await rp.close();
    await rp.remove();
    await model.close();
    site.closeAllConnections();
    site.close();
  }
}

async function runNarrationGuard(): Promise<void> {
  const task = "打开第二行第一个视频";
  const narrate = "第二行第一个是「ASMR Doktor Oplas Abal-abal」，我点开它。";
  const doneReply = "已打开视频「ASMR Doktor Oplas Abal-abal」。";
  const site = createServer((req, res) => {
    if (req.url?.startsWith("/watch")) {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(`<title>播放页</title><h1>正在播放 ASMR Doktor Oplas Abal-abal</h1>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html;charset=utf-8" })
      .end(`<title>(5) YouTube</title><main><a id="v1" href="/watch?v=1">video 1</a><a id="v2" href="/watch?v=asmr">ASMR Doktor Oplas Abal-abal</a></main>`);
  });
  await new Promise<void>(r => site.listen(0, "127.0.0.1", r));
  const homeUrl = `http://127.0.0.1:${siteAddress(site).port}/`;

  const model = await startScriptedModel([
    { match: "USER REQUEST:", steps: [{ text: '{"problems":[]}' }] },
    { match: `"lastReply":"${doneReply}`, steps: [{ text: '{"status":"done","remaining":null}' }] },
    { match: "You stated that you are about to perform the action", steps: [{ tool: { name: "click", args: { target: "#v2" } } }, { text: doneReply }] },
    { match: task, steps: [{ tool: { name: "screenshot", args: {} } }, { text: narrate }] },
  ]);

  const rp = await launchRealPath();
  let panel = "";
  try {
    const work = await rp.attach((await rp.targets()).find(t => t.url === "about:blank")!.targetId);
    await rp.cdp.send("Page.navigate", { url: homeUrl }, work);
    panel = await rp.attach(await rp.openSidePanel());
    await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })}).then(()=>true)`);
    await until(() => rp.evaluate(panel, `document.querySelector('#conversation-new')?.disabled===false&&document.querySelector('#send-btn')?.disabled===false`), 60_000, "ready");
    await rp.cdp.send("Page.bringToFront", {}, work);
    await rp.click(panel, "#input");
    await rp.typeText(panel, task);
    await rp.pressEnter(panel);

    await until(async () => {
      const rows = await rp.evaluate(panel, tracesExpr) as TraceRow[];
      return rows.some(row => row.type === "goal_check" && row.data?.status === "done");
    }, 60_000, "narration guard run settled done");

    const rows = await rp.evaluate(panel, tracesExpr) as TraceRow[];
    const runStart = rows.find(r => r.type === "run_start");
    const runRows = rows.filter(r => r.runId === runStart?.runId);
    const guardEvents = runRows.filter(r => r.type === "narration_guard");
    const modelReqs = runRows.filter(r => r.type === "model_request");
    const toolShas = [...new Set(modelReqs.map(r => r.data?.toolsSha256))];
    const toolCounts = [...new Set(modelReqs.map(r => r.data?.toolCount))];
    const harnessCtxCount = runRows.filter(r => r.type === "harness_context").length;
    const goalCheckCount = runRows.filter(r => r.type === "goal_check").length;
    const factChecks = runRows.filter(r => r.type === "fact_check");
    const currentUrl = await rp.evaluate(work, `location.href`) as string;

    assert.equal(guardEvents.length, 1, "narration guard fires once");
    assert.equal(toolShas.length, 1, "tools manifest stays byte-identical across narration guard");
    assert.equal(toolCounts.length, 1, "tool count never drops during narration guard");
    assert.equal(harnessCtxCount, 1, "no duplicate runtime context injected on guard turn");
    assert.equal(goalCheckCount, 1, "only one final goal_check after click succeeds");
    assert.ok(factChecks.length <= 1, "fact_check runs at most once after settle");
    assert.ok(currentUrl.includes("/watch?v=asmr"), `expected video page, got ${currentUrl}`);
    await rp.screenshot(panel, join(out, "narration-guard-done.png"));
    evidence.push({ scenario: "narrationGuard", guardEvents: guardEvents.length, toolCounts, harnessCtxCount, goalCheckCount, factCheckCount: factChecks.length, currentUrl });
  } finally {
    await rp.close();
    await rp.remove();
    await model.close();
    site.closeAllConnections();
    site.close();
  }
}

try {
  await runNeedsWriteFastStop();
  await runNarrationGuard();
} catch (error) {
  failure = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
}

await writeFile(join(out, "result.json"), JSON.stringify({ status: failure ? "FAIL" : "PASS", failure, evidence }, null, 2));
console.log(JSON.stringify({ status: failure ? "FAIL" : "PASS", failure, evidence, out }));
if (failure) process.exitCode = 1;
