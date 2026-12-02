import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {loadavg} from "node:os";
import { launchRealPath, until, sleep } from "../../acceptance/real-path/harness.mts";
import { loadModelPlan, modelStorageItems } from "../../acceptance/real-path/inproc-config.mts";
import { observeTurn, type TurnSnapshot } from "../../maintenance/replay-panel.mts";
import { settlementOf, turnRuns } from "../../maintenance/replay-row.mts";
import { installAudit, installBudget, networkUsage } from "../instrumentation.mts";
import { supplementary, supplements } from "./supplements.mjs";
import { scenario, training, holdout, rounds, model } from "./tasks.mjs";

const [task, rawSeed, distPath, output] = process.argv.slice(2);
const seed = Number(rawSeed);
if (!training.concat(holdout, supplements).includes(task) || !rounds.includes(seed) || !distPath || !output) throw new Error("Expected task, seed, frozen extension directory, fresh output directory");
const dist = resolve(distPath), out = resolve(output);
await mkdir(out);
const plan = await loadModelPlan(model);
if (plan.credential.type !== "oauth") throw new Error("ChatGPT subscription required");
plan.credential.refresh = "";
const fixture = await (supplements.includes(task) ? supplementary : scenario)(task, seed);
type Event = { type: string; runId?: string; time: string; data: Record<string, any> };
const readTrace = `new Promise((resolve,reject)=>{const r=indexedDB.open('sideagent-diagnostics');r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result;if(!db.objectStoreNames.contains('trace-lines')){db.close();resolve([]);return}const tx=db.transaction('trace-lines');const q=tx.objectStore('trace-lines').getAll();q.onsuccess=()=>resolve(q.result.map(x=>JSON.parse(x.line)));tx.oncomplete=()=>db.close()}})`;
const row: Record<string, any> = { task, seed, model, headed:true, success:false, correctMs:null, verifiedMs:null,
  build:createHash("sha256").update(await readFile(join(dist,"inproc.js"))).digest("hex") };
