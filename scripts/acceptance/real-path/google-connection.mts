import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, until } from "./harness.mts";

requireHeadless();

const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-google-connection`);
await mkdir(out, { recursive: true });

const MODEL_ID = "gemini-2.5-flash";
const SPEED_ANSWER = "能，金桂可容纳 9 人且配备投影仪，足够 8 人开会。";
const CHAT_PROMPT_1 = "GOOGLE_REAL_PATH_PING_WIN1";
const CHAT_ANSWER_1 = "GOOGLE_REAL_PATH_PONG_WIN1";
const CHAT_PROMPT_2 = "GOOGLE_REAL_PATH_PING_WIN2";
const CHAT_ANSWER_2 = "GOOGLE_REAL_PATH_PONG_WIN2";
const PANEL_READY = 'document.readyState === "complete" && !!globalThis.chrome?.storage?.local && document.querySelector("#conversation-new")?.disabled === false && document.querySelector("#send-btn")?.disabled === false && !document.querySelector("#send-btn")?.classList.contains("stopping")';

function geminiSseBody(text: string): string {
  const payload = {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 4,
      candidatesTokenCount: 2,
      totalTokenCount: 6,
    },
  };

  return Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, "utf8").toString("base64");
}

function answerForRequest(postData: string): { kind: string; text: string } {
  if (postData.includes("Reply with the single word OK.")) return { kind: "probe", text: "OK" };
  if (postData.includes("会议室金桂可容纳")) return { kind: "speed", text: SPEED_ANSWER };
  const idx2 = postData.lastIndexOf(CHAT_PROMPT_2);
  const idx1 = postData.lastIndexOf(CHAT_PROMPT_1);
  if (idx2 > idx1) return { kind: "chat-win2", text: CHAT_ANSWER_2 };
  if (idx1 >= 0) return { kind: "chat-win1", text: CHAT_ANSWER_1 };
  return { kind: "side", text: "OK" };
}

type InterceptRecord = { target: string; kind: string; method: string; url: string; hasApiKeyHeader: boolean };

const rp = await launchRealPath();
let error: string | null = null;
let page = "";
let panel1 = "";
let panel2 = "";
const requests: InterceptRecord[] = [];
const cleanups: Array<() => void> = [];

async function interceptGoogle(sessionId: string, label: string): Promise<void> {
  const off = rp.cdp.onEvent(
    "Fetch.requestPaused",
    (event: {
      sessionId?: string;
      params?: { requestId: string; request: { url: string; method: string; headers?: Record<string, string>; postData?: string } };
    }) => {
      if (event.sessionId !== sessionId || !event.params) return;
      const { requestId, request } = event.params;

      if (request.method === "OPTIONS") {
        void rp.cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 204,
          responseHeaders: [
            { name: "access-control-allow-origin", value: "*" },
            { name: "access-control-allow-headers", value: "*" },
            { name: "access-control-allow-methods", value: "POST, OPTIONS" },
          ],
        }, sessionId);
        return;
      }

      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const reply = answerForRequest(request.postData ?? "");
      requests.push({
        target: label,
        kind: reply.kind,
        method: request.method,
        url: request.url,
        hasApiKeyHeader: typeof headers["x-goog-api-key"] === "string" && headers["x-goog-api-key"].length > 0,
      });

      void rp.cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: "content-type", value: "text/event-stream; charset=utf-8" },
          { name: "access-control-allow-origin", value: "*" },
        ],
        body: geminiSseBody(reply.text),
      }, sessionId);
    },
  );
  cleanups.push(off);
  await rp.cdp.send(
    "Fetch.enable",
    { patterns: [{ urlPattern: "*generativelanguage.googleapis.com/*", requestStage: "Request" }] },
    sessionId,
  );
}

const click = async (selector: string) => {
  await rp.evaluate(page, `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`);
  assert.ok(await rp.evaluate(page, `document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`), `控件不可见：${selector}`);
  await rp.click(page, selector);
};

const fill = async (selector: string, value: string) => {
  await click(selector);
  await rp.evaluate(page, `document.querySelector(${JSON.stringify(selector)}).select()`);
  await rp.typeText(page, value);
};

const chooseMain = async (provider: string, id: string) => {
  await click("#main-model-picker");
  await fill("#main-model-options input", id);
  await rp.evaluate(
    page,
    `(() => {
      const b = [...document.querySelectorAll('#main-model-options .model-picker-option')].find((el) => {
        try {
          const cfg = JSON.parse(el.dataset.value);
          return cfg.provider === ${JSON.stringify(provider)} && cfg.modelId === ${JSON.stringify(id)};
        } catch {
          return false;
        }
      });
      if (!b) throw new Error('搜索结果缺少模型');
      b.dataset.pick = 'target';
    })()`,
  );
  await click('#main-model-options [data-pick="target"]');
};

async function sendAndAwaitReply(sessionId: string, prompt: string, expected: string, label: string): Promise<void> {
  await until(async () => (await rp.evaluate(sessionId, PANEL_READY)) || undefined, 15_000, `${label}可发送`);
  await rp.focusForTyping(sessionId, "#input");
  await rp.typeText(sessionId, prompt);
  await rp.pressEnter(sessionId);
  await until(
    async () => {
      const body = String(await rp.evaluate(sessionId, `document.body.innerText`));
      if (body.includes("Custom fetch is not supported")) throw new Error(`${label}仍报 Custom fetch 不支持`);
      return body.includes(expected) || undefined;
    },
    30_000,
    `${label}收到 Google 模型回复`,
  );
}

const evidence: Record<string, unknown> = {};

try {
  const helper = (await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/voice-permission.html`, background: true })).targetId;
  let win1 = 0;
  try {
    const ext = await rp.attach(helper);
    await until(async () => (await rp.evaluate(ext, `document.readyState === "complete" && !!chrome.windows && !!chrome.storage?.local`)) || undefined, 15_000, "辅助页就绪");
    win1 = Number(await rp.evaluate(ext, `chrome.windows.getCurrent().then((w) => w.id)`));
    panel1 = await rp.attach(await rp.openSidePanel(win1));
    await rp.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, panel1);
    await until(async () => (await rp.evaluate(panel1, PANEL_READY)) || undefined, 30_000, "第一个侧栏就绪");

    await rp.evaluate(ext, `chrome.windows.create({ url: "about:blank", focused: false }).then((w) => w.id)`);
    const win2 = Number(await rp.evaluate(ext, `chrome.windows.getAll().then((ws) => ws.find((w) => w.id !== ${win1})?.id ?? 0)`));
    assert.ok(win2 > 0, "创建第二个窗口");
    const beforePanels = new Set((await rp.targets()).filter((t) => t.url.startsWith(`chrome-extension://${rp.extensionId}/sidepanel.html`)).map((t) => t.targetId));
    await rp.openSidePanel(win2);
    const secondPanelTarget = await until(
      async () => (await rp.targets()).find((t) => t.url.startsWith(`chrome-extension://${rp.extensionId}/sidepanel.html`) && !beforePanels.has(t.targetId)),
      15_000,
      "第二个侧栏出现",
    );
    panel2 = await rp.attach(secondPanelTarget.targetId);
    await rp.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, panel2);
    await until(async () => (await rp.evaluate(panel2, PANEL_READY)) || undefined, 30_000, "第二个侧栏就绪");
  } finally {
    await rp.cdp.send("Target.closeTarget", { targetId: helper }).catch(() => {});
  }

  const inprocTarget = await until(
    async () => (await rp.targets()).find((t) => t.url === `chrome-extension://${rp.extensionId}/inproc.html`),
    30_000,
    "后台模型宿主",
  );
  const inprocSession = await rp.attach(inprocTarget.targetId);
  await interceptGoogle(inprocSession, "inproc");

  const { targetId } = await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/settings.html` });
  page = await rp.attach(targetId);
  await until(async () => (await rp.evaluate(page, `document.readyState === "complete" && !!document.querySelector('[data-settings-page="models"]')`)) || undefined, 15_000, "设置页加载");
  await interceptGoogle(page, "settings");

  await click('[data-settings-page="models"]');
  if (!(await rp.evaluate(page, `!!document.querySelector('.provider-option[data-provider="google"]')?.checkVisibility()`))) {
    await rp.evaluate(page, `const d = document.querySelector('#provider-more'); if (d) d.open = true;`);
  }
  await click('.provider-option[data-provider="google"]');
  await until(async () => (await rp.evaluate(page, `document.querySelector('#connection-dialog')?.open === true`)) || undefined, 5_000, "打开 Google 连接弹窗");

  await fill("#model-id", MODEL_ID);
  await fill("#api-key", "fixture-google-api-key");
  await click("#model-save");

  const saveStatus = await until(
    async () => {
      const text = String(await rp.evaluate(page, `document.querySelector('#model-status')?.textContent ?? ""`));
      const reason = String(await rp.evaluate(page, `document.querySelector('#key-reason-text')?.textContent ?? ""`));
      if (text.startsWith("已保存连接")) return text;
      if (reason || text.includes("失败") || text.includes("错误")) throw new Error(`保存 Google 连接失败：${reason || text}`);
      return undefined;
    },
    15_000,
    "Google 连接验证并保存",
  );
  evidence.saveStatus = saveStatus;

  await click("#connection-close");
  await until(async () => (await rp.evaluate(page, `!document.querySelector('#connection-dialog')?.open`)) || undefined, 5_000, "关闭连接弹窗");

  await chooseMain("google", MODEL_ID);
  await until(
    async () => (await rp.evaluate(page, `chrome.storage.local.get('inproc_model_config').then((s) => s.inproc_model_config?.provider === 'google' && s.inproc_model_config?.modelId === ${JSON.stringify(MODEL_ID)})`)) || undefined,
    5_000,
    "主模型切到 Google",
  );

  await click("#speed-test");
  const speedResult = await until(
    async () => {
      const row = await rp.evaluate(
        page,
        `(() => {
          const el = document.querySelector('#speed-results .speed-row[data-model="google/${MODEL_ID}"]');
          if (!el) return null;
          const state = el.dataset.state ?? "";
          const text = el.querySelector('.speed-result')?.textContent ?? "";
          return { state, text };
        })()`,
      ) as { state: string; text: string } | null;
      if (!row || !row.state) return undefined;
      if (row.state === "fail") throw new Error(`Google 测速失败：${row.text}`);
      return row;
    },
    20_000,
    "Google 设置页测速",
  );
  evidence.speedResult = speedResult;
  assert.equal(speedResult.state, "ok");
  assert.match(speedResult.text, /答对/);
  await rp.screenshot(page, join(out, "1-settings-google-speed.png"));

  await sendAndAwaitReply(panel1, CHAT_PROMPT_1, CHAT_ANSWER_1, "第一个侧栏");
  await rp.screenshot(panel1, join(out, "2-sidepanel-win1-reply.png"));

  await sendAndAwaitReply(panel2, CHAT_PROMPT_2, CHAT_ANSWER_2, "第二个侧栏");
  await rp.screenshot(panel2, join(out, "3-sidepanel-win2-reply.png"));

  evidence.requests = requests;
  assert.ok(requests.some((r) => r.target === "settings" && r.kind === "probe" && r.hasApiKeyHeader), "设置页连接验证发出真实 Google 请求");
  assert.ok(requests.some((r) => r.target === "settings" && r.kind === "speed" && r.hasApiKeyHeader), "设置页测速发出真实 Google 请求");
  assert.ok(requests.some((r) => r.target === "inproc" && r.kind === "chat-win1" && r.hasApiKeyHeader), "第一个侧栏发出真实 Google 请求");
  assert.ok(requests.some((r) => r.target === "inproc" && r.kind === "chat-win2" && r.hasApiKeyHeader), "第二个侧栏发出真实 Google 请求");
} catch (caught) {
  error = caught instanceof Error ? caught.stack ?? caught.message : String(caught);
  if (page) await rp.screenshot(page, join(out, "failure.png")).catch(() => {});
} finally {
  for (const off of cleanups) off();
  await writeFile(join(out, "summary.json"), JSON.stringify({ status: error ? "FAIL" : "PASS", error, evidence }, null, 2));
  await rp.close();
  await rp.remove();
}

console.log(JSON.stringify({ status: error ? "FAIL" : "PASS", out, error, requests: requests.length }));
if (error) process.exitCode = 1;
