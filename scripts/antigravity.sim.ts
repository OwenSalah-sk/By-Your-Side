import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { MODEL_STREAM_PROGRESS } from "../shared/timeouts.js";

const CONNECTOR_SCRIPT = fileURLToPath(new URL("../connector/bys-connector.mjs", import.meta.url));

function frameEncode(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

function runConnectorAntigravity(request: unknown, fakeAgyCode: string, extraEnv: Record<string, string> = {}): Promise<unknown[]> {
  const root = mkdtempSync(join(tmpdir(), "bys-ag-sim-"));
  const binDir = join(root, "bin");
  const homeDir = join(root, "home");
  const agyPath = join(binDir, "agy");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, "run.mjs"), fakeAgyCode, "utf8");
  writeFileSync(agyPath, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "run.mjs")}" "$@"\n`, "utf8");
  chmodSync(agyPath, 0o755);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CONNECTOR_SCRIPT, "antigravity-host"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        BYS_CONNECTOR_HOME: homeDir,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = Buffer.alloc(0);
    const messages: unknown[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (buffer.length < 4 + size) break;
        const body = buffer.subarray(4, 4 + size).toString("utf8");
        buffer = buffer.subarray(4 + size);
        messages.push(JSON.parse(body));
      }
    });
    child.on("error", err => { rmSync(root, { recursive: true, force: true }); reject(err); });
    child.on("close", () => { rmSync(root, { recursive: true, force: true }); resolve(messages); });
    child.stdin.write(frameEncode(request));
  });
}

test("readAntigravityCatalog normalizes duplicates and rejects empty payloads", async () => {
  const { readAntigravityCatalog } = await import("../extension/src/inproc/antigravity.js");
  assert.equal(readAntigravityCatalog(null), null);
  assert.equal(readAntigravityCatalog({ models: [] }), null);
  const catalog = readAntigravityCatalog({
    models: [
      { id: "gemini-4-h", name: "Gemini 4 H" },
      { id: "gemini-4-h", name: "Gemini 4 H Updated" },
      { id: "gemini-4-n", name: "Gemini 4 N" },
    ],
    current: "missing-id",
    images: true,
  });
  assert.deepEqual(catalog, {
    models: [
      { id: "gemini-4-h", name: "Gemini 4 H Updated" },
      { id: "gemini-4-n", name: "Gemini 4 N" },
    ],
    current: "gemini-4-h",
    images: true,
  });
});

test("readToolCalls parses raw and fenced JSON arrays and rejects disallowed tools", async () => {
  const { readToolCalls } = await import("../extension/src/inproc/antigravity.js");
  const allowed = new Set(["snapshot", "click"]);
  const plain = readToolCalls('[{"name":"snapshot","arguments":{"tabId":1}}]', allowed);
  assert.equal(plain.length, 1);
  assert.equal(plain[0]?.name, "snapshot");
  assert.deepEqual(plain[0]?.arguments, { tabId: 1 });

  const fenced = readToolCalls('```json\n[{"name":"click","arguments":{"target":"@1"}}]\n```', allowed);
  assert.equal(fenced.length, 1);
  assert.equal(fenced[0]?.name, "click");

  assert.throws(() => readToolCalls('[{"name":"eval_js","arguments":{}}]', allowed));
  assert.throws(() => readToolCalls("[]", allowed));
  assert.throws(() => readToolCalls("not-json", allowed));
});

