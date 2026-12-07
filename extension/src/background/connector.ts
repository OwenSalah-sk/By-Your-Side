import type { ClientMessage, ServerMessage } from "../../../shared/protocol.js";
import { advanceRun, CONNECTOR_ENABLE_MESSAGE, CONNECTOR_ENABLED_KEY, CONNECTOR_HOST_NAME, CONNECTOR_REOPEN_KEY, type ConnectorEnableReply, type ConnectorReopenTarget, initialRunState, parseConnectorInbound, type ConnectorOutbound, type ConnectorRunState } from "../../../shared/connector.js";

const RETRY_ALARM = "connector-retry";

const TITLE_MAX = 40;

const RELOAD_DELAY_MS = 300;

interface ConnectorDeps {
  send: (message: ClientMessage) => boolean;
  show: (conversationId: string) => void;
  run: (conversationId: string, text: string) => Promise<boolean>;
  stop: (conversationId: string) => void;
  busy: () => boolean;
}

interface TaskRecord { taskId: string; conversationId: string; state: ConnectorRunState; signature: string }

function signature(state: ConnectorRunState): string {
  return `${state.status}\u0000${state.answer}\u0000${state.waiting ?? ""}\u0000${state.ended}`;
}

export function installConnector(deps: ConnectorDeps): { receive: (msg: ServerMessage) => void } {
  let port: chrome.runtime.Port | null = null;
  const pending = new Map<string, { taskId: string; text: string }>();
  const tasks = new Map<string, TaskRecord>();
  const byConversation = new Map<string, string>();

  const post = (message: ConnectorOutbound) => {
    try { port?.postMessage(message); } catch { port = null; }
  };

  const enabled = async () => {
    const granted = await chrome.permissions.contains({ permissions: ["nativeMessaging"] }).catch(() => false);

    if (!granted) return false;

    return (await chrome.storage.local.get(CONNECTOR_ENABLED_KEY))[CONNECTOR_ENABLED_KEY] === true;
  };

  const forget = (record: TaskRecord) => {
    tasks.delete(record.taskId);
    byConversation.delete(record.conversationId);
  };

  const start = (taskId: string, text: string) => {
    if (tasks.has(taskId) || [...pending.values()].some(p => p.taskId === taskId)) return;
    const requestId = `connector-${taskId}`;
    pending.set(requestId, { taskId, text });

    if (!deps.send({ type: "conversation_create", requestId, title: text.slice(0, TITLE_MAX) })) {
      pending.delete(requestId);
      post({ type: "rejected", taskId, reason: "By Your Side 还没准备好，请稍后再试" });
    }
  };

  const created = async (taskId: string, text: string, conversationId: string) => {
    const record: TaskRecord = { taskId, conversationId, state: initialRunState(), signature: "" };
    tasks.set(taskId, record);
    byConversation.set(conversationId, taskId);
    deps.show(conversationId);
    post({ type: "accepted", taskId, conversationId });

    if (await deps.run(conversationId, text)) return;
    forget(record);
    post({ type: "rejected", taskId, reason: "任务没能交给 By Your Side，请稍后再试" });
  };

  const inbound = (value: unknown) => {
    const message = parseConnectorInbound(value);

    if (!message) return;

    if (message.type === "run") { start(message.taskId, message.text);

 return; }
    const record = tasks.get(message.taskId);

    if (record) deps.stop(record.conversationId);
  };

  const connect = () => {
    if (port || typeof chrome.runtime.connectNative !== "function") return;

    try { port = chrome.runtime.connectNative(CONNECTOR_HOST_NAME); } catch { port = null;

 return; }
    const current = port;
    current.onMessage.addListener(inbound);
    current.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;

      if (port === current) port = null;
    });
    post({ type: "hello", extensionVersion: chrome.runtime.getManifest().version });
  };

  const sync = async () => {
    if (await enabled()) { connect();

 return; }

    if (!port) return;
    const current = port;
    port = null;
    current.disconnect();
  };

  const enable = async (target: ConnectorReopenTarget): Promise<ConnectorEnableReply> => {
    if (typeof chrome.runtime.connectNative === "function") { await sync();

 return { state: "connected" }; }

    if (deps.busy()) return { state: "busy" };
    await chrome.storage.local.set({ [CONNECTOR_REOPEN_KEY]: target });
    setTimeout(() => chrome.runtime.reload(), RELOAD_DELAY_MS);

    return { state: "restarting" };
  };

  chrome.runtime.onMessage.addListener((raw: { type?: unknown; target?: unknown } | undefined, sender, respond) => {
    if (raw?.type !== CONNECTOR_ENABLE_MESSAGE || sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
    const target: ConnectorReopenTarget = raw.target === "antigravity" ? "antigravity" : "labs";
    void enable(target).then(respond, () => respond({ state: "busy" }));

    return true;
  });
  void chrome.storage.local.get(CONNECTOR_REOPEN_KEY).then(async stored => {
    const target = stored[CONNECTOR_REOPEN_KEY];
    if (target !== true && target !== "labs" && target !== "antigravity") return;
    await chrome.storage.local.remove(CONNECTOR_REOPEN_KEY);
    const path = target === "antigravity" ? "settings.html?connect=antigravity#models" : "settings.html#labs";
    await chrome.tabs.create({ url: chrome.runtime.getURL(path) });
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && CONNECTOR_ENABLED_KEY in changes) void sync(); });
  chrome.permissions.onAdded.addListener(() => void sync());
  chrome.permissions.onRemoved.addListener(() => void sync());
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === RETRY_ALARM) void sync(); });
  void chrome.alarms.create(RETRY_ALARM, { periodInMinutes: 1 });
  void sync();

  return {
    receive(msg) {
      if (msg.type === "conversation_created" && msg.requestId && pending.has(msg.requestId)) {
        const request = pending.get(msg.requestId)!;
        pending.delete(msg.requestId);
        void created(request.taskId, request.text, msg.conversation.id);

        return;
      }
      const taskId = msg.conversationId ? byConversation.get(msg.conversationId) : undefined;
      const record = taskId ? tasks.get(taskId) : undefined;

      if (!record) return;
      record.state = advanceRun(record.state, msg);
      const next = signature(record.state);

      if (next !== record.signature) {
        record.signature = next;
        const { status, answer, waiting, error } = record.state;
        post({ type: "update", taskId: record.taskId, status, answer, ...(waiting ? { waiting } : {}), ...(error ? { error } : {}), ...(record.state.ended ? { ended: true as const } : {}) });
      }

      if (record.state.ended) forget(record);
    },
  };
}
