import assert from "node:assert/strict";
import { test } from "node:test";
import { isProviderThrottle, isUntranslatedSentence, needsTranslation, restoreTranslationWhitespace, runPageTranslation, salvageTranslations, translateWithMemory, translationModelBlocks, type TranslateBatch } from "./page-translation.js";
import type { TranslationBlock, TranslationCommand, TranslationReceipt, TranslationSegment } from "../../shared/page-translation.js";
import { providerConcurrency } from "../../shared/model-capabilities.js";

function makePage(blockCount: number) {
  const blocks: TranslationBlock[] = Array.from({ length: blockCount }, (_, i) => ({
    id: String(i + 1),
    segments: [{ id: `${i + 1}:0`, text: `Paragraph number ${i + 1} explains an important engineering idea.` }],
  }));
  const done = new Set<string>();
  const collectMaxBlocks: Array<number | undefined> = [];

  const call = async (command: TranslationCommand): Promise<TranslationReceipt> => {
    const base = (): TranslationReceipt => ({
      tabId: 1, document: "doc-1", language: "简体中文", mode: "bilingual", fontSize: null, fontFamily: "original",
      translated: done.size, remaining: blocks.length - done.size, unsupported: 0, blocks: [],
    });
    if (command.action === "begin" || command.action === "settle") return base();
    if (command.action === "apply") {
      let applied = 0;
      const bySeg = new Map((command.translations ?? []).map(s => [s.id, s.text]));
      for (const b of blocks) {
        if (!done.has(b.id) && b.segments.every(s => bySeg.has(s.id))) {
          done.add(b.id);
          applied++;
        }
      }
      return { ...base(), applied };
    }
    if (command.action === "collect") {
      collectMaxBlocks.push(command.maxBlocks);
      const skip = new Set(command.exclude ?? []);
      const limit = command.maxBlocks ?? 8;
      const picked: TranslationBlock[] = [];
      for (const b of blocks) {
        if (done.has(b.id) || skip.has(b.id)) continue;
        picked.push(b);
        if (picked.length >= limit) break;
      }
      return { ...base(), blocks: picked };
    }
    return base();
  };

  return { blocks, done, call, collectMaxBlocks };
}

class FakeClock {
  nowMs = 1_000;
  private readonly waiters: Array<{ at: number; resolve: () => void }> = [];

  now = () => this.nowMs;

  sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      const entry = { at: this.nowMs + Math.max(0, ms), resolve };
      this.waiters.push(entry);
      signal?.addEventListener("abort", () => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve();
      }, { once: true });
    });
  };

  async drain(): Promise<void> {
    for (let guard = 0; guard < 10_000; guard++) {
      await new Promise<void>(r => setImmediate(r));
      if (!this.waiters.length) return;
      this.waiters.sort((a, b) => a.at - b.at);
      const next = this.waiters.shift()!;
      this.nowMs = Math.max(this.nowMs, next.at);
      next.resolve();
    }
    throw new Error("FakeClock drain exceeded guard");
  }
}

function makeThrottleError(msg = "429 Too Many Requests") {
  return Object.assign(new Error(`这批翻译未完成（error）：${msg}`), { stopReason: "error", throttled: isProviderThrottle(msg) });
}

test("adaptive concurrency starts at 12, caps first 4 batches at 2 blocks, and ramps cleanly to 36", async () => {
  const page = makePage(360);
  const clock = new FakeClock();
  let active = 0;
  let peak = 0;
  const activeHistory: number[] = [];

  const translate: TranslateBatch = async (blocks, _lang, signal) => {
    active++;
    peak = Math.max(peak, active);
    activeHistory.push(active);
    try {
      await clock.sleep(100, signal);
      return blocks.flatMap(b => b.segments.map(s => ({ id: s.id, text: `译文：${s.text}` })));
    } finally {
      active--;
    }
  };

  const run = runPageTranslation({ action: "translate" }, page.call, translate, new AbortController().signal, {
    now: clock.now, sleep: clock.sleep, settle: async () => {},
  });
  await clock.drain();
  const receipt = await run;

  assert.equal(receipt.remaining, 0);
  assert.equal(receipt.translated, 360);
  assert.equal(peak, 36);
  assert.deepEqual(page.collectMaxBlocks.slice(0, 6), [2, 2, 2, 2, undefined, undefined]);
  assert.ok(activeHistory.slice(0, 12).every(n => n <= 12));
});

