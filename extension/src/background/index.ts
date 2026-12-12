import { installQuietTabs } from "./quiet-tabs.js";
import { installContinuationWakeup } from './continuation-wakeup.js';
import { assertSameDocument } from './observation-document.js';
import { activeTargetTabs, isPanelUrl, popoutSource } from "./target-window.js";
import { installEdgePill } from "./edge-pill.js";
import { EDGE_TASK_ABORT, EDGE_TASK_STEER } from "../shared/edge-pill.js";
import { installFloatCard } from "./float-card.js";
import { installMarginalia } from "./marginalia.js";
import { installNudge } from "./nudge.js";
import { installDemonstrations } from "./demonstrations.js";
import { installBrowseHabits } from "./browse-habits.js";
import { installMemoryBackup } from "./memory-backup.js";
import { migrateVoiceLabs } from "./voice-labs-migration.js";
import { installSkillPackages } from "./skill-packages.js";
import { NUDGE_DRAFT_KEY, type NudgeCard } from "../shared/nudge.js";
import { installPageInteractions } from "./page-interactions.js";
import { registerToolPage } from "./tool-page.js";
import { pageTranslation } from "./exec/page-translation.js";
import { installReading } from "./reading.js";
import type { ReadingRecord } from "../shared/reading-state.js";
import type { AgentRunState, ClientMessage, HostFeatures, ModelOption, PageContext, ServerMessage, TeamFrozenMember, TeamMemberPhase, TeamMemberView, ToolName } from "../../../shared/protocol.js";
import { isPttPageMessage, PTT_LEVEL, PTT_TARGET, PTT_WARM, READING_VOICE, type ReadingVoiceMessage, type PttCapsuleAction, type PttCommand, type PttLevelMessage, type PttPageMessage, type PttReply } from "../shared/ptt.js";
import { installPttCapsule } from "./ptt-capsule.js";
import { readVoiceDictationKey } from "../shared/dictation-config.js";
import { createVoiceCaptureSink } from "../shared/trace-store.js";
import { pttTimingLine, voiceCaptureDayKey } from "../../../shared/voice-capture-core.js";
import { installReinject } from "./reinject.js";
import { installCursorSpots } from "./cursor-spot.js";
import { createPttVoice } from "./ptt-voice.js";
import { LEAD_SESSION_ID, isLeadSession, normalizeSessionId, validConversationId } from "../../../shared/protocol.js";
import type { TaskActionRequest } from "../../../shared/task-actions.js";
import { LEAD_COLOR, displayColor, displayNameFor } from "../../../shared/cast.js";
import { ControlGate, TeamControl, aggregateRunState, acceptIncomingTeam, applyControlSnapshot, applyMemberGates, mergeActiveMembersForTakeover, onUplinkLostDuringControl, prepareMemberHandback, reconcileTeamProgress, type ActiveMemberInput, shouldRestoreUserControlBanner, snapshotControl, teamOwnerBanner, type TeamMemberActivity, toTeamMemberHandback, uplinkLostWhileHeld } from "../../../shared/control.js";
import { isWriteTool, WRITE_TOOL_SET } from "../../../shared/effect-policy.js";
import { dimPage, glowPage } from "./page-glow.js";
import { CLEAR_CHAT_HISTORY, DRAFT_GENERATION, PANEL_PORT_NAME, parseDeleteMessage, parseRedeliver, type BgToPanel, type ConnState, type PanelToBg, type TransportKind } from "../relay.js";
import type { PanelHistoryEntry, PanelHistoryServerMessage, UserTurnContext } from "../relay.js";
import { HISTORY_PERSIST_BUDGET_BYTES, PanelHistory, cleanStoredHistory, historyKeysToDrop, historyUpdatedAt, type StoredPanelHistory } from "./panel-history.js";
import { Uplink, type UplinkHandlers } from "./uplink.js";
import { rememberTaskTab, taskPageContext } from "./task-pages.js";
import { VoiceRelay } from "./voice-relay.js";
import {assertBrowserDecision} from './browser-observation.js';
import { closeTab, getActiveTab, listTabs, openTab, switchTab } from "./exec/tabs.js";
import { navigate } from "./exec/navigate.js";
import { snapshot, snapshotTab } from "./exec/snapshot.js";
import { pageText } from "./exec/page-text.js";
import { pageSkimTool, pageTransformTool } from "./exec/phase2-tools.js";
import { TabSkeletonCache } from "../../../shared/tab-prewarm.js";
import { isReplayRequest } from "../shared/cursor-trail.js";
import { commitTrail } from "./exec/trail.js";
import { click, cursorGaze, doubleClick, hover, clearMarks, cancelMarkHold, fill, selectOption, uploadFile, hideCursorsForSessions, leaveCursorsForSessions, returnCursorsForSessions, inspectStepTarget, clearStepInspect, locatedStillThere, pointAtLocated, takeLastActionTarget, getControlBannerOwner, hideControlBannersForOwner, hideUserControlBanners, mark, playLastTrail, pressKey, pressKeyGuarded, scroll, showHandoffMarks, showTeamControlBanners, stopTrailReplay, typeText } from "./exec/input.js";
import { notExecuted } from "./exec/page-call.js";
import { guideStep } from "./exec/guide.js";
import { armEvent, waitEvent, disarmEvent, consumeEvents } from "./exec/page-events.js";
import { acceptDialog, dismissDialog, dialogInfo } from "./exec/dialog.js";
import { downloadUrl } from "./exec/download.js";
import { evaluateJs } from "./exec/evaluate.js";
import { fetchUrl } from "./exec/fetch-url.js";
import { network } from "./exec/network.js";
import { videoCaptions } from "./exec/video-captions.js";
import { screenshot } from "./exec/screenshot.js";
import { oneLine } from "./util.js";
import { detachSoon, sendCommand } from "./debugger.js";
import { describeTarget } from "./route-target.js";
import { isMarkActionId, markActionUserText } from "../shared/mark-actions.js";
import { bringForwardForUser } from "./foreground.js";
import { circledNames, locatedRef } from "./located-names.js";
import { getWorkingTabMap as allWorkingTabs, getWorkingTabId as workingTabForKey, setSessionClaimBlocked as blockKey, executionKey, parseExecutionKey, findSessionsForTab, guardToolAccess, setVisibleConversationId, setConversationTitle, clearConversationTitles, assertTargetTabOpen, resolveReadableTab } from "./state.js";
import { isRestrictedPage, RestrictedPageError } from '../../../shared/restricted-page.js';
import { approveNetworkOrigin, confirmRequest, confirmUnverifiedNetwork, isDirectPublicHost, isNetworkOriginApproved, markDirectPublicHost, reportSendClick, type SendGuard } from "./send-confirm.js";
import { readElement } from "./exec/read-element.js";
import { readElements } from "./exec/read-elements.js";
import { PendingControlTimeout } from "./control-pending.js";
import { programDeadlineExpired } from "../../../shared/timeouts.js";
import { ASK_MENU_ID, ASK_STORE, EXPLAIN_PROMPT, TEACH_MENU_ID, TEACH_PAGE_DRAFT, TEACH_SELECTION_DRAFT, clipSelection, type PendingAsk } from "../shared/ask-selection.js";

import { workerTabControl } from "./worker-tab-control.js";
import { installConnector } from "./connector.js";
import { attachAntigravityHost } from "./antigravity.js";
import { fillUndoView, noteFillUndoRun, resetFillUndo, restoreFills, watchFillUndo } from "./fill-undo.js";
import {
  clearCursorStatus,
  clearAmbientCursorStatus,
  resumeCursorStatus,
  retireExecutionFeedback,
  showCursorStatus,
  showExecutionFeedback,
  suppressCursorStatus,
  workingTabBehindPill,
  type CursorStatusState,
} from "./cursor-status.js";

void Promise.resolve().then(() => chrome.storage.local.remove(["sideagent_observe", "sideagent_observed_patterns", "sideagent_teach_mode", "sideagent_companion_visible", "sideagent_token"])).catch(() => {});

type Handler = (params: any, sessionId: string) => Promise<unknown>;

const handlers: Record<ToolName, Handler> = {
  fetch: (p) => fetchUrl(p),
  network: (p, sid) => network(p, sid),
  video_captions: (p, sid) => videoCaptions(p, sid),
  worker_tabs: (p, sid) => workerTabControl.manage(p, sid, async keys => {

    for (const key of keys) { const who = parseExecutionKey(key); const owner = controller(who.conversationId); await owner.ready;

 if (p.overrideUserHold && who.conversationId !== parseExecutionKey(sid).conversationId) continue;

 if (owner.isUserHeld(who.sessionId)) throw new Error("页面现在归你，操作未执行"); }
  }),
  page_translation: (p, sid) => pageTranslation(p, sid),
  read_element: (p, sid) => readElement(p, sid),
  read_elements: (p, sid) => readElements(p, sid),
  list_tabs: (_p, sid) => listTabs(sid),
  get_active_tab: (_p, sid) => getActiveTab(sid),
  open_tab: (p, sid) => openTab(p, sid),
  switch_tab: (p, sid) => switchTab(p, sid),
  close_tab: (p, sid) => closeTab(p, sid),
  navigate: (p, sid) => navigate(p, sid),
  snapshot: (p, sid) => snapshot(p, sid),
  page_text: (p, sid) => pageText(p, sid),
  click: (p, sid) => click(p, sid),
  double_click: (p, sid) => doubleClick(p, sid),
  arm_event: (p, sid) => armEvent(p, sid),
  wait_event: (p, sid) => waitEvent(p, sid),
  disarm_event: (p, sid) => disarmEvent(p, sid),
  consume_events: (p, sid) => consumeEvents(p, sid),
  accept_dialog: (p, sid) => acceptDialog(p, sid),
  dismiss_dialog: (p, sid) => dismissDialog(p, sid),
  dialog_info: (p, sid) => dialogInfo(p, sid),
  describe_target: (p, sid) => describeTarget(p, sid),
  download_url: (p, sid) => downloadUrl(p, sid),
  hover: (p, sid) => hover(p, sid),
  fill: (p, sid) => fill(p, sid),
  select_option: (p, sid) => selectOption(p, sid),
  upload_file: (p, sid) => uploadFile(p, sid),
  type_text: (p, sid) => typeText(p, sid),
  press_key: (p, sid) => pressKey(p, sid),
  scroll: (p, sid) => scroll(p, sid),
  js: (p, sid) => evaluateJs(p, sid),
  observe_page: async()=>{throw new Error('观察只允许通过语音授权。');},
  screenshot: (p, sid) => screenshot(p, sid),
  mark: (p, sid) => mark(p, sid),
  clear_marks: (p, sid) => clearMarks(sid, p.tabId),
  page_skim: (p, sid) => pageSkimTool(p, sid),
  page_transform: (p, sid) => pageTransformTool(p, sid),
  guide_step: async () => { throw notExecuted(new Error("guide_step 只能在任务里调用")); },
};

let selectedConversationId = "default";

const connectedPanels = new Set<chrome.runtime.Port>();

const panelSelection = new Map<chrome.runtime.Port, string>();

let focusedPanel: chrome.runtime.Port | undefined;

const panelWindow = new Map<chrome.runtime.Port, number>();

const panelCreations = new Map<string, chrome.runtime.Port>();

function panelConversation(port: chrome.runtime.Port): string { return panelSelection.get(port) ?? selectedConversationId; }

function followFocused(id: string): void {
  selectedConversationId = id;
  setVisibleConversationId(id);
  void chrome.storage.local.set({ selectedConversationId: id });
  controller(id);
}

function selectInPanel(port: chrome.runtime.Port, id: string): void {
  voiceRelay.selectionChanged(port, id);
  panelSelection.set(port, id);

  if (controllers.has(id) || conversationSummaries.some(c => c.id === id)) controller(id);

  if (port === focusedPanel) followFocused(id);
}

function focusPanel(port: chrome.runtime.Port): void {
  focusedPanel = port;
  const id = panelSelection.get(port);

  if (id !== undefined && id !== selectedConversationId) followFocused(id);
}

function panelForWindow(windowId: number | undefined, sidePanelOnly = false): chrome.runtime.Port | undefined {
  const usable = (port: chrome.runtime.Port | undefined) => !!port && !(sidePanelOnly && popoutSource(port.sender?.url) !== undefined);
  const fallback = usable(focusedPanel) ? focusedPanel : [...connectedPanels].reverse().find(usable);

  if (windowId == null) return fallback;

  if (usable(focusedPanel) && panelWindow.get(focusedPanel!) === windowId) return focusedPanel;

  return [...connectedPanels].reverse().find(port => usable(port) && panelWindow.get(port) === windowId) ?? fallback;
}

function conversationForWindow(windowId: number | undefined, sidePanelOnly = false): string {
  const port = panelForWindow(windowId, sidePanelOnly);

  return port ? panelConversation(port) : selectedConversationId;
}

async function selectForTab(id: string, tabId: number): Promise<void> {
  const windowId = await chrome.tabs.get(tabId).then(tab => tab.windowId, () => undefined);
  const port = panelForWindow(windowId, true);

  if (port) { selectInPanel(port, id); focusPanel(port); }
  else followFocused(id);
  broadcastConversations();
}

installPageInteractions();


installReinject();

installCursorSpots();

const pttTimingSink = createVoiceCaptureSink(message => console.debug("[sideagent]", message));
const pttTiming = (pttId: string, conversationId: string, point: string, at = Date.now()) => pttTimingSink.appendLine(voiceCaptureDayKey(at), pttTimingLine(at, pttId, conversationId, point));
const pttVoice = createPttVoice((conversationId, message) => controller(conversationId).notice(message, "error"));
const pttCapsule = installPttCapsule(() => edgePill.refresh(), pttVoice, pttTiming);

const edgePill = installEdgePill(() => pttCapsule.tabId());
installFloatCard();

const marginalia = installMarginalia({
  send: message => transport.sendClientMessage(message),
  selected: () => selectedConversationId,
  publish: message => { for (const panel of connectedPanels) { try { panel.postMessage(message); } catch {  } } },
});

const nudge = installNudge({
  send: message => transport.sendClientMessage(message),
  selected: () => selectedConversationId,
  panelOpen: async (windowId, tabId) => {
    const panels = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.SIDE_PANEL] }).catch(() => null);

    if (!panels?.length || panels.some(panel => panel.windowId === -1)) return connectedPanels.size > 0;

    return panels.some(panel => panel.windowId === windowId && (panel.tabId === -1 || panel.tabId === tabId));
  },
  act: (conversationId, text, card, context) => controller(conversationId).spoken(text, context, card),
});

installMemoryBackup();
void migrateVoiceLabs().catch(() => {});
const browseHabits = installBrowseHabits({ send: message => transport.sendClientMessage(message), selected: () => selectedConversationId, panelShows: id => [...connectedPanels].some(port => panelConversation(port) === id) });

let conversationSummaries: import("../../../shared/protocol.js").ConversationSummary[] = [];

function broadcastConversations() { for (const port of connectedPanels) { const selected = panelConversation(port); try { port.postMessage({kind:"conversations",conversations:conversationSummaries,selectedConversationId:selected,resumeReading:reading.resumeOnOpen(selected)}); } catch {  } } }

const controllers = new Map<string, ReturnType<typeof createConversationController>>();

installDemonstrations(async tabId => {
  const active = await Promise.all([...controllers.values()].map(async controller =>
    controller.running() && await controller.worksOn(tabId) && controller.running()));
  return active.includes(true);
});

