import { createServer } from "node:http";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchRealPath, requireHeadless, REPO, siteAddress, sleep, until, type Json } from "./harness.mts";
import { configureViaSettings, DEFAULT_TEST_MODEL, loadModelPlan, modelStorageItems } from "./inproc-config.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();
const livePlan = process.argv.includes("--live") ? await loadModelPlan(DEFAULT_TEST_MODEL) : null;

const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-reading-card-gloss`);
const shots = join(out, "screenshots");

await mkdir(out, { recursive: true });
await mkdir(shots, { recursive: true });

const MARKER = "The lighthouse keeper logged every storm in violet ink so that later sailors could trust the record.";
const FOLLOW_UP = "紫色墨水能保存多久";
const EXPLAIN_ANSWER = "## 要点\n\n---\n\n紫色染料能保存几十年。\n\n黑墨在盐雾里几年就褪了。";
const FOLLOW_ANSWER = "几十年后仍清楚可读。" + "保存时要避开日晒和盐雾。".repeat(18) + "完整结尾。";

const article = (extra: string) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>灯塔日志</title>
<style>
  html,body{margin:0;background:#fff}
  article{max-width:36rem;margin:56px 0 80px 72px;font:17px/1.75 Georgia,serif;color:#222}
  h1{font:600 28px/1.3 -apple-system,sans-serif;margin:0 0 18px}
  p{margin:0 0 16px}
  ${extra}
</style></head><body>
<aside id="rail"><h2>相关阅读</h2><a href="#storm">港口年鉴里的风暴次数</a><a href="#ink">盐雾如何吃掉黑墨</a><p>右侧这一栏是网站自己的目录，不是空白。</p></aside>
<article>
  <h1>灯塔日志</h1>
  <p>沿海的镇子在国家气象局出现之前，就各自记着天气。</p>
  <p id="para"><span id="para-text">${MARKER}</span> 紫色是因为普通黑墨在盐雾里几个冬天就褪了，而这种紫染料几十年后仍清楚可读。</p>
  <p>River shoreline: <span id="river-bank">bank</span> means the edge of a river.</p>
  ${"<p>河流沿岸的记录与航道。</p>".repeat(20)}
  <p>Financial deposits: <span id="finance-bank">bank</span> means a financial institution.</p>
  <p>每年春天，港务长会把各家的记录摊开，决定哪条航道还安全。</p>
  ${"<p>港务长把各家的天气簿摊在桌上对照，决定哪条航道还安全。</p>".repeat(28)}
</article>
</body></html>`;

const BLANK = article("aside{display:none}");
const SIDE = article(`
  aside{position:fixed;top:0;right:0;bottom:0;width:300px;box-sizing:border-box;padding:28px 22px;background:#f6f3ec;border-left:1px solid #e3ddd2;font:14px/1.6 -apple-system,sans-serif;color:#3a3834}
  aside h2{font-size:13px;margin:0 0 12px;color:#6d675c}
  aside a{display:block;color:#2c4a7c;text-decoration:none;margin:0 0 10px}
  article{margin-right:340px;margin-left:48px}
`);

const STEAL = BLANK.replace("</body>", `<textarea id="site-box" style="position:fixed;left:16px;right:16px;bottom:16px;height:40px"></textarea>
<script>document.addEventListener("keydown", (e) => { const a = document.activeElement; if (a && (a.matches("input,textarea") || a.isContentEditable)) return; document.querySelector("#site-box").focus(); });</script></body>`);

const TABLE = BLANK.replace("<h1>灯塔日志</h1>", `<h1>灯塔日志</h1>
  <table id="stats" style="border-collapse:collapse;margin:0 0 20px;font:15px/1.6 -apple-system,sans-serif"><thead><tr><th>年份</th><th>风暴次数</th><th>沉船</th></tr></thead><tbody>
  <tr><td>1901</td><td>12</td><td>3</td></tr><tr><td>1902</td><td>18</td><td>5</td></tr><tr><td>1903</td><td>9</td><td>1</td></tr><tr><td>1904</td><td>24</td><td>8</td></tr></tbody></table>
  <p>灯塔的开放日定在 <span id="open-day">1905 年 6 月 3 日 14:00</span>，镇上的人都可以上塔。</p>
  <p>灯塔在 <span id="place">北岬镇海堤路 7 号</span>。<span id="claim">镇志上说它是全国最老的灯塔。</span></p>`).replace("</style>", "th,td{padding:4px 28px 4px 0;text-align:left}</style>");

const site = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(path === "/side" ? SIDE : path === "/steal" ? STEAL : path === "/table" ? TABLE : BLANK);
});

await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const port = siteAddress(site).port;

type Seen = { model: string; depth: string | null; user: string; reasoning: unknown };

const seen: Seen[] = [];
const KIND_CALL = '{"selection":"';

const model = await startScriptedModel([
  { match: "这里是什么意思", steps: [{ text: "已收到这处提问。" }] },
  { match: FOLLOW_UP, steps: [{ text: FOLLOW_ANSWER }] },
  { match: "解释这段选中的文字", steps: [{ text: EXPLAIN_ANSWER }] },
  { match: "怎么走", steps: [{ text: "从镇中心沿海堤路步行十分钟。" }] },
  { match: "对应的是什么活动", steps: [{ text: "灯塔开放日" }] },
  { match: "这张表里的数字", steps: [{ text: "1904 年风暴最多，沉船也最多。" }] },
  { match: "翻译成中文", steps: [{ text: "灯塔看守人用紫色墨水记下每一场风暴。" }] },
  { match: KIND_CALL + "北岬镇海堤路 7 号", steps: [{ text: '{"kind":"address"}' }] },
  { match: KIND_CALL + "镇志上说它是全国最老的灯塔。", steps: [{ text: '{"kind":"claim"}' }] },
  { match: KIND_CALL, steps: [{ text: '{"kind":"none"}' }] },
], undefined, (payload) => {
  const body = payload as { model?: string; reasoning_effort?: unknown; messages?: Array<{ role?: string; content?: unknown }> };
  const user = (body.messages ?? []).filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : "").join("\n");

  if (user.startsWith(KIND_CALL) || (!user.includes(MARKER) && !user.includes("解释这段选中的文字") && !user.includes("这里是什么意思"))) return;
  const depth = user.match(/"depth":"(fast|deep)"/)?.[1] ?? null;
  seen.push({ model: body.model ?? "", depth, user, reasoning: body.reasoning_effort ?? null });
});