test("strict maxConcurrent=1 coalesces wave-1 throttles into 1 event, converges to 1, and finishes page", async () => {
  const page = makePage(24);
  const clock = new FakeClock();
  let active = 0;
  let throttledCalls = 0;
  let postConvergenceThrottles = 0;
  let converged = false;

  const translate: TranslateBatch = async (blocks, _lang, signal) => {
    if (active >= 1) {
      throttledCalls++;
      if (converged) postConvergenceThrottles++;
      throw makeThrottleError("You've reached your concurrent request limit");
    }
    active++;
    try {
      await clock.sleep(200, signal);
      converged = true;
      return blocks.flatMap(b => b.segments.map(s => ({ id: s.id, text: `译文：${s.text}` })));
    } finally {
      active--;
    }
  };

  const run = runPageTranslation({ action: "translate" }, page.call, translate, new AbortController().signal, {
    now: clock.now, sleep: clock.sleep, settle: async () => {},
  });
  await clock.drain();
  const receipt = await run;

  assert.equal(receipt.remaining, 0);
  assert.equal(receipt.translated, 24);
  assert.ok(throttledCalls > 0);
  assert.equal(postConvergenceThrottles, 0);
});

test("intermediate maxConcurrent=4 and maxConcurrent=12 converge without oscillation", async () => {
  for (const limit of [4, 12]) {
    const page = makePage(120);
    const clock = new FakeClock();
    let active = 0;
    let peakAfterThrottle = 0;
    let sawThrottle = false;
    let throttleWaves = 0;
    let lastThrottleAt = -1;

    const translate: TranslateBatch = async (blocks, _lang, signal) => {
      if (active >= limit) {
        sawThrottle = true;
        if (clock.now() !== lastThrottleAt) { throttleWaves++; lastThrottleAt = clock.now(); }
        throw makeThrottleError();
      }
      active++;
      if (sawThrottle) peakAfterThrottle = Math.max(peakAfterThrottle, active);
      try {
        await clock.sleep(150, signal);
        return blocks.flatMap(b => b.segments.map(s => ({ id: s.id, text: `译文：${s.text}` })));
      } finally {
        active--;
      }
    };

    const run = runPageTranslation({ action: "translate" }, page.call, translate, new AbortController().signal, {
      now: clock.now, sleep: clock.sleep, settle: async () => {},
    });
    await clock.drain();
    const receipt = await run;

    assert.equal(receipt.remaining, 0);
    assert.equal(receipt.translated, 120);
    assert.ok(throttleWaves <= 2, `limit=${limit} had too many throttle waves: ${throttleWaves}`);
    assert.ok(peakAfterThrottle <= limit, `limit=${limit} exceeded after throttle: ${peakAfterThrottle}`);
  }
});

test("persistent 429 stops after MAX_THROTTLES waves", async () => {
  const page = makePage(16);
  const clock = new FakeClock();
  const translate: TranslateBatch = async () => { throw makeThrottleError(); };

  const run = runPageTranslation({ action: "translate" }, page.call, translate, new AbortController().signal, {
    now: clock.now, sleep: clock.sleep, settle: async () => {},
  });
  let error: Error | undefined;
  const caught = run.catch(e => { error = e as Error; });
  await clock.drain();
  await caught;

  assert.ok(error);
  assert.match(error.message, /同时请求太多/);
});