let rp: Awaited<ReturnType<typeof launchRealPath>> | undefined, panel = "", work = "";
let readNetwork: Awaited<ReturnType<typeof networkUsage>> | undefined;
let attempted = false;
try {
  rp = await launchRealPath({ dist, headed:true, chromeArgs:["--disable-backgrounding-occluded-windows","--disable-renderer-backgrounding","--disable-background-timer-throttling"] });
  const browser = rp;
  const first = (await browser.targets()).find(t => t.url === "about:blank")!;
  work = await browser.attach(first.targetId);
  for (const extra of fixture.urls.slice(1)) {
    const target = await browser.cdp.send("Target.createTarget", { url:extra, background:true });
    const page = await browser.attach(target.targetId);
    await until(async () => await browser.evaluate(page, "document.readyState==='complete' && !!document.querySelector('main')"), 15_000, "additional page");
  }
  const studyWidth=process.env.BYS_RESEARCH_VIEWPORT_WIDTH;
  if (studyWidth) {
    if (!["620","1280"].includes(studyWidth)) throw new Error("Unregistered viewport");
    await browser.cdp.send("Emulation.setDeviceMetricsOverride",{width:Number(studyWidth),height:760,deviceScaleFactor:1,mobile:false},work);
  }
  await browser.cdp.send("Page.navigate", { url:fixture.urls[0] }, work);
  await until(async () => await browser.evaluate(work, `location.href===${JSON.stringify(fixture.urls[0])} && document.body?.innerText.includes(${JSON.stringify(fixture.ready)})`), 20_000, "source document");
  panel = await browser.attach(await browser.openSidePanel());
  const items = modelStorageItems(plan);
  await browser.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({...items,inproc_fast_model_config:items.inproc_model_config})}).then(()=>true)`);
  await browser.evaluate(panel, `localStorage.setItem("sideagent.thinkingLevels",${JSON.stringify(JSON.stringify({[model]:"low"}))}); true`);
  await browser.cdp.send("Page.reload",{},panel);
  const ready = "document.querySelector('#conversation-new')?.disabled===false && document.querySelector('#send-btn')?.disabled===false && !document.querySelector('#status-pill')?.classList.contains('running')";
  await until(async () => await browser.evaluate(panel, ready).catch(()=>false), 60_000, "sidebar and connection");
  readNetwork = await networkUsage(browser);
  const audit = fixture.gym ? await installAudit(browser,work) : undefined;
  const budget = fixture.origin ? await installBudget(browser,Date.now()+165_000,2000,fixture.origin) : undefined;
  await browser.cdp.send("Page.bringToFront",{},work);
  const source = String(await browser.evaluate(work, "document.body.innerText"));
  row.sourceHash = createHash("sha256").update(source).digest("hex");
  row.request = fixture.prompt;
  if (studyWidth) {
    row.viewport = await browser.evaluate(work,"innerWidth");
    if (row.viewport !== Number(studyWidth)) throw new Error("Unexpected content viewport");
    const header = task === "public-location" ? "Location" : "Retry-After";
    row.linkBoxes = await browser.evaluate(work,`[...document.querySelectorAll('main p a')].filter(a=>a.textContent.trim()===${JSON.stringify(header)}).map(a=>({pieces:a.getClientRects().length,width:a.getBoundingClientRect().width}))`);
  }
  await browser.cdp.send("Emulation.setFocusEmulationEnabled",{enabled:true},panel);
  await browser.evaluate(panel,"window.__benchFrames=0;requestAnimationFrame(()=>{window.__benchFrames++;requestAnimationFrame(()=>window.__benchFrames++)});true");
  await until(async()=>await browser.evaluate(panel,"document.visibilityState==='visible' && window.__benchFrames===2"),8000,"visible panel painting");
  await browser.evaluate(panel,"window.__benchWasHidden=false;document.addEventListener('visibilitychange',()=>{if(document.hidden)window.__benchWasHidden=true});true");
  await browser.focusForTyping(panel,"#input");
  await browser.typeText(panel,fixture.prompt);
  const typed = await browser.evaluate(panel, "document.querySelector('#input').value");
  if (typed !== fixture.prompt) throw new Error("Prompt did not reach the input intact");
  await browser.evaluate(panel, observeTurn(fixture.prompt,[]));
  row.loadBefore = loadavg();
  await browser.pressEnter(panel);
  attempted = true;
  let records: Event[] = [];
  let observed: TurnSnapshot;
  await until(async () => {
    observed = await browser.evaluate(panel,"window.__bysReplayTurn.read()") as TurnSnapshot;
    if (!observed.sent) return false;
    if (observed.error || observed.paused) { row.error = observed.error ?? "paused"; return true; }
    if (!observed.idle) return false;
    records = await browser.evaluate(panel,readTrace);
    const status = settlementOf(records,turnRuns(records,fixture.prompt));
    if (status.state === "pending" || observed.checking) return false;
    if (status.state !== "done" || status.counts.failed) row.error = status.reason ?? "verification failed";
    if (status.corrections.length && !await browser.evaluate(panel,`window.__bysReplayTurn.correctionsVisible(${JSON.stringify(status.corrections)})`)) return false;
    return !!row.error || observed.answerReadyMs !== null;
  },150_000,"verified user-facing outcome",250);
  const turn = await browser.evaluate(panel,"window.__bysReplayTurn.read()") as TurnSnapshot;
  const targets = (await browser.targets()).filter(t => t.type==="page");
  const result = await fixture.score({rp:browser, panel, work, targets, urls:targets.map(t=>t.url), answer:turn.answer, audit:await audit?.(), commands:(await budget?.read())?.log ?? []});
  row.surfaceVisible = await browser.evaluate(panel,"!document.hidden && !window.__benchWasHidden");
  if (!row.surfaceVisible) row.error ??= "panel became hidden";
  row.answer = turn.answer;
  row.evidence = result.evidence;
  row.success = !!(result.correct && !row.error && !turn.cardFailed && turn.answer.trim());
  row.visibleAnswerMs = turn.answerReadyMs;
  row.verifiedMs = (await browser.evaluate(panel,"window.__bysReplayTurn.read()") as TurnSnapshot).elapsedMs;
  row.correctMs = row.success ? row.verifiedMs : null;
  await browser.screenshot(panel,join(out,"panel.png"));
  await browser.screenshot(work,join(out,"page.png"));
} catch(error) { row.error = String(error).slice(0,280); }
finally {
  if (rp && attempted && panel) {
    await sleep(3500);
    const records: Event[] = await rp.evaluate(panel,readTrace).catch(()=>[]);
    const runs = turnRuns(records,fixture.prompt);
    const mine = records.filter(e=>e.runId && runs.has(e.runId));
    const assistant = mine.filter(e=>e.type==="message_end" && e.data.message?.role==="assistant");
    row.mainCalls = mine.filter(e=>e.type==="model_request").length;
    row.sideCalls = mine.filter(e=>e.type==="side_call").reduce((n,e)=>n+(e.data.attempts??0),0);
    row.truncated = records.some(e=>e.type==="trace_limit");
    row.tools = mine.filter(e=>e.type==="tool_execution_start").map(e=>e.data.toolName);
    row.usage = assistant.map(e=>e.data.message?.usage);
    row.network = await readNetwork?.().catch(()=>[]);
    const models = row.network?.map((r:any)=>r.parameters?.model) ?? [];
    if (!models.length || models.some((m:unknown)=>m!==plan.modelId) || !row.mainCalls || row.truncated) {
      row.error ??= "incomplete trace or unexpected model"; row.success=false; row.correctMs=null;
    }
    row.observedHttpCalls = models.length;
    row.httpUsageComplete = !!models.length && row.network.every((r:any)=>Number.isFinite(r.usage?.total_tokens));
    row.httpTokens = row.httpUsageComplete ? row.network.reduce((n:number,r:any)=>n+r.usage.total_tokens,0) : null;
    row.timeline = mine.filter(e=>["model_request","tool_execution_start","tool_execution_end","agent_end","side_call","goal_check","fact_check","goal_check_span","model_hedge"].includes(e.type)).map(e=>({at:e.time,event:e.type,name:e.data.toolName??e.data.purpose,status:e.data.status,phase:e.data.phase,ms:e.data.ms,effort:e.data.effort}));
    await writeFile(join(out,"trace.jsonl"),records.map(e=>JSON.stringify(e)).join("\n")+"\n",{mode:0o600});
  }
  await rp?.close(); await rp?.remove(); await fixture.close();
  row.loadAfter = loadavg();
  await writeFile(join(out,"result.json"),JSON.stringify(row,null,2));
  console.log(JSON.stringify({task,seed,success:row.success,ms:row.correctMs,calls:row.mainCalls,tokens:row.httpTokens,error:row.error}));
}
