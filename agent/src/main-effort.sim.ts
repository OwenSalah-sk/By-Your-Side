import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { hasQwenChatTemplate, isCustomQwenThinkingModel, QWEN_CHAT_TEMPLATE_LEVELS, thinkingProfile, withChatTemplateFallback } from "../../shared/model-capabilities.js";
import { MainEffort } from "./main-effort.js";
import { lowestEffort } from "./side-judgment.js";

const customQwenModel = {
  provider: "custom",
  id: "qwen4-35b-a3b",
  name: "qwen4-35b-a3b",
  api: "openai-completions",
  reasoning: true,
  thinkingLevelMap: QWEN_CHAT_TEMPLATE_LEVELS,
  compat: { thinkingFormat: "qwen-chat-template" },
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 16_384,
} as unknown as Model<Api>;

test("custom Qwen thinking model matching excludes Qwen2.5 and instruct variants", () => {
  for (const id of ["qwen4-35b-a3b", "Qwen/Qwen3-32B", "qwen3.5-72b", "org/qwen4"]) {
    assert.equal(isCustomQwenThinkingModel(id), true, id);
  }
  for (const id of ["qwen2.5-72b-instruct", "qwen-plus", "qwen3-32b-instruct", "llama-3.3-70b"]) {
    assert.equal(isCustomQwenThinkingModel(id), false, id);
  }
});

test("custom qwen-chat-template keeps main resting at medium, sends off for side judgments, and honors manual preference", () => {
  const qwenProfile = thinkingProfile(customQwenModel);
  assert.equal(hasQwenChatTemplate(customQwenModel), true);
  assert.deepEqual(qwenProfile.levels, ["off", "medium"]);
  assert.equal(qwenProfile.canDisable, true);
  assert.equal(lowestEffort(customQwenModel), "off");

  const changes: Array<{ from: string; to: string; signal: string }> = [];
  const effort = new MainEffort((_type, data) => changes.push(data));

  assert.equal(effort.level(customQwenModel), "medium");
  effort.prefer("custom/qwen4-35b-a3b", "off", customQwenModel);
  assert.equal(effort.level(customQwenModel), "off");
  assert.equal(effort.base(customQwenModel), "off");
  effort.raise(customQwenModel, "goal_unfinished");
  assert.equal(effort.level(customQwenModel), "medium");
  effort.reset(customQwenModel);
  assert.equal(effort.level(customQwenModel), "off");
  assert.equal(changes.length, 2);
});

test("withChatTemplateFallback retries once on 400 rejection, caches endpoint, and preserves unrelated 400", async () => {
  const rejected = new Set<string>();
  const bodies: string[] = [];
  const strictFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    bodies.push(body);
    if (body.includes("chat_template_kwargs")) {
      return new Response(JSON.stringify({ error: { message: "Extra inputs are not permitted: chat_template_kwargs" } }), { status: 400 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const wrapped = withChatTemplateFallback(strictFetch, "https://strict.example/v1", rejected);
  const payload = JSON.stringify({ model: "qwen4-35b-a3b", messages: [], chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } });

  const first = await wrapped("https://strict.example/v1/chat/completions", { method: "POST", body: payload });
  assert.equal(first.status, 200);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]?.includes("chat_template_kwargs"), true);
  assert.equal(bodies[1]?.includes("chat_template_kwargs"), false);
  assert.equal(rejected.has("https://strict.example/v1"), true);

  const second = await wrapped("https://strict.example/v1/chat/completions", { method: "POST", body: payload });
  assert.equal(second.status, 200);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2]?.includes("chat_template_kwargs"), false);

  const unrelatedRejected = new Set<string>();
  let unrelatedCalls = 0;
  const contextErrFetch = (async () => {
    unrelatedCalls += 1;
    return new Response(JSON.stringify({ error: { message: "context_length_exceeded" } }), { status: 400 });
  }) as typeof fetch;
  const wrappedUnrelated = withChatTemplateFallback(contextErrFetch, "https://other.example/v1", unrelatedRejected);
  const res = await wrappedUnrelated("https://other.example/v1/chat/completions", { method: "POST", body: payload });
  assert.equal(res.status, 400);
  assert.equal(unrelatedCalls, 1);
  assert.equal(unrelatedRejected.size, 0);
});
