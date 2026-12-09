import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, until, type Json } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();

const out = process.env.OUT_DIR ?? join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-screenshot-overlay-and-slider`);
await mkdir(out, { recursive: true });

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>截图与滑块验收</title>
<style>
  html, body { margin: 0; padding: 32px; background: #ffffff; color: #111111; font: 18px/1.6 sans-serif; }
  #apply-link { color: #111111; text-decoration: none; border: 0; outline: 0; padding: 8px 12px; display: inline-block; }
  .box { margin: 24px 0; }
  #custom-slider, #fake-slider { display: inline-block; padding: 8px 14px; border: 1px solid #333333; cursor: pointer; }
  input[type=range] { accent-color: #222222; width: 220px; }
</style>
</head>
<body>
  <main>
    <div class="box">
      <a id="apply-link" href="#applied">应用筛选</a>
      <span id="status">未点击</span>
    </div>
    <div class="box">
      <label for="price-range">原生滑块</label>
      <input id="price-range" type="range" min="0" max="100" value="30">
    </div>
    <div class="box">
      <div id="custom-slider" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="30" aria-valuetext="¥300">自定义滑块 30</div>
    </div>
    <div class="box">
      <div id="fake-slider" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="30" aria-valuetext="¥300">锁定滑块 30</div>
    </div>
  </main>
  <script>
    document.getElementById("apply-link").addEventListener("click", (e) => {
      e.preventDefault();
      document.getElementById("status").textContent = "已应用";
    });
    document.getElementById("custom-slider").addEventListener("click", (e) => {
      const el = e.currentTarget;
      el.setAttribute("aria-valuenow", "70");
      el.setAttribute("aria-valuetext", "¥700");
      el.textContent = "自定义滑块 70";
    });
  </script>
</body>
</html>`;

const site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML));
await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${siteAddress(site).port}/`;

const task = "截图分流与滑块真值验收";
const capturedImages: string[] = [];
const toolTexts: string[] = [];
const seenShotCallIds = new Set<string>();

const model = await startScriptedModel([
  {
    match: task,
    steps: [
      { tool: { name: "navigate", args: { url: origin } } },
      { tool: { name: "click", args: { target: "#apply-link" } } },
      { tool: { name: "screenshot", args: { scale: "css" } } },
      { tool: { name: "screenshot", args: { forUser: true, scale: "css" } } },
      { tool: { name: "mark", args: { target: "#apply-link", label: "这里" } } },
      { tool: { name: "screenshot", args: { scale: "css" } } },
      { tool: { name: "screenshot", args: { forUser: true, scale: "css" } } },
      { tool: { name: "fill", args: { target: "#price-range", value: "70" } } },
      { tool: { name: "read_element", args: { target: "#price-range", properties: ["value"] } } },
      { tool: { name: "click", args: { target: "#custom-slider" } } },
      { tool: { name: "read_element", args: { target: "#custom-slider", properties: ["value", "displayValue"] } } },
      { tool: { name: "mark", args: { target: "#fake-slider", label: "70" } } },
      { tool: { name: "click", args: { target: "#fake-slider" } } },
      { tool: { name: "read_element", args: { target: "#fake-slider", properties: ["value"] } } },
      { text: "截图与滑块验收完成。" },
    ],
  },
], undefined, payload => {
  const messages = (payload.messages ?? []) as Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
  if (!payload.tools?.length) return;
  const lastToolIdx = messages.findLastIndex(m => m.role === "tool");
  if (lastToolIdx < 0) return;
  const lastTool = messages[lastToolIdx]!;
  const parts = Array.isArray(lastTool.content) ? lastTool.content : [{ type: "text", text: String(lastTool.content ?? "") }];
  const text = parts.map(p => (typeof p?.text === "string" ? p.text : "")).join("");
  if (text && toolTexts.at(-1) !== text) toolTexts.push(text);
  const callId = String(lastTool.tool_call_id ?? lastToolIdx);
  if (text.startsWith("Screenshot of working tab") && !seenShotCallIds.has(callId)) {
    const tail = messages.slice(lastToolIdx);
    for (const m of tail) {
      if (!Array.isArray(m.content)) continue;
      for (const part of m.content as Array<{ image_url?: { url?: string }; source?: { data?: string; media_type?: string } }>) {
        const url = typeof part?.image_url?.url === "string"
          ? part.image_url.url
          : typeof part?.source?.data === "string"
            ? `data:${part.source.media_type ?? "image/png"};base64,${part.source.data}`
            : null;
        if (url && url.startsWith("data:image/")) {
          seenShotCallIds.add(callId);
          capturedImages.push(url);
          return;
        }
      }
    }
  }
});

const rp = await launchRealPath();
const checks: Array<{ name: string; pass: boolean; actual: Json }> = [];
const check = (name: string, pass: boolean, actual: Json) => {
  checks.push({ name, pass, actual });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`, JSON.stringify(actual));
};

