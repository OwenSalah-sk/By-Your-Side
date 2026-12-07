import type { ServerMessage } from "./protocol.js";

export const CONNECTOR_HOST_NAME = "com.byyourside.connector";

export const CONNECTOR_ENABLED_KEY = "connectorEnabled";

export const CONNECTOR_REOPEN_KEY = "connectorReopenSettings";

export const CONNECTOR_ENABLE_MESSAGE = "connector-enable";

export type ConnectorReopenTarget = "labs" | "antigravity";

export type ConnectorEnableReply = { state: "connected" | "restarting" | "busy" };

export const CONNECTOR_TASK_MAX_CHARS = 4000;

export const CONNECTOR_CLIENT_MAX_CHARS = 60;

export type ConnectorTaskStatus = "running" | "needs_user" | "done" | "failed" | "cancelled";

export type ConnectorInbound =
  | { type: "run"; taskId: string; text: string; client?: string }
  | { type: "cancel"; taskId: string };

export type ConnectorOutbound =
  | { type: "hello"; extensionVersion: string }
  | { type: "accepted"; taskId: string; conversationId: string }
  | { type: "rejected"; taskId: string; reason: string }
  | { type: "update"; taskId: string; status: ConnectorTaskStatus; answer: string; waiting?: string; error?: string; ended?: true };

const TASK_ID = /^[A-Za-z0-9_-]{8,64}$/;

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();

  return trimmed && trimmed.length <= max ? trimmed : null;
}

export function parseConnectorInbound(value: unknown): ConnectorInbound | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const taskId = typeof record.taskId === "string" && TASK_ID.test(record.taskId) ? record.taskId : null;

  if (!taskId) return null;

  if (record.type === "cancel") return { type: "cancel", taskId };

  if (record.type !== "run") return null;
  const task = text(record.text, CONNECTOR_TASK_MAX_CHARS);

  if (!task) return null;
  const client = text(record.client, CONNECTOR_CLIENT_MAX_CHARS);

  return client ? { type: "run", taskId, text: task, client } : { type: "run", taskId, text: task };
}

export interface ConnectorRunState {
  started: boolean;
  status: ConnectorTaskStatus;
  answer: string;
  streamed: string;
  waiting?: string;
  error?: string;
  stopped: boolean;
  heldForPay: boolean;
  ended: boolean;
}

export function initialRunState(): ConnectorRunState {
  return { started: false, status: "running", answer: "", streamed: "", stopped: false, heldForPay: false, ended: false };
}

function finish(state: ConnectorRunState): ConnectorRunState {
  const answer = state.answer || state.streamed.trim();

  if (state.stopped) return { ...state, answer, ended: true, status: "cancelled", waiting: undefined };

  if (state.heldForPay) return { ...state, answer, ended: true, status: "needs_user" };

  if (state.error && !answer) return { ...state, answer, ended: true, status: "failed", waiting: undefined };

  return { ...state, answer, ended: true, status: "done", waiting: undefined };
}

export function advanceRun(state: ConnectorRunState, msg: ServerMessage): ConnectorRunState {
  if (state.ended) return state;

  if (msg.type === "status") {
    if (msg.state === "running") return { ...state, started: true, status: "running", waiting: undefined, heldForPay: false };

    if (msg.state === "user") return { ...state, started: true, status: "needs_user", waiting: "你在接管页面，交还后任务会继续" };

    return state.started ? finish(state) : state;
  }

  if (msg.type === "task_view") {
    const view = msg.view;

    if (view.state === "aborted" && state.started) return finish({ ...state, stopped: true });

    if (view.waiting && view.state !== "running") return { ...state, started: true, status: "needs_user", waiting: view.waiting.text };

    return state;
  }

  if (msg.type !== "agent_event") return state;
  const event = msg.event;

  switch (event.kind) {
    case "agent_start":
      return { ...state, started: true, status: "running" };
    case "text_delta":
      return { ...state, streamed: state.streamed + event.delta };
    case "user_delivery":
      return event.delivery.kind === "ack" ? state : { ...state, answer: event.delivery.text };
    case "send_confirm_wait":
      return event.waiting ? { ...state, status: "needs_user", waiting: "等你在侧栏确认是否发送" } : { ...state, status: "running", waiting: undefined };
    case "guide_wait":
      return event.waiting ? { ...state, status: "needs_user", waiting: "等你在网页上完成一步操作" } : { ...state, status: "running", waiting: undefined };
    case "tool_end":
      return event.heldReason === "pay" ? { ...state, heldForPay: true, status: "needs_user", waiting: "已停在付款按钮前，需要你亲自点" } : state;
    case "run_stopped":
      return { ...state, stopped: true };
    case "error":
      return { ...state, error: event.message };
    default:
      return state;
  }
}