let connectionSnapshot: [ConnState, TransportKind | undefined, string?] = ["connecting", undefined];

let helloSnapshot: Extract<ServerMessage, {type:"hello_ok"}> | null = null;

const HISTORY_PREFIX = "history:";

const GONE_RETRY_WINDOW_MS = 10_000;

const MAX_STORED_HISTORY_KEYS = 8;

const HISTORY_PRUNE_DELAY_MS = 5_000;

const CLEAR_CHAT_TIMEOUT_MS = 6_000;

const pendingClearChat = new Map<string, (msg: Extract<ServerMessage, { type: "conversations_cleared" }>) => void>();

const skillPackages = installSkillPackages({ conversationForWindow, send: message => transport.sendClientMessage(message) });

const transport = new Uplink({
 onServerMessage(msg) {
   connector.receive(msg);

   if (skillPackages.receive(msg)) return;

   if (msg.type === "reading_kind_result") { reading.judged(msg);

 return; }

   if (msg.type === "reading_route_result") { reading.routed(msg);

 return; }

   if (msg.type === "reading_event") { reading.receive(msg); marginalia.receive(msg);

 return; }

   if (msg.type === "browse_habit_result") { void browseHabits.receive(msg).catch(() => {});

 return; }

   if (msg.type === "nudge_result" || msg.type === "nudge_validation") { nudge.receive(msg);

 return; }

   if (msg.type === "task_view") { edgePill.view(msg.view); nudge.view(msg.view); browseHabits.view(msg.view); }
   if (msg.type === "memory_result" && msg.ok && msg.action !== "list") void nudge.memoryChanged().catch(() => {});

   pttCapsule.server(msg);
   reading.server(msg);

   if (msg.type === "conversations_cleared") {
     const resolve = pendingClearChat.get(msg.requestId);

     if (resolve) {
       pendingClearChat.delete(msg.requestId);
       resolve(msg);
     }

     return;
   }

   if (msg.type === "conversation_created") {
     const requester = msg.requestId ? panelCreations.get(msg.requestId) : undefined;

     if (msg.requestId) panelCreations.delete(msg.requestId);

     if (requester && connectedPanels.has(requester)) selectInPanel(requester, msg.conversation.id);
     controller(msg.conversation.id);
     reading.created(msg);
   }

   if (msg.type === "voice") { voiceRelay.server(msg);

 return; }

   if (msg.type === "hello_ok") helloSnapshot = msg;

   if (msg.type === "conversation_list") { conversationSummaries = msg.conversations;

 for (const conversation of msg.conversations) { void setConversationTitle(conversation.id, conversation.title); } }

   if (msg.type === "conversation_updated" || msg.type === "conversation_created") { conversationSummaries = [...conversationSummaries.filter(c => c.id !== msg.conversation.id), msg.conversation]; void setConversationTitle(msg.conversation.id, msg.conversation.title); }


   if (msg.type === "conversation_list") for (const c of msg.conversations) controller(c.id);

   if (msg.type.startsWith("conversation_")) broadcastConversations();

   if (msg.type === "hello_ok") {
     for (const c of controllers.values()) void c.ready.then(() => c.callbacks.onServerMessage(msg));
   } else {
     const c = controller(msg.type.startsWith("conversation_") ? selectedConversationId : msg.conversationId ?? "default");
     void c.ready.then(() => c.callbacks.onServerMessage(msg));
   }
 },
 onConnState(...args) { connectionSnapshot = args;

 if (args[0] !== "connected") { voiceRelay.disconnected(); reading.disconnected(); edgePill.disconnected(); nudge.disconnected(); browseHabits.disconnected(); }

 if (args[0] === "connected") transport.sendClientMessage({type:"conversation_list"});

 for (const c of controllers.values()) c.callbacks.onConnState(...args); },
});

const reading = installReading({
  send: message => transport.sendClientMessage(message), selected: () => selectedConversationId,
  import: async (id, record) => { const c = controller(id); await c.ready; await c.importReading(record); },
  select: (id, tabId) => void selectForTab(id, tabId),
  voice: pttVoice,
  act: (id, text, context) => controller(id).spoken(text, context, undefined, true),
  stopTask: id => controller(id).stop(),
});

const connector = installConnector({
  send: message => transport.sendClientMessage(message),
  show: id => { if (!connectedPanels.size) { followFocused(id);

 return; }

 for (const port of connectedPanels) selectInPanel(port, id); },
  run: async (id, text) => { const c = controller(id); await c.ready;

 return c.spoken(text, undefined, undefined, true); },
  stop: id => controller(id).stop(),
  busy: () => [...controllers.values()].some(c => c.running()),
});

const voiceRelay = new VoiceRelay(msg => transport.sendClientMessage(msg), panelConversation,async(id,input)=>{
  const enriched=await controller(id).voiceInput(input);

return enriched;
});

function controller(id: string) {
 let c = controllers.get(id);

 if (!c) { c = createConversationController(id); controllers.set(id,c); c.callbacks.onConnState(...connectionSnapshot);

 if (helloSnapshot) { const instance = c; void c.ready.then(() => instance.callbacks.onServerMessage(helloSnapshot!)); }

 for (const port of connectedPanels) c.attachPanel(port); }

 return c;
}

chrome.runtime.onConnect.addListener(port => {
 if (attachAntigravityHost(port)) return;
 if (port.name !== PANEL_PORT_NAME || port.sender?.id !== chrome.runtime.id || !isPanelUrl(port.sender?.url)) return;
 voiceRelay.attach(port);
 connectedPanels.add(port);
 edgePill.panel(true);

 for (const c of controllers.values()) c.attachPanel(port);

 port.onDisconnect.addListener(() => { connectedPanels.delete(port); panelSelection.delete(port); panelWindow.delete(port);

   for (const [requestId, requester] of panelCreations) if (requester === port) panelCreations.delete(requestId);

   if (focusedPanel === port) { focusedPanel = undefined; const next = [...connectedPanels].at(-1); if (next) focusPanel(next); }

   if (!connectedPanels.size) { marginalia.stopAll(); edgePill.panel(false); } });
 port.onMessage.addListener((msg: PanelToBg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.kind === "select_conversation" && validConversationId(msg.conversationId)) selectInPanel(port, msg.conversationId);

  if (msg.kind === "sync" && validConversationId(msg.conversationId)) selectInPanel(port, msg.conversationId);

  if (msg.kind === "panel_window" && Number.isInteger(msg.windowId)) panelWindow.set(port, msg.windowId);

  if (msg.kind === "client" && msg.msg?.type === "conversation_create" && typeof msg.msg.requestId === "string") panelCreations.set(msg.msg.requestId, port);

  if ((msg.kind !== "ping" && msg.kind !== "sync" && msg.kind !== "panel_window") || !focusedPanel) focusPanel(port);

  if (msg.kind === "select_conversation") broadcastConversations();

  if (msg.kind === "sync") { broadcastConversations(); transport.sendClientMessage({type:"conversation_list"}); }

  if (msg.kind === "ping") port.postMessage({ kind: "pong" } satisfies BgToPanel);
 });
});

registerToolPage(sender => sender.id === chrome.runtime.id && isPanelUrl(sender.url));

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
 if (!raw || typeof raw !== "object" || (raw as {type?:unknown}).type !== "page_stop_click") return;
 const tabId = sender.tab?.id;
 void (async () => {
  for (const c of controllers.values()) {
   if (tabId != null && await c.worksOn(tabId)) { c.pauseFromPage(tabId); sendResponse({ok:true});

 return; }
  }

  sendResponse({ok:false,error:"NOT_WORKING_HERE"});
 })();

 return true;
});

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
 const msg = raw as { type?: unknown; text?: unknown } | null;
 if (sender.id !== chrome.runtime.id || (msg?.type !== EDGE_TASK_STEER && msg?.type !== EDGE_TASK_ABORT)) return;
 const tabId = sender.tab?.id;
 void (async () => {
  let target: ReturnType<typeof controller> | null = null;
  for (const c of controllers.values()) if (tabId != null && await c.worksOn(tabId)) { target = c; break; }
  target ??= selectedConversationId ? controller(selectedConversationId) : null;
  if (!target) { sendResponse({ ok: false }); return; }
  if (msg.type === EDGE_TASK_ABORT) { target.stop(); sendResponse({ ok: true }); return; }
  const text = typeof msg.text === "string" ? msg.text.trim().slice(0, 2000) : "";
  sendResponse({ ok: Boolean(text) && await target.spoken(text, undefined, undefined, true) });
 })();

 return true;
});

function pttFailureText(reply: Extract<PttReply, { ok: false }>): string {
 if (reply.reason === "empty") return "按住说话时，没有听到声音。再说一次。";

 if (reply.reason === "timeout") return "听写超时了，再说一次试试。";

 if (reply.reason === "device") return `麦克风打不开：${reply.message ?? "未知原因"}`;

 return `听写没成功：${reply.message ?? "未知原因"}`;
}

let pttTurn = 0;

chrome.runtime.onMessage.addListener((raw: Partial<PttPageMessage> | undefined, sender, sendResponse) => {
 if (!isPttPageMessage(raw) || sender.id !== chrome.runtime.id || sender.tab?.id == null) return;
 const tab = sender.tab;
 const tabId = tab.id!;
 void (async () => {
  console.debug("[ptt] background_received", raw.phase, tabId);
  if (raw.phase === "start" && !(await readVoiceDictationKey()).key) {
   console.debug("[ptt] setup_required", tabId);
   await chrome.tabs.create({ url: chrome.runtime.getURL(`settings.html?readingTab=${tabId}#labs`) });
   console.debug("[ptt] setup_opened", tabId);
   sendResponse({ ok: false, reason: "failed", message: "请先配置网页语音。" });
   return;
  }
  const command: PttCommand = { target: PTT_TARGET, phase: raw.phase };
  const releasedAt = Date.now();
  if (raw.phase === "start") { pttVoice.prepare(); pttTurn++; reading.interrupt(tabId); pttCapsule.recording(tabId); }
  const turn = pttTurn;
  const reply = await (chrome.runtime.sendMessage(command) as Promise<PttReply | undefined>).catch(() => undefined);
  const conversationId = conversationForWindow(tab.windowId);
  const conversation = controller(conversationId);

  if (turn !== pttTurn) {  }
  else if (raw.phase === "cancel") pttCapsule.closed(tabId);
  else if (!reply) {
   const text = "按住说话没有接上：助手还没启动好，稍后再试。";
   conversation.notice(text, "error");
   pttCapsule.failed(tabId, text);
  } else if (!reply.ok) {
   if (reply.reason === "permission") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("voice-permission.html") });
    pttCapsule.failed(tabId, "麦克风还没授权，已打开授权页。");
   } else if (reply.reason !== "cancelled") {
    conversation.notice(pttFailureText(reply), "error");
    pttCapsule.failed(tabId, pttFailureText(reply));
   } else {
    pttCapsule.closed(tabId);
   }
  } else if (raw.phase === "stop") {
   const pttId = `ptt-${crypto.randomUUID().slice(0, 8)}`;
   pttTiming(pttId, conversationId, "released", releasedAt);
   pttTiming(pttId, conversationId, reply.text ? "dictated" : "dictated_empty");
   if (reply.text) {
    void chrome.tabs.sendMessage(tabId, { type: READING_VOICE, phase: "heard", text: reply.text } satisfies ReadingVoiceMessage, { frameId: 0 }).catch(() => {});
    await routeSpoken(tab, conversationId, reply.text, pttId, turn);
   }
   else pttCapsule.failed(tabId, pttFailureText({ ok: false, reason: "empty" }));
  }

  sendResponse(reply ?? { ok: false, reason: "failed" });
 })().catch(error => {
  console.error("[ptt] background_failed", raw.phase, tabId, error instanceof Error ? error.message : String(error));
  pttCapsule.failed(tabId, "语音没有接上，请重新按住说话。");
  sendResponse({ ok: false, reason: "failed", message: "语音没有接上" });
 });

 return true;
});

async function translateTab(tab: { id?: number; title?: string; url?: string; windowId?: number }): Promise<boolean> {
 if (tab.id == null) return false;
 const msg: ClientMessage = { type: "page_translate", context: { tabId: tab.id, title: tab.title ?? "", url: tab.url ?? "" }, conversationId: conversationForWindow(tab.windowId) };

 for (const end = Date.now() + 5_000; Date.now() < end; await new Promise(done => setTimeout(done, 200))) if (transport.sendClientMessage(msg)) return true;

 return false;
}

chrome.commands?.onCommand.addListener((command) => {
 if (command !== "translate-page") return;
 void activeTargetTabs().then(([tab]) => { if (tab) void translateTab(tab); });
});

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
 if (!raw || typeof raw !== "object" || (raw as {type?:unknown}).type !== "page_translate_click" || sender.id !== chrome.runtime.id || !sender.tab) return;
 void translateTab(sender.tab).then(ok => sendResponse({ ok }));

 return true;
});

chrome.runtime.onMessage.addListener((raw: { type?: unknown } | undefined, sender) => {
 if (raw?.type !== PTT_WARM || sender.id !== chrome.runtime.id || sender.tab?.id == null) return;
 transport.sendClientMessage({ type: "warm_up", connection: true, conversationId: conversationForWindow(sender.tab.windowId) });
 void readVoiceDictationKey().then(({ key }) => {
  if (key) {
   pttVoice.prepare();
   return chrome.runtime.sendMessage({ target: PTT_TARGET, phase: "warm" } satisfies PttCommand);
  }
 }).catch(() => {});
});

async function routeSpoken(tab: chrome.tabs.Tab, conversationId: string, text: string, pttId: string, turn: number): Promise<void> {
 const probe: unknown = await chrome.tabs.sendMessage(tab.id!, { type: "reading_voice_probe" }, { frameId: 0 }).catch(() => null);

 if (turn !== pttTurn) return;
 const selection = probe && typeof probe === "object" && "selection" in probe && typeof probe.selection === "string" ? probe.selection.trim() : "";
 const asked = probe && typeof probe === "object" && "asked" in probe && typeof probe.asked === "string" ? probe.asked : undefined;
 const source = probe && typeof probe === "object" && "source" in probe ? probe.source : undefined;

 if (!selection) return handOffSpoken(tab, conversationId, text, pttId, undefined, turn);
 const startedAt = Date.now();
 const prefetched = reading.prefetch(tab.id!, text, source);
 const routed = reading.route(text, selection, asked);
 const early = await Promise.race([prefetched, routed]);
 const route = early ?? await routed;

 if (turn !== pttTurn) { reading.cancelPrefetch('stale'); return; }
 pttTiming(pttId, conversationId, `routed_${route}`);
 let card = false;

 if (route === "reading") {
  const answer: unknown = await chrome.tabs.sendMessage(tab.id!, { type: "reading_voice_ask", question: text }, { frameId: 0 }).catch(() => null);

  if (turn !== pttTurn) return;
  card = !!answer && typeof answer === "object" && "ok" in answer && answer.ok === true;
 }

 console.info("[reading] voice_route", JSON.stringify({ pttId, route, card, ms: Date.now() - startedAt }));

 if (card) return pttCapsule.dismiss(tab.id!);
 reading.cancelPrefetch(route === "task" ? "task" : "card_failed");

 return handOffSpoken(tab, conversationId, text, pttId, selection, turn);
}