async function diffPixels(session: string, dataUrlA: string, dataUrlB: string): Promise<number> {
  const count = await rp.evaluate(session, `new Promise((resolve, reject) => {
    const load = (src) => new Promise((ok, err) => {
      const img = new Image();
      img.onload = () => ok(img);
      img.onerror = () => err(new Error("image decode failed"));
      img.src = src;
    });
    Promise.all([load(${JSON.stringify(dataUrlA)}), load(${JSON.stringify(dataUrlB)})]).then(([a, b]) => {
      if (a.naturalWidth !== b.naturalWidth || a.naturalHeight !== b.naturalHeight) { resolve(-1); return; }
      const c = document.createElement("canvas");
      c.width = a.naturalWidth;
      c.height = a.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(a, 0, 0);
      const da = ctx.getImageData(0, 0, c.width, c.height).data;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.drawImage(b, 0, 0);
      const db = ctx.getImageData(0, 0, c.width, c.height).data;
      let diff = 0;
      for (let i = 0; i < da.length; i += 4) {
        if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 30) diff++;
      }
      resolve(diff);
    }).catch(reject);
  })`);
  return Number(count ?? -1);
}

try {
  const panel = await rp.attach(await rp.openSidePanel());
  await rp.evaluate(panel, `chrome.storage.local.set(${JSON.stringify({
    inproc_model_config: { provider: "custom", modelId: "fixture", baseUrl: model.baseUrl },
    inproc_custom_catalog: { baseUrl: model.baseUrl, models: [{ id: "fixture", images: true, contextWindow: 131072 }] },
    "inproc_cred:custom": { type: "api_key", key: "local-fixture" },
  })}).then(() => true)`);
  await until(() => rp.evaluate(panel, `document.querySelector('#conversation-new')?.disabled===false && document.querySelector('#send-btn')?.disabled===false`), 60_000, "侧栏就绪");
  await rp.click(panel, "#input");
  await rp.typeText(panel, task);
  await rp.pressEnter(panel);
  await until(() => rp.evaluate(panel, `document.body.innerText.includes('截图与滑块验收完成')`), 60_000, "脚本流程完成");

  const pageTarget = await until(async () => (await rp.targets()).find(t => t.url.startsWith(origin)), 20_000, "验收页");
  const page = await rp.attach(pageTarget.targetId);

  const liveOverlay = await rp.evaluate(page, `(() => {
    const status = document.getElementById("status")?.textContent ?? "";
    const marks = document.querySelector('[data-sideagent-overlay="marks"]');
    const visible = !!marks && getComputedStyle(marks).visibility !== "hidden";
    return { status, hasMarks: !!marks, visible };
  })()`) as { status: string; hasMarks: boolean; visible: boolean };

  check("点击后网页实际状态已变化且录屏页保留可见圈点层", liveOverlay.status === "已应用" && liveOverlay.hasMarks && liveOverlay.visible, liveOverlay);

  assert.equal(capturedImages.length, 4, `expected 4 screenshots, got ${capturedImages.length}`);
  await Promise.all(capturedImages.map((img, i) => {
    const base64 = img.split(",")[1] ?? "";
    return writeFile(join(out, `shot-${i + 1}.png`), Buffer.from(base64, "base64"));
  }));
  const [clickCleanVsUserDiff, beforeVsAfterMarkCleanDiff, markCleanVsUserDiff] = await Promise.all([
    diffPixels(page, capturedImages[0]!, capturedImages[1]!),
    diffPixels(page, capturedImages[0]!, capturedImages[2]!),
    diffPixels(page, capturedImages[2]!, capturedImages[3]!),
  ]);

  check("点按钮后立刻截的两张图像素一致且无临时光标高亮残留", clickCleanVsUserDiff === 0, { clickCleanVsUserDiff });
  check("圈点后模型验收截图与圈点前原样图像素一致（无圈）", beforeVsAfterMarkCleanDiff === 0, { beforeVsAfterMarkCleanDiff });
  check("圈点后发给用户的结果图保留手绘圈标注", markCleanVsUserDiff > 300, { markCleanVsUserDiff });

  const nativeRead = toolTexts.find(t => t.includes('"target":"loc=css:#price-range"')) ?? "";
  const customClick = toolTexts.find(t => t.includes("value 30 → 70")) ?? "";
  const customRead = toolTexts.find(t => t.includes('"target":"loc=css:#custom-slider"') && t.includes("¥700") && t.includes('"value":"70"')) ?? "";
  const fakeRead = toolTexts.find(t => t.includes('"target":"loc=css:#fake-slider"')) ?? "";

  check("原生滑块写入后可回读真实值 70", nativeRead.includes('"value":"70"'), { excerpt: nativeRead.slice(0, 180) });
  check("自定义 ARIA 滑块点击回执含 value 30 → 70 且回读真值 70 / ¥700", Boolean(customClick) && Boolean(customRead), { customClick: customClick.slice(0, 140), customRead: customRead.slice(0, 140) });
  check("假滑块被圈出 70 后回读仍诚实返回真实值 30", fakeRead.includes('"value":"30"') && !fakeRead.includes('"value":"70"'), { fakeRead: fakeRead.slice(0, 180) });
} catch (error) {
  check("流程完成", false, String(error));
} finally {
  await writeFile(join(out, "result.json"), JSON.stringify({ status: checks.every(c => c.pass) ? "PASS" : "FAIL", checks }, null, 2));
  await rp.close();
  await rp.remove();
  await model.close();
  await new Promise<void>(done => site.close(() => done()));
}

console.log(`证据：${out}`);
if (checks.some(c => !c.pass)) process.exitCode = 1;