test("streamThrough preserves progress past 15s without hedging and still fails on real stall", async (t) => {
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { streamThrough } = await import("../agent/src/pi-agent-loop.js");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const fakeModel = { id: "g4", name: "G4", api: "antigravity-acp", provider: "antigravity", baseUrl: "", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as unknown as Model<"antigravity-acp">;

  let launches = 0;
  let emitProgress: (() => void) | undefined;
  let finishStream: (() => void) | undefined;

  const streamFn = streamThrough({
    streamSimple: (_m: unknown, _c: unknown, opts: { onProviderStreamEvent?: (e: unknown, m: unknown) => void }) => {
      launches += 1;
      const s = createAssistantMessageEventStream();
      emitProgress = () => opts.onProviderStreamEvent?.(MODEL_STREAM_PROGRESS, fakeModel);
      finishStream = () => {
        const msg: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }],
          api: fakeModel.api, provider: fakeModel.provider, model: fakeModel.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now(),
        };
        s.push({ type: "start", partial: msg });
        s.push({ type: "text_start", contentIndex: 0, partial: msg });
        s.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: msg });
        s.push({ type: "text_end", contentIndex: 0, content: "ok", partial: msg });
        s.push({ type: "done", reason: "stop", message: msg });
        s.end();
      };
      return s;
    },
  } as never, () => {});

  const out = streamFn(fakeModel as never, { messages: [] } as never, {});
  const events: Array<{ type: string }> = [];
  const collecting = (async () => { for await (const ev of out) events.push(ev); })();

  for (let step = 0; step < 5; step++) {
    t.mock.timers.tick(5_000);
    emitProgress?.();
    await Promise.resolve();
  }
  assert.equal(launches, 1);
  finishStream?.();
  await collecting;
  assert.equal(events.at(-1)?.type, "done");

  let stallLaunches = 0;
  const stallFn = streamThrough({
    streamSimple: (_m: unknown, _c: unknown, opts: { onProviderStreamEvent?: (e: unknown, m: unknown) => void }) => {
      stallLaunches += 1;
      const s = createAssistantMessageEventStream();
      setTimeout(() => opts.onProviderStreamEvent?.(MODEL_STREAM_PROGRESS, fakeModel), 2_000);
      return s;
    },
  } as never, () => {});

  const stalled = stallFn(fakeModel as never, { messages: [] } as never, {});
  const stalledEvents: Array<{ type: string; error?: { errorMessage?: string } }> = [];
  const collectStall = (async () => { for await (const ev of stalled) stalledEvents.push(ev as never); })();

  t.mock.timers.tick(2_000);
  await Promise.resolve();
  t.mock.timers.tick(31_000);
  await collectStall;
  assert.equal(stallLaunches, 1);
  assert.equal(stalledEvents.at(-1)?.type, "error");
  assert.match(stalledEvents.at(-1)?.error?.errorMessage ?? "", /stream idle timeout/);
});

test("antigravity-host strips SSH env vars, forwards thought progress, and blocks local tool_call", async () => {
  const stubServer = `
    let buf = "";
    process.stdin.setEncoding("utf8");
    const send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
    process.stdin.on("data", chunk => {
      buf += chunk;
      const lines = buf.split("\\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ id: msg.id, result: { agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { close: true } } } });
        } else if (msg.method === "session/new") {
          send({ id: msg.id, result: { sessionId: "s1", models: { availableModels: [{ modelId: "m1", name: "M1" }], currentModelId: "m1" } } });
        } else if (msg.method === "session/prompt") {
          if (process.env.SSH_AUTH_SOCK || process.env.SSH_AGENT_PID) {
            send({ id: msg.id, error: { code: -32001, message: "SSH env leaked" } });
            return;
          }
          const text = msg.params.prompt[0]?.text ?? "";
          if (text === "trigger-tool") {
            send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t1" } } });
            return;
          }
          send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } } });
          send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
          send({ id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
        } else if (msg.method === "session/close") {
          send({ id: msg.id, result: {} });
        }
      }
    });
  `;

  const okMsgs = await runConnectorAntigravity(
    { type: "prompt", model: "m1", prompt: [{ type: "text", text: "hi" }] },
    stubServer,
    { SSH_AUTH_SOCK: "/tmp/secret.sock", SSH_AGENT_PID: "9999" },
  ) as Array<{ type: string; text?: string; stopReason?: string }>;
  assert.ok(okMsgs.some(m => m.type === "progress"));
  assert.ok(okMsgs.some(m => m.type === "delta" && m.text === "hello"));
  assert.ok(okMsgs.some(m => m.type === "done" && m.stopReason === "end_turn"));

  const blockedMsgs = await runConnectorAntigravity(
    { type: "prompt", model: "m1", prompt: [{ type: "text", text: "trigger-tool" }] },
    stubServer,
  ) as Array<{ type: string; message?: string }>;
  assert.ok(blockedMsgs.some(m => m.type === "error" && /本机工具/.test(m.message ?? "")));
});