async function handOffSpoken(tab: chrome.tabs.Tab, conversationId: string, text: string, pttId?: string, selection?: string, turn?: number): Promise<void> {
 const context: PageContext = { tabId: tab.id!, title: tab.title ?? "", url: tab.url ?? "", ...(selection ? { selection: { text: selection.slice(0, 2000) } } : {}) };
 const handed = await controller(conversationId).spoken(text, context);

 if (turn !== undefined && turn !== pttTurn) return;

 if (handed) {
  if (pttId) pttTiming(pttId, conversationId, "handed");
  pttCapsule.handedOff(tab.id!, conversationId, text, pttId);
 }
 else pttCapsule.failed(tab.id!, "这句话没交给助手：助手没连上。", text);
}

chrome.runtime.onMessage.addListener((raw: Partial<PttCapsuleAction> | Partial<PttLevelMessage> | undefined, sender) => {
 if (sender.id !== chrome.runtime.id) return;

 if (raw?.type === PTT_LEVEL && typeof raw.level === "number") { pttCapsule.level(raw.level); return; }

 if (raw?.type !== "ptt_capsule_action" || sender.tab?.id == null) return;
 const tab = sender.tab;

 if (raw.action === "closed") pttCapsule.closed(tab.id!);

 if (raw.action === "hush") pttCapsule.hush();

 if (raw.action === "stop") {
  if (pttCapsule.tabId() !== tab.id) return;
  controller(pttCapsule.conversationId() ?? conversationForWindow(tab.windowId)).stop();
 }

 if (raw.action === "resend" && raw.text) void handOffSpoken(tab, conversationForWindow(tab.windowId), raw.text);
});

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
 if (!raw || typeof raw !== "object" || (raw as {type?:unknown}).type !== "handback_click") return;
 void (async () => {
  const owner = sender.tab?.id == null ? undefined : getControlBannerOwner(sender.tab.id);

  if (!owner) { sendResponse({ok:false,error:"CONTROL_BANNER_EXPIRED"});

 return; }

  await controller(owner).handback();
  sendResponse({ok:true});
 })();

 return true;
});

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
 if (!raw || typeof raw !== "object" || (raw as {type?:unknown}).type !== "cross_page_click") return;
 const asked = (raw as { tabId?: unknown }).tabId;
 const target = (typeof asked === "number" && Number.isInteger(asked) ? asked : null) ?? workingTabBehindPill(sender.tab?.id);

 if (target == null || target === sender.tab?.id) { sendResponse({ok:false,error:"NO_WORKING_TAB"});

 return; }

 void (async () => {
   try {
     const tab = await chrome.tabs.get(target);

     if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
     await chrome.tabs.update(target, { active: true });
     sendResponse({ ok: true });
   } catch {
     sendResponse({ ok: false, error: "TAB_GONE" });
   }
 })();

 return true;
});

let historyPruneTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleHistoryPrune(): void {
 if (historyPruneTimer) return;
 historyPruneTimer = setTimeout(() => {
  historyPruneTimer = undefined;
  void pruneStoredHistory(MAX_STORED_HISTORY_KEYS).catch(error => { console.error("[sideagent] 历史清理失败", error); });
 }, HISTORY_PRUNE_DELAY_MS);
}

async function pruneStoredHistory(keep: number): Promise<void> {
 const all = await chrome.storage.local.get(null);

 const records = Object.keys(all)
  .filter(key => key.startsWith(HISTORY_PREFIX))
  .map(key => ({ key, updatedAt: historyUpdatedAt(all[key]) }));

 const drop = historyKeysToDrop(records, keep);

 if (drop.length) await chrome.storage.local.remove(drop);
}

let changingHistory = false;

async function changeHistory(action: () => Promise<void>): Promise<void> {
 if (changingHistory) throw new Error("正在更新聊天记录，请稍后重试。");
 changingHistory = true;
 try {
  await Promise.all([...controllers.values()].map(c => c.ready));
  if (busyConversations.size || [...controllers.values()].some(c => c.running())) throw new Error("有任务正在进行，请先停止任务再删除。");
  await action();
 } finally {
  changingHistory = false;
 }
}

async function updateHostHistory(replacement?: { conversationId: string; windowStart?: number; turns: import("../../../shared/protocol.js").ChatTurn[] }) {
 if (!await transport.ensureInprocPort(4_000)) throw new Error("会话尚未连接，请稍后重试。");
 const requestId = crypto.randomUUID();
 const wait = new Promise<Extract<ServerMessage, { type: "conversations_cleared" }> | null>(resolve => {
  const timer = setTimeout(() => {
   pendingClearChat.delete(requestId);
   resolve(null);
  }, CLEAR_CHAT_TIMEOUT_MS);

  pendingClearChat.set(requestId, msg => {
   clearTimeout(timer);
   resolve(msg);
  });
 });

 const sent = transport.sendClientMessage(replacement
   ? { type: "conversation_replace_history", requestId, ...replacement }
   : { type: "conversations_clear", requestId });
 if (!sent) {
  pendingClearChat.delete(requestId);
  throw new Error("会话尚未连接，请稍后重试。");
 }
 const reply = await wait;
 if (!reply) throw new Error("还未收到删除结果，请重新打开侧栏核对。");
 if (!reply.ok) throw new Error(reply.error || "无法更新聊天记录。");
 return reply;
}

async function clearStoredChatKeys(): Promise<void> {
 const [local, session] = await Promise.all([chrome.storage.local.get(null), chrome.storage.session.get(null)]);
 const localKeys = Object.keys(local).filter(key =>
  key.startsWith(HISTORY_PREFIX)
  || key.startsWith("sideagent_conversation_draft:")
  || key.startsWith("sideagent_conversation_draft_attachments:")
  || key === "selectedConversationId"
  || key === "sideagent_open_threads_hidden",
 );
 const sessionKeys = Object.keys(session).filter(key =>
  key.startsWith(HISTORY_PREFIX)
  || key.startsWith("controlGate:")
  || key === ASK_STORE || key === NUDGE_DRAFT_KEY
  || key === "selectedConversationId",
 );

 await Promise.all([
  localKeys.length ? chrome.storage.local.remove(localKeys) : Promise.resolve(),
  sessionKeys.length ? chrome.storage.session.remove(sessionKeys) : Promise.resolve(),
 ]);
}

async function clearAllChatHistory(): Promise<void> {
 if (historyPruneTimer) {
  clearTimeout(historyPruneTimer);
  historyPruneTimer = undefined;
 }

 const reply = await updateHostHistory();

 for (const c of controllers.values()) c.clearHistory();
 await navigator.locks.request(DRAFT_GENERATION, async () => {
  await chrome.storage.session.set({ [DRAFT_GENERATION]: crypto.randomUUID() });
  await clearStoredChatKeys();
 });
 clearConversationTitles();
 selectedConversationId = "default";
 setVisibleConversationId("default");

 for (const port of connectedPanels) panelSelection.set(port, "default");
 const now = Date.now();
 conversationSummaries = reply?.conversations?.length
  ? reply.conversations
  : [{ id: "default", title: "新会话", mode: "act", state: "idle", createdAt: now, updatedAt: now }];
 controller("default").clearHistory();

 for (const port of connectedPanels) {
  try {
   port.postMessage({
    kind: "chat_history_cleared",
    conversations: conversationSummaries,
    selectedConversationId: "default",
   } satisfies BgToPanel);
  } catch {  }
 }
}

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
 if (sender.id !== chrome.runtime.id || !raw || typeof raw !== "object" || (raw as { type?: unknown }).type !== CLEAR_CHAT_HISTORY) return;
 if (sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL("settings.html")) return;
 void changeHistory(clearAllChatHistory).then(
  () => sendResponse({ ok: true }),
  error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
 );

 return true;
});

void (async () => {
 try {
  const [stored, local] = await Promise.all([chrome.storage.session.get(null), chrome.storage.local.get(null)]);
  selectedConversationId = validConversationId(local.selectedConversationId) ? local.selectedConversationId : validConversationId(stored.selectedConversationId) ? stored.selectedConversationId : "default";
  setVisibleConversationId(selectedConversationId);
  controller("default");

  for (const key of Object.keys({...stored,...local})) if (key.startsWith(HISTORY_PREFIX)) controller(key.slice(HISTORY_PREFIX.length));
  controller(selectedConversationId);
  await pruneStoredHistory(MAX_STORED_HISTORY_KEYS);
 } catch (error) {
  console.error("[sideagent] 启动恢复失败，仍继续连接", error);
 }

 transport.start();
 installContinuationWakeup(() => transport.wake());
})();

const busyConversations = new Set<string>();
const checkingConversations = new Set<string>();

function noteRunSettle(conversationId: string, change: { busy?: boolean; checking?: boolean }): void {
  if (change.busy !== undefined) (change.busy ? busyConversations.add(conversationId) : busyConversations.delete(conversationId));

  if (change.checking !== undefined) (change.checking ? checkingConversations.add(conversationId) : checkingConversations.delete(conversationId));

  if (!busyConversations.size && !checkingConversations.size) detachSoon();
}

