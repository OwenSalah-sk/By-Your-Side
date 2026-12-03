import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, until, type Json } from "./harness.mts";
import { startScriptedModel, type Rule } from "./scripted-model.mts";

requireHeadless();

const out = process.env.OUT_DIR ?? join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-blank-start-page`);
await mkdir(out, { recursive: true });

const BLANK = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Just a moment...</title><body><div id="challenge"></div></body></html>`;
const site = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(BLANK); });
await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
const baseUrl = `http://127.0.0.1:${siteAddress(site).port}`;

const REQUEST = "Use the advanced search on this site to list the five top rated films and their years.";
const REPLY = "The page is still blank, so I could not search yet.";
type Message = { role: string; content?: string | Array<{ text?: string }> | null };
const textOf = (m: Message) => Array.isArray(m.content) ? m.content.map(p => p.text ?? "").join("") : m.content ?? "";
let scopeCalls = 0, mainCalls = 0;

const rules: Rule[] = [
  { match: '"requests"', steps: [{ text: '{"scope":"whole"}' }] },
  { match: '"goalPage"', steps: [{ text: JSON.stringify({ items: [{ text: "explain the blank page", done: true }], goalOnPage: true, pointedFound: true, status: "done", remaining: "", correction: "" }) }] },
  { match: "advanced search on this site", steps: [{ text: REPLY }] },
];
const model = await startScriptedModel(rules, undefined, payload => {
  const messages = (payload.messages ?? []) as Message[];
  const sys = messages.filter(m => m.role === "system").map(textOf).join("\n");
  if (sys.includes("Classify how much of the current page")) scopeCalls += 1;
  else if (sys.includes("You are By Your Side")) mainCalls += 1;
});

const rp = await launchRealPath();
const checks: Array<{ name: string; pass: boolean; actual: Json }> = [];
const check = (name: string, pass: boolean, actual: Json) => { checks.push({ name, pass, actual }); console.log(`${pass ? "PASS" : "FAIL"} ${name}`, JSON.stringify(actual)); };

try {
  const work = await rp.attach((await rp.targets()).find(t => t.url === "about:blank")!.targetId);
  await rp.cdp.send("Page.navigate", { url: `${baseUrl}/` }, work);
  await until(async () => await rp.evaluate(work, `document.readyState === "complete" && document.title === "Just a moment..."`) || undefined, 15_000, "空白页加载");
  const panel = await rp.attach(await rp.openSidePanel());
  const items = { inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } };
  await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify(items)}).then(() => true)`);
  const ready = 'document.querySelector("#conversation-new")?.disabled===false && document.querySelector("#send-btn")?.disabled===false';
  await until(async () => await rp.evaluate(panel, ready), 60_000, "侧栏就绪");
  await rp.cdp.send("Page.bringToFront", {}, work);
  await rp.click(panel, "#input"); await rp.typeText(panel, REQUEST); await rp.pressEnter(panel);
  const settled = `(() => { const t = document.querySelector("#messages")?.textContent ?? ""; return t.includes(${JSON.stringify(REPLY)}) || t.includes("没有读到同一页面的完整正文") || t.includes("没做成"); })()`;
  await until(async () => await rp.evaluate(panel, settled) || undefined, 45_000, "任务有结果").catch(() => {});
  const shown = String(await rp.evaluate(panel, `document.querySelector("#messages")?.textContent ?? ""`));
  check("整页判断确实发生", scopeCalls >= 1, { scopeCalls });
  check("空白起始页不以「读不到完整正文」结束", !shown.includes("没有读到同一页面的完整正文"), { excerpt: shown.slice(-200) });
  check("主模型收到任务并显示回答", mainCalls >= 1 && shown.includes(REPLY), { mainCalls, replyShown: shown.includes(REPLY) });
  await rp.screenshot(panel, join(out, "panel.png"));
} catch (error) {
  check("流程完成", false, String(error));
} finally {
  await writeFile(join(out, "result.json"), JSON.stringify({ status: checks.every(c => c.pass) ? "PASS" : "FAIL", checks }, null, 2));
  await rp.close(); await rp.remove(); await model.close();
  await new Promise<void>(end => site.close(() => end()));
}

console.log(`证据：${out}`);
if (checks.some(c => !c.pass)) process.exitCode = 1;
