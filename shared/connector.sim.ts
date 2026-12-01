import assert from "node:assert/strict";
import { test } from "node:test";
import { advanceRun, initialRunState, parseConnectorInbound } from "./connector.js";
import type { ServerMessage } from "./protocol.js";

const run = (messages: unknown[]) => messages.reduce((state: ReturnType<typeof initialRunState>, msg) => advanceRun(state, msg as ServerMessage), initialRunState());

const event = (e: Record<string, unknown>) => ({ type: "agent_event", conversationId: "c", event: e });

const delivery = (kind: string, text: string) => event({ kind: "user_delivery", delivery: { kind, text } });

test("开始前的空闲状态不算完成", () => {
  assert.equal(run([{ type: "status", state: "idle" }]).status, "running");
});

test("跑完回到空闲：完成，答案取最终回答", () => {
  const state = run([{ type: "status", state: "running" }, event({ kind: "text_delta", delta: "草稿" }), delivery("reply", "A 最便宜"), event({ kind: "agent_end" }), { type: "status", state: "idle" }]);
  assert.equal(state.status, "done");
  assert.equal(state.answer, "A 最便宜");
});

test("先回确认话再给结果：答案取结果，不取确认话", () => {
  const state = run([{ type: "status", state: "running" }, delivery("ack", "好的，我去看看"), delivery("finding", "A 最便宜"), { type: "status", state: "idle" }]);
  assert.equal(state.status, "done");
  assert.equal(state.answer, "A 最便宜");
});

test("停在付款前后回到空闲：仍是等用户，并且结束跟踪", () => {
  const state = run([{ type: "status", state: "running" }, event({ kind: "tool_end", heldReason: "pay" }), delivery("finding", "已停在付款前"), { type: "status", state: "idle" }]);
  assert.equal(state.status, "needs_user");
  assert.equal(state.ended, true);
  assert.match(state.waiting ?? "", /付款/);
});

test("没有最终回答时用流式文字", () => {
  assert.equal(run([{ type: "status", state: "running" }, event({ kind: "text_delta", delta: "只有流式" }), { type: "status", state: "idle" }]).answer, "只有流式");
});

test("等发送确认、停在付款前、用户接管：都算等用户，确认后回到运行", () => {
  assert.equal(run([{ type: "status", state: "running" }, event({ kind: "send_confirm_wait", waiting: true })]).status, "needs_user");
  assert.equal(run([{ type: "status", state: "running" }, event({ kind: "send_confirm_wait", waiting: true }), event({ kind: "send_confirm_wait", waiting: false })]).status, "running");
  assert.equal(run([{ type: "status", state: "running" }, event({ kind: "tool_end", heldReason: "pay" })]).status, "needs_user");
  assert.equal(run([{ type: "status", state: "user" }]).status, "needs_user");
});

test("停止算取消，出错且无答案算失败，出错但有答案仍算完成", () => {
  assert.equal(run([{ type: "status", state: "running" }, event({ kind: "run_stopped" }), { type: "status", state: "idle" }]).status, "cancelled");
  assert.equal(run([{ type: "status", state: "running" }, event({ kind: "error", message: "模型超时" }), { type: "status", state: "idle" }]).status, "failed");
  assert.equal(run([{ type: "status", state: "running" }, delivery("reply", "部分结果"), event({ kind: "error", message: "x" }), { type: "status", state: "idle" }]).status, "done");
});

test("结束后不再被后续消息改写", () => {
  const state = run([{ type: "status", state: "running" }, delivery("reply", "完成"), { type: "status", state: "idle" }, { type: "status", state: "running" }, event({ kind: "run_stopped" })]);
  assert.equal(state.status, "done");
});

test("外部消息只收合法任务", () => {
  assert.deepEqual(parseConnectorInbound({ type: "run", taskId: "abcdef1234", text: "  查天气 " }), { type: "run", taskId: "abcdef1234", text: "查天气" });
  assert.equal(parseConnectorInbound({ type: "run", taskId: "short", text: "x" }), null);
  assert.equal(parseConnectorInbound({ type: "run", taskId: "abcdef1234", text: "" }), null);
  assert.equal(parseConnectorInbound({ type: "run", taskId: "abcdef1234", text: "x".repeat(4001) }), null);
  assert.equal(parseConnectorInbound({ type: "eval", taskId: "abcdef1234" }), null);
  assert.deepEqual(parseConnectorInbound({ type: "cancel", taskId: "abcdef1234" }), { type: "cancel", taskId: "abcdef1234" });
});