function createConversationController(conversationId: string) {
const key = (sid: string = LEAD_SESSION_ID) => executionKey(conversationId, sid);
watchFillUndo(conversationId, undo => broadcast({ kind: "fill_undo", undo }));
const getWorkingTabId = (sid: string = LEAD_SESSION_ID) => workingTabForKey(key(sid));
const pageRefTab = async (): Promise<number | undefined> => await getWorkingTabId() ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
const setSessionClaimBlocked = (sid: string, blocked: boolean) => blockKey(key(sid), blocked);

async function statusTabId(sid: string, explicit?: unknown): Promise<number | null> {
  if (typeof explicit === "number") return explicit;
  const claimed = await getWorkingTabId(sid);

  if (claimed != null) return claimed;

  try {
    const [active] = await activeTargetTabs();

    return active?.id ?? null;
  } catch {
    return null;
  }
}

async function hidePresence(keys: string[], animated = false): Promise<void> {
  await Promise.all([animated ? leaveCursorsForSessions(keys) : hideCursorsForSessions(keys), ...keys.map(dimPage)]);
}

function emitHandoffPhase(phase: "leaving" | "user" | "rereading" | "agent"): void {
  broadcast({ kind: "handoff_phase", phase } satisfies BgToPanel);
}

const READ_TOOLS = new Set(["snapshot", "page_text", "read_element", "read_elements", "screenshot", "observe_page", "network", "video_captions"]);

const gazeTabs = new Map<string, number>();
const gazeQueue = new Map<string, Promise<void>>();

function queueGaze(k: string, step: () => Promise<void>): void {
  const next = (gazeQueue.get(k) ?? Promise.resolve()).then(step).catch(() => {});
  gazeQueue.set(k, next);
}

function gazeForRead(sid: string, name: string, params: Record<string, unknown> | undefined): void {
  const k = key(sid);
  const cid = parseExecutionKey(k).sessionId;
  let read: Parameters<typeof cursorGaze>[2] | null = null;

  if (name === "read_element" && typeof params?.target === "string") read = { kind: "element", target: params.target };
  else if (name === "read_elements" && typeof params?.selector === "string") read = { kind: "elements", selector: params.selector };

  if (!read) return;
  const view = read;
  queueGaze(k, async () => {
    const tabId = await statusTabId(sid, params?.tabId);

    if (tabId == null) return;
    const previous = gazeTabs.get(k);

    if (previous != null && previous !== tabId) await cursorGaze(previous, cid, { kind: "off" });
    gazeTabs.set(k, tabId);
    await cursorGaze(tabId, cid, view);
  });
}

function settleGaze(sid: string, kind: "rest" | "off"): void {
  const k = key(sid);
  queueGaze(k, async () => {
    const tabId = gazeTabs.get(k);

    if (tabId == null) return;

    if (kind === "off") gazeTabs.delete(k);
    await cursorGaze(tabId, parseExecutionKey(k).sessionId, { kind });
  });
}

async function setCursorStatus(sid: string, state: CursorStatusState, explicitTabId?: unknown): Promise<void> {
  const tabId = await statusTabId(sid, explicitTabId);

  if ((state === "waiting" || state === "reading" || state === "translating") && statusBySession.get(sid) === "idle") return;
  await showCursorStatus({ key: key(sid), state, tabId });
}

async function applyCursorStatusEvent(
  sid: string,
  event: Extract<ServerMessage, { type: "agent_event" }>["event"],
): Promise<void> {
  switch (event.kind) {
    case "agent_start":
      resumeCursorStatus(key(sid));
      void retireExecutionFeedback();
      await setCursorStatus(sid, "waiting");

      return;
    case "tool_start": {
      const name = event.name;

      if (READ_TOOLS.has(name) || isWriteTool(name)) void statusTabId(sid, event.params?.tabId).then(tabId => glowPage(key(sid), tabId));

      if (name === "page_translation" && event.params?.action === "translate") {
        await setCursorStatus(sid, "translating", event.params?.tabId);

        return;
      }

      if (READ_TOOLS.has(name)) {
        gazeForRead(sid, name, event.params as Record<string, unknown> | undefined);
        await setCursorStatus(sid, "reading", event.params?.tabId);

        return;
      }

      if (name === "click" || name === "fill" || name === "hover" || name === "mark" || name === "guide_step") {
        await clearCursorStatus(key(sid));
      }

      return;
    }

    case "tool_end":
      settleGaze(sid, "rest");
      await setCursorStatus(sid, "waiting");

      return;
    case "agent_end":
      settleGaze(sid, "off");
      void dimPage(key(sid));
      await setCursorStatus(sid, "done");

      return;
    case "error":
      settleGaze(sid, "off");
      void dimPage(key(sid));
      await setCursorStatus(sid, "failed");

      return;
    default:
      return;
  }
}

async function getWorkingTabMap() {
 const map = await allWorkingTabs();

 return Object.fromEntries(Object.entries(map).filter(([k]) => parseExecutionKey(k).conversationId === conversationId).map(([k,v]) => [parseExecutionKey(k).sessionId,v]));
}

const panels = new Set<chrome.runtime.Port>();
const panelHistory = new PanelHistory();
const goneRetries = new Map<string, number>();
const historyKey = `${HISTORY_PREFIX}${conversationId}`;

async function cleanHistoryArea(area: chrome.storage.StorageArea): Promise<void> {
 const stored = await area.get(null);
 const cleaned: Record<string, unknown> = {};

 for (const [key, value] of Object.entries(stored)) {
  if (!key.startsWith(HISTORY_PREFIX)) continue;
  const next = cleanStoredHistory(value);

  if (JSON.stringify(next) !== JSON.stringify(value)) cleaned[key] = next;
 }

 if (Object.keys(cleaned).length) await area.set(cleaned);
}

const historyReady = Promise.all([cleanHistoryArea(chrome.storage.local), cleanHistoryArea(chrome.storage.session)]).catch(error => { console.error("[sideagent] 旧历史清理失败", error); }).then(() => chrome.storage.local.get(historyKey)).then(async got => {
 panelHistory.restore(got[historyKey] ?? (await chrome.storage.session.get(historyKey))[historyKey]);
}).catch(() => {});

let historyFlushTimer: ReturnType<typeof setTimeout> | undefined;

function hasPersistableHistory(): boolean {
 return panelHistory.since().some(entry => !(entry.item.kind === "server" && entry.item.msg.type === "status"));
}

function flushHistory() {
 void saveHistory().catch(error => console.error("[sideagent] 面板历史落盘失败", error));
}

async function saveHistory() {
 if (historyFlushTimer) clearTimeout(historyFlushTimer);
 historyFlushTimer = undefined;

 const deletedDeliveryIds = panelHistory.deletedDeliveries();

 if (!hasPersistableHistory() && !deletedDeliveryIds.length) {
  await Promise.all([chrome.storage.local.remove(historyKey), chrome.storage.session.remove(historyKey)]);

  return;
 }
 const stored: StoredPanelHistory = {
  updatedAt: Date.now(),
  entries: panelHistory.persistWindow(HISTORY_PERSIST_BUDGET_BYTES),
  seqFloor: panelHistory.seqFloor(),
  ...(deletedDeliveryIds.length ? { deletedDeliveryIds } : {}),
 };
 await chrome.storage.local.set({[historyKey]:stored});
 scheduleHistoryPrune();
}

function clearHistory(): void {
 if (historyFlushTimer) {
  clearTimeout(historyFlushTimer);
  historyFlushTimer = undefined;
 }
 cancelHandbackCapture();
 cancelDrainingTakeover();

 if (exchange.pending) clearPendingControl(exchange.pending.requestId);

 if (remoteControl) {
  clearTimeout(remoteControl.timer);
  const currentRemote = remoteControl;
  remoteControl = null;
  currentRemote.settle();
 }

 const sessions = new Set<string>([LEAD_SESSION_ID, ...statusBySession.keys(), ...(team.view()?.members.map(member => member.sessionId) ?? [])]);
 for (const sid of sessions) setSessionClaimBlocked(sid, false);
 void memberTabIds().then(ids => hideControlBannersForOwner(conversationId, ids)).catch(() => {});
 void hidePresence([...sessions].map(key)).catch(() => {});

 gate.abort();
 team.clear();
 handoffAsk = null;
 epochRunId = undefined;
 executionEpochs.clear();
 abortedRuns.clear();
 resetFillUndo(conversationId);
 panelHistory.clear();
 goneRetries.clear();
 lastTaskViews.delete(conversationId);
 lastStatus = "idle";
 statusBySession.clear();
 activityBySession.clear();
 noteRunSettle(conversationId, { busy: false, checking: false });
 void chrome.storage.session.remove(CONTROL_STORE).catch(() => {});
}

let lastConn: { state: ConnState; transport?: TransportKind; detail?: string } = { state: "connecting" };
let lastHelloOk: { version: number; model?: string; models?: ModelOption[]; features?: HostFeatures } | null = null;
let lastStatus: AgentRunState = "idle";
const statusBySession = new Map<string, AgentRunState>();
const executionEpochs=new Map<string,number>();
let epochRunId:string|null|undefined;
const abortedRuns=new Set<string>();
let abortDrain:Promise<void>=Promise.resolve();
let remoteControl:{request:Extract<ServerMessage,{type:'task_control'}>;timer:ReturnType<typeof setTimeout>;abortAck?:(ok:boolean)=>void;settled:Promise<void>;settle:()=>void}|null=null;
const activityBySession = new Map<string, TeamMemberActivity>();
const gate = new ControlGate();
let team = new TeamControl();
const CONTROL_STORE = `controlGate:${conversationId}`;
const CONTROL_TIMEOUT_MS = 10_000;
const STEP_STILL_RUNNING = "助手手上的一步超过 10 秒还没结束，这一页可能还会被它改动。";
let controlRequestSeq = 0;
let handbackCaptureSeq = 0;

type PendingControl =
  | {
      action: "takeover";
      requestId: string;
      generation: number;
      groupId?: string;
      pageTabId?: number;
      fallbackStatus: AgentRunState;
      timeout: PendingControlTimeout;
    }
  | {
      action: "handback";
      requestId: string;
      tabId: number;
      timeout: PendingControlTimeout;
    };

type TakeoverWait = { settled: Promise<void>; finish(): void; undo?: () => void };
type ControlExchange =
  | { phase: "idle" }
  | { phase: "reading_handback"; token: number }
  | { phase: "draining"; wait: TakeoverWait }
  | { phase: "takeover"; wait: TakeoverWait; request: Extract<PendingControl, { action: "takeover" }> }
  | { phase: "handback"; request: Extract<PendingControl, { action: "handback" }> };

const exchange = {
  state: { phase: "idle" } as ControlExchange,
  get captureToken(): number | null { return this.state.phase === "reading_handback" ? this.state.token : null; },
  get pending(): PendingControl | null { return "request" in this.state ? this.state.request : null; },
  get wait(): TakeoverWait | null { return "wait" in this.state ? this.state.wait : null; },
};

function ownsTakeover(wait: TakeoverWait): boolean { return exchange.wait === wait; }

function cancelDrainingTakeover(): void {
  if (exchange.state.phase !== "draining") return;
  const { wait } = exchange.state;
  exchange.state = { phase: "idle" };
  wait.undo?.();
  wait.finish();
}

function beginTakeoverWait(): TakeoverWait {
  let finish!: () => void;
  const settled = new Promise<void>(resolve => { finish = resolve; });
  const wait = { settled, finish };
  exchange.state = { phase: "draining", wait };
  return wait;
}

function cancelTakeover(pending: Extract<PendingControl, {action:"takeover"}>) {
 if (pending.pageTabId != null) {
  for (const member of team.view()?.members ?? []) { gate.releaseSession(member.sessionId); setSessionClaimBlocked(member.sessionId, false); }
 } else gate.cancelTakeover(pending.generation);
 emitHandoffPhase("agent");
}

function nextControlRequestId(action: "takeover" | "handback"): string {
  controlRequestSeq += 1;

  return `${action}-${Date.now()}-${controlRequestSeq}`;
}

function cancelHandbackCapture(): void {
  handbackCaptureSeq += 1;
  if (exchange.state.phase === "reading_handback") exchange.state = { phase: "idle" };
}

function persistControl(): void {
  const snap = {...snapshotControl(gate, lastStatus, team.view()), runId: epochRunId ?? null};
  void chrome.storage.session.set({ [CONTROL_STORE]: snap }).catch(() => {
  });
}

let handoffAsk: string | null = null;

function teamBannerView() {
  const view = team.view();
  const ask = handoffAsk ? { ask: handoffAsk } : {};

  if (!view) return { status: "现在归你", action: "继续", actionEnabled: true, ...ask };
  const owner = teamOwnerBanner(view);

  return {
    ...owner,
    ...ask,
    members: view.members.map((m) => ({
      id: m.sessionId,
      initial: m.role === "lead" ? "L" : displayNameFor(m.sessionId).slice(0, 1).toUpperCase(),
      color: m.role === "lead" ? LEAD_COLOR : displayColor(m.sessionId),
    })),
  };
}

const isWorkingTabId = (tabId: number | undefined): tabId is number => typeof tabId === "number";

function clearTeam(): void {
  team.clear();
  persistControl();
  broadcastVisibleServer({ type: "team_status", team: null });
}

function emitTeam(): void {
  const view = team.view();

  if (!view || view.members.length === 0 && view.phase !== "aborted") return;
  const status: Extract<ServerMessage, { type: "team_status" }> = { type: "team_status", team: view };

  if (epochRunId) status.runId = epochRunId;
  broadcastVisibleServer(status);
}

function memberActivityForTakeover(phase: TeamMemberPhase, activity?: TeamMemberActivity): TeamMemberActivity {
  if (activity) return activity;

  if (phase === "waiting_message") return "waiting_message";

  if (phase === "waiting_tool") return "waiting_tool";

  return "running";
}

function freezeMemberForTakeover(member: TeamMemberView): TeamFrozenMember {
  return {
    sessionId: member.sessionId,
    role: member.role,
    activity: memberActivityForTakeover(member.phase, member.activity),
    tabId: member.tabId,
    title: member.title,
    url: member.url,
  };
}

async function localActiveMembers() {
  const statuses = [...statusBySession.entries()] as [string, AgentRunState][];

  if (!statusBySession.has(LEAD_SESSION_ID) && lastStatus !== "idle") {
    statuses.push([LEAD_SESSION_ID, lastStatus]);
  }

  const inflightSessionIds = gate.inflightSessionIds();
  const workingTabs = await getWorkingTabMap();

  const activeIds = new Set([
    ...statuses.flatMap(([id, state]) => state === "running" || state === "user" ? [id] : []),
    ...inflightSessionIds,
  ]);

  const tabIds = [...activeIds].flatMap((sessionId) => {
    const tabId = workingTabs[sessionId];

    return isWorkingTabId(tabId) ? [tabId] : [];
  });

  const tabs = (
    await Promise.all(
      [...new Set(tabIds)].map(async (tabId) => {
        try {
          const tab = await chrome.tabs.get(tabId);

          return { id: tabId, title: tab.title ?? "", url: tab.url ?? "" };
        } catch {
          return null;
        }
      }),
    )
  ).filter((tab): tab is { id: number; title: string; url: string } => tab !== null);

  return mergeActiveMembersForTakeover({
    statuses,
    activities: activityBySession,
    inflightSessionIds,
    workingTabs,
    tabs,
  });
}

async function memberTabIds(): Promise<number[]> {
  const map = await getWorkingTabMap();
  const sessions = team.view()?.members.map((m) => m.sessionId) ?? [LEAD_SESSION_ID];
  const ids: number[] = [];

  for (const sid of sessions) {
    const id = map[sid];

    if (typeof id === "number") ids.push(id);
  }

  return ids;
}

async function hydrateControl(): Promise<void> {
  try {
    const got = await chrome.storage.session.get(CONTROL_STORE);
    const saved = got[CONTROL_STORE] as {runId?: string | null} | undefined;
    epochRunId = saved?.runId ?? null;
    const applied = applyControlSnapshot(gate, got[CONTROL_STORE], team);
    lastStatus = applied.lastStatus;

    if (applied.restoredUser || teamHeld()) {
      lastStatus = "user";
      statusBySession.set(LEAD_SESSION_ID, "user");

      for (const m of team.view()?.members ?? []) statusBySession.set(m.sessionId, m.phase === "restored" ? "running" : "user");

      void showUserControlGuarded();
    } else {
      try {
        const { tab } = await getActiveTab();

        if (conversationId === "default") await hideUserControlBanners(tab?.id);
      } catch {
      }
    }
  } catch {
  }
}

const controlReady = hydrateControl();

function handleConnState(state: ConnState, transport: TransportKind | undefined, detail?: string): void {
  lastConn = { state, transport, detail };

  if(state!=='connected'&&remoteControl)finishRemoteControl(false,'连接中断，页面控制结果尚无法确认。',true);

  if (state !== "connected" && teamHeld() && !gate.isUser() && !exchange.pending) {
    persistControl();
    broadcast({kind:"conn",state,transport,detail});

    return;
  }

  if (state !== "connected") {
    cancelHandbackCapture();
    const pendingAction = exchange.pending?.action ?? null;

    const lostPending = onUplinkLostDuringControl({
      owner: gate.control,
      draining: gate.isDraining,
      pendingAction,
    });

    if (exchange.pending?.action === "takeover" && !lostPending.cancelTakeover) {
      exchange.pending.timeout.pause();
    }

    if (exchange.pending && lostPending.cancelTakeover) {
      const pending = clearPendingControl(exchange.pending.requestId);

      if (pending?.action === "takeover") {
        cancelTakeover(pending);
        clearTeam();
      }

      emitNotice(
        pending?.action === "handback"
          ? "连接中断，交还没有完成，页面仍归你。"
          : "连接中断，接管没有完成。",
        "error",
      );
    } else if (exchange.pending?.action === "handback") {
      emitNotice("连接中断，交还没有完成，页面仍归你。", "error");
    }

    lastHelloOk = null;
    lastModelInfo = null;

    const lost = lostPending.abortGate
      ? uplinkLostWhileHeld(gate.control)
      : { abortGate: false, hideBanner: false, lastStatus: lostPending.lastStatus };

    if (lost.abortGate) {
      statusBySession.clear();
      activityBySession.clear();
      lastStatus = lost.lastStatus;
      gate.abort();
      persistControl();
      void memberTabIds().then(ids => hideControlBannersForOwner(conversationId, ids));
    } else {
      lastStatus = lost.lastStatus;

      if (gate.isUser() || gate.isDraining) statusBySession.set(LEAD_SESSION_ID, lastStatus);
      persistControl();
    }
  } else if (teamHeld() || gate.isUser() || gate.isDraining || exchange.pending?.action === "takeover") {
    const view = team.view();
    const requestId = exchange.pending?.action === "takeover" ? exchange.pending.requestId : nextControlRequestId("takeover");

    if (exchange.pending?.action === "takeover") exchange.pending.timeout.arm();
    const takeover: Extract<ClientMessage, { type: "takeover" }> = { type: "takeover", requestId };

    if (view) {
      takeover.groupId = view.groupId;
      takeover.generation = view.generation;
      takeover.members = view.members.map(freezeMemberForTakeover);
    }

    uplink.sendClientMessage(takeover);
    emitLocalStatus(gate.isUser() ? "user" : lastStatus);
    void showUserControlGuarded();
  }

  broadcast({ kind: "conn", state, transport, detail });
}

let lastModelInfo: Extract<ServerMessage, { type: "model_info" }> | null = null;

function broadcast(msg: BgToPanel): void {
  msg = { ...msg, conversationId } as BgToPanel;

  if (msg.kind === "server") msg = { ...msg, msg: { ...msg.msg, conversationId } };

  for (const panel of panels) {
    try {
      panel.postMessage(msg);
    } catch {
    }
  }
}

function recordAndBroadcastHistory(item: Parameters<PanelHistory["record"]>[0]): ReturnType<PanelHistory["record"]> {
  const entry = panelHistory.record(item);

  if (item.kind === "user" || (item.kind === "server" && item.msg.type === "status" && item.msg.state === "idle")) flushHistory();
  else if (!historyFlushTimer) historyFlushTimer = setTimeout(flushHistory, 100);
  broadcast({ kind: "history", entries: [entry] });

  return entry;
}

function broadcastVisibleServer(msg: PanelHistoryServerMessage): void {
  msg = { ...msg, conversationId };

  if (panelHistory.isSuppressed({ kind: "server", msg })) return;
  recordAndBroadcastHistory({ kind: "server", msg });
}

function emitNotice(message: string, kind: "notice" | "error" = "notice"): void {
  broadcastVisibleServer({ type: "agent_event", event: { kind, message } });
}

const lastTaskViews = new Map<string, Extract<ServerMessage, { type: "task_view" }>["view"]>();

function teamHeld(): boolean {
  const phase = team.view()?.phase;

  return (
    gate.isUser() ||
    phase === "draining" ||
    phase === "user" ||
    phase === "restoring" ||
    phase === "partial"
  );
}

async function showUserControlGuarded(tabId?: number): Promise<void> {
  if (!teamHeld()) return;
  const generation = gate.gen;
  const ids = await memberTabIds();

  if (tabId != null) ids.push(tabId);
  await showTeamControlBanners(ids, teamBannerView(), conversationId);

  if (!teamHeld() || gate.gen !== generation) {
    await hideControlBannersForOwner(conversationId, tabId != null ? [tabId] : []);
  }
}

function clearPendingControl(requestId: string): PendingControl | null {
  if (!exchange.pending || exchange.pending.requestId !== requestId) return null;
  const pending = exchange.pending;
  exchange.wait?.finish();
  exchange.state = { phase: "idle" };
  pending.timeout.clear();

  return pending;
}

function failPendingControl(requestId: string, reason: string): void {
  const pending = clearPendingControl(requestId);

  if (!pending) return;

  if (pending.action === "takeover") {
    cancelTakeover(pending);
    clearTeam();
    emitLocalStatus(pending.fallbackStatus);
    void hideControlBannersForOwner(conversationId, pending.pageTabId != null ? [pending.pageTabId] : []);
  } else {
    emitLocalStatus("user");
    emitHandoffPhase("user");
    void showUserControlGuarded(pending.tabId);
  }

  emitNotice(reason, "error");
}

function handleControlResult(msg: Extract<ServerMessage, { type: "control_result" }>): void {
  if (!exchange.pending || exchange.pending.requestId !== msg.requestId || exchange.pending.action !== msg.action) return;
  const pending = clearPendingControl(msg.requestId);

  if (!pending) return;

  if (!msg.ok) {
    if (pending.action === "takeover") {
      cancelTakeover(pending);
      clearTeam();
      emitLocalStatus(msg.state === "running" ? "running" : "idle");
      void hideControlBannersForOwner(conversationId, pending.pageTabId != null ? [pending.pageTabId] : []);
    } else {
      emitLocalStatus("user");
      emitHandoffPhase("user");
      void showUserControlGuarded(pending.tabId);
    }

    emitNotice(msg.reason ?? `${msg.action === "takeover" ? "接管" : "交还"}没有被助手接受。`, "error");

    return;
  }

  if (pending.action === "takeover") {
    if (msg.team) {
      const acc = acceptIncomingTeam({
        incoming: msg.team,
        local: team.view(),
        pendingRequestId: pending.requestId,
        resultRequestId: msg.requestId,
      });

      if (!acc.accept) {
        emitNotice("接管确认已过期，已忽略。", "error");

        return;
      }
    }

    const memberIds = (msg.team?.members ?? team.view()?.members ?? []).map((m) => m.sessionId);

    if (msg.state !== "user" || (pending.pageTabId == null && !gate.commitTakeover(pending.generation, memberIds))) {
      cancelTakeover(pending);
      clearTeam();
      emitLocalStatus(pending.fallbackStatus);
      void hideControlBannersForOwner(conversationId, pending.pageTabId != null ? [pending.pageTabId] : []);
      emitNotice("接管没有完成。页面控制没有改变。", "error");

      return;
    }

    if (msg.team) team.hydrate(msg.team);
    else {
      for (const m of team.view()?.members ?? []) team.markDrained(m.sessionId);
      team.commitUser(team.view()?.generation ?? pending.generation);
    }

    for (const m of team.view()?.members ?? []) statusBySession.set(m.sessionId, "user");
    emitLocalStatus("user");
    emitTeam();
    emitHandoffPhase("user");
    void showUserControlGuarded();

    return;
  }

  if (msg.team) {
    const acc = acceptIncomingTeam({
      incoming: msg.team,
      local: team.view(),
      pendingRequestId: pending.requestId,
      resultRequestId: msg.requestId,
    });

    if (!acc.accept) {
      emitNotice("交还确认已过期，已忽略。", "error");
      emitLocalStatus("user");
      void showUserControlGuarded(pending.tabId);

      return;
    }

    team.hydrate(msg.team);
  }

  const view = team.view();
  const anyRestored = view?.members.some((m) => m.phase === "restored") ?? msg.state === "running";
  const allRestored = view?.phase === "restored";

  if (!msg.ok && !anyRestored) {
    emitLocalStatus("user");
    void showUserControlGuarded(pending.tabId);
    emitNotice(msg.reason ?? "交还没有被助手接受。", "error");
    emitTeam();

    return;
  }

  if (anyRestored && view) {
    const applied = applyMemberGates(gate, view);

    for (const m of view.members) {
      statusBySession.set(m.sessionId, m.phase === "restored" ? "running" : "user");

      if (m.phase === "restored" && m.tabId != null) setSessionClaimBlocked(m.sessionId, false);
    }

    if (applied.globalHandback || allRestored) {
      void hideControlBannersForOwner(conversationId, pending.tabId != null ? [pending.tabId] : []);
      emitLocalStatus("running");
    } else {
      emitLocalStatus("user");
      void showUserControlGuarded();
    }

    emitTeam();

    return;
  }

  emitLocalStatus("user");
  void showUserControlGuarded(pending.tabId);
  emitTeam();
}

function reconcileControlRun(): void {
  const current = conversationSummaries.find(c => c.id === conversationId);
  const nextRun = current?.runId;

  if (!nextRun || nextRun === epochRunId) return;
  const stale = !!epochRunId || team.view()?.phase === "aborted";
  executionEpochs.clear();
  epochRunId = nextRun;

  if (stale) {
    cancelHandbackCapture();
    cancelDrainingTakeover();
    if (exchange.pending) {
      const pending = clearPendingControl(exchange.pending.requestId);
      if (pending?.action === "takeover" && !gate.isUser()) cancelTakeover(pending);
    }

    team = new TeamControl();
    statusBySession.clear();
    activityBySession.clear();
    lastStatus = gate.isUser() ? "user" : current!.state;

    if (remoteControl) { clearTimeout(remoteControl.timer); remoteControl.settle(); remoteControl = null; }

    if (!gate.isUser()) void hideControlBannersForOwner(conversationId);
    persistControl();
  }
}

const callbacks: UplinkHandlers = {
  onServerMessage(msg) {
    reconcileControlRun();

    if (msg.type === "task_view") { lastTaskViews.set(msg.view.conversationId, msg.view); rememberTaskTab(msg.view); }
    const knownRun=conversationSummaries.find(c=>c.id===conversationId)?.runId;

    if (knownRun && msg.runId && knownRun !== msg.runId && ["team_status","control_result","status","agent_event"].includes(msg.type)) return;

    if(!msg.runId||msg.runId===knownRun)for(const [id,epoch] of Object.entries(msg.epochs??{}))executionEpochs.set(id,Math.max(epoch,executionEpochs.get(id)??0));

    if(msg.type==='task_control'){void runRemoteControl(msg);

return;}

    if(msg.type==='task_control_ack'){if(remoteControl?.request.requestId===msg.requestId)remoteControl.abortAck?.(msg.ok);

return;}

    if (msg.type === "hello_ok") {
      lastHelloOk = { version: msg.version, model: conversationId === "default" ? msg.model : lastModelInfo?.model, models: msg.models, features: msg.features };

      if (msg.models && conversationId === "default" && !lastModelInfo) lastModelInfo = { type: "model_info", model: msg.model, models: msg.models };
    } else if (msg.type === "model_info") {
      lastModelInfo = msg;
    } else if (msg.type === "team_status") {
      const incoming = msg.team;

      if (!incoming) return;
      const acc = acceptIncomingTeam({
        incoming,
        local: team.view(),
        pendingRequestId: exchange.pending?.requestId ?? null,
        resultRequestId: null,
      });

      if (!acc.accept) return;
      team.hydrate(incoming);

      if (acc.restoreUser && (gate.isDraining || exchange.pending?.action === "takeover") && !gate.isUser()) {
        const ids = incoming.members.map((m) => m.sessionId);
        const gen = exchange.pending?.action === "takeover" ? exchange.pending.generation : gate.gen;

        if (gate.commitTakeover(gen, ids) || gate.isUser()) {
          if (exchange.pending?.action === "takeover") clearPendingControl(exchange.pending.requestId);

          for (const m of incoming.members) statusBySession.set(m.sessionId, "user");
          emitLocalStatus("user");
          void showUserControlGuarded();
        }
      }

      if (incoming.phase === "restoring" || incoming.phase === "partial" || incoming.phase === "restored") {
        const progress = reconcileTeamProgress(gate, incoming);

        for (const [sessionId, memberState] of progress.statuses) statusBySession.set(sessionId, memberState);

        for (const member of incoming.members) if (member.phase === "restored" && member.tabId != null) setSessionClaimBlocked(member.sessionId, false);

        lastStatus = aggregateRunState(statusBySession.values());
        persistControl();

        if (progress.hideBanners) void memberTabIds().then((ids) => hideControlBannersForOwner(conversationId, ids));
        else void showUserControlGuarded();
        emitTeam();
      }

      if(remoteControl?.request.action==='resume'){
        const current=team.view();

        if(current?.phase==='restored')finishRemoteControl(true);
        else if(current?.phase==='partial'&&!current.members.some(m=>m.phase==='restoring'))finishRemoteControl(false,'有的页面没有交还成功。看一下还在暂停的页面。',false,current.members.some(m=>m.phase==='restored'));
      }
    } else if (msg.type === "control_result") {
      handleControlResult(msg);

      if(remoteControl?.request.requestId===msg.requestId){
        const view=team.view();

        if(remoteControl.request.action==='resume'&&msg.ok&&view?.members.some(m=>m.phase==='restoring'))return;
        const pauseApplied=remoteControl.request.scope==='page'?view?.phase==='user'&&view.members.every(m=>gate.isSessionBlocked(m.sessionId)):gate.isUser()&&view?.phase==='user';
        const ok=msg.ok&&(remoteControl.request.action==='pause'?pauseApplied:view?.phase==='restored'&&!gate.isUser());
        finishRemoteControl(ok,msg.reason??(ok?undefined:'页面控制尚未完整生效。'),false,!ok&&!!view?.members.some(m=>m.phase==='restored'));
      }

      return;
    } else if (msg.type === "status") {
      if (exchange.pending && (msg.sessionId == null || msg.sessionId === LEAD_SESSION_ID)) {
        return;
      }

      if (gate.isSessionBlocked(msg.sessionId ?? LEAD_SESSION_ID) && msg.state !== "user") {
        const member = team.member(msg.sessionId ?? LEAD_SESSION_ID);

        if (member && member.phase !== "restored") return;

        if (!member) return;
      }

      const sid = msg.sessionId ?? LEAD_SESSION_ID;
      statusBySession.set(sid, msg.state);

      if (msg.state === "running") activityBySession.set(sid, "running");
      else if (msg.state === "idle") activityBySession.delete(sid);
      lastStatus = aggregateRunState(statusBySession.values());
      persistControl();
      noteRunSettle(conversationId, msg.state === "running" ? { busy: true, checking: false } : { busy: lastStatus !== "idle" });

      if (msg.state === "idle") commitTrail(key(sid));

      if (msg.state === "running") {
        resumeCursorStatus(key(sid));
        void retireExecutionFeedback();
        void setCursorStatus(sid, "waiting");
      } else if (msg.state === "user") {
        void suppressCursorStatus(key(sid));
      } else if (msg.state === "idle") {
        void clearAmbientCursorStatus(key(sid));
        void dimPage(key(sid));
      }
    } else if (msg.type === "agent_event") {
      const sid = msg.sessionId ?? LEAD_SESSION_ID;

      if (msg.event.kind === "goal_check") noteRunSettle(conversationId, { checking: msg.event.status === "checking" && !msg.event.pageRead });

      if (msg.event.kind === "tool_start") {
        activityBySession.set(sid, msg.event.name === "await_message" ? "waiting_message" : "waiting_tool");
      } else if (msg.event.kind === "tool_end") {
        activityBySession.set(sid, "running");

        if (msg.event.name === "click" || msg.event.name === "fill" || msg.event.name === "hover") {
          const plate = takeLastActionTarget();

          if (plate) msg.event = { ...msg.event, pageTarget: plate };
        }
      }

      if (msg.event.kind === "execution_feedback") {
        const feedback = msg.event.feedback;
        void showExecutionFeedback(feedback).then(shown => {
          if (!shown) emitNotice(`${feedback.text}（页面提示无法显示，已保留在侧栏）`);
        });
      }

      void applyCursorStatusEvent(sid, msg.event);

    }

    if (handleToolServerMessage(msg)) return;

    if (msg.type === "status" || msg.type === "agent_event" || msg.type === "team_status") {
      broadcastVisibleServer(msg);
    } else {
      broadcast({ kind: "server", msg });
    }
  },
  onConnState(state, transport, detail) {
    void controlReady.then(() => handleConnState(state, transport, detail));
  },
};

let userTurn = 0;

let toolsInFlight = 0;

const inFlightToolIds = new Set<string>();

const cancelledToolCalls = new Set<string>();

function handleToolServerMessage(msg: ServerMessage): boolean {
  if (msg.type === "tool_cancel") {
    if (inFlightToolIds.has(msg.id)) cancelledToolCalls.add(msg.id);

    return true;
  }

  if (msg.type !== "tool_call") return false;
  noteFillUndoRun(conversationId, msg.runId);
  inFlightToolIds.add(msg.id);
  toolsInFlight += 1;
  void executeToolCall(msg.id, msg.name, msg.params, msg.sessionId, msg.programId, msg.runId, msg.epochs?.[normalizeSessionId(msg.sessionId)], msg.programDeadline).finally(() => {
    inFlightToolIds.delete(msg.id);
    cancelledToolCalls.delete(msg.id);
    toolsInFlight -= 1;
  });

  return true;
}

const uplink = {
 sendClientMessage: (msg: ClientMessage) => {
   if (msg.type === "user_message" || msg.type === "steer" || (msg.type === "task_action" && (msg.request.action === "start" || msg.request.action === "steer"))) userTurn += 1;

   if (msg.type === "user_message" || (msg.type === "task_action" && msg.request.action === "start")) resetFillUndo(conversationId);

   return transport.sendClientMessage({ ...msg, conversationId });
 },
 retry: () => transport.retry(),
};

const TABLESS_TOOLS: ReadonlySet<string> = new Set(["open_tab", "list_tabs", "get_active_tab", "worker_tabs", "fetch", "observe_page"]);

async function requestConfirmTab(key: string): Promise<number> {
  const tab = await resolveReadableTab(undefined, key).catch(() => null);

  if (tab?.id == null) throw Object.assign(new Error("没有能显示确认的网页，这个请求没有发出。先打开要操作的网页，再让我发；也可以改用页面上的按钮。"), { executionFact: "not_executed" as const });

  return tab.id;
}

async function executeToolCall(
  id: string,
  name: ToolName,
  params: Record<string, unknown>,
  sessionId?: string,
  programId?: string,
  runId?:string|null,
  epoch?:number,
  programDeadline?:number,
): Promise<void> {
  await controlReady;
  params = structuredClone(params);
  let pageEffectStarted = false;
  const beforeDispatch = Object.assign(async () => { checkIdentity(); await checkContinuationPage(); checkIdentity(); }, { checkNow: () => checkIdentity(), noteEffect: () => { pageEffectStarted = true; } });
  const pointerGuard = Object.assign(async () => beforeDispatch(), { checkNow: beforeDispatch.checkNow, notePointerEffect: beforeDispatch.noteEffect });
  let result: Extract<ClientMessage, { type: "tool_result" }>;
  let executionFact: import("../../../shared/protocol.js").ToolExecutionFact = "not_executed";
  const sid = normalizeSessionId(sessionId);
  const programExpired = () => !!programId && programDeadlineExpired(programDeadline, Date.now());
  let operationGeneration: number | undefined;

  const checkIdentity=()=>{
    if(name==='page_translation'&&params.action==='settle')return;
    if(cancelledToolCalls.has(id))throw new Error('操作已取消，操作未执行。');
    if(programExpired())throw new Error('网页程序已超时，操作未执行。');
    const current=conversationSummaries.find(c=>c.id===conversationId)?.runId;

    if(runId&&(abortedRuns.has(runId)||current!==runId))throw new Error('原任务已停止或发生变化，操作未执行。');

    if(epoch!==undefined&&epoch<(executionEpochs.get(sid)??0))throw new Error('操作所属控制轮次已失效，操作未执行。');
    if(operationGeneration!==undefined&&(gate.gen!==operationGeneration||!gate.canLand(name,sid,params)||workerTabControl.isStopped(key(sid))))throw new Error('操作所属控制轮次已失效，操作未执行。');
  };
  const checkContinuationPage = async () => {
    const guard = params.continuationPage;
    if (guard === undefined) return;
    if (!guard || typeof guard !== 'object' || !('tabId' in guard) || !('url' in guard) || !('documentId' in guard)
      || typeof guard.tabId !== 'number' || !Number.isSafeInteger(guard.tabId) || guard.tabId !== params.tabId
      || typeof guard.url !== 'string' || typeof guard.documentId !== 'string' || !guard.documentId
      || !['snapshot','page_text','read_element','read_elements','mark','clear_marks'].includes(name)) throw new Error('持续委托的页面约束无效，操作未执行。');
    const tab = await chrome.tabs.get(guard.tabId);
    if (tab.url !== guard.url) throw new Error('委托页面已切换，操作未执行。');
    await assertSameDocument(guard.tabId, guard.documentId);
    checkIdentity();
  };

  const rememberFact = (error: unknown): void => {
    if (error && typeof error === "object" && "executionFact" in error) {
      const reported = (error as { executionFact?: import("../../../shared/protocol.js").ToolExecutionFact }).executionFact;

      if (reported) executionFact = pageEffectStarted && reported === "not_executed" ? "unknown" : reported;
    }
  };

  const attachFact = (error: unknown): void => {
    if (!error || typeof error !== "object") return;
    const existing = (error as { executionFact?: string }).executionFact;

    if (pageEffectStarted && existing === "not_executed") { Object.assign(error,{executionFact:"unknown"});

 return; }

    if (existing === "not_executed" || existing === "unknown" || existing === "executed") return;

    try { (error as { executionFact?: string }).executionFact = executionFact; } catch {  }
  };

  try {
    checkIdentity();

    const guardedHandlers: Record<string,Handler> = {
      arm_event:(p,s)=>armEvent(p,s,beforeDispatch),
      screenshot:(p,s)=>screenshot(p,s,beforeDispatch),
      hover:(p,s)=>hover(p,s,beforeDispatch),
      scroll:(p,s)=>scroll(p,s,beforeDispatch),
      mark:(p,s)=>mark(p,s,beforeDispatch),
      clear_marks:(p,s)=>clearMarks(s,p.tabId,beforeDispatch),
      page_skim:(p,s)=>pageSkimTool(p,s,beforeDispatch),
      page_transform:(p,s)=>pageTransformTool(p,s,beforeDispatch),
      switch_tab:(p,s)=>switchTab(p,s,beforeDispatch),
      navigate:(p,s)=>navigate(p,s,beforeDispatch,sendGuard.cancelled),
      open_tab:(p,s)=>openTab(p,s,beforeDispatch,sendGuard.cancelled),
      close_tab:(p,s)=>closeTab(p,s,beforeDispatch),
      download_url:(p,s)=>downloadUrl(p,s,beforeDispatch),
      fill:(p,s)=>fill(p,s,beforeDispatch,true),
      select_option:(p,s)=>selectOption(p,s,beforeDispatch),
      upload_file:(p,s)=>uploadFile(p,s,beforeDispatch),
      type_text:(p,s)=>typeText(p,s,beforeDispatch),
      double_click:(p,s)=>doubleClick(p,s,pointerGuard,true),
      accept_dialog:(p,s)=>acceptDialog(p,s,beforeDispatch),
      dismiss_dialog:(p,s)=>dismissDialog(p,s,beforeDispatch),
      page_translation:(p,s)=>pageTranslation(p,s,beforeDispatch),
      fetch:(p,s)=>reportSendClick(sendGuard, fetchUrl(p,{
        beforeDispatch,
        confirmPost: async request => confirmRequest(await requestConfirmTab(s), request, sendGuard),
        isUnverifiedNetworkApproved: origin => isNetworkOriginApproved(conversationId, origin),
        onUnverifiedNetworkApproved: origin => approveNetworkOrigin(conversationId, origin),
        onDirectPublicSuccess: host => markDirectPublicHost(conversationId, host),
        isDirectPublicHost: host => isDirectPublicHost(conversationId, host),
        confirmUnverifiedNetwork: async request => confirmUnverifiedNetwork(await requestConfirmTab(s), request, sendGuard, conversationId),
      })),
      click:(p,s)=>reportSendClick(sendGuard, click(p,s,pointerGuard,sendGuard,true)),
      guide_step:(p,s)=>guideStep(p,s,sendGuard),
      press_key:(p,s)=>reportSendClick(sendGuard, pressKeyGuarded(p,s,sendGuard,beforeDispatch)),
      js:(p,s)=>evaluateJs(p,s),
    };

    const handler = name === "observe_page"
      ? (p: Record<string,unknown>) => voiceRelay.observe(conversationId,p.token,p.mode)
      : guardedHandlers[name] ?? handlers[name];

    if (!handler) throw new Error(`未知工具: ${String(name)}`);

    if (programId && gate.isSessionBlocked(sid)) throw new Error("页面现在归你，操作未执行");
    setSessionClaimBlocked(sid, gate.isSessionBlocked(sid));
    operationGeneration = gate.gen;

    const sendGuard: SendGuard = {
      inProgram: !!programId,
      task: runId ? `${runId}\u0000${userTurn}` : undefined,
      programExpired,
      cancelled: () => {
        if (cancelledToolCalls.has(id)) return true;

        try { checkIdentity(); } catch { return true; }

        return gate.gen !== operationGeneration || gate.isSessionBlocked(sid) || workerTabControl.isStopped(key(sid));
      },
      waiting: (on, guide, send) => { uplink.sendClientMessage({ type: "tool_waiting_user", id, waiting: on, ...(guide ? { guide } : {}), ...(send ? { send } : {}) }); },
    };

    const execute = async () => {
      checkIdentity();
      await checkContinuationPage();

      if(gate.gen!==operationGeneration)throw new Error('操作所属控制轮次已失效，操作未执行。');

      if (!TABLESS_TOOLS.has(name)) await assertTargetTabOpen(typeof params.tabId === "number" ? params.tabId : undefined, key(sid));
      await guardToolAccess(name, key(sid), typeof params.tabId === "number" ? params.tabId : undefined);
      checkIdentity();

      if (['snapshot', 'page_text', 'read_element', 'read_elements', 'screenshot', 'js'].includes(name)) {
        const target = await resolveReadableTab(typeof params.tabId === 'number' ? params.tabId : undefined, key(sid));
        if (isRestrictedPage(target.url)) throw new RestrictedPageError(target.id ?? null, target.url ?? '');
      }

      if(gate.gen!==operationGeneration)throw new Error('操作所属控制轮次已失效，操作未执行。');

      if (workerTabControl.isStopped(key(sid))) throw new Error("worker 已停止，操作未执行");

      return gate.run(id, name, async () => {
        await assertBrowserDecision(key(sid),name,params);
        checkIdentity();

        if(gate.gen!==operationGeneration||workerTabControl.isStopped(key(sid)))throw new Error('操作所属控制轮次已失效，操作未执行。');
        executionFact = "unknown";

        try {
          const r = name==='read_element'&&params.readback
            ? await readElement(params as unknown as import('../../../shared/protocol.js').ToolContract['read_element']['params'],key(sid),()=>{
              checkIdentity();

              if(gate.gen!==operationGeneration||gate.isSessionBlocked(sid)||workerTabControl.isStopped(key(sid)))throw new Error('READBACK_CANCELLED');
            })
            : await handler(params, key(sid));

          executionFact = "executed";

          return r;
        } catch (error) {
          attachFact(error);
          throw error;
        }
      }, sid, params);
    };

    const data = name === "worker_tabs" ? await execute() : await workerTabControl.run(key(sid), execute);

    result = { type: "tool_result", id, ok: true, data, executionFact: "executed" };
  } catch (e) {
    rememberFact(e);
    result = { type: "tool_result", id, ok: false, error: oneLine(e), executionFact };

    if (e instanceof RestrictedPageError) result.data = { restrictedPage: { tabId: e.tabId, url: e.url } };

    if (e && typeof e === "object" && "heldReason" in e) result.data = { heldReason: e.heldReason };
  }

  if (WRITE_TOOL_SET.has(name)) persistControl();
  uplink.sendClientMessage(result);
}

function emitLocalStatus(state: AgentRunState): void {
  statusBySession.set(LEAD_SESSION_ID, state);
  lastStatus = aggregateRunState(statusBySession.values());
  persistControl();
  broadcastVisibleServer({ type: "status", state });
}

async function drainPage(sessionIds: string[]): Promise<{ generation: number; superseded: boolean }> {
  const generation = gate.gen;

  if (!await gate.drainSessions(sessionIds, CONTROL_TIMEOUT_MS)) emitNotice(STEP_STILL_RUNNING);

  return { generation, superseded: gate.gen !== generation };
}

async function stopRunningLoad(sessionIds: string[], tabId: number | undefined): Promise<void> {
  if (!gate.hasRunningStep(tabId != null ? sessionIds : undefined)) return;
  const target = tabId ?? await getWorkingTabId();

  if (target == null) return;

  // WHY: chrome.tabs has no way to cancel a pending navigation; without this the in-flight step moves the page after the user owns it.
  try { await sendCommand(target, "Page.stopLoading"); } catch { }
}

async function handleTakeover(requestedTabId?: number,remoteRequestId?:string,wholeTask=false,ask?:string,targets?:string[]): Promise<void> {
  await controlReady;

  const joined = !!exchange.wait;

  while (exchange.wait) await exchange.wait.settled;

  if (exchange.pending) {
    emitNotice(`正在${exchange.pending.action === "takeover" ? "接管" : "交还"}，请稍候。`);

    return;
  }

  // WHY: 一次点击同时走面板和服务端两条路；前一条失败时用户已被告知，这条再试一遍会让侧栏又卡一轮。
  if (joined && !gate.isUser() && team.view()?.phase !== "user") return;

  if (exchange.captureToken !== null) { emitNotice("正在读原任务的页面…"); return; }
  handoffAsk = ask ?? null;

  if (gate.isUser() || team.view()?.phase === "user") {
    void showUserControlGuarded();
    emitLocalStatus("user");
    emitTeam();

    return;
  }

  const wait = beginTakeoverWait();
  try {
    const targetTabId = wholeTask ? undefined : requestedTabId ?? await getWorkingTabId() ?? undefined;
    const allMembers = await localActiveMembers();
    if (!ownsTakeover(wait)) return;
    let members = allMembers;

    if (targetTabId != null) {
      const collaborators = (await findSessionsForTab(targetTabId)).filter(k => parseExecutionKey(k).conversationId === conversationId).map(k => parseExecutionKey(k).sessionId);

      if (!ownsTakeover(wait)) return;
      if (!collaborators.length) {
        emitNotice("TAB_OWNERSHIP_ERROR: 该页面不属于当前会话", "error");
        return;
      }

      const prior = collaborators.map(sid => {
        const wasBlocked = gate.isSessionBlocked(sid);
        const wasClaimBlocked = setSessionClaimBlocked(sid, true);
        gate.blockSession(sid);
        return { sid, wasBlocked, wasClaimBlocked };
      });
      const generation = gate.gen;
      wait.undo = () => {
        if (gate.gen !== generation) return;
        for (const { sid, wasBlocked, wasClaimBlocked } of prior) {
          if (!wasBlocked) gate.releaseSession(sid);
          setSessionClaimBlocked(sid, wasClaimBlocked);
        }
      };

      members = allMembers.filter(m => collaborators.includes(m.sessionId));

      for (const sid of collaborators) if (!members.some(m => m.sessionId === sid)) members.push({sessionId:sid,role:isLeadSession(sid)?"lead":"worker",activity:"running",tabId:targetTabId});
    }

    if (members.length === 0) {
      emitNotice("当前没有运行中的任务，不用接管。");

      return;
    }
    await stopThenRequestTakeover(wait, members, targetTabId, lastStatus, remoteRequestId, ask, targets);
  } finally {
    if (ownsTakeover(wait)) cancelDrainingTakeover();
  }
}

async function stopThenRequestTakeover(wait: TakeoverWait, members: ActiveMemberInput[], targetTabId: number | undefined, fallbackStatus: AgentRunState, remoteRequestId?: string, ask?: string, targets?: string[]): Promise<void> {
  void stopTrailReplay(key());
  team.snapshotAndFreeze(members);
  team.beginDrain();
  emitTeam();
  persistControl();

  if (ask && targetTabId != null) await bringForwardForUser(targetTabId, "hand_to_user");
  if (!ownsTakeover(wait)) return;
  const shown = showUserControlGuarded();

  if (ask && targetTabId != null && targets?.length) {
    const owner = members.find(m => m.role === "lead") ?? members[0];
    const tabId = targetTabId;

    if (owner) void shown.then(() => showHandoffMarks(tabId, targets, key(owner.sessionId))).catch(() => {});
  }
  const sessionIds = members.map(m => m.sessionId);
  const draining = targetTabId != null ? drainPage(sessionIds) : gate.beginTakeover(CONTROL_TIMEOUT_MS);
  if (targetTabId == null) {
    const generation = gate.gen;
    wait.undo = () => { gate.cancelTakeover(generation); };
  }
  await stopRunningLoad(sessionIds, targetTabId);
  const result = await draining;
  if (!ownsTakeover(wait)) return;

  if ("stillBusy" in result && result.stillBusy) emitNotice(STEP_STILL_RUNNING);

  if (result.superseded) {
    clearTeam();

    return;
  }

  emitHandoffPhase("leaving");
  await hidePresence(members.map((m) => key(m.sessionId)), true);
  if (!ownsTakeover(wait)) return;

  for (const m of members) void suppressCursorStatus(key(m.sessionId));
  const requestId = remoteRequestId ?? nextControlRequestId("takeover");
  const frozen = team.view();
  const pending: Extract<PendingControl, { action: "takeover" }> = {
    action: "takeover",
    requestId,
    generation: result.generation,
    pageTabId: targetTabId,
    groupId: frozen?.groupId,
    fallbackStatus,
    timeout: new PendingControlTimeout(CONTROL_TIMEOUT_MS, () =>
      failPendingControl(requestId, "助手没有确认接管。页面还在助手手里。"),
    ),
  };
  exchange.state = { phase: "takeover", wait, request: pending };
  pending.timeout.arm();

  const takeover: Extract<ClientMessage, { type: "takeover" }> = { type: "takeover", requestId };

  if (remoteRequestId) takeover.taskRequestId = remoteRequestId;

  if (frozen) {
    takeover.groupId = frozen.groupId;
    takeover.generation = frozen.generation;
    takeover.members = frozen.members.map(freezeMemberForTakeover);
  }

  if (!uplink.sendClientMessage(takeover)) {
    const pending = clearPendingControl(requestId);

    if (pending?.action === "takeover" && pending.pageTabId == null) gate.commitTakeover(result.generation);

    for (const m of members) team.markDrained(m.sessionId);
    team.commitUser(team.view()?.generation ?? 1);
    emitTeam();
    emitLocalStatus("user");
    emitHandoffPhase("user");
    emitNotice("已接管。助手没有连接，不会再改页面。");
  }
}

async function handleHandback(remoteRequestId?:string): Promise<void> {
  await controlReady;

  if (exchange.captureToken !== null) {
    emitNotice("正在读原任务的页面…");

    return;
  }

  if (exchange.state.phase === "draining") {
    emitNotice("正在接管，请稍候。");

    return;
  }

  if (exchange.pending) {
    emitNotice(`正在${exchange.pending.action === "takeover" ? "接管" : "交还"}，请稍候。`);

    return;
  }

  if (!teamHeld() && !gate.isUser()) {
    emitNotice("现在不是你在操作页面，不用交还。");

    return;
  }

  const token = ++handbackCaptureSeq;
  const generation = gate.gen;
  exchange.state = { phase: "reading_handback", token };
  try {
    await readAndHandBack(remoteRequestId, token, generation);
  } finally {
    if (exchange.captureToken === token) exchange.state = { phase: "idle" };
  }
}

async function readAndHandBack(remoteRequestId: string | undefined, token: number, generation: number): Promise<void> {
  const frozen = team.view()?.members ?? [{ sessionId: LEAD_SESSION_ID, role: "lead" as const, phase: "user" as const }];
  let activeId: number | undefined;

  try {
    const { tab } = await getActiveTab();
    activeId = tab?.id;
  } catch {
    activeId = undefined;
  }

  emitHandoffPhase("rereading");
  const pages = [];

  const settleCancelled = () => { if (handbackCaptureSeq === token + 1 || exchange.captureToken === token) emitHandoffPhase(teamHeld() ? "user" : "agent"); };

  for (const member of frozen) {
    if (exchange.captureToken !== token) { settleCancelled(); return; }
    const boundId = await getWorkingTabId(member.sessionId);
    let bound: { id: number; title: string; url: string } | null = null;

    if (boundId != null) {
      try {
        const tab = await chrome.tabs.get(boundId);

        if (tab.id != null) bound = { id: tab.id, title: tab.title ?? "", url: tab.url ?? "" };
      } catch {
        bound = null;
      }
    } else if (isLeadSession(member.sessionId) && frozen.length === 1 && activeId != null) {
      try {
        const tab = await chrome.tabs.get(activeId);

        if (tab.id != null) bound = { id: tab.id, title: tab.title ?? "", url: tab.url ?? "" };
      } catch {
        bound = null;
      }
    }

    let snapshot: string | undefined;
    let snapshotError: string | undefined;

    if (bound) {
      try {
        snapshot = (await snapshotTab(bound.id)).text;
      } catch (e) {
        snapshotError = oneLine(e);
        emitNotice(`读不了 ${displayNameFor(member.sessionId)} 的页面：${snapshotError}。这个页面仍归你。`, "error");
      }
    }

    pages.push(
      prepareMemberHandback({
        sessionId: member.sessionId,
        boundTab: bound,
        snapshot,
        snapshotError,
        capturedAt: Date.now(),
        activeTabId: activeId,
      }),
    );
  }

  if (exchange.captureToken !== token || gate.gen !== generation || !teamHeld()) {
    settleCancelled();

    return;
  }

  await returnCursorsForSessions(frozen.map((member) => key(member.sessionId)));

  if (exchange.captureToken !== token || gate.gen !== generation || !teamHeld()) { settleCancelled(); return; }

  for (const page of pages) {
    if (page.ok && page.context?.tabId != null) void glowPage(key(page.sessionId), page.context.tabId);
  }

  emitHandoffPhase("agent");
  const leadPage = pages.find((p) => isLeadSession(p.sessionId) && p.ok);
  const members = pages.map(toTeamMemberHandback);
  const requestId = remoteRequestId ?? nextControlRequestId("handback");
  const pending: Extract<PendingControl, { action: "handback" }> = {
    action: "handback",
    requestId,
    tabId: leadPage && leadPage.ok ? leadPage.context.tabId : activeId ?? 0,
    timeout: new PendingControlTimeout(CONTROL_TIMEOUT_MS, () =>
      failPendingControl(requestId, "助手没有确认交还。页面仍归你。"),
    ),
  };
  exchange.state = { phase: "handback", request: pending };
  pending.timeout.arm();
  const teamViewNow = team.view();

  const payload: Extract<ClientMessage, { type: "handback" }> = {
    type: "handback",
    requestId,
    members,
  };

  if (remoteRequestId) payload.taskRequestId = remoteRequestId;

  if (teamViewNow) {
    payload.groupId = teamViewNow.groupId;
    payload.generation = teamViewNow.generation;
  }

  if (leadPage && leadPage.ok) {
    payload.context = leadPage.context;
    payload.snapshot = leadPage.snapshot;
  }

  if (!uplink.sendClientMessage(payload)) {
    failPendingControl(requestId, "当前没有连接到原会话，页面仍归你。");
  }
}

async function handleAbort(taskRequestId?:string): Promise<void> {
  const runId=conversationSummaries.find(c=>c.id===conversationId)?.runId;

  if(runId)abortedRuns.add(runId);
  cancelDrainingTakeover();
  cancelHandbackCapture();
  emitHandoffPhase("agent");

  if (exchange.pending) {
    const pending = clearPendingControl(exchange.pending.requestId);

    if (pending?.action === "takeover") cancelTakeover(pending);
  }

  const aborted = gate.abort();
  const sessions = [...new Set([LEAD_SESSION_ID, ...statusBySession.keys(), ...(team.view()?.members.map(member => member.sessionId) ?? [])])];
  team.abort();

  if (lastStatus !== "idle" || [...statusBySession.values()].some(state => state !== "idle")) {
    broadcastVisibleServer({ type: "agent_event", event: { kind: "run_stopped" } });
  }

  statusBySession.clear();
  activityBySession.clear();
  emitLocalStatus("idle");
  emitTeam();

  for (const sid of sessions) setSessionClaimBlocked(sid, false);

  void hidePresence(sessions.map(key));

  for (const sid of sessions) void suppressCursorStatus(key(sid));
  void memberTabIds().then(ids => hideControlBannersForOwner(conversationId, ids));
  void stopTrailReplay(key());

  const completion=Promise.all([abortDrain,aborted.settled]).then(async () => {
    if (gate.gen !== aborted.generation) return;

    await hidePresence(sessions.map(key));
    await hideControlBannersForOwner(conversationId, await memberTabIds());
    await stopTrailReplay(key());
  });

  abortDrain=completion.catch(()=>{});
  const abort: Extract<ClientMessage, { type: "abort" }> = { type: "abort" };

  if (taskRequestId) abort.taskRequestId = taskRequestId;
  const sent=uplink.sendClientMessage(abort);

  if(taskRequestId&&!sent)throw new Error('中止请求没有送到助手。');
  await completion;
}

function finishRemoteControl(ok:boolean,reason?:string,uncertain=false,partial=false):void{
  const current=remoteControl;

if(!current)return;remoteControl=null;clearTimeout(current.timer);current.abortAck?.(false);current.settle();
  uplink.sendClientMessage({type:'task_control_result',requestId:current.request.requestId,action:current.request.action,runId:current.request.runId,ok,reason:reason?.slice(0,1000),uncertain,partial});
}

async function runRemoteControl(request:Extract<ServerMessage,{type:'task_control'}>):Promise<void>{
  while(request.action==='abort'&&remoteControl)await remoteControl.settled;

  if(remoteControl){uplink.sendClientMessage({type:'task_control_result',requestId:request.requestId,action:request.action,runId:request.runId,ok:false,reason:'另一项页面控制还在进行，请稍后重试。'});

return;}

  if(conversationSummaries.find(c=>c.id===conversationId)?.runId!==request.runId){uplink.sendClientMessage({type:'task_control_result',requestId:request.requestId,action:request.action,runId:request.runId,ok:false,reason:'目标任务已变化，页面控制未执行。'});

return;}

  let settle=()=>{};
  const settled=new Promise<void>(resolve=>{settle=resolve;});
  const current={request,timer:setTimeout(()=>finishRemoteControl(false,'页面控制结果尚无法确认。',true),45000),abortAck:undefined as ((ok:boolean)=>void)|undefined,settled,settle};remoteControl=current;

  try{
    if(request.action==='abort'){
      const backend=new Promise<boolean>(resolve=>current.abortAck=resolve);
      await handleAbort(request.requestId);const stopped=await backend;

      if(remoteControl===current)finishRemoteControl(stopped,stopped?undefined:'还不能确认助手已中止。',!stopped);

      return;
    }

    if(request.action==='pause')await handleTakeover(request.tabId,request.requestId,request.scope!=='page',request.ask,request.targets);else await handleHandback(request.requestId);

    if(remoteControl===current&&exchange.pending?.requestId!==request.requestId){
      if(request.action==='pause'&&(gate.isUser()||team.view()?.phase==='user'))finishRemoteControl(true);
      else if(request.action==='resume'&&team.view()?.members.some(m=>m.phase==='restoring'))return;
      else if(request.action==='resume'&&team.view()?.phase==='restored')finishRemoteControl(true);
      else finishRemoteControl(false,'页面控制没有改变。');
    }
  }catch(error){if(remoteControl===current)finishRemoteControl(false,oneLine(error),true);}
}

function requestPanelControl(action:'pause'|'resume'|'abort',tabId?:number):void{
  const runId=conversationSummaries.find(c=>c.id===conversationId)?.runId??null;

  if(action==='abort'&&runId===null&&(gate.isUser()||teamHeld())){
    void handleAbort().then(()=>emitNotice('旧任务没有恢复，已清除本地控制状态。')).catch(error=>emitNotice(oneLine(error),'error'));

return;
  }

  const actionRequest: TaskActionRequest={requestId:crypto.randomUUID(),conversationId,source:'text',action,expectedRunId:runId,scope:action==='pause'?'page':'task'};

  if(tabId) actionRequest.tabId = tabId;

  if(!uplink.sendClientMessage({type:'task_action',request:actionRequest}))emitNotice('连接已断开，控制请求没有发送。','error');
}

async function readMentionedPages(entry: PanelHistoryEntry, pages: PageContext[], currentTabId?: number): Promise<void> {
  const owner = conversationId;
  const settle = (tabId: number, status: "read" | "unread", reason?: string): void => {
    if (conversationId !== owner || entry.item.kind !== "user") return;
    const page = entry.item.context?.pages?.find((p) => p.tabId === tabId);
    if (page) {
      page.status = status;
      if (reason) page.reason = reason;
      flushHistory();
    }
    broadcast({ kind: "mention_status", seq: entry.seq, tabId, status, ...(reason ? { reason } : {}) });
  };

  for (const page of pages) {
    if (page.tabId === currentTabId) {
      settle(page.tabId, "read");
      continue;
    }

    try {
      const cached = tabPrewarm.get(page.tabId, page.url);
      const got = cached ?? await pageText({ tabId: page.tabId, max: 4_000 });
      if (!got.text.trim()) throw new Error("这一页没有可读的正文");
      settle(page.tabId, "read");
    } catch (error) {
      const reason = error instanceof Error && /无效|关掉|不存在|No tab/.test(error.message)
        ? "那一页已经关掉了"
        : "读不到这一页";
      settle(page.tabId, "unread", reason);
    }
  }
}

async function attachPageContext<T extends Extract<ClientMessage, { type: "user_message" | "steer" }>>(
  msg: T,
  windowId?: number,
): Promise<T> {
  try {
    const { tab } = msg.context ? {tab:{id:msg.context.tabId,title:msg.context.title,url:msg.context.url}}
      : windowId === undefined ? await getActiveTab()
      : { tab: (await chrome.tabs.query({ active: true, windowId }))[0] };
    const selection = msg.context?.selection;

    const page = tab && typeof tab.id === "number"
      ? { tabId: tab.id, title: tab.title ?? "", url: tab.url ?? "" }
      : msg.context
        ? { tabId: msg.context.tabId, title: msg.context.title, url: msg.context.url }
        : null;

    if (!page) return msg;

    return {
      ...msg,
      context: selection ? { ...page, selection } : page,
    };
  } catch {
    return msg;
  }
}

function ensureAskMenu(): void {
  if (!chrome.contextMenus?.removeAll) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: ASK_MENU_ID,
      title: "问 By Your Side",
      contexts: ["selection"],
    });
    chrome.contextMenus.create({
      id: TEACH_MENU_ID,
      title: "教我怎么操作这一页",
      contexts: ["page", "selection"],
    });
  });
}

