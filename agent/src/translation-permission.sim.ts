import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { sanitizeTrace } from "../../shared/trace-sanitize.js";
import { SideCallError, type SideCallHost } from "./side-judgment.js";
import { directGrant, intactTranslationRequest, namedTranslationTargets, translationDestination } from "./translation-permission.js";

test("有删改或凭据的文字不能再作为页内写入授权", () => {
  const changed = String(sanitizeTrace("整页译文写回网页，token=demo；改为只发侧栏"));
  assert.equal(intactTranslationRequest(changed), false);
  for (const size of [24, 36, 64]) {
    const syntheticKey = "demo_" + "a".repeat(size);
    assert.equal(intactTranslationRequest("说明：" + syntheticKey), false);
  }
  assert.equal(intactTranslationRequest("把这两段译文以中英对照放回原文旁。"), true);
});

const MODEL = {
  id: "fixture",
  name: "fixture",
  api: "openai-completions",
  provider: "opendesign",
  baseUrl: "http://127.0.0.1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as unknown as Model<Api>;

function reply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "opendesign",
    model: "fixture",
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("translationDestination allows >=10s budget for reasoning models", async () => {
  const seenMs: number[] = [];
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = ((ms: number) => { seenMs.push(ms); return orig.call(AbortSignal, ms); }) as typeof AbortSignal.timeout;
  try {
    const host: SideCallHost = {
      models: {
        completeSimple: async () => reply(JSON.stringify({ destination: "scoped", permission: "把前两段放进网页", paragraphs: [1, 2] })),
      },
    };
    const result = await translationDestination(host, MODEL, ["把前两段放进网页，双语对照。"], undefined);
    assert.deepEqual(result, { destination: "scoped", paragraphs: [1, 2] });
    assert.ok(seenMs.length >= 1 && seenMs[0]! >= 10_000, `expected timeoutMs >= 10000, got ${JSON.stringify(seenMs)}`);
  } finally {
    AbortSignal.timeout = orig;
  }
});

test("translationDestination surfaces SideCallError on timeout instead of masking it as refusal", async () => {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException("timeout", "TimeoutError")), 10);
  try {
    const host: SideCallHost = {
      models: {
        completeSimple: async (_model, _context, options) => new Promise<AssistantMessage>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new Error("aborted")), { once: true });
        }),
      },
    };
    await assert.rejects(
      translationDestination(host, MODEL, ["把前两段放进网页，双语对照。"], undefined, ac.signal),
      (err: unknown) => err instanceof SideCallError && err.reason === "timeout",
    );
  } finally {
    clearTimeout(timer);
  }
});

test("translationDestination still returns null for explicit none or malformed output", async () => {
  let noneCalls = 0;
  const host: SideCallHost = {
    models: {
      completeSimple: async () => {
        noneCalls += 1;
        return reply(JSON.stringify({ destination: "none", permission: "", paragraphs: null }));
      },
    },
  };
  const result = await translationDestination(host, MODEL, ["把前两段翻译在侧栏。"], undefined);
  assert.equal(result, null);
  assert.equal(noneCalls, 1);

  const malformedHost: SideCallHost = {
    models: {
      completeSimple: async () => reply("not json at all"),
    },
  };
  assert.equal(await translationDestination(malformedHost, MODEL, ["把这页翻译成中文。"], undefined), null);
});