test("explicit concurrency option acts as a hard ceiling and providerConcurrency pins kimi-coding to 1", async () => {
  assert.equal(providerConcurrency("kimi-coding"), 1);
  assert.equal(providerConcurrency("openai-codex"), undefined);

  for (const explicit of [1, 4]) {
    const page = makePage(64);
    const clock = new FakeClock();
    let active = 0;
    let peak = 0;

    const translate: TranslateBatch = async (blocks, _lang, signal) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await clock.sleep(100, signal);
        return blocks.flatMap(b => b.segments.map(s => ({ id: s.id, text: `译文：${s.text}` })));
      } finally {
        active--;
      }
    };

    const run = runPageTranslation({ action: "translate" }, page.call, translate, new AbortController().signal, {
      concurrency: explicit, now: clock.now, sleep: clock.sleep, settle: async () => {},
    });
    await clock.drain();
    const receipt = await run;

    assert.equal(receipt.remaining, 0);
    assert.equal(peak, explicit);
  }
});

test("bare 403 auth error is never treated as a provider throttle and fails fast", async () => {
  assert.equal(isProviderThrottle("HTTP 403 Forbidden: invalid API key"), false);
  assert.equal(isProviderThrottle("403 permission_error: insufficient_quota"), false);
  assert.equal(isProviderThrottle("429 Too Many Requests"), true);
  assert.equal(isProviderThrottle("You've reached your concurrent request limit"), true);

  const page = makePage(16);
  const clock = new FakeClock();
  let calls = 0;
  const translate: TranslateBatch = async () => {
    calls++;
    const msg = "HTTP 403 Forbidden: invalid API key";
    throw Object.assign(new Error(`这批翻译未完成（error）：${msg}`), { stopReason: "error", throttled: isProviderThrottle(msg) });
  };

  const run = runPageTranslation({ action: "translate" }, page.call, translate, new AbortController().signal, {
    concurrency: 1, now: clock.now, sleep: clock.sleep, settle: async () => {},
  });
  let error: Error | undefined;
  const caught = run.catch(e => { error = e as Error; });
  await clock.drain();
  await caught;

  assert.ok(error);
  assert.doesNotMatch(error.message, /同时请求太多/);
  assert.equal(calls, 2);
});