async function deliverAsk(ask: PendingAsk): Promise<void> {
  if (changingHistory) return;
  await chrome.storage.session.set({ [ASK_STORE]: {...ask, conversationId} });
  broadcast({ kind: "ask_selection", ask } satisfies BgToPanel);
}

if (conversationId === "default") ensureAskMenu();

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (conversationForWindow(tab?.windowId, true) !== conversationId) return;

  if (!tab?.id) return;
  const tabId = tab.id;

  if (info.menuItemId === TEACH_MENU_ID) {
    const selected = clipSelection(String(info.selectionText ?? ""));
    const ask: PendingAsk = {
      text: selected ?? (tab.title || tab.url || "当前网页"),
      draft: selected ? TEACH_SELECTION_DRAFT : TEACH_PAGE_DRAFT,
      tabId,
      title: tab.title ?? "",
      url: tab.url ?? "",
    };

    void chrome.sidePanel.open({ tabId }).catch(() => {
    });
    void deliverAsk(ask);

    return;
  }

  if (info.menuItemId !== ASK_MENU_ID) return;
  const text = clipSelection(String(info.selectionText ?? ""));

  if (!text) return;

  const ask: PendingAsk = {
    text,
    tabId,
    title: tab.title ?? "",
    url: tab.url ?? "",
  };

  void chrome.tabs.sendMessage(tabId, { type: "ask-open", text }).catch(() => {
    void chrome.sidePanel.open({ tabId }).catch(() => {
    });
    void deliverAsk(ask);
  });
});

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (conversationId !== "default" || command !== "ask-selection") return;
    void activeTargetTabs().then((tabs) => {
      const tab = tabs[0];

      if (!tab?.id) return;
      void chrome.tabs.sendMessage(tab.id, { type: "ask-hotkey" }).catch(() => {
      });
    });
  });
}