test("directGrant 放行带豁免约束的正向整页授权，同时守住否定截断、撤回与引文边界", () => {
  assert.equal(directGrant("翻译成中文，代码块不要翻。", "翻译成中文"), true);
  assert.equal(directGrant("翻译成中文，代码块不要翻。", "翻译成中文，代码块不要翻。"), true);
  assert.equal(directGrant("翻译成中文，代码块不要翻。", "翻译成中文，代码块不要翻"), true);
  assert.equal(directGrant("只保留译文（不要显示英文原文）", "只保留译文"), true);
  assert.equal(directGrant("只保留译文（不要显示英文原文）", "只保留译文（不要显示英文原文）"), true);
  assert.equal(directGrant("把这个页面翻译成中文，只保留译文（不要显示英文原文）。", "把这个页面翻译成中文，只保留译文"), true);
  assert.equal(directGrant("把首页翻成中文，然后告诉我今天最重要的三条新闻。", "把首页翻成中文，然后告诉我今天最重要的三条新闻"), true);
  assert.equal(directGrant("不要翻译成中文，请把这一页翻译成中文", "翻译成中文"), true);

  assert.equal(directGrant("不要翻译成中文，只回答问题", "翻译成中文，只回答问题"), false);
  assert.equal(directGrant("Don't translate this page, summarize it", "translate this page, summarize it"), false);
  assert.equal(directGrant("Don't translate this page, summarize it", "translate this page"), false);
  assert.equal(directGrant("翻译成中文，代码块不要翻。", "翻译成中文，代码块"), false);
  assert.equal(directGrant("只保留译文（不要显示英文原文）", "文（不要显示英文原文）"), false);
  assert.equal(directGrant("只保留译文（不要显示英文原文）", "不要显示英文原文"), false);
  assert.equal(directGrant("不要翻译整页", "不要翻译整页"), false);
  assert.equal(directGrant("不要把这页翻成中文（不要改页面）", "把这页翻成中文"), false);
  assert.equal(directGrant("撤回：翻译成中文", "翻译成中文"), false);
  assert.equal(directGrant("撤回：翻译成中文", "撤回：翻译成中文"), false);
  assert.equal(directGrant("撤回『翻译整页』。", "翻译整页"), false);
  assert.equal(directGrant("翻译整页；撤回；总结一下", "翻译整页"), false);
  assert.equal(directGrant("只在侧栏解释这个词：「把这个页面翻译成中文」是什么意思？", "把这个页面翻译成中文"), false);
  assert.equal(directGrant("只在侧栏解释这个词：「把这个页面翻译成中文」是什么意思？", "只在侧栏解释这个词：「把这个页面翻译成中文」是什么意思？"), false);
});

test("translationDestination 拒绝 whole 携带非空 paragraphs 的矛盾输出", async () => {
  const host: SideCallHost = {
    models: {
      completeSimple: async () => reply(JSON.stringify({ destination: "whole", permission: "把前两段放进网页", paragraphs: [1, 2] })),
    },
  };
  const result = await translationDestination(host, MODEL, ["把前两段放进网页，双语对照。"], undefined);
  assert.equal(result, null);
});

test("translationDestination 与 namedTranslationTargets 为自定义推理端点保留充足输出预算并在空回后格式重试一次", async () => {
  const customOffModel = { ...MODEL, provider: "custom", id: "kimi/k3.1-pro-highspeed", reasoning: false } as unknown as Model<Api>;
  const budgets: number[] = [];
  let destCalls = 0;
  const destHost: SideCallHost = {
    models: {
      completeSimple: async (_model, _context, options) => {
        budgets.push(options?.maxTokens ?? 0);
        destCalls += 1;
        if (destCalls === 1) return reply("");
        return reply(JSON.stringify({ destination: "whole", permission: "翻译成中文，代码块不要翻。", paragraphs: null }));
      },
    },
  };
  const dest = await translationDestination(destHost, customOffModel, ["翻译成中文，代码块不要翻。"], undefined);
  assert.deepEqual(dest, { destination: "whole" });
  assert.equal(destCalls, 2);
  assert.ok(budgets[0]! >= 1024, `expected first budget >= 1024 for custom reasoning models, got ${budgets[0]}`);

  let targetCalls = 0;
  const targetBudgets: number[] = [];
  const targetHost: SideCallHost = {
    models: {
      completeSimple: async (_model, _context, options) => {
        targetBudgets.push(options?.maxTokens ?? 0);
        targetCalls += 1;
        if (targetCalls === 1) return reply("not-json");
        return reply(JSON.stringify({ match: true }));
      },
    },
  };
  const matched = await namedTranslationTargets(targetHost, customOffModel, ["只在页面翻译气象站那段"], undefined, ["The north station opened in April."]);
  assert.equal(matched, true);
  assert.equal(targetCalls, 2);
  assert.ok(targetBudgets[0]! >= 1024, `expected target budget >= 1024, got ${targetBudgets[0]}`);
});
