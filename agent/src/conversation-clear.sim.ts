import test from "node:test";
import assert from "node:assert/strict";
import { ConversationManager } from "./conversation-manager.js";
import type { ConversationPersistence } from "./conversation-persistence.js";
import type { ConversationSummary, ServerMessage } from "../../shared/protocol.js";

function fakeRuntime(id: string, disposed: string[], readings: string[]) {
  return {
    rpc: {
      rejectAll() {},
      notifyWait() {},
      waitingForUser: () => false,
      continuationPage: undefined,
    },
    control: {
      abortTeam() {},
      teamView: () => null,
      isGroupHeld: () => false,
      stopMembersForForeignTakeover: async () => {},
      setTabCoordinator() {},
      setIdleOwnerCheck() {},
    },
    session: {
      modelName: () => "demo/model",
      availableModels: async () => [],
      thinkingInfo: () => null,
      setThinking() {},
      emitThinkingLevel() {},
      isStreaming: () => false,
      isHeld: () => false,
      keepsRunAfterDisconnect: false,
      abort() {},
      importReading: async () => { readings.push(id); },
      modelOrigin: () => null,
      warmPageObservation: async () => {},
      warmPromptCache: async () => {},
    },
    handleMessage() {},
    dispose() { disposed.push(id); },
  };
}

test("clearAll drains and invalidates in-flight conversation_create", async () => {
  const emitted: ServerMessage[] = [];
  const disposed: string[] = [];
  const importedReadings: string[] = [];
  const savedReadings: string[] = [];
  let savedSummaries: ConversationSummary[] = [];
  let cleared = 0;

  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  let createCalls = 0;

  const store: ConversationPersistence = {
    load: () => savedSummaries,
    save(next) { savedSummaries = next; },
    saveReading(id) { savedReadings.push(id); },
    clear() { cleared += 1; savedSummaries = []; },
  };

  const manager = new ConversationManager(
    async (id) => {
      createCalls += 1;
      if (id !== "default") await secondGate;
      return fakeRuntime(id, disposed, importedReadings) as never;
    },
    (msg) => emitted.push(msg),
    store,
  );

  await manager.ensureDefault();

  const createPromise = manager.handleMessage({
    type: "conversation_create",
    requestId: "req-create-race",
    title: "将被清空的会话",
    reading: {
      threadId: "t-1",
      source: { title: "页", url: "https://example.com", text: "摘录", surrounding: "", truncated: false, tabId: 1 },
      turns: [{ question: "问", answer: "答", state: "done" }],
    },
  });

  await new Promise((done) => setTimeout(done, 10));
  const clearPromise = manager.handleMessage({ type: "conversations_clear", requestId: "req-clear" });
  await new Promise((done) => setTimeout(done, 10));
  releaseSecond();

  await Promise.all([createPromise, clearPromise]);

  assert.equal(cleared, 1, "clearAll 应清空持久化存储");
  assert.equal(createCalls, 3, "应包含初始 default、竞态新会话、清空后的新 default");
  assert.deepEqual(manager.list().map((c) => c.id), ["default"], "清空后只能剩下全新的 default 会话");
  assert.equal(importedReadings.length, 0, "被清空作废的会话不能导入阅读记录");
  assert.equal(savedReadings.length, 0, "被清空作废的会话不能落盘阅读记录");
  assert.equal(
    emitted.some((m) => m.type === "conversation_created" && m.requestId === "req-create-race"),
    false,
    "被清空作废的会话不能广播 conversation_created",
  );
  assert.ok(disposed.some((id) => id !== "default"), "竞态创建的旧 runtime 必须被 dispose");
  assert.ok(
    emitted.some((m) => m.type === "conversations_cleared" && m.requestId === "req-clear" && m.ok),
    "应返回 conversations_cleared ok",
  );
  manager.dispose();
});

test("clearAll wipes dispatcher receipts so replayState does not resurrect deleted text", async () => {
  const emitted: ServerMessage[] = [];
  const manager = new ConversationManager(
    async (id) => fakeRuntime(id, [], []) as never,
    (msg) => emitted.push(msg),
  );

  await manager.ensureDefault();
  await manager.dispatcher.dispatch(
    {
      requestId: "req-old-secret",
      conversationId: "default",
      source: "text",
      action: "start",
      expectedRunId: null,
      text: "旧的敏感任务内容",
    },
    "旧任务",
    async () => ({ status: "rejected", message: "旧任务被拒绝：旧的敏感任务内容", runId: null }),
  );

  const beforeClear: ServerMessage[] = [];
  manager.replayState((msg) => beforeClear.push(msg));
  assert.ok(
    JSON.stringify(beforeClear).includes("旧的敏感任务内容"),
    "清空前 replayState 应包含旧回执内容",
  );

  await manager.clearAll();

  const afterClear: ServerMessage[] = [];
  manager.replayState((msg) => afterClear.push(msg));
  assert.equal(
    JSON.stringify(afterClear).includes("旧的敏感任务内容"),
    false,
    "清空后 replayState 不能再重放旧任务回执",
  );
  manager.dispose();
});