void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {
});

const tabPrewarm = new TabSkeletonCache((tabId, max) => pageText({ tabId, max }).catch(() => null));

chrome.tabs.onRemoved.addListener((tabId) => {
  tabPrewarm.invalidate(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === "loading") {
    tabPrewarm.invalidate(tabId);
  }
  void (async () => {
    await controlReady;

    if (!(await memberTabIds()).includes(tabId)) return;

    if (shouldRestoreUserControlBanner({ owner: gate.control, changeInfo })) {
      await showUserControlGuarded(tabId);
    }
  })();

});

function attachPanel(port: chrome.runtime.Port) {
  if (panels.has(port)) return;
  panels.add(port);
  void chrome.tabs.query({ currentWindow: true }).then((tabs) => tabPrewarm.prewarmWindow(tabs)).catch(() => {});

  if (conversationId === panelConversation(port)) void Promise.all([controlReady, historyReady]).then(() => syncPanel(port));

  port.onMessage.addListener((raw: unknown) => {
    if ((raw as PanelToBg)?.kind === "client" && (raw as Extract<PanelToBg, {kind:"client"}>).msg?.type === "voice") return;
    const selectedAtReceipt = panelConversation(port);
    void Promise.all([controlReady, historyReady]).then(() => handlePanelMessage(raw, selectedAtReceipt));
  });

  function handlePanelMessage(raw: unknown, selectedAtReceipt: string) {
    const msg = raw as PanelToBg;

    if (!msg || typeof msg !== "object" || typeof msg.kind !== "string") return;
    const requested = msg.kind === "client" ? msg.msg?.conversationId : "conversationId" in msg ? msg.conversationId : undefined;

    if ((requested ?? selectedAtReceipt) !== conversationId) return;

    switch (msg.kind) {
      case "client": {
        const wireClient = msg.msg;

        if (wireClient?.type === "task_action" && wireClient.request.conversationId !== conversationId) {
          const { request } = wireClient;
          void (request.action === "resume" ? taskPageContext(request.conversationId, lastTaskViews.get(request.conversationId)) : Promise.resolve(null))
            .then((context) => uplink.sendClientMessage(context ? { ...wireClient, request: { ...request, context } } : wireClient));
          break;
        }

        const client = wireClient?.type==='task_action' && ['start','steer','resume'].includes(wireClient.request.action)
          ? {type:wireClient.request.action==='start'?'user_message' as const:'steer' as const,text:wireClient.request.text??'继续原任务',context:wireClient.request.context,attachments:wireClient.request.attachments,conversationId}
          : wireClient;

        if (!client || typeof client.type !== "string") break;

        if (client.type === "abort") {
          requestPanelControl('abort');
          break;
        }

        if (client.type === "user_message" || client.type === "steer") {

          const entry = recordAndBroadcastHistory({
            kind: "user",
            text: client.text,
            attachments: client.attachments,
          });

          if (lastStatus === "idle" && isReplayRequest(client.text)) {
            void (async () => {
              const result = await playLastTrail(key());

              const message =
                result.steps > 0
                  ? "正在回放刚才的操作。这不会撤销已经发生的事。"
                  : result.reason === "tab-gone"
                    ? "刚才操作过的标签页已经关掉了，没法回放。"
                    : "刚才没有可以回放的操作。";

              broadcast({
                kind: "server",
                msg: { type: "agent_event", event: { kind: "notice", message } },
              });
            })();

            break;
          }

          void stopTrailReplay(key());

          void attachPageContext(client, panelWindow.get(port)).then((enriched) => {
            const mentioned = wireClient.type === "task_action" ? wireClient.request.pages : undefined;
            if (entry.item.kind === "user" && (enriched.context || mentioned?.length)) {
              const { title, url, selection } = enriched.context ?? { title: "", url: "", selection: undefined };
              const context: UserTurnContext = { title, url, tabId: enriched.context?.tabId };

              if (selection?.text) context.selection = selection.text;
              if (mentioned?.length) {
                context.pages = mentioned.map((page) => ({ title: page.title, url: page.url, tabId: page.tabId, status: "pending" as const }));
              }
              entry.item.context = context;
              flushHistory();
              broadcast({ kind: "turn_context", seq: entry.seq, context: entry.item.context });
              if (mentioned?.length) void readMentionedPages(entry, mentioned, enriched.context?.tabId);
            }

            const original:ClientMessage = wireClient.type==='task_action'
              ? {...wireClient,conversationId,request:{...wireClient.request,context:enriched.context,attachments:enriched.attachments}}
              : { ...enriched, conversationId };

            if (!uplink.sendClientMessage(original)) {
              panelHistory.markUndelivered(entry.seq, original);
              flushHistory();
              broadcast({ kind: "delivery", seq: entry.seq, ok: false, text: client.text, original } satisfies BgToPanel);
            }
          });
          break;
        }

        if (client.type === "page_translate" && !client.context) {
          void getActiveTab().then(({ tab }) => { if (tab) void translateTab(tab); });
          break;
        }

        if (client.type === "warm_up") {
          void attachPageContext({ type: "user_message", text: "", context: client.context }, panelWindow.get(port)).then((enriched) => {
            uplink.sendClientMessage({ ...client, ...(enriched.context ? { context: enriched.context } : {}) });
          });
          break;
        }

        uplink.sendClientMessage(client);
        break;
      }

      case "control":
        if (msg.action === "takeover") {
          void handleTakeover(msg.tabId, undefined, msg.tabId == null);
          requestPanelControl("pause", msg.tabId);
        } else requestPanelControl("resume");
        break;
      case "sync": {
        void historyReady.then(() => syncPanel(port, msg.afterSeq));
        break;
      }

      case "redeliver": {
        const request = parseRedeliver(msg);

        if (!request) break;
        const target = panelHistory.retryTarget(request.seq, request.text);

        if (target === "delivered") {
          port.postMessage({ kind: "delivery", seq: request.seq, ok: true, conversationId } satisfies BgToPanel);
          break;
        }

        if (target === "gone") {
          const now = Date.now();

          for (const [seen, at] of goneRetries) if (now - at > GONE_RETRY_WINDOW_MS) goneRetries.delete(seen);
          const retryKey = `${request.seq}\n${request.text}`;
          const resent = goneRetries.has(retryKey);

          if (!resent) goneRetries.set(retryKey, now);
          port.postMessage({ kind: "delivery", seq: request.seq, ok: false, reason: resent ? "resent" : "gone", conversationId } satisfies BgToPanel);
          break;
        }
        void stopTrailReplay(key());
        const ok = uplink.sendClientMessage(target.original);

        if (ok) {
          panelHistory.markDelivered(request.seq);
          flushHistory();
        }
        broadcast({ kind: "delivery", seq: request.seq, ok, text: request.text, original: target.original } satisfies BgToPanel);
        break;
      }

      case "delete_message": {
        const request = parseDeleteMessage(msg);

        if (!request) break;
        void changeHistory(async () => {
          const drop = new Set(request.seqs);
          const entries = panelHistory.since();
          const selected = entries.filter(entry => drop.has(entry.seq));
          if (!selected.length) return;
          const changesContext = selected.some(({ item }) => item.kind === "user" ? !item.undelivered :
            item.msg.type === "agent_event" && ["text_delta", "user_delivery", "user_delivery_stream"].includes(item.msg.event.kind));
          if (changesContext) {
            const first = entries[0]!;
            const windowStart = first.seq > 1 ? first.occurredAt : undefined;
            await updateHostHistory({ conversationId, windowStart, turns: panelHistory.retainedTurns(drop) });
          }
          const removed = panelHistory.deleteEntries(drop);
          await saveHistory();
          broadcast({ kind: "message_deleted", seqs: removed });
        }).catch(error => emitNotice(error instanceof Error ? error.message : "删除失败，请重试。", "error"));
        break;
      }

      case "retry":
        uplink.retry();
        break;
      case "fill_undo":
        if (lastStatus !== "idle" || toolsInFlight > 0) broadcast({ kind: "fill_undo", undo: fillUndoView(conversationId), refused: "busy" });
        else void restoreFills(conversationId);
        break;
      case "page_refs_check": {
        void (async () => {
          const tabId = await pageRefTab();
          const found: string[] = [];

          if (tabId != null) {
            for (const name of msg.names.slice(0, 20)) {
              const ref = locatedRef(tabId, name);

              if (ref !== undefined && await locatedStillThere(tabId, ref)) found.push(name);
            }

            for (const name of circledNames(tabId).slice(0, 10)) {
              const ref = locatedRef(tabId, name);

              if (!found.includes(name) && ref !== undefined && await locatedStillThere(tabId, ref)) found.push(name);
            }
          }
          broadcast({ kind: "page_refs_found", id: msg.id, names: found } satisfies BgToPanel);
        })();
        break;
      }
      case "page_ref_point": {
        void (async () => {
          const tabId = await pageRefTab();
          const ref = tabId == null ? undefined : locatedRef(tabId, msg.name);
          const ok = tabId != null && ref !== undefined && await pointAtLocated(tabId, ref, `「${msg.name.trim().slice(0, 20)}」在这里`);
          broadcast({ kind: "page_ref_pointed", id: msg.id, ok } satisfies BgToPanel);
        })();
        break;
      }
      case "inspect_step": {
        void (async () => {
          if (!msg.target) {
            const tabId = msg.tabId ?? await getWorkingTabId() ?? undefined;

            if (tabId != null) await clearStepInspect(tabId);
            broadcast({ kind: "inspect_step_result", ok: true } satisfies BgToPanel);

            return;
          }

          const tabId = msg.tabId ?? await getWorkingTabId() ?? (await activeTargetTabs())[0]?.id;

          if (tabId == null) {
            broadcast({ kind: "inspect_step_result", ok: false } satisfies BgToPanel);

            return;
          }

          const ok = await inspectStepTarget(tabId, msg.target, msg.caption ?? "", msg.url);
          broadcast({ kind: "inspect_step_result", ok } satisfies BgToPanel);
        })();
        break;
      }
    }
  }

  port.onDisconnect.addListener(() => { panels.delete(port); });
}