const rp = await launchRealPath();

type Check = { name: string; pass: boolean; detail: Json };

const checks: Check[] = [];

const check = (name: string, pass: boolean, detail: Json) => {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`);
};

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };

type Scene = {
  block: Box;
  rail: Box | null;
  card: Box;
  place: string;
  innerWidth: number;
};

type DomNode = { backendNodeId: number; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[] };

const overlaps = (a: Box, b: Box) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

try {
  const workTargetId = (await rp.targets()).find((t) => t.url === "about:blank")!.targetId;
  const work = await rp.attach(workTargetId);
  await rp.cdp.send("Page.enable", {}, work);
  await rp.cdp.send("DOM.enable", {}, work);
  await rp.cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/blank` }, work);
  await until(async () => (await rp.evaluate(work, `location.href.includes("/blank") && document.readyState === "complete" && !!document.querySelector("[data-sideagent-ask]")`)) || undefined, 15_000, "练习页");
  const panel = await rp.attach(await rp.openSidePanel());
  await until(async () => (await rp.evaluate(panel, `document.querySelector("#conversation-new")?.disabled === false`)) || undefined, 60_000, "侧栏就绪");
  if (livePlan) {
    const items = modelStorageItems(livePlan);
    await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({ ...items, inproc_fast_model_config: items.inproc_model_config })}).then(() => true)`);
  } else {
    const mainPlan = { providerId: "custom", modelId: "main-reader", credential: { type: "api_key", key: "local-fixture" } };
    const mainSettings = await configureViaSettings(rp, panel, mainPlan, { baseUrl: model.baseUrl });
    await rp.cdp.send("Target.closeTarget", { targetId: mainSettings.settingsTargetId }).catch(() => {});
    const fastSettings = await configureViaSettings(rp, panel, { ...mainPlan, modelId: "fast-reader" }, { baseUrl: model.baseUrl, asFast: true });
    await rp.cdp.send("Target.closeTarget", { targetId: fastSettings.settingsTargetId }).catch(() => {});
  }
  await rp.cdp.send("Target.activateTarget", { targetId: workTargetId }).catch(() => {});
  await rp.cdp.send("Page.bringToFront", {}, work);
  await rp.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, work);
  await rp.cdp.send("Browser.grantPermissions", { origin: `http://127.0.0.1:${port}`, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }).catch(() => {});

  const findShadow = (node: DomNode): DomNode | null => {
    if ((node.attributes ?? []).includes("data-sideagent-ask") && node.shadowRoots?.length) return node.shadowRoots[0]!;

    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
      const hit = findShadow(child);

      if (hit) return hit;
    }

    return null;
  };

  const shadowId = async () => {
    const { root } = await rp.cdp.send("DOM.getDocument", { depth: -1, pierce: true }, work) as { root: DomNode };
    const shadow = findShadow(root);

    if (!shadow) throw new Error("找不到阅读卡");

    return String((await rp.cdp.send("DOM.resolveNode", { backendNodeId: shadow.backendNodeId }, work)).object.objectId);
  };

  const noteShadow = (node: DomNode, kind: string): DomNode | null => {
    const at = (node.attributes ?? []).indexOf("data-sideagent-note");

    if (at >= 0 && node.attributes![at + 1] === kind && node.shadowRoots?.length) return node.shadowRoots[0]!;

    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
      const hit = noteShadow(child, kind);

      if (hit) return hit;
    }

    return null;
  };

  type NoteState = { text: string; label: string; previous: string; shown: boolean; box: Box; ask: { x: number; y: number } };

  const noteOf = async (kind: string): Promise<NoteState | null> => {
    const { root } = await rp.cdp.send("DOM.getDocument", { depth: -1, pierce: true }, work) as { root: DomNode };
    const shadow = noteShadow(root, kind);

    if (!shadow) return null;
    const objectId = String((await rp.cdp.send("DOM.resolveNode", { backendNodeId: shadow.backendNodeId }, work)).object.objectId);
    const reply = await rp.cdp.send("Runtime.callFunctionOn", { objectId, returnByValue: true, functionDeclaration: `function(){const n=this.querySelector('.note'),b=n.getBoundingClientRect(),a=this.querySelector('[data-act="ask"]').getBoundingClientRect();return {text:this.querySelector('.text')?.textContent??'',label:this.querySelector('.label')?.textContent??'',previous:this.host.previousElementSibling?.id??'',shown:getComputedStyle(this.host).display!=='none',box:{left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width,height:b.height},ask:{x:a.x+a.width/2,y:a.y+a.height/2}}}` }, work);

    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);

    return reply.result.value as NoteState;
  };

  const inCard = async <T,>(fn: string): Promise<T> => {
    const reply = await rp.cdp.send("Runtime.callFunctionOn", { objectId: await shadowId(), functionDeclaration: fn, returnByValue: true }, work);

    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);

    return reply.result.value as T;
  };

  const pointOf = (selector: string) => inCard<{ x: number; y: number } | null>(`function(){const e=this.querySelector(${JSON.stringify(selector)});if(!e||e.closest("[hidden]"))return null;const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+Math.min(r.height/2,18)}:null}`);

  const click = async (point: { x: number; y: number }) => {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await rp.cdp.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...point }, work);
  };

  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...from }, work);
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount: 1, ...from }, work);

    for (let i = 1; i <= 8; i++) {
      await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1, x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 }, work);
    }

    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...to }, work);
  };

  const doubleClick = async (point: { x: number; y: number }) => {
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point }, work);

    for (const clickCount of [1, 2]) {
      await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount, ...point }, work);
      await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount, ...point }, work);
    }
  };

  const SCENE = `function(){
    const box = (r) => r && r.width ? {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height} : null;
    const surface = this.querySelector(".surface");
    return {
      card: box(surface?.getBoundingClientRect()),
      place: surface?.dataset.place ?? "",
    };
  }`;

  const scene = async (): Promise<Scene> => {
    const page = await rp.evaluate(work, `(() => { const b = document.querySelector("#para").getBoundingClientRect(); const a = document.querySelector("#rail"); const rail = a && getComputedStyle(a).display !== "none" ? a.getBoundingClientRect() : null; const box = (r) => r && r.width ? {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height} : null; return { block: box(b), rail: box(rail), innerWidth }; })()`) as Pick<Scene, "block" | "rail" | "innerWidth">;
    const card = await inCard<Omit<Scene, "block" | "rail" | "innerWidth">>(SCENE);

    return { ...page, ...card };
  };

  const shot = async (name: string) => {
    await rp.screenshot(work, join(out, `${name}.png`));
    await copyFile(join(out, `${name}.png`), join(shots, `${name}.png`));
  };

  const selectMarker = async (path: string, width: number) => {
    await rp.cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false }, work);
    await rp.cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${path}` }, work);
    await until(async () => (await rp.evaluate(work, `location.pathname === ${JSON.stringify(path)} && document.readyState === "complete" && !!document.querySelector("[data-sideagent-ask]")`)) || undefined, 15_000, path);
    await sleep(300);
    const span = await rp.evaluate(work, `(() => { const node = document.querySelector("#para-text"); node.scrollIntoView({block:"center"}); const r = node.getClientRects(); const a = r[0], b = r[r.length - 1]; return { x1: a.left + 2, y1: a.top + a.height / 2, x2: Math.max(a.left + 24, b.right - 2), y2: b.top + b.height / 2 }; })()`) as { x1: number; y1: number; x2: number; y2: number };
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: span.x1, y: span.y1, button: "left", clickCount: 1 }, work);

    for (let i = 1; i <= 8; i++) await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: span.x1 + ((span.x2 - span.x1) * i) / 8, y: span.y1 + ((span.y2 - span.y1) * i) / 8, button: "left", buttons: 1 }, work);
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: span.x2, y: span.y2, button: "left", clickCount: 1 }, work);
    const selected = String(await rp.evaluate(work, "getSelection().toString()"));

    if (!selected.includes("violet ink")) throw new Error(`划选没有覆盖标记句：${selected.slice(0, 80)}`);
    await until(() => pointOf('[data-act="explain"]'), 10_000, "工具条");
  };

  const openReading = async (path: string, width: number) => {
    await selectMarker(path, width);
    const explain = (await pointOf('[data-act="explain"]'))!;
    await sleep(200);
    await click(explain);
    await until(async () => (await inCard<string>(`function(){return [...this.querySelectorAll(".answer")].map(a=>a.textContent??"").join("\\n")}`)).includes("几十年") ? true : undefined, 30_000, "解释写完");
    await sleep(250);
  };

  await selectMarker("/blank", 1280);
  const defaultBar = await inCard<string[]>(`function(){return [...this.querySelectorAll('.bar button')].filter(b=>!b.closest('[hidden]')).map(b=>b.textContent.trim()||b.getAttribute('aria-label'))}`);
  check("工具条第一层是问、解释、翻译、更多、关闭，不出现朗读", JSON.stringify(defaultBar) === JSON.stringify(["问这段","解释","翻译","更多问法","关闭"]), defaultBar);
  const barLayout = await inCard<{ words: boolean; icons: boolean; primary: boolean }>(`function(){const bs=[...this.querySelectorAll('.bar button')].filter(b=>!b.closest('[hidden]'));const ask=this.querySelector('.bar [data-act="ask"]');const plain=this.querySelector('.bar [data-act="explain"]');const words=bs.filter(b=>!b.classList.contains('icon'));const icons=bs.filter(b=>b.classList.contains('icon'));return {words:words.length===3&&words.every(b=>!!b.textContent.trim()&&!b.querySelector('svg')&&b.offsetHeight===26),icons:icons.length===2&&icons.every(b=>!!b.querySelector('svg')&&!!b.getAttribute('aria-label')&&b.dataset.tip===b.getAttribute('aria-label')&&b.offsetWidth===26),primary:getComputedStyle(ask).backgroundColor!=='rgba(0, 0, 0, 0)'&&getComputedStyle(plain).backgroundColor==='rgba(0, 0, 0, 0)'}}`);
  check("工具条直接写名字不配图标，问这段有唯一主色，更多和关闭是带名称的图标", barLayout.words && barLayout.icons && barLayout.primary, barLayout);
  await inCard<boolean>(`function(){this.querySelector('.bar [data-act="more"]').focus();return true}`);
  await sleep(180);
  const explainTip = await inCard<{ text: string; bg: string }>(`function(){const t=this.querySelector('.bar-tip');return {text:t.hidden?'':t.textContent??'',bg:getComputedStyle(t).backgroundColor}}`);
  check("键盘聚焦图标动作时出现黑底动作名", explainTip.text === "更多问法" && explainTip.bg === "rgb(21, 26, 32)", explainTip);
  await shot("toolbar-tooltip");
  await inCard<boolean>(`function(){this.querySelector('.bar [data-act="more"]').blur();return true}`);
  const selectBank = async (id: string) => {
    const box = await rp.evaluate(work, `(() => {const e=document.querySelector(${JSON.stringify(id)}); e.scrollIntoView({block:"center"}); const r=e.getBoundingClientRect(); return {x:r.x, y:r.y+r.height/2, w:r.width};})()`) as {x:number;y:number;w:number};
    await drag({x:box.x+1,y:box.y}, {x:box.x+box.w-1,y:box.y});
    await sleep(350);
    const selected = await rp.evaluate(work, `getSelection().toString()`);
    if (selected !== 'bank') throw new Error(`未选中 bank：${selected}`);
  };
  await selectBank("#river-bank");
  await click(await until(() => pointOf('[data-act="explain"]'), 5_000, "河岸解释"));
  const stableAnswer = async (index: number) => {
    let previous = "", stable = Date.now();
    return until(async () => {
      const value = await inCard<string>(`function(){return this.querySelectorAll('.answer')[${index}]?.textContent??''}`);
      if (value !== previous) { previous = value; stable = Date.now(); }
      return value.length > 5 && Date.now() - stable > 3000 ? value : undefined;
    }, 120_000, "真模型回答", 500);
  };
  let firstLive = "";
  if (livePlan) firstLive = await stableAnswer(0);
  else await until(async () => (await inCard<string>(`function(){return this.querySelector('.answer')?.textContent??''}`)).includes("几十年") || undefined, 20_000, "河岸回答");
  const beforeSameWord = seen.length;
  await selectBank("#finance-bank");
  check("换段时选字本身不生成", seen.length === beforeSameWord, { asked: seen.length - beforeSameWord });

  await click(await until(() => pointOf("textarea"), 5_000, "同词追问"));
  await rp.typeText(work, "这里是什么意思");
  await rp.pressEnter(work);
  if (livePlan) {
    const second = await stableAnswer(1);
    check("真模型：同词分别解释河岸和金融机构", /(河岸|河边|岸边|河流的岸|河的岸)/.test(firstLive) && /(银行|金融机构)/.test(second.split(/[。！？]/)[0] ?? ''), {first:firstLive, second});
    await shot("live-same-word");
    throw new Error("live-done");
  }
  await until(() => seen.length > beforeSameWord || undefined, 20_000, "金融处请求");
  const sameWordRequest = seen.at(-1)!.user;
  const parsedRequest = JSON.parse(sameWordRequest) as { conversation: Array<{source?: string; surrounding?: string}> };
  const newSource = parsedRequest.conversation.at(-1);
  check("同词不同位置：第二问带金融处上下文", newSource?.source === 'bank' && !!newSource.surrounding?.includes('Financial deposits: 【此处选中】bank【选中结束】'), {lastTurn: newSource ?? null});
  await until(async () => (await inCard<string>(`function(){return this.querySelectorAll('.answer')[1]?.textContent??''}`)).includes("已收到") || undefined, 20_000, "第二处回答");
  const quotes = await inCard<string[]>(`function(){return [...this.querySelectorAll('.turn > .source')].map(e=>e.textContent??'')}`);
  check("两处同词的旧回答和新回答各保留出处", quotes.length === 2 && quotes.every(q=>q.includes('bank')), quotes);
  await shot("same-word");
  const clickable = async (selector: string) => {
    const point = await pointOf(selector);
    if (!point) return undefined;
    const hit = await inCard<boolean>(`function(){const e=this.querySelector(${JSON.stringify(selector)});const hit=this.elementFromPoint(${point.x},${point.y});return !!e && (hit===e || e.contains(hit))}`);
    return hit ? point : undefined;
  };
  await inCard<boolean>(`function(){this.querySelector('.turn:first-child > .source')?.scrollIntoView({block:'nearest'});return true}`);
  await sleep(200);
  await click(await until(() => clickable('.turn:first-child > .source'), 5_000, "旧出处可点击"));
  const riverInView = await until(async () => (await rp.evaluate(work, `(() => {const r=document.querySelector('#river-bank').getBoundingClientRect();return r.top >= 0 && r.bottom <= innerHeight})()`)) || undefined, 5_000, "回到河岸").catch(() => false);
  const riverScroll = await rp.evaluate(work, `scrollY`);
  await rp.evaluate(work, "window.scrollTo({top:0,behavior:'auto'})");
  await sleep(250);
  await inCard<boolean>(`function(){this.querySelector('.turn:last-child > .source')?.scrollIntoView({block:'nearest'});return true}`);
  await sleep(200);
  await click(await until(() => clickable('.turn:last-child > .source'), 5_000, "当前引用可点击"));
  const financeInView = await until(async () => (await rp.evaluate(work, `(() => {const r=document.querySelector('#finance-bank').getBoundingClientRect();return r.top >= 0 && r.bottom <= innerHeight})()`)) || undefined, 5_000, "回到银行").catch(() => false);
  check("点击旧出处与当前引用，分别回到两处原文", !!riverInView && !!financeInView, {riverInView, financeInView, riverScroll});
  await rp.evaluate(work, `document.querySelector('#river-bank').textContent = '原文已更新'`);
  await click(await until(() => clickable('.turn:first-child > .source'), 5_000, "失效引用可点击"));
  const staleFeedback = await inCard<string>(`function(){return this.textContent??''}`);
  check("原文变化后引用明确反馈", staleFeedback.includes('原文位置已变化'), staleFeedback.slice(-300));
  await shot("stale-source");
  await click(await until(() => pointOf('[data-act="handoff"]'), 5_000, "在侧栏继续"));
  const panelHandoff = await until(async () => {
    const value = await rp.evaluate(panel, `(() => ({ text:document.body.innerText, cite:document.querySelector('#ask-cite:not([hidden]) #ask-cite-text')?.textContent??'' }))()`) as {text:string;cite:string};
    return value.text.includes('这里是什么意思') && value.text.includes('已收到这处提问') ? value : undefined;
  }, 30_000, "侧栏收到已有问答");
  check("转侧栏：保留提问、回答和当前引用", panelHandoff.cite === 'bank', {cite:panelHandoff.cite, question:panelHandoff.text.includes('这里是什么意思'), answer:panelHandoff.text.includes('已收到这处提问')});
  await rp.cdp.send("Target.activateTarget", { targetId: workTargetId }).catch(() => {});
  await rp.cdp.send("Page.bringToFront", {}, work);

  await openReading("/blank", 1280);
  const wide = await scene();
  await shot("1-wide");
  check("宽屏空白：卡片在正文右侧，不和这段重叠", wide.card.left >= wide.block.right - 1 && !overlaps(wide.card, wide.block) && wide.place === "beside", { card: wide.card, block: wide.block, place: wide.place });
  const look = await inCard<{ title: string; asked: boolean; quote: boolean; source: boolean; foot: string[]; bg: string }>(`function(){const q=this.querySelector('.turn .question');return {title:this.querySelector('.head .title')?.textContent??'',asked:!!q&&!q.hidden,quote:!!this.querySelector('.q'),source:!!this.querySelector('.turn > .source'),foot:[...this.querySelectorAll('.foot:not([hidden]) button:not([hidden])')].map(b=>b.getAttribute('aria-label')||b.textContent.trim()),bg:getComputedStyle(this.querySelector('.surface')).backgroundColor}}`);
  const light = (look.bg.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number).every((v) => v > 230);
  check("回答窗：标题是「解释」，不重复问题行，原文常显，默认底栏没有朗读", look.title === "解释" && !look.asked && !look.quote && look.source && ["复制", "继续聊天"].every((label) => look.foot.includes(label)) && !look.foot.includes("朗读"), look);
  await rp.evaluate(panel, `chrome.storage.local.set({reading_aloud:true}).then(()=>true)`);
  const optInAloud = await until(() => inCard<{barRead:boolean;menuRead:boolean;speak:boolean}>(`function(){return {barRead:!!this.querySelector('.bar [data-act="read"]'),menuRead:!this.querySelector('.menu [data-act="read-selection"]')?.hidden,speak:!this.querySelector('[data-act="speak"]')?.hidden}}`).then((state) => state.menuRead && state.speak ? state : undefined), 5_000, "设置开启后朗读进入更多菜单");
  check("用户主动开启后，朗读只出现在更多菜单和回答卡", !optInAloud.barRead && optInAloud.menuRead && optInAloud.speak, optInAloud);
  await rp.evaluate(panel, `chrome.storage.local.set({reading_aloud:false}).then(()=>true)`);
  await until(async () => (await inCard<boolean>(`function(){return !!this.querySelector('.menu [data-act="read-selection"]')?.hidden}`)) || undefined, 5_000, "设置关闭后隐藏更多菜单里的朗读");
  check("纸色：卡片是浅色底", light, look.bg);
  const gloss = await inCard<{ lead: string; link: boolean }>(`function(){return {lead:this.querySelector('.answer .lead')?.textContent??'',link:!this.querySelector('.link').hidden}}`);
  check("批注：第一句结论铺底，细线连回被问的那行", gloss.lead === "紫色染料能保存几十年。" && gloss.link, gloss);
  const hierarchy = await inCard<{ repeated: boolean; iconsNamed: boolean }>(`function(){return {repeated:/快速回答|用深度模型重答/.test(this.querySelector('.meta')?.textContent??''),iconsNamed:[...this.querySelectorAll('.foot button.icon')].every(b=>!!b.title&&!!b.getAttribute('aria-label')&&!!b.querySelector('svg'))}}`);
  check("阅读操作一行，图标保留名称，深度重答不挤在正文下", !hierarchy.repeated && hierarchy.iconsNamed, hierarchy);
  await click((await pointOf('[data-act="answer-more"]'))!);
  const answerMenu = await inCard<boolean>(`function(){return this.querySelector('.answer-menu')?.checkVisibility() && !this.querySelector('.answer-menu [data-act="deep"]').hidden}`);
  check("回答菜单可打开，深度重答仍可发现", answerMenu, { answerMenu });
  await click((await pointOf('[data-act="answer-more"]'))!);
  await click((await pointOf('.foot [data-act="copy"]'))!);
  await sleep(200);
  const copied = await inCard<{ check: boolean; error: string }>(`function(){return {check:this.querySelector('.foot [data-act="copy"]')?.getAttribute('aria-label')==='已复制',error:this.querySelector('.error:not([hidden])')?.textContent??''}}`);
  const pasted = String(await rp.evaluate(work, "navigator.clipboard.readText().catch((e) => 'ERR ' + e.message)"));
  check("点复制：剪贴板里是回答，按钮显示已复制", copied.check && pasted.includes("几十年"), { ...copied, pasted: pasted.slice(0, 80) });
  const fastRequest = seen.find((item) => item.depth === "fast");
  check("默认是快速：请求带 fast，打到快速模型", !!fastRequest && fastRequest.model === "fast-reader" && !seen.some((item) => item.model === "main-reader"), { requests: seen.map(({ model: id, depth }) => ({ model: id, depth })) });

  await click(await until(() => pointOf(".depth"), 5_000, "模型芯片"));
  await sleep(150);
  const chip = await inCard<{ text: string; pressed: string | null }>(`function(){const b=this.querySelector('.depth');return {text:b.textContent,pressed:b.getAttribute('aria-pressed')}}`);
  await shot("2-depth");
  check("点芯片换成深度", chip.text === "深度回答" && chip.pressed === "true", chip);
  await click(await until(() => pointOf("textarea"), 5_000, "输入框"));
  await rp.evaluate(panel, `chrome.storage.local.set({sideagent_send_shortcut:"ctrl-enter"})`);
  await rp.typeText(work, FOLLOW_UP);
  await rp.pressEnter(work);
  const followUpDraft = await inCard<string>(`function(){return this.querySelector('textarea').value}`);
  check("划词追问切换发送方式后 Enter 只换行", followUpDraft === FOLLOW_UP + "\n", { followUpDraft });
  for (const type of ["keyDown", "keyUp"]) {
    await rp.cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 }, work);
  }
  await rp.evaluate(panel, `chrome.storage.local.remove("sideagent_send_shortcut")`);
  await until(async () => (await inCard<string>(`function(){return this.querySelectorAll('.answer')[1]?.textContent??''}`)).includes("完整结尾") || undefined, 20_000, "深度回答写完");
  const deepRequest = seen.find((item) => item.depth === "deep");
  check("深度追问带 deep，打到主模型", !!deepRequest && deepRequest.model === "main-reader", { requests: seen.map(({ model: id, depth }) => ({ model: id, depth })) });
  await click((await pointOf('[data-act="answer-more"]'))!);
  await click(await until(() => pointOf('.answer-menu [data-act="details"][data-turn="1"]'), 5_000, "回答菜单中的收起操作"));
  const folded = await inCard<{ summary: string; hidden: boolean }>(`function(){const t=this.querySelectorAll('.turn')[1];return {summary:t.querySelector('.answer-summary')?.textContent??'',hidden:!!t.querySelector('.answer')?.hidden}}`);
  check("长回答可收起成第一句", folded.hidden && folded.summary === "几十年后仍清楚可读。", folded);
  await click((await pointOf('[data-act="answer-more"]'))!);
  await click(await until(() => pointOf('.answer-menu [data-act="details"][data-turn="1"]'), 5_000, "回答菜单中的收起操作"));

  const beforeScroll = await scene();
  await rp.evaluate(work, "window.scrollBy(0, 140)");
  await sleep(200);
  const afterScroll = await scene();
  const moved = beforeScroll.block.top - afterScroll.block.top;
  const cardMoved = beforeScroll.card.top - afterScroll.card.top;
  check("滚动时卡片跟着这段走", moved > 80 && Math.abs(cardMoved - moved) < 16 && afterScroll.card.left >= afterScroll.block.right - 1, { moved, cardMoved });

  await selectMarker("/blank", 1280);
  await click(await until(() => pointOf('[data-act="more"]'), 5_000, "更多"));
  const menu = await inCard<{copy:string;pins:number;readHidden:boolean}>(`function(){const m=this.querySelector('.menu');return {copy:m?.querySelector('[data-act="copy-selection"]')?.textContent?.trim()??'',pins:m?.querySelectorAll('[data-pin]').length??0,readHidden:!!m?.querySelector('[data-act="read-selection"]')?.hidden}}`);
  check("复制和固定问法入口收进更多，没有重复的图钉控件", menu.copy === "复制所选文字" && menu.pins === 0 && menu.readHidden, menu);
  await sleep(300);
  await shot("3-menu");
  await click(await until(() => pointOf('[data-act="more"]'), 5_000, "收起更多"));
  await rp.evaluate(work, "getSelection().removeAllRanges()");
  await selectMarker("/blank", 1280);
  const bar = await inCard<string[]>(`function(){return [...this.querySelectorAll('.bar button')].filter(b=>!b.closest('[hidden]')).map(b=>b.textContent.trim()||b.getAttribute('aria-label'))}`);
  await shot("4-primary-bar");
  check("翻译始终在第一层，更多和关闭保留", ["翻译", "更多问法", "关闭"].every((label) => bar.includes(label)), bar);
  const asked = seen.length;
  await click(await until(() => pointOf('.bar [data-prompt="translate"]'), 5_000, "工具条上的翻译"));
  await until(() => seen.length > asked || undefined, 20_000, "翻译请求");
  await sleep(300);
  const translation = await until(async () => { const note = await noteOf("below"); return note?.text.includes("每一场风暴") ? note : undefined; }, 20_000, "译文写进页面");
  const afterNote = Number(await rp.evaluate(work, `document.querySelector("#para").nextElementSibling.nextElementSibling.getBoundingClientRect().top`));
  const cardOpen = await inCard<boolean>(`function(){const s=this.querySelector('.surface');return !s.hidden&&s.classList.contains('expanded')}`);
  await shot("4a-translation-in-page");
  check("点工具条上的翻译：译文直接长在这段原文下面，把后文往下推，不弹卡片", translation.text.trim() === "灯塔看守人用紫色墨水记下每一场风暴。" && translation.previous === "para" && translation.box.height > 10 && afterNote >= translation.box.bottom - 1 && !cardOpen && seen.at(-1)!.user.includes("翻译"), { translation, afterNote, cardOpen });
  await openReading("/blank", 1280);
  await click({ x: 1100, y: 760 });
  const settled = await until(async () => { const note = await noteOf("margin"); return note?.text.includes("几十年") ? note : undefined; }, 10_000, "卡片关掉后答案留在页边");
  const settledPage = await rp.evaluate(work, `(() => { const b = document.querySelector("#para").getBoundingClientRect(); return { right: b.right, top: b.top, bottom: b.bottom }; })()`) as { right: number; top: number; bottom: number };
  const afterClose = await inCard<{ card: boolean; restore: boolean }>(`function(){return {card:!this.querySelector('.surface').hidden,restore:!this.querySelector('.restore').hidden}}`);
  await shot("4a-settled-note");
  check("关掉回答卡：答案留在这段原文旁的页边，不再缩到右下角的「继续阅读」", settled.label.startsWith("The lighth") && settled.box.left >= settledPage.right && settled.box.top >= settledPage.top - 2 && settled.box.top <= settledPage.bottom && !afterClose.card && !afterClose.restore, { settled, settledPage, afterClose });
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: settled.box.left + 20, y: settled.box.top + 20 }, work);
  await sleep(250);
  await shot("4a-note-hover");
  await click(settled.ask);
  const woken = await until(async () => { const title = await inCard<string>(`function(){const s=this.querySelector('.surface');return !s.hidden&&s.classList.contains('expanded')?this.querySelector('.head .title')?.textContent??'':''}`); return title || undefined; }, 10_000, "从页边批注回到卡片");
  const asleep = await noteOf("margin");
  check("点页边批注上的「继续问」：回到这段问答的卡片，页边那条先让开", woken === "解释" && asleep?.shown === false, { woken, shown: asleep?.shown });

  await selectMarker("/table", 1280);
  const ordinary = await inCard<boolean>(`function(){return this.querySelector('.bar .ctx').hidden}`);
  const cells = await rp.evaluate(work, `(() => { const a = document.querySelector("#stats th").getBoundingClientRect(), b = document.querySelector("#stats tr:last-child td:last-child").getBoundingClientRect(); return { x1: a.left + 2, y1: a.top + a.height / 2, x2: b.left + 12, y2: b.top + b.height / 2 }; })()`) as { x1: number; y1: number; x2: number; y2: number };
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cells.x1, y: cells.y1, button: "left", clickCount: 1 }, work);
  for (let i = 1; i <= 8; i++) await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cells.x1 + ((cells.x2 - cells.x1) * i) / 8, y: cells.y1 + ((cells.y2 - cells.y1) * i) / 8, button: "left", buttons: 1 }, work);
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cells.x2, y: cells.y2, button: "left", clickCount: 1 }, work);
  const chartButton = await until(() => pointOf('.bar .ctx'), 5_000, "生成图表");
  const tableBar = await inCard<{ first: string; askPrimary: boolean }>(`function(){const bs=[...this.querySelectorAll('.bar button')].filter(b=>!b.closest('[hidden]'));return {first:bs[0].textContent.trim(),askPrimary:getComputedStyle(this.querySelector('.bar .ask')).backgroundColor!=='rgba(0, 0, 0, 0)'}}`);
  await shot("4b-table-bar");
  check("选中表格：第一个按钮变成「生成图表」并成为唯一主色；选普通句子时不出现", ordinary && tableBar.first === "生成图表" && !tableBar.askPrimary, { ordinary, ...tableBar });
  const beforeChart = seen.length;
  await click(chartButton);
  await until(() => seen.length > beforeChart || undefined, 20_000, "图表提问");
  await until(async () => (await inCard<string>(`function(){return this.querySelector(".answer")?.textContent??""}`)).includes("1904") ? true : undefined, 20_000, "图表说明写完");
  await sleep(700);
  const chart = await inCard<{ title: string; tabs: string[]; values: string[]; heights: number[]; quote: boolean }>(`function(){const c=this.querySelector('.turn > .chart');return {title:this.querySelector('.head .title')?.textContent??'',tabs:[...(c?.querySelectorAll('.seg button')??[])].map(b=>b.textContent),values:[...(c?.querySelectorAll('.plot b')??[])].map(b=>b.textContent),heights:[...(c?.querySelectorAll('.plot i')??[])].map(i=>i.offsetHeight),quote:!!this.querySelector('.turn > .source')}}`);
  await shot("4c-table-chart");
  check("点「生成图表」：卡片里是按表格数字画的柱子，最高的是 1904 年，不再重复引用原表", chart.title === "生成图表" && JSON.stringify(chart.tabs) === JSON.stringify(["风暴次数", "沉船"]) && JSON.stringify(chart.values) === JSON.stringify(["12", "18", "9", "24"]) && chart.heights[3] === Math.max(...chart.heights) && chart.heights[2] < chart.heights[0] && !chart.quote, chart);
  await click((await pointOf('.seg button:nth-child(2)'))!);
  await sleep(700);
  const second = await inCard<string[]>(`function(){return [...this.querySelectorAll('.plot b')].map(b=>b.textContent)}`);
  check("切到另一列：柱子换成那一列的数字", JSON.stringify(second) === JSON.stringify(["3", "5", "1", "8"]), second);

  await click((await pointOf('[data-act="close"]'))!);
  await sleep(300);
  const downloads = join(out, "downloads");
  mkdirSync(downloads, { recursive: true });
  await rp.cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  const openDay = await rp.evaluate(work, `(() => { const r = document.querySelector("#open-day").getBoundingClientRect(); return { x1: r.left + 1, y1: r.top + r.height / 2, x2: r.right - 1, y2: r.top + r.height / 2 }; })()`) as { x1: number; y1: number; x2: number; y2: number };
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: openDay.x1, y: openDay.y1, button: "left", clickCount: 1 }, work);
  for (let i = 1; i <= 8; i++) await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: openDay.x1 + ((openDay.x2 - openDay.x1) * i) / 8, y: openDay.y1, button: "left", buttons: 1 }, work);
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: openDay.x2, y: openDay.y2, button: "left", clickCount: 1 }, work);
  const eventButton = await until(() => pointOf('.bar .ctx'), 5_000, "加日程");
  const eventLabel = await inCard<string>(`function(){return this.querySelector('.bar .ctx').textContent.trim()}`);
  await shot("4d-date-bar");
  await click(eventButton);
  const draft = await until(() => inCard<{ title: string; when: string }>(`function(){return {title:this.querySelector('.event input')?.value??'',when:this.querySelector('.event .when')?.textContent??''}}`).then((state) => state.title ? state : undefined), 20_000, "活动名称填好");
  await shot("4e-date-draft");
  check("选中日期：第一个按钮变成「加日程」，卡片里是填好名称和时间的日程", eventLabel === "加日程" && draft.title === "灯塔开放日" && draft.when.includes("6月3日") && draft.when.includes("14:00"), { eventLabel, ...draft });
  await click((await pointOf('.event .go'))!);
  const file = await until(() => { const name = readdirSync(downloads).find((entry) => entry.endsWith(".ics")); return name ? readFileSync(join(downloads, name), "utf8") : undefined; }, 10_000, "日程文件");
  const savedNote = await inCard<string>(`function(){return this.querySelector('.event .saved')?.textContent??''}`);
  check("点「加入日历」：下载的日程文件里是这个名称和时间，卡片说明下一步", file.includes("SUMMARY:灯塔开放日") && file.includes("DTSTART:19050603T140000") && file.includes("DTEND:19050603T150000") && savedNote.includes("已下载"), { savedNote, file: file.slice(0, 400) });

  await click((await pointOf('[data-act="close"]'))!);
  await sleep(300);
  const dragOver = async (selector: string) => {
    const r = await rp.evaluate(work, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x1: r.left + 1, x2: r.right - 1, y: r.top + r.height / 2 }; })()`) as { x1: number; x2: number; y: number };
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x1, y: r.y, button: "left", clickCount: 1 }, work);
    for (let i = 1; i <= 8; i++) await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x1 + ((r.x2 - r.x1) * i) / 8, y: r.y, button: "left", buttons: 1 }, work);
    await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x2, y: r.y, button: "left", clickCount: 1 }, work);
  };
  const firstButton = () => inCard<string>(`function(){const b=[...this.querySelectorAll('.bar button')].find(b=>!b.closest('[hidden]'));return b?.textContent.trim()||b?.getAttribute('aria-label')||''}`);
  await dragOver("#claim");
  await until(async () => (await firstButton()) === "查证" || undefined, 10_000, "查证");
  await shot("4f-claim-bar");
  await rp.evaluate(work, "getSelection().removeAllRanges()");
  await click(await until(() => pointOf('.bar [data-act="dismiss"]'), 5_000, "关闭"));
  await dragOver("#place");
  const routeButton = await until(async () => (await firstButton()) === "查路线" ? pointOf('.bar .ctx') : undefined, 10_000, "查路线");
  await shot("4g-address-bar");
  const judgedBefore = seen.length;
  await click(routeButton!);
  await until(() => seen.length > judgedBefore || undefined, 20_000, "查路线提问");
  await sleep(400);
  const routeTitle = await inCard<string>(`function(){return this.querySelector('.head .title')?.textContent??''}`);
  check("选中论断出「查证」，选中地址出「查路线」；点「查路线」发出查路线的提问", routeTitle === "查路线" && seen.at(-1)!.user.includes("怎么走"), { routeTitle, user: seen.at(-1)!.user.slice(0, 120) });

  await selectMarker("/blank", 1280);
  await sleep(900);
  check("选中普通句子：判断后第一个按钮仍是「问这段」", (await firstButton()) === "问这段", await firstButton());
  await click(await until(() => pointOf('.bar [data-act="dismiss"]'), 5_000, "关闭"));
  await sleep(300);
  check("工具条上的 × 收起工具条", await inCard<boolean>(`function(){return this.querySelector('.surface').hidden}`), null);

  await openReading("/steal", 1280);
  await click(await until(() => pointOf("textarea"), 5_000, "输入框"));
  for (const ch of "abc") {
    const key = { key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
    await rp.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: ch, ...key }, work);
    await rp.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, work);
  }
  await sleep(200);
  const typedIn = await inCard<string>(`function(){return this.querySelector('textarea').value}`);
  const siteBox = String(await rp.evaluate(work, `document.querySelector("#site-box").value`));
  await shot("5-steal");
  check("网页抢键：逐键打的字落在卡片输入框，不落进网页输入框", typedIn === "abc" && siteBox === "", { card: typedIn, site: siteBox });

  await openReading("/side", 1280);
  const side = await scene();
  await shot("3-sidebar");
  const sideFloat = side.card.left < side.block.right - 8 && side.place !== "beside";
  const sideClear = !!side.rail && !overlaps(side.card, side.rail);
  check("右侧有侧栏：保持浮卡，不盖住侧栏", sideFloat && sideClear, { card: side.card, block: side.block, rail: side.rail, place: side.place });

  await openReading("/blank", 480);
  const narrow = await scene();
  await shot("4-narrow");
  check("窄窗口：退回浮卡", narrow.innerWidth <= 520 && narrow.card.left < narrow.block.right - 8 && narrow.place !== "beside", { innerWidth: narrow.innerWidth, card: narrow.card, block: narrow.block, place: narrow.place });

  await selectMarker("/blank", 1280);
  await click((await until(() => pointOf('[data-act="ask"]'), 5_000, "问"))!);
  await sleep(250);
  const composing = await inCard<{ head: boolean; title: string; cursor: string }>(`function(){const h=this.querySelector('.head');return {head:!h.hidden,title:this.querySelector('.head .title')?.textContent??'',cursor:getComputedStyle(h).cursor}}`);
  await shot("5-composing");
  check("输入卡也有标题栏，整条标题栏可拖", composing.head && composing.title === "问这段" && composing.cursor === "grab", composing);

  await openReading("/blank", 1280);
  const beforeDrag = await scene();
  const head = (await pointOf(".head"))!;
  await drag(head, { x: head.x + 120, y: head.y + 90 });
  await sleep(250);
  const afterDrag = await scene();
  await shot("6-dragged");
  check("拖标题栏：卡片移到新位置，不再贴回选区", afterDrag.place === "manual" && afterDrag.card.left > beforeDrag.card.left + 80 && afterDrag.card.top > beforeDrag.card.top + 50, { before: beforeDrag.card, after: afterDrag.card, place: afterDrag.place });

  const beforeManualScroll = await scene();
  await rp.evaluate(work, "window.scrollBy(0, 160)");
  await sleep(250);
  const afterManualScroll = await scene();
  check("拖走后滚动：卡片留在用户放的位置", Math.abs(afterManualScroll.card.top - beforeManualScroll.card.top) < 2 && Math.abs(afterManualScroll.card.left - beforeManualScroll.card.left) < 2, { before: beforeManualScroll.card, after: afterManualScroll.card });

  const beforeResize = await scene();
  const grip = (await pointOf(".resize"))!;
  await drag(grip, { x: grip.x + 110, y: grip.y + 90 });
  await sleep(250);
  const afterResize = await scene();
  await shot("7-resized");
  check("拉右下角：卡片变大", afterResize.card.width > beforeResize.card.width + 80 && afterResize.card.height > beforeResize.card.height + 60, { before: beforeResize.card, after: afterResize.card });

  await openReading("/blank", 1280);
  const kept = await scene();
  const keptMaxH = await inCard<number>(`function(){return parseFloat(this.querySelector('.surface').style.maxHeight)||0}`);
  check("再划一段：记住上次拉的宽度与高度上限，短回答不留大片空白", Math.abs(kept.card.width - afterResize.card.width) < 2 && Math.abs(keptMaxH - afterResize.card.height) < 2 && kept.card.height < afterResize.card.height - 40, { resized: afterResize.card, kept: kept.card, keptMaxH });

  await doubleClick((await pointOf(".resize"))!);
  await sleep(250);
  const reset = await scene();
  await shot("8-reset");
  check("双击右下角：回到默认大小", Math.abs(reset.card.width - 400) < 2, { card: reset.card });

  await selectMarker("/blank", 360);
  const narrowControls = await inCard<{ask:boolean;explain:boolean;translate:boolean;more:boolean;close:boolean}>(`function(){const visible=(selector)=>{const e=this.querySelector(selector),r=e?.getBoundingClientRect();return !!r&&r.width>0&&r.left>=0&&r.right<=innerWidth};return {ask:visible('[data-act="ask"]'),explain:visible('[data-act="explain"]'),translate:visible('[data-prompt="translate"]'),more:visible('[data-act="more"]'),close:visible('[data-act="dismiss"]')}}`);
  check("窄窗口第一层动作完整可见", Object.values(narrowControls).every(Boolean), narrowControls);
} catch (error) {
  if (!String(error).includes("live-done")) console.error(error);
  if (!String(error).includes("live-done")) check("流程完成", false, String(error instanceof Error ? error.stack ?? error.message : error).slice(0, 1500));
} finally {
  await writeFile(join(out, "result.json"), JSON.stringify({
    status: checks.length && checks.every((item) => item.pass) ? "PASS" : "FAIL",
    dependency: "isolated real extension; scripted local model; local practice pages. Scripted answers do not prove conclusion-first quality.",
    checks,
    requests: seen.map(({ model: id, depth, reasoning }) => ({ model: id, depth, reasoning })),
  }, null, 2));
  await rp.close();
  await rp.remove();
  await model.close();
  site.close();
}

const status = checks.length && checks.every((item) => item.pass) ? "PASS" : "FAIL";
console.log(JSON.stringify({ status, out }, null, 2));

if (status !== "PASS") process.exitCode = 1;