test("translateWithMemory launches uncached blocks in parallel with pending cache, falls back on null and #933 untranslated sentence, and handles abort cleanly", async () => {
  const cachedOk: TranslationBlock = { id: "1", segments: [{ id: "1:0", text: "Getting started" }] };
  const cachedNull: TranslationBlock = { id: "2", segments: [{ id: "2:0", text: "Aborted prefetch block." }] };
  const cachedUntranslated: TranslationBlock = { id: "3", segments: [{ id: "3:0", text: "Este dominio está destinado al uso." }] };
  const freshBlock: TranslationBlock = { id: "4", segments: [{ id: "4:0", text: "Fresh paragraph text." }] };

  let releaseCache!: () => void;
  const cacheGate = new Promise<void>(r => { releaseCache = r; });
  const translateCalls: string[][] = [];
  let freshStartedBeforeCacheReleased = false;

  const usable = (block: TranslationBlock, texts: string[]) =>
    texts.length === block.segments.length && texts.every((text, i) => !isUntranslatedSentence(block.segments[i]!.text, text, "简体中文"));

  const cache = new Map<string, Promise<string[] | null>>([
    ["1", cacheGate.then(() => ["开始使用"])],
    ["2", cacheGate.then(() => null)],
    ["3", cacheGate.then(() => ["Este dominio está destinado al uso."])],
  ]);

  let cacheReleased = false;
  const resultPromise = translateWithMemory([cachedOk, cachedNull, cachedUntranslated, freshBlock], new AbortController().signal, {
    lookup: b => cache.get(b.id),
    isUsable: usable,
    translate: async batch => {
      translateCalls.push(batch.map(b => b.id));
      if (batch.some(b => b.id === "4") && !cacheReleased) freshStartedBeforeCacheReleased = true;
      return batch.flatMap(b => b.segments.map(s => ({ id: s.id, text: `译：${s.text}` })));
    },
  });

  await new Promise<void>(r => setImmediate(r));
  assert.equal(freshStartedBeforeCacheReleased, true);
  cacheReleased = true;
  releaseCache();

  const out = await resultPromise;
  const byId = new Map(out.map(s => [s.id, s.text]));
  assert.equal(byId.get("1:0"), "开始使用");
  assert.equal(byId.get("2:0"), "译：Aborted prefetch block.");
  assert.equal(byId.get("3:0"), "译：Este dominio está destinado al uso.");
  assert.equal(byId.get("4:0"), "译：Fresh paragraph text.");
  assert.deepEqual(translateCalls, [["4"], ["2", "3"]]);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const abort = new AbortController();
    const neverCache = new Promise<string[] | null>(() => {});
    const failingFresh = translateWithMemory([cachedOk, freshBlock], abort.signal, {
      lookup: b => (b.id === "1" ? neverCache : undefined),
      isUsable: usable,
      translate: async () => { throw new Error("upstream failed"); },
    });
    abort.abort(new Error("user stopped"));
    await assert.rejects(failingFresh, /user stopped/);
    await new Promise<void>(r => setImmediate(r));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("salvageTranslations allows elided inline segments like articles in multi-segment blocks while rejecting blank blocks", () => {
  const inlineBlock: TranslationBlock = {
    id: "8",
    segments: [
      { id: "8:0", text: "The " },
      { id: "8:1", text: "Fetch API" },
      { id: "8:2", text: " provides a JavaScript interface." },
    ],
  };
  const singleBlock: TranslationBlock = {
    id: "9",
    segments: [{ id: "9:0", text: "Hello world." }],
  };

  const accepted = salvageTranslations(JSON.stringify([
    { id: "8:0", text: "" },
    { id: "8:1", text: "Fetch API" },
    { id: "8:2", text: "提供了一个 JavaScript 接口。" },
  ]), [inlineBlock]);
  assert.equal(accepted.get("8:0"), "");
  assert.equal(accepted.get("8:1"), "Fetch API");
  assert.equal(accepted.get("8:2"), "提供了一个 JavaScript 接口。");

  const restored = restoreTranslationWhitespace([...accepted].map(([id, text]) => ({ id, text })), [inlineBlock]);
  assert.deepEqual(restored, [
    { id: "8:0", text: "" },
    { id: "8:1", text: "Fetch API" },
    { id: "8:2", text: " 提供了一个 JavaScript 接口。" },
  ]);

  assert.equal(salvageTranslations(JSON.stringify([{ id: "9:0", text: "" }]), [singleBlock]).size, 0);
  assert.equal(salvageTranslations(JSON.stringify([
    { id: "8:0", text: "" },
    { id: "8:1", text: "   " },
    { id: "8:2", text: "" },
  ]), [inlineBlock]).size, 0);
  assert.equal(salvageTranslations(JSON.stringify([
    { id: "8:1", text: "Fetch API" },
    { id: "8:2", text: "提供了一个 JavaScript 接口。" },
  ]), [inlineBlock]).size, 0);
});

test("needsTranslation skips valid JSON code blocks while preserving normal prose", () => {
  const jsonText = '{\n  "permissions": {\n    "deny": ["Read(.env*)"],\n    "allow": ["Bash(git *)"]\n  }\n}';
  const jsonArray = '["alpha", "beta"]';
  const prose = "Use {permissions} to configure access rules.";

  assert.equal(needsTranslation(jsonText), false);
  assert.equal(needsTranslation(jsonArray), false);
  assert.equal(needsTranslation(prose), true);

  const block: TranslationBlock = { id: "1", segments: [{ id: "1:0", text: jsonText }] };
  assert.deepEqual(translationModelBlocks([block]), []);
  assert.deepEqual(restoreTranslationWhitespace([], [block]), [{ id: "1:0", text: jsonText }]);
});

test("runPageTranslation skips false retries for preserved inline terms and mixed-case tokens while keeping #933 sentence and standalone retries", async () => {
  const blocks: TranslationBlock[] = [
    {
      id: "1",
      segments: [
        { id: "1:0", text: "SQLite is a replacement for " },
        { id: "1:1", text: "Oracle" },
        { id: "1:2", text: " with " },
        { id: "1:3", text: "ACID" },
        { id: "1:4", text: " guarantees." },
      ],
    },
    { id: "2", segments: [{ id: "2:0", text: "GitHub" }] },
    { id: "3", segments: [{ id: "3:0", text: "AbortController" }] },
    { id: "4", segments: [{ id: "4:0", text: "Pricing" }] },
    {
      id: "5",
      segments: [
        { id: "5:0", text: "Translated intro. " },
        { id: "5:1", text: "Este dominio está destinado al uso." },
      ],
    },
    {
      id: "6",
      segments: [
        { id: "6:0", text: "The " },
        { id: "6:1", text: "Fetch API" },
        { id: "6:2", text: " provides a JavaScript interface for accessing parts of the protocol" },
      ],
    },
  ];
  const done = new Set<string>();
  const retriedBlocks: string[][] = [];

  const call = async (command: TranslationCommand): Promise<TranslationReceipt> => {
    const base = (): TranslationReceipt => ({
      tabId: 1, document: "doc-1", language: "简体中文", mode: "bilingual", fontSize: null, fontFamily: "original",
      translated: done.size, remaining: blocks.length - done.size, unsupported: 0, blocks: [],
    });
    if (command.action === "begin" || command.action === "settle") return base();
    if (command.action === "apply") {
      let applied = 0;
      const bySeg = new Map((command.translations ?? []).map(s => [s.id, s.text]));
      for (const b of blocks) {
        if (!done.has(b.id) && b.segments.every(s => bySeg.has(s.id))) { done.add(b.id); applied++; }
      }
      return { ...base(), applied };
    }
    if (command.action === "collect") {
      const skip = new Set(command.exclude ?? []);
      const picked = blocks.filter(b => !done.has(b.id) && !skip.has(b.id));
      return { ...base(), blocks: picked };
    }
    return base();
  };

  const translate: TranslateBatch = async (batch, _lang, _signal, meta) => {
    if (meta?.retry) retriedBlocks.push(batch.map(b => b.id));
    return batch.flatMap(b => b.segments.map(s => {
      if (s.id === "1:0") return { id: s.id, text: "SQLite 可替代 " };
      if (s.id === "1:2") return { id: s.id, text: " 并具备 " };
      if (s.id === "1:4") return { id: s.id, text: " 保障。" };
      if (s.id === "4:0") return { id: s.id, text: meta?.retry ? "定价" : "Pricing" };
      if (s.id === "5:0") return { id: s.id, text: "已译导语。" };
      if (s.id === "6:0") return { id: s.id, text: "" };
      if (s.id === "6:2") return { id: s.id, text: meta?.retry ? "提供用于访问协议各部分的 JavaScript 接口" : s.text };
      return { id: s.id, text: s.text };
    }));
  };

  const receipt = await runPageTranslation({ action: "translate" }, call, translate, new AbortController().signal, {
    concurrency: 1, settle: async () => {},
  });

  assert.deepEqual(retriedBlocks, [["4", "5", "6"]]);
  assert.equal(done.has("1"), true);
  assert.equal(done.has("2"), true);
  assert.equal(done.has("3"), true);
  assert.equal(done.has("4"), true);
  assert.equal(done.has("5"), false);
  assert.equal(done.has("6"), true);
  assert.equal(receipt.incompleteReason, "model-output");
});
