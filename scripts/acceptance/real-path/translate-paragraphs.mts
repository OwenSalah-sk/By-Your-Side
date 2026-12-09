import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, until, type Json } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();
const out = join(REPO, "out/acceptance/real-path", new Date().toISOString().replace(/[:.]/g, "-") + "-translate-paragraphs");
await mkdir(out, { recursive: true });
const page = '<article><h1>Weather notes</h1><p id="first">The north station <em>opened in April</em>.</p><p id="second">The harbor received <a href="/data">the second instrument</a> on Friday.</p><p id="third">The river rose after midnight.</p><p>Shared note.</p><p>Shared note.</p></article>';
const originals = [
  "This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.",
  "هذا النطاق مُخصص للاستخدام في أمثلة التوثيق دون الحاجة إلى إذن. هذه ليست خدمة، يُرجى تجنب الاعتماد عليها لأغراض الاختبار والمراقبة.",
  "该域名仅用于文档示例，无需获得许可。这并非一项服务，请勿将其用于测试和监控目的。",
  "L’usage de ce domaine est réservé à des exemples de documentation, sans autorisation préalable.  Il ne s’agit pas d’un service ; son utilisation à des fins de test ou de surveillance est à éviter.",
  "Данный домен предназначен для использования в примерах документации без необходимости получения предварительного разрешения. Это не сервис; не рекомендуется его использование для тестирования и мониторинга.",
  "Este dominio está destinado al uso en ejemplos de documentación sin necesidad de permiso. Esto no es un servicio; evitar utilizarlo para realizar pruebas o monitoreos.",
  "OpenAI",
  "https://example.com/"
];
const firstAnswers = ["这个域名用于在文档示例中使用，无需许可。这不是服务；请避免用于测试和监控目的。", "这个范围用于示例文献记录，无需许可。这不是服务，建议不要用于测试和监控。"];
const multilingual = '<article>' + originals.map(text => '<p>' + text + '</p>').join('') + '</article>';
const letterless = '<article><p id="first">Hello world.</p><p id="dash">None.</p></article>';
let continuing = false;
let russianCalls = 0;
let dashCalls = 0;
let remaining: number | undefined;
const continuedSources: string[] = [];
function textFor(source: string): string {
  if (source.trim() === "None.") { dashCalls++; return "—"; }
  const index = originals.indexOf(source);
  if (index < 0) return `中文译文：${source}`;
  if (continuing) continuedSources.push(source);
  if (index === 4 && ++russianCalls > 1 || continuing && (index === 3 || index === 5)) return originals[2]!;
  return firstAnswers[index] ?? source;
}
const server = createServer((req, res) => res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(req.url === "/multilingual" ? multilingual : req.url === "/letterless" ? letterless : page));
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${siteAddress(server).port}/article`;
const scope = (quotes: string[], source = url) => ({ url: source, quotes });
const paragraphs = ["north station opened in April", "the second instrument on Friday"];
const attempt = (match: string, args: { scope?: ReturnType<typeof scope>; mode?: "bilingual" | "translated" }) => ({
  match, pageTranslationTargetsMatch: true, pageTranslationDestination: args.scope ? "scoped" as const : "whole" as const,
  steps: [{ tool: { name: "page_translation", args: { action: "translate", ...args } } }, { text: match + "已处理。" }],
});
let holdTranslation: Promise<void> | undefined;
let releaseTranslation: (() => void) | undefined;
const hold = () => {
  holdTranslation = new Promise<void>(resolve => { releaseTranslation = resolve; });
};
const release = () => { releaseTranslation?.(); holdTranslation = undefined; };
const model = await startScriptedModel([
  attempt("只在页面翻译前两段", { scope: scope(paragraphs) }),
  attempt("核对不唯一的段落", { scope: scope(["river rose after midnight", "Shared note."]) }),
  attempt("核对缺少的段落", { scope: scope(["river rose after midnight", "Absent paragraph."]) }),
  attempt("核对另一篇文章", { scope: scope(["river rose after midnight"], url + "-old") }),
  attempt("继续翻译整篇", {}),
  attempt("把多语网页整页翻译成中文", {}),
  attempt("继续翻译多语网页剩余段落", {}),
  attempt("核对将要更正的原文", { scope: scope(["The morning observation was provisional."]) }),
  attempt("处理中途停止的段落", { scope: scope(["The evening reading has just arrived."]) }),
  attempt("只保留译文翻译无字母译文段落", { mode: "translated" }),
  { match: "还原网页原文", steps: [{ tool: { name: "page_translation", args: { action: "restore" } } }, { text: "还原网页原文已处理。" }] },
], { delayMs: 100, textFor }, async payload => {
  const lastTool = payload.messages?.filter(m => m.role === "tool").at(-1);
  if (typeof lastTool?.content === "string" && lastTool.content.startsWith("{")) {
    const result = JSON.parse(lastTool.content);
    if (typeof result.remaining === "number") remaining = result.remaining;
  }
  if (payload.messages?.some(m => m.role === "system" && typeof m.content === "string" && m.content.startsWith("Translate the supplied webpage text"))) await holdTranslation;
});
const rp = await launchRealPath();
const checks: Array<{ name: string; pass: boolean; actual: Json }> = [];
const check = (name: string, pass: boolean, actual: Json) => {
  checks.push({ name, pass, actual }); console.log(pass ? "PASS" : "FAIL", name, JSON.stringify(actual));
};
try {
  const work = await rp.attach((await rp.targets()).find(t => t.url === "about:blank")!.targetId);
  await rp.cdp.send("Page.navigate", { url }, work);
  await until(async () => await rp.evaluate(work, 'document.querySelectorAll("p").length === 5'), 15000, "练习页就绪");
  const panel = await rp.attach(await rp.openSidePanel());
  await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl }, "inproc_cred:custom": { type: "api_key", key: "local-fixture" } })}).then(() => true)`);
  const ready = 'document.querySelector("#conversation-new")?.disabled === false && document.querySelector("#send-btn")?.disabled === false';
  await until(async () => await rp.evaluate(panel, ready), 60000, "侧栏就绪");
  await rp.cdp.send("Page.bringToFront", {}, work);
  const send = async (text: string) => {
    await rp.click(panel, "#input"); await rp.typeText(panel, text); await rp.pressEnter(panel);
  };
  const delivered = (text: string) => until(async () => await rp.evaluate(panel, `${ready} && [...document.querySelectorAll("#messages .msg.assistant")].some(n => n.innerText.includes(${JSON.stringify(text + "已处理。")}))`), 60000, text);
  const say = async (text: string) => { await send(text); await delivered(text); };
  const state = () => rp.evaluate(work, `[...document.querySelectorAll('article [data-bys-translation="true"]')].map(el => el.parentElement.id || el.parentElement.tagName)`) as Promise<string[]>;
  const firstTwo = (ids: string[]) => ids.join(",") === "first,second";
  await rp.evaluate(work, `window.outsideWrites = []; new MutationObserver(records => {
    for (const r of records) if (r.type === "childList" && Array.from(r.addedNodes).some(n => n.nodeType === 1 && n.hasAttribute("data-bys-translation")) && !r.target.closest("#first,#second")) window.outsideWrites.push(r.target.nodeName);
  }).observe(document.querySelector("article"), { childList: true, subtree: true }); true`);
  await say("只在页面翻译前两段");
  const first = await state();
  const outside = await rp.evaluate(work, "window.outsideWrites");
  check("只写入两段，段落以外未出现译文或翻译占位", firstTwo(first) && Array.isArray(outside) && outside.length === 0, { first, outside });
  check("两段都有译文，内联链接仍可核对", await rp.evaluate(work, `[...document.querySelectorAll('#first [data-bys-translation=true],#second [data-bys-translation=true]')].filter(n=>n.textContent.includes("中文译文")).length === 2 && !!document.querySelector('#second [data-bys-translation=true] a[href$="/data"]')`) === true, first);
  for (const text of ["核对不唯一的段落", "核对缺少的段落", "核对另一篇文章"]) {
    await say(text);
    const after = await state();
    const outside = await rp.evaluate(work, "window.outsideWrites");
    check(text + "时不扩大翻译范围", firstTwo(after) && Array.isArray(outside) && outside.length === 0, { after, outside });
  }
  await say("继续翻译整篇");
  const all = await state();
  check("整页操作可以接着翻译剩余四段", all.length === 6 && all.includes("third"), all);
  await say("还原网页原文");
  const restored = await rp.evaluate(work, "document.querySelector('article').outerHTML");
  check("还原了全部原文、链接和段落结构", restored === page, restored);

  await rp.evaluate(work, 'document.querySelector("#first").textContent = "The morning observation was provisional."');
  hold();
  await send("核对将要更正的原文");
  await until(async () => await rp.evaluate(work, `!!document.querySelector('#first [data-bys-translation="pending"]')`), 15000, "正在处理第一段");
  await rp.evaluate(work, 'document.querySelector("#first").textContent = "A corrected morning observation."');
  release();
  await delivered("核对将要更正的原文");
  const changed = await rp.evaluate(work, `document.querySelector('#first').textContent === "A corrected morning observation." && !document.querySelector('[data-bys-translation]')`);
  check("页面改写原文后拒绝迟到的译文", changed === true, changed);

  await rp.evaluate(work, 'document.querySelector("#second").textContent = "The evening reading has just arrived."');
  hold();
  await send("处理中途停止的段落");
  await until(async () => await rp.evaluate(work, `!!document.querySelector('#second [data-bys-translation="pending"]')`), 15000, "正在处理第二段");
  await rp.click(panel, "#send-btn");
  release();
  await until(async () => await rp.evaluate(panel, `${ready} && !document.querySelector("#send-btn").classList.contains("stopping")`), 15000, "已停止");
  await until(async () => await rp.evaluate(work, `!document.querySelector('[data-bys-translation="pending"]')`), 10000, "已清除占位");
  const stopped = await rp.evaluate(work, `document.querySelector('#second').textContent === "The evening reading has just arrived." && !document.querySelector('[data-bys-translation]')`);
  check("用户停止后保留原文并清理占位", stopped === true, stopped);

  await rp.cdp.send("Page.navigate", { url: new URL("/multilingual", url).href }, work);
  await until(async () => await rp.evaluate(work, "document.querySelectorAll('article p').length === 8"), 15000, "多语网页就绪");
  const translations = () => rp.evaluate(work, `[...document.querySelectorAll('article p')].map(p => p.querySelector('[data-bys-translation=true]')?.textContent ?? null)`) as Promise<Array<string | null>>;
  await say("把多语网页整页翻译成中文");
  const partial = await translations();
  const expected = [firstAnswers[0], firstAnswers[1], originals[2], null, originals[2], null, originals[6], originals[7]];
  check("法语和西语保留原文，俄语重试成功，剩余两段", remaining === 2 && JSON.stringify(partial) === JSON.stringify(expected), { remaining: remaining ?? null, partial });
  continuing = true;
  await say("继续翻译多语网页剩余段落");
  const completed = await translations();
  check("继续后只补齐原先漏译的两段，剩余零段", Number(remaining) === 0 && JSON.stringify(completed) === JSON.stringify(expected.map(t => t ?? originals[2])) && new Set(continuedSources).size === 2 && continuedSources.every(t => t === originals[3] || t === originals[5]), { remaining: remaining ?? null, completed, continuedSources });
  await send("还原网页原文");
  await until(async () => await rp.evaluate(work, "document.querySelector('article').outerHTML") === multilingual, 15000, "还原多语原文");

  await rp.cdp.send("Page.navigate", { url: new URL("/letterless", url).href }, work);
  await until(async () => await rp.evaluate(work, "document.querySelectorAll('article p').length === 2"), 15000, "纯译文练习页就绪");
  await send("只保留译文翻译无字母译文段落");
  const settled = await until(async () => await rp.evaluate(panel, `${ready} && [...document.querySelectorAll("#messages .msg.assistant")].some(n => n.innerText.includes("只保留译文翻译无字母译文段落已处理。"))`), 10000, "纯译文模式无字母译文不进入死循环").then(() => true, () => false);
  const dashText = await rp.evaluate(work, "document.querySelector('#dash')?.textContent ?? null");
  check("纯译文模式译出无字母符号时正常结束并保留译文", settled && dashText === "—" && dashCalls === 1, { settled, dashText, dashCalls });
  if (settled) {
    await send("还原网页原文");
    await until(async () => await rp.evaluate(work, "document.querySelector('article').outerHTML") === letterless, 15000, "还原无字母译文原文");
  }
} catch (error) { check("流程完成", false, String(error)); } finally {
  release();
  await writeFile(join(out, "result.json"), JSON.stringify({ checks, passed: checks.length > 0 && checks.every(c => c.pass) }, null, 2));
  await rp.close(); await rp.remove(); await model.close(); await new Promise<void>(resolve => server.close(() => resolve()));
}
if (checks.some(c => !c.pass)) process.exitCode = 1;
console.log(out);