function syncPanel(rawPort: chrome.runtime.Port, afterSeq?: number) {
 reconcileControlRun();

 const port = {
    postMessage: (message: BgToPanel) => rawPort.postMessage(message.kind === "server"
      ? { ...message, conversationId, msg: { ...message.msg, conversationId } }
      : { ...message, conversationId }),
  };

        port.postMessage({ kind: "conn", ...lastConn } satisfies BgToPanel);
        port.postMessage({ kind: "fill_undo", undo: fillUndoView(conversationId) } satisfies BgToPanel);
        void chrome.storage.session.get(ASK_STORE).then((stored) => {
          const ask = stored[ASK_STORE] as PendingAsk | undefined;

          if (!changingHistory && ask && typeof ask.text === "string" && (!ask.conversationId || ask.conversationId === conversationId)) {
            port.postMessage({ kind: "ask_selection", ask } satisfies BgToPanel);
          }
        });

        if (lastHelloOk) {
          const helloReplay: Extract<ServerMessage, { type: "hello_ok" }> = { type: "hello_ok", version: lastHelloOk.version, model: lastHelloOk.model };

          if (lastHelloOk.models) helloReplay.models = lastHelloOk.models;

          if (lastHelloOk.features) helloReplay.features = lastHelloOk.features;
          port.postMessage({ kind: "server", msg: helloReplay } satisfies BgToPanel);

          if (lastModelInfo) {
            port.postMessage({ kind: "server", msg: lastModelInfo } satisfies BgToPanel);
          }
        }

        port.postMessage({ kind: "history", entries: panelHistory.since(afterSeq ?? 0), replay: true } satisfies BgToPanel);
        port.postMessage({ kind: "server", msg: { type: "status", state: lastStatus } } satisfies BgToPanel);

        const status: Extract<ServerMessage, { type: "team_status" }> = { type: "team_status", team: team.view() };

        if (epochRunId) status.runId = epochRunId;
        port.postMessage({ kind: "server", msg: status } satisfies BgToPanel);

        const lastView = lastTaskViews.get(conversationId);

        if (lastView) port.postMessage({ kind: "server", msg: { type: "task_view", view: lastView } } satisfies BgToPanel);
        port.postMessage({ kind: "synced" } satisfies BgToPanel);
}

installQuietTabs();

chrome.tabs.onActivated.addListener((info) => {
  void controlReady.then(async () => {
    if (!(await memberTabIds()).includes(info.tabId)) return;

    if (!gate.isUser()) return;
    void showUserControlGuarded(info.tabId);
  });
});

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
  if (!raw || typeof raw !== "object") return;

  if (conversationForWindow(sender.tab?.windowId, true) !== conversationId) return;
  const msg = raw as { type?: unknown; action?: unknown; text?: unknown; draft?: unknown };

  if (msg.type === "ASK_SELECTION_TO_PANEL") {
    if (!sender.tab?.id || sender.frameId !== 0 || typeof msg.text !== "string") return;
    const text = clipSelection(msg.text);

    if (!text) { sendResponse({ ok: false, error: "先选中一段文字。" });

      return; }

    const draft = typeof msg.draft === "string" && msg.draft.trim() ? msg.draft.trim().slice(0, 200) : undefined;
    const opened = chrome.sidePanel.open({ tabId: sender.tab.id });
    void opened.then(() => deliverAsk({ text, ...(draft ? { draft } : {}), tabId: sender.tab!.id!, title: sender.tab!.title ?? "", url: sender.url ?? sender.tab!.url ?? "" }))
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false, error: "未能转入侧栏，请重试。" }));

    return true;
  }

  if (msg.type === "sidepanel_capture_tab") {
    void (async () => {
      try {
        const tabs = await activeTargetTabs();
        const tab = tabs[0] ?? (await chrome.tabs.query({ active: true, currentWindow: true })).find(t => !isPanelUrl(t.url));

        if (!tab?.id || tab.windowId == null) {
          sendResponse({ ok: false, error: "未找到当前激活的标签页" });

          return;
        }

        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        sendResponse({
          ok: true,
          dataUrl,
          title: tab.title ?? "页面截图",
          url: tab.url ?? "",
        });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();

    return true;
  }

  if (msg.type === "handback_click") return;

  if (msg.type !== "mark_action" || !isMarkActionId(msg.action)) return;
  const action = msg.action;
  void (async () => {
    if (action === "cancel") await cancelMarkHold(key()).catch(() => {});

    const text = markActionUserText(action);
    const outgoing = await attachPageContext({ type: "user_message", text });
    uplink.sendClientMessage(outgoing);
    sendResponse({ ok: true });
  })();

  return true;
});

async function importReading(record: ReadingRecord): Promise<void> {
  for (const turn of record.turns) {
    recordAndBroadcastHistory({kind: 'user', text: turn.question === EXPLAIN_PROMPT ? '解释这段文字' : turn.question});
    recordAndBroadcastHistory({kind: 'server', msg: {type: 'agent_event', event: {kind: 'agent_start'}, conversationId}});

    if (turn.answer) recordAndBroadcastHistory({kind: 'server', msg: {type: 'agent_event', event: {kind: 'text_delta', delta: turn.answer}, conversationId}});

    if (turn.state === 'stopped' || turn.state === 'error') recordAndBroadcastHistory({kind: 'server', msg: {type: 'agent_event', event: {kind: 'notice', message: turn.state === 'stopped' ? '已停止回答。' : '这条阅读回答未完成。'}, conversationId}});
    recordAndBroadcastHistory({kind: 'server', msg: {type: 'agent_event', event: {kind: 'agent_end'}, conversationId}});
  }

  const current = [...record.turns].reverse().find(turn => turn.source)?.source ?? record.source;
  await deliverAsk({text:current.text,tabId:record.source.tabId,title:record.source.title,url:record.source.url});
  flushHistory();
}

const isControllerWorkingOnTab = async (tabId: number): Promise<boolean> => {
  if (gate.isUser()) return false;
  if (await getWorkingTabId() === tabId) return true;
  const active = lastStatus !== "idle" || [...statusBySession.values()].some((state) => state !== "idle");

  return active && (await memberTabIds()).includes(tabId);
};

return { importReading, clearHistory, isUserHeld: (sid: string) => gate.isSessionBlocked(sid), callbacks, attachPanel, handback: () => requestPanelControl('resume'),
spoken: async (text: string, context?: PageContext, card?: NudgeCard, typed = false) => {
  const sent = uplink.sendClientMessage(await attachPageContext({ type: lastStatus === "idle" ? "user_message" : "steer", text, context, ...(card || typed ? {} : { spoken: true as const }) }));

  if (sent) recordAndBroadcastHistory(card ? { kind: "user", text, card } : { kind: "user", text, ...(context?.selection ? { context: { title: context.title, url: context.url, selection: context.selection.text } } : {}) });

  return sent;
},
stop: () => requestPanelControl("abort"),
running: () => lastStatus !== "idle" || [...statusBySession.values()].some((state) => state !== "idle"),
notice: emitNotice,
worksOn: isControllerWorkingOnTab,
pauseFromPage: (tabId: number) => { void handleTakeover(tabId); requestPanelControl("pause", tabId); },
voiceInput:async(input:import('../../../shared/voice.js').VoiceInputContext)=>{const enriched=await attachPageContext({type:'user_message',text:'',context:input.context,attachments:input.attachments});

return {context:enriched.context,attachments:enriched.attachments};}, ready: Promise.all([controlReady, historyReady]) };


}
