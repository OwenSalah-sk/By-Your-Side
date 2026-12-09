import { linkOwnsPoint, wrappedLinkPoint } from "../../shared/wrapped-link.js";
import { recordCircled } from "../located-names.js";
import { activeTargetTabs } from "../target-window.js";
import { OVERLAY_ATTR } from "../../shared/overlay.js";
import {assertObservedDocument, assertSameDocument} from "../observation-document.js";
import {replaceEditableText} from "../../shared/editable-text.js";
import { readInputRange } from "../../shared/range-input.js";
import { rangeIssueOf, type InputRangeReadout } from "../../../../shared/page-readout.js";
import { SENSITIVE_FIELD_NAME } from "../../../../shared/trace-sanitize.js";
import { FIELD_READBACK_MAX, LEAD_SESSION_ID, type FieldReadback, type FillSource, type PageInteractionMessage, type ToolContract } from "../../../../shared/protocol.js";
import { textSha256 } from "../../../../shared/copied-field.js";
import { copyUnitCount, parseCopyTextRange, selectCopyText, type CopyTextRange } from "../../../../shared/copy-range.js";
import { copyTargetIdentity, readFillSource } from "./read-element.js";
import { readFieldInPage, type PageField } from "./field-read-in-page.js";
import { snapshotSendScopeInPage } from "./send-context.js";
import { documentPoint, pointsOnTab } from "../../shared/cursor-trail.js";
import { recordTrailPoint, trailForReplay } from "./trail.js";
import { childFrameSession, holdAttach, releaseAttachHold, sendChildCommand, sendCommand } from "../debugger.js";
import { bringForwardForUser, putBackUserTab } from "../foreground.js";
import { getWorkingTabId, resolveWorkingTab } from "../state.js";
import { resolveKey, type KeyInfo } from "../../shared/keymap.js";
import { addAxRefs, axBackendNodeFor, isAxNode } from "../axstate.js";
import type { AxNodeLite } from "../axtree.js";
import { wrapPageContent } from "../../../../shared/untrusted.js";
import { observedNodeRange, observedNodeRect } from "../observed-node-rect.js";
import { refindDetachedRef } from "../ref-refind.js";
import { cursorContext } from "../cursor-context.js";
import { oneLine } from "../util.js";
import { isPayLabel, isSendLabel, resolveImplicitMarkActions, sendLabelKind } from "../../shared/mark-actions.js";
import { confirmSend, confirmSendIfNeeded, readRecipientInPage, recheckConfirmedSend, type SendDetails, type SendGuard } from "../send-confirm.js";
import { stopBeforePay } from "../pay-stop.js";
import { getMarkMotion } from "../mark-motion.js";
import { parseExecutionKey } from "../tab-bindings.js";
import { beginEffect, beginWatch, collectEffect, endWatch, pageChangesAfter, watchChangesAfter } from "./effect.js";
import { waitForQuietDom } from "./page-readiness.js";
import { regrade, submitProbeInPage, typeIntoField, typingWritten, TypingInterrupted, type PageRun } from "./fill-typing.js";
import { watchDialog, type OpenedDialog } from "../page-events.js";
import { switchTab } from "./tabs.js";
import { beforeWrite, UserChangedFieldError } from "../fill-undo.js";
import { hiddenFieldHint } from "./hidden-field-hint.js";
import { UNSAVED_FIELDS_ALERT, type EffectReport, type PageAppeared } from "../../../../shared/effect.js";
import { CdpObjectArg, callDom, callOnBackendNode, ensureCursor, ensureDomOps, notExecuted, type DispatchGuard } from "./page-call.js";
import {
  pointInElementRect,
  pressedButtonsMask,
  type ElementPosition,
  type MouseButton,
} from "../../../../shared/pointer-input.js";





type HeldInputState = {
  tabId?: number;
  mouseButtons: Set<MouseButton>;
  keys: Map<string, KeyInfo>;
  pointer: [number, number] | null;
};

const heldInputs = new Map<string, HeldInputState>();

function heldOf(sessionId: string): HeldInputState {
  let state = heldInputs.get(sessionId);

  if (!state) {
    state = { mouseButtons: new Set(), keys: new Map(), pointer: null };
    heldInputs.set(sessionId, state);
  }

  return state;
}

function keyModifierMask(info: KeyInfo): number {
  const bit = info.key === "Shift" ? 8 : info.key === "Control" ? 2 : info.key === "Meta" ? 4 : info.key === "Alt" ? 1 : 0;

  return info.modifiers | bit;
}

function modifierMaskFor(sessionId: string, tabId?: number): number {
  let mask = 0;
  const state = heldOf(sessionId);

  if (tabId !== undefined && state.tabId !== undefined && state.tabId !== tabId && (state.keys.size || state.mouseButtons.size)) {
    throw notExecuted(new Error("先释放原标签页可能按住的输入；不能把按住状态带到其他页面。"));
  }

  for (const info of state.keys.values()) {
    mask |= keyModifierMask(info);
  }

  return mask;
}

function buttonsMaskFor(sessionId: string): number {
  let mask = 0;

  for (const button of heldOf(sessionId).mouseButtons) {
    mask |= pressedButtonsMask(button);
  }

  return mask;
}

class FillRefused extends Error {
  readonly executionFact = "not_executed" as const;
}

async function trackWrite(...args: Parameters<typeof beforeWrite>): ReturnType<typeof beforeWrite> {
  try {
    return await beforeWrite(...args);
  } catch (error) {
    if (error instanceof UserChangedFieldError) throw new FillRefused(error.message);
    throw error;
  }
}

function isDebuggerUnavailable(error: unknown): boolean {
  return /占用|DevTools|debugger|detach/i.test(oneLine(error));
}

interface DomRect {
  fragmentKey?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

function isDomRect(value: DomRect | undefined | null): value is DomRect {
  return !!value && typeof value.x === "number";
}

function isTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function readDomTargetRect(target: string): { ok: true; rect: DomRect } | { ok: false; error: string } {
  const dom = window.__sideagent?.dom;

  if (!dom) return { ok: false, error: "domops 未注入" };

  try {
    return { ok: true, rect: dom.rectOf(target) };
  } catch (error: any) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

function parseRef(target: string): number | null {
  if (!target.startsWith("@")) return null;
  const n = Number(target.slice(1));

  return Number.isInteger(n) && n > 0 ? n : null;
}

async function rectOfBackendNode(tabId: number, backendNodeId: number, contentOnly = false, beforeDispatch?: DispatchGuard, nativeTimeHost = false): Promise<DomRect> {
  const rect = await callOnBackendNode<DomRect | undefined>(
    tabId,
    backendNodeId,
    nativeTimeHost ? `function(contentOnly) {
      const host = this.getRootNode?.()?.host;
      const target = host?.tagName === "INPUT" && host.type === "time" ? host : this;
      return (${observedNodeRect.toString()}).call(target, contentOnly);
    }` : observedNodeRect.toString(),
    [contentOnly], undefined, undefined, beforeDispatch,
  );

  if (!rect) throw new Error("无法获取元素位置");

  return rect;
}

function filledResult(range: InputRangeReadout | null | undefined, readback?: FieldReadback, select?: boolean): ToolContract["fill"]["data"] {
  const rangeIssue = rangeIssueOf(range);

  if (readback && select && readback.match === "unreadable" && !readback.sensitive) readback = { ...readback, select: true };

  return { filled: true, ...(rangeIssue ? { rangeIssue } : {}), ...(readback ? { readback } : {}) };
}

function findSendFieldInPage(px: number, py: number): Element | null {
  let el = document.elementFromPoint(px, py);

  while (el?.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(px, py);

    if (!inner || inner === el) break;
    el = inner;
  }

  if (!el) return null;
  const owner = el.closest('button,[role="button"],input[type="submit"],input[type="button"],a') ?? el;
  const visible = (node: Element) => node.getClientRects().length > 0;
  const pick = (scope: Element): Element | null | undefined => {
    const multi: Element[] = [];
    const single: Element[] = [];

    for (const node of scope.querySelectorAll("textarea,input,[contenteditable]")) {
      if (!visible(node)) continue;

      if (node instanceof HTMLTextAreaElement) multi.push(node);
      else if (node instanceof HTMLInputElement) { if (/^(text|search|email|url|tel)?$/.test(node.getAttribute("type")?.toLowerCase() ?? "")) single.push(node); }
      else if (node instanceof HTMLElement && node.isContentEditable && !node.parentElement?.isContentEditable) multi.push(node);
    }

    if (multi.length + single.length === 0) return undefined;

    return multi.length === 1 ? multi[0]! : multi.length === 0 && single.length === 1 ? single[0]! : null;
  };
  const form = ("form" in owner && owner.form instanceof HTMLFormElement ? owner.form : null) ?? owner.closest("form");

  if (form) return pick(form) ?? null;

  for (let node = owner.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const found = pick(node);

    if (found !== undefined) return found;
  }

  return null;
}

const SEND_CONTENT_MAX = 120;

async function readSendDetails(tabId: number, x: number, y: number): Promise<SendDetails> {
  const [draft, target] = await Promise.all([readSendContent(tabId, x, y), sendTargetIdentity(tabId, x, y)]);
  try {
    const expression = `(() => { const el = document.elementFromPoint(${x}, ${y}); const b = el?.closest("button,[role=button],input,a") ?? el; let r = b?.getBoundingClientRect(); if (b && r && (r.bottom < 0 || r.top > innerHeight)) { b.scrollIntoView({ block: "center" }); r = b.getBoundingClientRect(); } return { recipient: (${readRecipientInPage.toString()})(${x}, ${y}, 65536), rect: r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null }; })()`;
    const v = (await sendCommand<{ result?: { value?: { recipient: string | null; rect: SendDetails["rect"] | null } } }>(tabId, "Runtime.evaluate", { expression, returnByValue: true })).result?.value;
    if (!v || target === null || (v.recipient?.length ?? 0) > 65536) return { ...draft, binding: "unavailable", route: "click" };
    const binding = draft.binding === "unavailable" ? "unavailable" : await sendFingerprint(`${target}\0${draft.binding}\0${v.recipient ?? ""}`);
    return { ...draft, binding, ...(v.recipient ? { recipient: v.recipient.length > 40 ? `${v.recipient.slice(0, 40)}…` : v.recipient } : {}), ...(v.rect ? { rect: v.rect } : {}), route: "click" };
  } catch { return { ...draft, binding: "unavailable", route: "click" }; }
}

async function sendTargetIdentity(tabId: number, x: number, y: number): Promise<number | null> {
  let objectId: string | undefined;
  try {
    const expression = `(() => { let el = document.elementFromPoint(${x}, ${y}); while (el?.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(${x}, ${y}); if (!inner || inner === el) break; el = inner; } return el?.closest('button,[role="button"],input[type="submit"],input[type="button"],a') ?? el; })()`;
    const result = await sendCommand<{ result?: { objectId?: string } }>(tabId, "Runtime.evaluate", { expression });
    objectId = result.result?.objectId;
    if (!objectId) return null;
    const node = await sendCommand<{ node?: { backendNodeId?: number } }>(tabId, "DOM.describeNode", { objectId });
    return node.node?.backendNodeId ?? null;
  } catch { return null; }
  finally { if (objectId) await sendCommand(tabId, "Runtime.releaseObject", { objectId }).catch(() => {}); }
}

async function sendFingerprint(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function readSendContent(tabId: number, x: number, y: number): Promise<Pick<SendDetails, "content" | "binding">> {
  try {
    const expression = `(() => {
      const primary = (${findSendFieldInPage.toString()})(${x}, ${y});
      const read = ${readFieldInPage.toString()};
      let target = document.elementFromPoint(${x}, ${y});
      while (target?.shadowRoot) { const inner = target.shadowRoot.elementFromPoint(${x}, ${y}); if (!inner || inner === target) break; target = inner; }
      return { primary: primary ? read.call(primary, null, 1000000, ${JSON.stringify(SENSITIVE_FIELD_NAME.source)}) : null, scope: (${snapshotSendScopeInPage.toString()})(target, read, ${JSON.stringify(SENSITIVE_FIELD_NAME.source)}) };
    })()`;
    const result = await sendCommand<{ result?: { value?: { primary?: PageField | null; scope?: string | null } | null } }>(tabId, "Runtime.evaluate", { expression, returnByValue: true });
    if (!result.result || !("value" in result.result)) return { binding: "unavailable" };
    const snapshot = result.result.value;
    if (!snapshot || typeof snapshot.scope !== "string") return { binding: "unavailable" };
    const binding = await sendFingerprint(snapshot.scope);
    const field = snapshot.primary;
    if (!field) return { binding };
    if (field.sensitive || field.value === undefined || field.truncated) return { binding: "unavailable" };
    const text = field.value.replace(/\s+/g, " ").trim();

    if (!text) return { binding };

    return { binding, content: text.length > SEND_CONTENT_MAX ? `${text.slice(0, SEND_CONTENT_MAX)}…` : text };
  } catch { return { binding: "unavailable" }; }
}

function classifyReadback(field: PageField | null, requested: string, mode: "replace" | "insert"): FieldReadback {
  if (!field) return { name: "", match: "unreadable" };

  if (field.sensitive || field.value === undefined) return { name: field.name, match: "unreadable", sensitive: true };
  const observed = field.value;
  const wanted = field.truncated ? requested.slice(0, observed.length) : requested;
  const norm = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  let match: FieldReadback["match"];

  if (observed === "" && requested !== "") match = "not_held";
  else if (mode === "insert") match = observed.includes(requested) ? "same" : norm(observed).includes(norm(requested)) ? "reformatted" : "different";
  else if (observed === wanted) match = "same";
  else if (field.select && norm(wanted) !== "" && (norm(wanted) === norm(observed) || norm(wanted) === norm(field.optionValue ?? ""))) match = "same";
  else if (norm(observed) === norm(wanted) || (field.select && wanted.trim() !== "" && (observed.includes(wanted.trim()) || wanted.includes(observed)))) match = "reformatted";
  else match = "different";

  return { name: field.name, match, requested: requested.slice(0, FIELD_READBACK_MAX), observed, ...(field.truncated ? { truncated: true as const } : {}), ...(field.select ? { select: true as const } : {}) };
}

async function readBackField(tabId: number, where: { backendNodeId: number } | { target: string | null }, requested: string, mode: "replace" | "insert", max = FIELD_READBACK_MAX): Promise<FieldReadback> {
  let field: PageField | null = null;

  try {
    field = "backendNodeId" in where
      ? await callOnBackendNode<PageField | null>(tabId, where.backendNodeId, `function(max, sensitiveName) { return (${readFieldInPage.toString()}).call(this, null, max, sensitiveName); }`, [max, SENSITIVE_FIELD_NAME.source])
      : await callDom(tabId, readFieldInPage, [where.target, max, SENSITIVE_FIELD_NAME.source]);
  } catch {  }

  return classifyReadback(field ?? null, requested, mode);
}

async function fillBackendNode(tabId: number, backendNodeId: number, value: string, expectedDocumentId?:string, beforeDispatch?: DispatchGuard): Promise<{ range?: InputRangeReadout | null; select?: true }> {
  const outcome = await callOnBackendNode<{ refused: string } | { filled: true; range?: InputRangeReadout | null; select?: true }>(
    tabId,
    backendNodeId,
    `function(v) {
      let el = this;
      // A native time AX child belongs to the browser's shadow tree. Follow only
      // its exact host, never a nearby input or a matching label.
      const host = el.getRootNode?.()?.host;
      if (host?.tagName === "INPUT" && host.type === "time") el = host;
      const tag = el.tagName.toLowerCase();
      if (tag !== "select" && tag !== "input" && tag !== "textarea" && !el.isContentEditable) {
        return { refused: "元素不可填充（非 input/textarea/select/contenteditable），操作未执行" };
      }
      if (tag === "input" && el.type === "time" && v !== "") {
        const probe = el.ownerDocument.createElement("input");
        probe.type = "time";
        probe.value = v;
        if (probe.value === "") return { refused: "时间格式无效，请使用 HH:mm（如 19:30）；原值保留，操作未执行" };
      }
      if (tag === "select") {
        const wanted = String(v).trim();
        const opts = [...el.options].map((o) => ({ text: o.text, value: o.value }));
        const exact = opts.find((o) => o.text.trim() === wanted || o.value === wanted);
        const match = exact ?? opts.find((o) => o.text.includes(wanted) || (wanted && wanted.includes(o.text.trim())));
        if (!match || !match.text.trim()) return { refused: "下拉框没有这个选项，操作未执行" };
        el.focus();
        el.value = match.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { filled: true, select: true };
      }
      el.focus();
      if (tag === "input" || tag === "textarea") {
        const proto = tag === "input" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && desc.set) desc.set.call(el, v);
        else el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { filled: true, range: (${readInputRange.toString()})(el) };
      }
      (${replaceEditableText.toString()})(el, v);
      return { filled: true };
    }`,
    [value],
    undefined,
    expectedDocumentId, beforeDispatch,
  );

  if (outcome && "refused" in outcome) throw new FillRefused(outcome.refused);

  return { range: outcome?.range, ...(outcome && "select" in outcome && outcome.select ? { select: true as const } : {}) };
}

function cursorId(sessionId: string): string {
  return parseExecutionKey(sessionId).sessionId;
}

async function cursorMove(tabId: number, x: number, y: number, id: string): Promise<void> {
  try {
    await ensureCursor(tabId);

    const ms = await callDom(
      tabId,
      (px: number, py: number, cid: string) => window.__sideagent?.cursor?.for(cid)?.move(px, py) ?? 0,
      [x, y, id],
    );

    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    await callDom(tabId, (x: number, y: number, cid: string) => {
      window.__sideagent?.cursor?.for(cid)?.arrive?.(x, y);
    }, [x, y, id]);
  } catch {
  }
}

async function beginCursorAction(
  tabId: number, cid: string, kind: "click" | "fill" | "hover", target?: string, label?: string,
): Promise<string> {
  const actionId = crypto.randomUUID();

  try {
    await ensureCursor(tabId);
    const ref = target ? parseRef(target) : null;
    const backendNodeId = axBackendNodeFor(tabId, ref);

    if (backendNodeId !== undefined) {
      const contextId = await cursorContext(tabId);
      await callOnBackendNode(tabId, backendNodeId, `function(cid, id, kind, label) {
        const r = this.getBoundingClientRect();
        window.__sideagent?.cursor?.for(cid)?.beginAction(id, kind,
          { x:r.x, y:r.y, width:r.width, height:r.height }, this, label);
      }`, [cid, actionId, kind, label ?? ""], contextId);
    } else {
      if (target) await ensureDomOps(tabId);
      await callDom(tabId, (cid: string, id: string, kind: "click" | "fill" | "hover", target: string | null, label: string) => {
        const anchor = target ? window.__sideagent?.dom?.resolve(target) ?? undefined : undefined;
        const r = anchor?.getBoundingClientRect();
        window.__sideagent?.cursor?.for(cid)?.beginAction(id, kind,
          r ? { x:r.x, y:r.y, width:r.width, height:r.height } : undefined, anchor, label);
      }, [cid, actionId, kind, target ?? null, label ?? ""]);
    }
  } catch {
  }

  return actionId;
}

type GazeRead =
  | { kind: "element"; target: string }
  | { kind: "elements"; selector: string }
  | { kind: "rest" }
  | { kind: "off" };

export async function cursorGaze(tabId: number, cid: string, read: GazeRead): Promise<void> {
  try {
    if (read.kind === "rest" || read.kind === "off") {
      await callDom(tabId, (c: string, mode: "rest" | "off") => {
        window.__sideagent?.cursor?.for(c)?.gaze?.({ mode });
      }, [cid, read.kind]);

      return;
    }

    await ensureCursor(tabId);

    if (read.kind === "element") {
      const backendNodeId = axBackendNodeFor(tabId, parseRef(read.target));

      if (backendNodeId !== undefined) {
        const contextId = await cursorContext(tabId);
        await callOnBackendNode(tabId, backendNodeId, `function(cid) {
          const cursor = window.__sideagent?.cursor?.for(cid);
          if (this === document.body || this === document.documentElement) return;
          const r = this.getBoundingClientRect();
          cursor?.gaze?.({ mode: "at", rects: [{ x:r.x, y:r.y, width:r.width, height:r.height }] });
        }`, [cid], contextId);

        return;
      }

      if (read.target.trim().startsWith("@")) return;
      await ensureDomOps(tabId);
      await callDom(tabId, (c: string, t: string) => {
        const cursor = window.__sideagent?.cursor?.for(c);
        const el = window.__sideagent?.dom?.resolve(t);

        if (!el || el === document.body || el === document.documentElement) return;
        const r = el.getBoundingClientRect();
        cursor?.gaze?.({ mode: "at", rects: [{ x: r.x, y: r.y, width: r.width, height: r.height }] });
      }, [cid, read.target]);

      return;
    }

    await callDom(tabId, (c: string, raw: string) => {
      const selector = raw.startsWith("loc=css:") ? raw.slice("loc=css:".length) : raw;
      let nodes: Element[] = [];

      try {
        nodes = Array.from(document.querySelectorAll(selector)).slice(0, 40);
      } catch {
        return;
      }
      const rects = nodes.map((n) => n.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }));
      window.__sideagent?.cursor?.for(c)?.gaze?.({ mode: "at", rects });
    }, [cid, read.selector]);
  } catch {
  }
}

async function endCursorAction(
  tabId: number, cid: string, actionId: string, outcome: "done" | "failed" | "unknown", point?: [number, number],
): Promise<void> {
  try {
    await callDom(tabId, (cid: string, id: string, outcome: "done" | "failed" | "unknown", point: [number, number] | null) => {
      window.__sideagent?.cursor?.for(cid)?.endAction(id, outcome, point ?? undefined);
    }, [cid, actionId, outcome, point ?? null]);
  } catch {  }
}

async function recordCursorTrail(
  tabId: number,
  sessionId: string,
  vx: number,
  vy: number,
  click: boolean,
): Promise<void> {
  try {
    const scroll = await callDom(tabId, () => ({ x: window.scrollX, y: window.scrollY }), []);
    const doc = documentPoint(vx, vy, scroll.x, scroll.y);
    recordTrailPoint(sessionId, { tabId, x: doc.x, y: doc.y, click });
  } catch {
    recordTrailPoint(sessionId, { tabId, x: Math.round(vx), y: Math.round(vy), click });
  }
}

export async function playLastTrail(
  sessionId: string = LEAD_SESSION_ID,
): Promise<{ steps: number; reason?: string }> {
  const trail = trailForReplay();

  if (!trail) return { steps: 0, reason: "empty" };

  if (trail.sessionId !== sessionId) return { steps: 0, reason: "empty" };
  const pts = pointsOnTab(trail, trail.tabId);

  if (pts.length === 0) return { steps: 0, reason: "empty" };

  try {
    await chrome.tabs.get(trail.tabId);
  } catch {
    return { steps: 0, reason: "tab-gone" };
  }

  await bringForwardForUser(trail.tabId, { trailReplay: sessionId });

  await ensureCursor(trail.tabId);
  const cid = cursorId(trail.sessionId);
  await callDom(
    trail.tabId,
    (list: Array<{ x: number; y: number; click: boolean }>, id: string) => {
      window.__sideagent?.cursor?.for(id)?.replay?.(list);
    },
    [pts.map((p) => ({ x: p.x, y: p.y, click: p.click })), cid],
  );

  return { steps: pts.length };
}

export async function stopTrailReplay(sessionId?: string): Promise<void> {
  const trail = trailForReplay();

  if (!trail) return;

  if (sessionId != null && trail.sessionId !== sessionId) return;

  try {
    await callDom(
      trail.tabId,
      (id: string) => {
        window.__sideagent?.cursor?.for(id)?.stopReplay?.();
      },
      [cursorId(trail.sessionId)],
    );
  } catch {
  }
}

async function releaseHold(sessionId: string): Promise<void> {
  const tabId = await resolveOverlayTabId(sessionId);

  if (tabId == null) return;

  try {
    await ensureCursor(tabId);
    await callDom(
      tabId,
      (id: string) => {
        window.__sideagent?.cursor?.for(id)?.releaseHold?.();
      },
      [cursorId(sessionId)],
    );
  } catch {
  }
}

type ClickParams = {
  awaitPage?: boolean;
  tabId?: number;
  target?: string;
  point?: [number, number];
  position?: ElementPosition;
  button?: MouseButton;
  clickCount?: number;
  force?: boolean;
  label?: string;
};

type OpenedTab = { tabId: number; url?: string };

type KeyEventParams = {
  type: string;
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  commands?: string[];
  text?: string;
};

type ClickResult = { clicked: true; effect?: EffectReport; appeared?: PageAppeared; newTab?: { tabId: number; url?: string }; dialog?: OpenedDialog; sendConfirmed?: true; timing?: Record<string, number> };

function phaseClock() {
  const phases: Record<string, number> = {};
  let last = Date.now();

  return {
    phases,
    mark(phase: string): void {
      const now = Date.now();

      phases[phase] = (phases[phase] ?? 0) + now - last;
      last = now;
    },
  };
}

async function resolveOverlayTabId(sessionId: string): Promise<number | null> {
  try {
    const claimed = await getWorkingTabId(sessionId);

    if (claimed != null) return claimed;
  } catch {
  }

  try {
    const [active] = await activeTargetTabs();

    return active?.id ?? null;
  } catch {
    return null;
  }
}

type PageTarget = { target: string; label: string; tabId: number; url: string };

let lastActionTarget: PageTarget | null = null;

export function takeLastActionTarget(): PageTarget | null {
  const next = lastActionTarget;
  lastActionTarget = null;

  return next;
}

async function rememberActionTarget(tabId: number, target: string | undefined, label: string): Promise<PageTarget> {
  let url = "";

  try { url = (await chrome.tabs.get(tabId)).url ?? ""; } catch {  }
  lastActionTarget = { target: target ?? "", label, tabId, url };

  return lastActionTarget;
}

async function hideCursors(sessionId: string = LEAD_SESSION_ID): Promise<void> {
  const cid = cursorId(sessionId);
  const tabId = await resolveOverlayTabId(sessionId);

  if (tabId == null) return;

  try {
    await ensureCursor(tabId);
    await callDom(
      tabId,
      (id: string) => {
        window.__sideagent?.cursor?.for(id)?.hide();
        window.__sideagent?.cursor?.hide();
      },
      [cid],
    );
  } catch {
  }
}

async function leaveCursorsTowardPanel(sessionId: string = LEAD_SESSION_ID): Promise<void> {
  const cid = cursorId(sessionId);
  const tabId = await resolveOverlayTabId(sessionId);

  if (tabId == null) return;

  try {
    await ensureCursor(tabId);
    await callDom(
      tabId,
      (id: string) => {
        const leave = window.__sideagent?.cursor?.for(id)?.leaveTowardPanel?.() ?? window.__sideagent?.cursor?.leaveTowardPanel?.();

        return leave ?? Promise.resolve();
      },
      [cid],
    );
  } catch {
  }
}

async function returnCursorsFromPanel(sessionId: string = LEAD_SESSION_ID): Promise<void> {
  const cid = cursorId(sessionId);
  const tabId = await resolveOverlayTabId(sessionId);

  if (tabId == null) return;

  try {
    await ensureCursor(tabId);
    await callDom(
      tabId,
      (id: string) => {
        const back = window.__sideagent?.cursor?.for(id)?.returnFromPanel?.() ?? window.__sideagent?.cursor?.returnFromPanel?.();

        return back ?? Promise.resolve();
      },
      [cid],
    );
  } catch {
  }
}

export async function inspectStepTarget(tabId: number, target: string, caption: string, expectedUrl?: string): Promise<boolean> {
  let url = "";

  try { url = (await chrome.tabs.get(tabId)).url ?? ""; } catch { return false; }

  if (expectedUrl && url && stripHash(expectedUrl) !== stripHash(url)) {
    await clearStepInspect(tabId);

    return false;
  }

  try {
    await ensureCursor(tabId);
    const found = await callDom(
      tabId,
      async (t: string, say: string): Promise<boolean> => {
        const dom = window.__sideagent?.dom;
        const cursor = window.__sideagent?.cursor;

        if (!dom || !cursor) return false;

        try {
          const el = dom.resolve(t);

          if (!el || el === document.body || el === document.documentElement) return false;
          const box = el.getBoundingClientRect();
          const off = box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth;

          if (off) {
            const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
            el.scrollIntoView({ block: "center", inline: "nearest", behavior: reduced ? "auto" : "smooth" });

            if (!reduced) await new Promise<void>((done) => document.addEventListener("scrollend", () => done(), { once: true }));
          }

          const now = el.getBoundingClientRect();

          if (!now.width && !now.height) return false;
          cursor.inspect?.({ x: now.x, y: now.y, width: now.width, height: now.height }, say);

          return true;
        } catch {
          return false;
        }
      },
      [target, caption],
    );

    if (!found) await clearStepInspect(tabId);

    return found === true;
  } catch {
    await clearStepInspect(tabId).catch(() => {});

    return false;
  }
}

export async function clearStepInspect(tabId: number): Promise<void> {
  try {
    await callDom(tabId, () => window.__sideagent?.cursor?.clearInspect?.() ?? Promise.resolve(), []);
  } catch {  }
}

function stripHash(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";

    return parsed.href;
  } catch {
    return url;
  }
}

type ControlBannerView = {
  status?: string;
  sub?: string;
  ask?: string;
  action?: string;
  actionEnabled?: boolean;
  members?: Array<{ id: string; initial: string; color: string }>;
};

const controlBannerOwners = new Map<number, Map<string, ControlBannerView | null>>();

const controlBannerRevision = new Map<string, number>();

const controlBannerPaints = new Map<number, Promise<void>>();

const paintedControlBannerOwner = new Map<number, string>();

export function getControlBannerOwner(tabId: number): string | undefined {
  const owner = paintedControlBannerOwner.get(tabId);

  return owner && controlBannerOwners.get(tabId)?.has(owner) ? owner : undefined;
}

const bannerOwnerKey = (owner?: string) => owner || "default";

function beginBannerShow(owner: string): number {
  const revision = (controlBannerRevision.get(owner) ?? 0) + 1;
  controlBannerRevision.set(owner, revision);

  return revision;
}

function renderControlBanner(tabId: number): Promise<void> {
  const previous = controlBannerPaints.get(tabId) ?? Promise.resolve();

  const next = previous.then(async () => {
    try {
      await ensureCursor(tabId);
      const owners = controlBannerOwners.get(tabId);
      const show = !!owners?.size;
      const visible = owners ? [...owners.entries()].at(-1) : undefined;
      const view = visible?.[1] ?? null;
      await callDom(tabId, (on: boolean, banner: ControlBannerView | null) => {
        const cursor = window.__sideagent?.cursor;

        if (on) cursor?.showUserControl?.(banner ?? undefined);
        else cursor?.hideUserControl?.();
      }, [show, view]);

      if (visible) paintedControlBannerOwner.set(tabId, visible[0]);
      else paintedControlBannerOwner.delete(tabId);
    } catch {  }
  });

  controlBannerPaints.set(tabId, next);
  void next.finally(() => {
    if (controlBannerPaints.get(tabId) === next) controlBannerPaints.delete(tabId);
  });

  return next;
}

async function showControlBanners(ids: Set<number>, view: ControlBannerView | null | undefined, owner: string, revision: number): Promise<void> {
  if (controlBannerRevision.get(owner) !== revision) return;

  for (const id of ids) {
    const owners = controlBannerOwners.get(id) ?? new Map<string, ControlBannerView | null>();
    owners.delete(owner);
    owners.set(owner, view ?? null);
    controlBannerOwners.set(id, owners);
  }

  await Promise.all([...ids].map(renderControlBanner));
}

export async function showTeamControlBanners(tabIds: Iterable<number>, view?: ControlBannerView | null, owner?: string): Promise<void> {
  const key = bannerOwnerKey(owner);
  const revision = beginBannerShow(key);
  const ids = new Set([...tabIds].filter(isTabId));

  try {
    const [active] = await activeTargetTabs();

    if (active?.id != null) ids.add(active.id);
  } catch {  }

  await showControlBanners(ids, view, key, revision);
}

export async function hideCursorsForSessions(sessionIds: Iterable<string>): Promise<void> {
  await Promise.all([...sessionIds].map(id => hideCursors(id)));
}

export async function leaveCursorsForSessions(sessionIds: Iterable<string>): Promise<void> {
  await Promise.all([...sessionIds].map(id => leaveCursorsTowardPanel(id)));
}

export async function returnCursorsForSessions(sessionIds: Iterable<string>): Promise<void> {
  await Promise.all([...sessionIds].map(id => returnCursorsFromPanel(id)));
}

export async function hideControlBannersForOwner(owner: string, alsoHide: Iterable<number> = []): Promise<void> {
  const key = bannerOwnerKey(owner);
  beginBannerShow(key);
  const ids = new Set<number>(alsoHide);

  for (const [id, owners] of controlBannerOwners) {
    if (!owners.delete(key)) continue;
    ids.add(id);

    if (!owners.size) controlBannerOwners.delete(id);
  }

  await Promise.all([...ids].map(renderControlBanner));
}

export async function hideUserControlBanners(tabId?: number, owner?: string): Promise<void> {
  if (tabId == null) return hideControlBannersForOwner(bannerOwnerKey(owner));
  controlBannerOwners.delete(tabId);
  await renderControlBanner(tabId);
}

export async function cancelMarkHold(sessionId: string = LEAD_SESSION_ID): Promise<void> {
  try {
    await clearMarks(sessionId);
  } catch {
  }

  await releaseHold(sessionId);
}

async function namesOfClickTarget(tabId: number, params: ClickParams, point: [number, number] | undefined): Promise<{ plate: string; buttons: string[]; frame?: boolean }> {
  const names = await pageNamesOfClickTarget(tabId, params, point);

  return { plate: names.plate || (params.label?.trim() ?? ""), buttons: names.buttons, frame: names.frame };
}

async function pageNamesOfClickTarget(
  tabId: number,
  params: ClickParams,
  point: [number, number] | undefined,
): Promise<{ plate: string; buttons: string[]; frame?: boolean }> {
  const target = params.target;
  const none = { plate: "", buttons: [] as string[] };

  const read = `function() {
    const el = this;
    const clean = s => String(s || "").trim().replace(/\\s+/g, " ").slice(0, 40);
    const text = n => clean((n.getAttribute && (n.getAttribute("aria-label") || n.getAttribute("title"))) || n.innerText || n.textContent);
    // 快照编号可能落在按钮里的文字节点上：按包住它的元素读名字。
    const base = el && el.nodeType === 3 ? el.parentElement : el;
    const owner = (base && base.closest && base.closest('button,[role="button"],input[type="submit"],input[type="button"],a')) || base;
    const buttons = owner && owner.getAttribute ? [owner.getAttribute("aria-label"), owner.getAttribute("title"), owner.innerText || owner.value || owner.textContent].map(clean).filter(Boolean) : [];
    // 表单里的提交按钮有自己的名字（「发送」「报名」）就写它；只有没名字时才写「提交表单」。
    if (el.form && (el.type === "submit" || el.type === "image")) return { plate: buttons[buttons.length - 1] || "提交表单", buttons };
    return { plate: text(el), buttons };
  }`;

  let fromTarget = none;

  try {
    if (target) {
      const backendNodeId = axBackendNodeFor(tabId, parseRef(target));

      if (backendNodeId !== undefined) fromTarget = (await callOnBackendNode<{ plate: string; buttons: string[] }>(tabId, backendNodeId, read)) ?? none;
      else {
        await ensureDomOps(tabId);
        fromTarget = await callDom(tabId, readNamesInPage, [target, 0, 0]);
      }
    }
  } catch {  }

  let atPoint: { plate: string; buttons: string[]; frame?: boolean; unverified?: boolean } = none;

  try {
    if (point) atPoint = await sendNamesAt(tabId, point[0], point[1]);
  } catch {  }

  if (atPoint.unverified) throw notExecuted(new Error("无法核对内嵌页面中的操作目标，未点击；请由用户自己操作。"));
  return { plate: target ? fromTarget.plate : atPoint.plate, buttons: [...(fromTarget.buttons ?? []), ...(atPoint.buttons ?? [])], frame: atPoint.frame };
}

function readNamesInPage(t: string | null, px: number, py: number): { plate: string; buttons: string[]; frame?: boolean } {
  let el: Element | null | undefined;

  if (t !== null) el = window.__sideagent?.dom?.resolve(t);
  else {
    el = document.elementFromPoint(px, py);

    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(px, py);

      if (!inner || inner === el) break;
      el = inner;
    }
  }

  if (!el) return { plate: "", buttons: [] };
  const clean = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
  const label = (n: Element) => clean(n.getAttribute("aria-label") || n.getAttribute("title") || (n as HTMLElement).innerText || n.textContent);
  const owner = el.closest('button,[role="button"],input[type="submit"],input[type="button"],a') ?? el;
  const buttons = [owner.getAttribute("aria-label"), owner.getAttribute("title"), (owner as HTMLElement).innerText || (owner as HTMLInputElement).value || owner.textContent].map(clean).filter(Boolean);

  if ("form" in el && el.form && "type" in el && (el.type === "submit" || el.type === "image")) return { plate: buttons[buttons.length - 1] || "提交表单", buttons };

  return { plate: t === null ? "" : label(el), buttons, frame: t === null && /^(IFRAME|FRAME)$/.test(el.tagName) };
}

async function sendNamesAt(tabId: number, x: number, y: number): Promise<{ plate: string; buttons: string[]; frame?: boolean; unverified?: boolean }> {
  try {
    const names = await callDom(tabId, readNamesInPage, [null, x, y]);
    return names.frame ? { ...await framePointNames(tabId, x, y), frame: true } : names;
  }
  catch { return { plate: "", buttons: [], unverified: true }; }
}

function prePressNotExecuted(message: string): Error {
  return Object.assign(notExecuted(new Error(message)), { prePressRefused: true as const });
}

async function assertPointerTargetsSafeBeforePress(
  tabId: number,
  x: number,
  y: number,
  options: {
    wasFrame: boolean | undefined;
    sendConfirmed: boolean;
    allowSendButton: boolean;
    sendGuard?: SendGuard;
  },
): Promise<void> {
  if (options.sendConfirmed && options.sendGuard) {
    await recheckConfirmedSend(options.sendGuard);
  }

  const current = await sendNamesAt(tabId, x, y);
  if (current.unverified || Boolean(options.wasFrame) !== Boolean(current.frame)) {
    throw prePressNotExecuted(options.wasFrame || current.frame
      ? "内嵌页面的操作目标已变化，未点击；请重新查看页面。"
      : "无法核对操作目标的最新状态，未点击；请重新查看页面。");
  }

  const pay = current.buttons.find(isPayLabel);
  if (pay) await stopBeforePay(tabId, pay, x, y);

  if (options.sendConfirmed || !current.buttons.some(isSendLabel)) return;

  if (!options.allowSendButton) {
    throw prePressNotExecuted("操作目标已变为发送按钮，不能双击，未点击；请重新查看页面。");
  }

  if (current.frame) {
    throw prePressNotExecuted("内嵌页面的操作目标已变为发送按钮，未点击；请重新查看页面。");
  }

  const sendName = current.buttons.find(isSendLabel) ?? "";
  if (sendLabelKind(sendName) === "send") {
    throw prePressNotExecuted("操作目标已变为发送按钮，未点击；请重新查看页面。");
  }

  const details = await readSendDetails(tabId, x, y).catch((): SendDetails => ({ binding: "unavailable" }));
  if (details.content || details.binding === "unavailable") {
    throw prePressNotExecuted("回复内容或发送目标在点击前已变化，未点击；请重新查看页面。");
  }
}

function pointInFrame(q: number[] | undefined, width: number | undefined, height: number | undefined, x: number, y: number): [number, number] {
  if (!q || q.length !== 8 || !q.every(Number.isFinite) || typeof width !== "number" || !Number.isFinite(width) || width <= 0 || typeof height !== "number" || !Number.isFinite(height) || height <= 0) throw new Error("无法核对内嵌页面");
  const ax = q[2]! - q[0]!, ay = q[3]! - q[1]!, bx = q[6]! - q[0]!, by = q[7]! - q[1]!;
  const determinant = ax * by - ay * bx;
  if (!determinant || Math.abs(q[4]! - (q[2]! + q[6]! - q[0]!)) > 0.001 || Math.abs(q[5]! - (q[3]! + q[7]! - q[1]!)) > 0.001) throw new Error("无法核对内嵌页面");
  const dx = x - q[0]!, dy = y - q[1]!;
  const px = ((dx * by - dy * bx) / determinant) * width;
  const py = ((dy * ax - dx * ay) / determinant) * height;
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px >= width || py >= height) throw new Error("无法核对内嵌页面");
  return [px, py];
}

async function framePointNames(tabId: number, x: number, y: number): Promise<{ plate: string; buttons: string[] }> {
  holdAttach(tabId);
  try {
    const root = await sendCommand<{ frameTree?: { frame?: { id?: string } } }>(tabId, "Page.getFrameTree");
    const rootId = root.frameTree?.frame?.id;
    if (!rootId) throw new Error("无法核对内嵌页面");
    let sessionId: string | undefined;
    let sessionRootId = rootId;
    const command = <T>(method: string, params: Record<string, unknown>) => sessionId
      ? sendChildCommand<T>(tabId, sessionId, method, params)
      : sendCommand<T>(tabId, method, params);
    for (let depth = 0; depth < 8; depth++) {
      const hit = await command<{ backendNodeId?: number; frameId?: string }>("DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y) });
      if (typeof hit.backendNodeId !== "number") throw new Error("无法核对内嵌页面");
      const desc = await command<{ node?: { nodeName?: string; frameId?: string } }>("DOM.describeNode", { backendNodeId: hit.backendNodeId });
      const node = desc.node;
      if (!node?.nodeName) throw new Error("无法核对内嵌页面");
      if (/^(IFRAME|FRAME)$/.test(node.nodeName)) {
        if (!node.frameId) throw new Error("无法核对内嵌页面");
        const box = await command<{ model?: { content?: number[] } }>("DOM.getBoxModel", { backendNodeId: hit.backendNodeId });
        const child = await childFrameSession(tabId, node.frameId);
        const viewport = await sendChildCommand<{ result?: { value?: { width?: number; height?: number } } }>(tabId, child, "Runtime.evaluate", { expression: "({width:innerWidth,height:innerHeight})", returnByValue: true });
        [x, y] = pointInFrame(box.model?.content, viewport.result?.value?.width, viewport.result?.value?.height, x, y);
        sessionId = child;
        sessionRootId = node.frameId;
        continue;
      }
      if (!hit.frameId || (depth === 0 && hit.frameId === rootId)) throw new Error("无法核对内嵌页面");
      const world = await command<{ executionContextId?: number }>("Page.createIsolatedWorld", { frameId: hit.frameId, worldName: "sideagent-frame-safety" });
      if (typeof world.executionContextId !== "number") throw new Error("无法核对内嵌页面");
      let localX = x, localY = y;
      if (hit.frameId !== sessionRootId) {
        const owner = await command<{ backendNodeId?: number }>("DOM.getFrameOwner", { frameId: hit.frameId });
        if (typeof owner.backendNodeId !== "number") throw new Error("无法核对内嵌页面");
        const box = await command<{ model?: { content?: number[] } }>("DOM.getBoxModel", { backendNodeId: owner.backendNodeId });
        const viewport = await command<{ result?: { value?: { width?: number; height?: number } } }>("Runtime.evaluate", { contextId: world.executionContextId, expression: "({width:innerWidth,height:innerHeight})", returnByValue: true });
        [localX, localY] = pointInFrame(box.model?.content, viewport.result?.value?.width, viewport.result?.value?.height, x, y);
      }
      const resolved = await command<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: hit.backendNodeId, executionContextId: world.executionContextId });
      if (!resolved.object?.objectId) throw new Error("无法核对内嵌页面");
      const value = await command<{ result?: { value?: { matched?: boolean; plate?: string; buttons?: string[] } } }>("Runtime.callFunctionOn", {
        objectId: resolved.object.objectId, returnByValue: true, arguments: [{ value: localX }, { value: localY }],
        functionDeclaration: `function(x,y) { const el = this.nodeType === 3 ? this.parentElement : this; let node = el; while (node) { const root = node.getRootNode(); const hit = root.elementFromPoint(x,y); if (!hit || (hit !== node && !node.contains(hit))) return {matched:false}; node = root.host || null; } const owner = el.closest('button,[role="button"],input[type="submit"],input[type="button"],a') || el; const clean = s => String(s || "").trim().replace(/\\s+/g, " ").slice(0, 40); const buttons = [owner.getAttribute("aria-label"), owner.getAttribute("title"), owner.innerText || owner.value || owner.textContent].map(clean).filter(Boolean); return {matched:true,plate:buttons.at(-1) || "",buttons}; }`,
      });
      const names = value.result?.value;
      if (!names || names.matched !== true || typeof names.plate !== "string" || !Array.isArray(names.buttons) || !names.buttons.every(button => typeof button === "string")) throw new Error("无法核对内嵌页面");
      return { plate: names.plate, buttons: names.buttons };
    }
    throw new Error("无法核对内嵌页面");
  } finally { releaseAttachHold(tabId); }
}

async function resolvePointerTarget(
  tabId: number,
  params: ClickParams,
  beforeDispatch?: DispatchGuard,
): Promise<{ point: [number, number]; targetRect?: DomRect }> {
  try {
    return await locatePointerTarget(tabId, params, beforeDispatch);
  } catch (error) {
    throw notExecuted(error);
  }
}

async function locatePointerTarget(
  tabId: number,
  params: ClickParams,
  beforeDispatch?: DispatchGuard,
): Promise<{ point: [number, number]; targetRect?: DomRect }> {
  const target = params.target;
  let point = params.point;

  if (!point && !target) throw new Error("需要 target 或 point 参数");

  if (params.position && !target && !point) {
    throw new Error("position 需要配合 target（相对元素左上角 CSS 像素）");
  }

  let targetRect: DomRect | undefined;

  if (target) {
    const ref = parseRef(target);
    const backendNodeId = axBackendNodeFor(tabId, ref);
    let resolvedViaCdp = false;

    if (backendNodeId !== undefined) {
      try {
        targetRect = await rectOfBackendNode(tabId, backendNodeId, false, beforeDispatch);

        if (!isDomRect(targetRect)) throw new Error("无法获取元素位置");

        if (!point) {
          point = pointInElementRect(targetRect, params.position);
        }

        resolvedViaCdp = true;
      } catch (e) {
        if (!isDebuggerUnavailable(e)) {
          if (e && typeof e === "object" && "executionFact" in e) {
            const fact = (e as {executionFact:unknown}).executionFact;
            if (fact === "not_executed") throw e;
            throw Object.assign(new Error(`ref @${ref} 量不到位置，结果未知。请重新 snapshot 看页面：操作没生效就用当前的 ref 再做一次（${oneLine(e)}）`),{executionFact:fact});
          }
          const reason = oneLine(e);
          const hint = await hiddenFieldHint(tabId, { backendNodeId }, "click");

          throw notExecuted(new Error(hint ? `ref @${ref} 点击失败（${reason}）${hint}` : `ref @${ref} 已失效，操作未执行。请重新 snapshot，确认当前目标并使用新的 ref，不要重试旧 ref（${reason}）`));
        }
      }
    }

    if (!resolvedViaCdp) {
      await ensureDomOps(tabId, beforeDispatch);

      const res = await callDom(
        tabId,
        readDomTargetRect,
        [target], undefined, beforeDispatch,
      );

      if (!res || !res.ok) {
        throw new Error(res?.ok === false ? res.error + await hiddenFieldHint(tabId, { target }, "click") : `未找到目标元素：${target}`);
      }

      if (!isDomRect(res.rect)) throw new Error(`未找到目标元素：${target}`);

      targetRect = res.rect;
      if (!point) point = pointInElementRect(targetRect, params.position);
    }
  }

  if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
    throw new Error(`无法获取操作坐标：target=${target ?? "none"}`);
  }

  return { point, targetRect };
}

const TARGET_OWNS_HIT_JS = `function ownsUpward(el, hit) {
  if (!el || !hit) return false;
  if (el === hit) return true;
  if (el.contains && el.contains(hit)) return true;
  var n = hit;
  var seen = [];
  while (n) {
    if (n === el) return true;
    if (seen.indexOf(n) >= 0) break;
    seen.push(n);
    var root = n.getRootNode && n.getRootNode();
    if (root && root.host && root.host !== n) { n = root.host; continue; }
    n = n.parentElement;
  }
  return false;
}
function targetOwnsHit(el, top, x, y) {
  if (ownsUpward(el, top)) return true;
  var node = el;
  var seen = [];
  while (node) {
    if (seen.indexOf(node) >= 0) break;
    seen.push(node);
    var root = node.getRootNode && node.getRootNode();
    var host = root && root.host;
    if (host && root && typeof root.elementFromPoint === "function") {
      if (top === host) {
        var inner = root.elementFromPoint(x, y);
        if (!inner || inner === top) return false;
        if (ownsUpward(el, inner)) return true;
        return targetOwnsHit(el, inner, x, y);
      }
      node = host;
      continue;
    }
    node = node.parentElement;
  }
  return false;
}
function assertUsable(el) {
  var control = el.closest("button,input,select,textarea,option,optgroup");
  if ((control && control.matches(":disabled")) || el.closest('[inert],[aria-disabled="true"]')) throw new Error("目标不可用（disabled），操作未执行。点了也不会有反应：先满足页面的条件（例如填完必填项）再点，或换别的目标。");
  if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true })) throw new Error("目标不可见，操作未执行。请重新 snapshot 确认当前目标。");
}`;

type FragmentProof = { href: string; backendNodeId: number } | { href: string; key: string };
type ConfirmedPoint = { point: [number, number]; targetRect: DomRect; fragment?: FragmentProof };

const CONFIRM_CLICK_JS = `function(allowFragment) {
  ${TARGET_OWNS_HIT_JS}
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  if (!el || !el.isConnected) throw new Error("ref 已失效，操作未执行。请重新 snapshot，在当前页面确认目标并使用新的 ref；不要继续重试旧 ref。");
  assertUsable(el);
  if (typeof el.scrollIntoViewIfNeeded === "function") el.scrollIntoViewIfNeeded({ block: "center", inline: "center" });
  else el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) throw new Error("元素不可见（零尺寸）");
  const hitPoint = allowFragment ? (${wrappedLinkPoint.toString()})(el) : undefined;
  const x = hitPoint ? hitPoint[0] : r.x + r.width / 2;
  const y = hitPoint ? hitPoint[1] : r.y + r.height / 2;
  const top = document.elementFromPoint(x, y);
  if (!top) throw new Error("目标处没有可命中的元素，操作未执行。请重新 snapshot 确认当前目标。");
  if (!targetOwnsHit(el, top, x, y)) {
    throw new Error("目标被其他元素覆盖，操作未执行。请重新 snapshot 确认当前可点击目标，不要点击原坐标处的其他对象。");
  }
  if (hitPoint && !(${linkOwnsPoint.toString()})(el, x, y, el.href)) throw new Error("链接片段被覆盖，操作未执行。");
  return { x: r.x, y: r.y, width: r.width, height: r.height, hitPoint, fragmentHref: hitPoint ? el.href : undefined };
}`;

const HIT_TEST_AT_JS = `function(x, y, href) {
  ${TARGET_OWNS_HIT_JS}
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  if (!el || !el.isConnected) throw new Error("ref 已失效，操作未执行。请重新 snapshot，在当前页面确认目标并使用新的 ref；不要继续重试旧 ref。");
  assertUsable(el);
  const top = document.elementFromPoint(x, y);
  if (!top) throw new Error("目标处没有可命中的元素，操作未执行。请重新 snapshot 确认当前目标。");
  if (!targetOwnsHit(el, top, x, y)) {
    throw new Error("目标被其他元素覆盖，操作未执行。请重新 snapshot 确认当前可点击目标，不要点击原坐标处的其他对象。");
  }
  if (href && !(${linkOwnsPoint.toString()})(el, x, y, href)) throw new Error("链接命中目标已变化，操作未执行。");
  return true;
}`;

function isPrePressTargetError(e: unknown): boolean {
  if (e && typeof e === "object" && ("prePressRefused" in e || "heldReason" in e)) return true;

  return /覆盖|挡住|已失效|可命中|不可见|不可用|不稳定|未找到目标|视口|坐标|替换|TARGET_GONE/.test(oneLine(e));
}

const TARGET_CHECK_REFUSAL = /已失效|覆盖|可命中|不可见|不可用/;

const TOP_AT_JS = `function(point) {
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  const r = el.getBoundingClientRect();
  const x = point ? point[0] : r.x + r.width / 2, y = point ? point[1] : r.y + r.height / 2;
  let top = document.elementFromPoint(x, y);
  while (top && top.shadowRoot) { const inner = top.shadowRoot.elementFromPoint(x, y); if (!inner || inner === top) break; top = inner; }
  return top;
}`;

async function explainRefusal(tabId: number, backendNodeId: number, error: unknown, point?: [number, number]): Promise<string> {
  const message = oneLine(error).replace(/^Error:\s*/, "").split(/\s+at\s+\S+\s+\(/)[0]!.trim();

  if (!/覆盖/.test(message)) return message;
  const objectGroup = `bys-covered-${crypto.randomUUID()}`;

  try {
    const target = await sendCommand<{ object?: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId, objectGroup });

    if (!target.object?.objectId) return message;
    const top = await sendCommand<{ result?: { objectId?: string } }>(tabId, "Runtime.callFunctionOn", { objectId: target.object.objectId, functionDeclaration: TOP_AT_JS, arguments: [{ value: point ?? null }], objectGroup });

    if (!top.result?.objectId) return message;
    const hit = (await sendCommand<{ node: { backendNodeId: number } }>(tabId, "DOM.describeNode", { objectId: top.result.objectId })).node.backendNodeId;
    const { nodes } = await sendCommand<{ nodes: AxNodeLite[] }>(tabId, "Accessibility.getPartialAXTree", { backendNodeId: hit, fetchRelatives: true });
    const byId = new Map(nodes.map(n => [n.nodeId, n]));
    const targetTree = await sendCommand<{ nodes: AxNodeLite[] }>(tabId, "Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true });
    const holdsTarget = new Set(targetTree.nodes.map(n => n.nodeId));
    const first = nodes.find(n => n.backendDOMNodeId === hit);
    let named = first;

    while (named && named.role?.value !== "RootWebArea" && !holdsTarget.has(named.nodeId) && (named.ignored || !(String(named.name?.value ?? "").trim() || /dialog/.test(named.role?.value ?? "")))) {
      named = named.parentId ? byId.get(named.parentId) : undefined;
    }

    if (!named || named.role?.value === "RootWebArea" || holdsTarget.has(named.nodeId)) named = first;
    const id = named?.backendDOMNodeId;

    if (!named || id === undefined) return message;
    const ownText = named.childIds?.map(c => byId.get(c)).find(c => c?.role?.value === "StaticText")?.name?.value;
    const name = String(named.name?.value || ownText || "").replace(/\s+/g, " ").trim().slice(0, 40);

    if (isAxNode(tabId, backendNodeId)) addAxRefs(tabId, [id]);

    return `目标被 @${id} ${named.ignored ? "元素" : named.role?.value ?? "元素"} 挡住，操作未执行，挡住它的元素也没有被点。${name ? `挡住的元素名字：${wrapPageContent(name)}` : ""}先处理挡住的元素（例如关掉弹层），再重新 snapshot 确认目标。`;
  } catch {
    return message;
  } finally {
    await sendCommand(tabId, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }
}

async function confirmPointerTarget(
  tabId: number,
  target: string,
  beforeDispatch?: DispatchGuard,
  fragment?: { key?: string },
): Promise<ConfirmedPoint> {
  try {
    return await checkPointerTarget(tabId, target, beforeDispatch, fragment);
  } catch (error) {
    throw notExecuted(error);
  }
}

async function checkPointerTarget(
  tabId: number,
  target: string,
  beforeDispatch?: DispatchGuard,
  fragment?: { key?: string },
): Promise<ConfirmedPoint> {
  const ref = parseRef(target);
  const backendNodeId = axBackendNodeFor(tabId, ref);

  if (backendNodeId !== undefined) {
    try {
      const rect = await callOnBackendNode<(DomRect & {hitPoint?: [number, number]; fragmentHref?: string}) | undefined>(tabId, backendNodeId, CONFIRM_CLICK_JS, [!!fragment], undefined, undefined, beforeDispatch);

      if (!rect || typeof rect.x !== "number") throw new Error("无法确认目标位置");

      return {
        targetRect: rect,
        point: rect.hitPoint ?? pointInElementRect(rect),
        ...(rect.fragmentHref && { fragment: { href: rect.fragmentHref, backendNodeId } }),
      };
    } catch (e) {
      if (!isDebuggerUnavailable(e)) {
        if (TARGET_CHECK_REFUSAL.test(oneLine(e))) throw notExecuted(new Error(await explainRefusal(tabId, backendNodeId, e)));

        if (e && typeof e === "object" && "executionFact" in e) throw e;
        const msg = oneLine(e);
        throw notExecuted(new Error(
          `ref @${ref} 已失效，操作未执行。请重新 snapshot，确认当前目标并使用新的 ref，不要重试旧 ref（${msg}）`,
        ));
      }
    }
  }

  await ensureDomOps(tabId, beforeDispatch);

  const res = await callDom(
    tabId,
    (t: string, key: string | null): { ok: true; rect: DomRect & {hitPoint?: [number, number]; fragmentHref?: string} } | { ok: false; error: string } => {
      const dom = window.__sideagent?.dom;

      if (!dom) return { ok: false, error: "domops 未注入" };

      try {
        return { ok: true, rect: dom.confirmForClick(t, key) };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);

        return { ok: false, error: message };
      }
    },
    [target, fragment?.key ?? null], undefined, beforeDispatch,
  );

  if (!res || !res.ok) {
    throw new Error(res?.ok === false ? res.error : `未找到目标元素：${target}`);
  }

  if (!res.rect || typeof res.rect.x !== "number") {
    throw new Error(`未找到目标元素：${target}`);
  }

  return {
    targetRect: res.rect,
    point: res.rect.hitPoint ?? pointInElementRect(res.rect),
    ...(fragment?.key && res.rect.fragmentHref && {fragment: {href: res.rect.fragmentHref, key: fragment.key}}),
  };
}

async function hitTestPointerTarget(tabId: number, target: string, x: number, y: number, fragment?: FragmentProof): Promise<void> {
  const ref = parseRef(target);
  const backendNodeId = axBackendNodeFor(tabId, ref);

  if (fragment && ("backendNodeId" in fragment ? fragment.backendNodeId !== backendNodeId : backendNodeId !== undefined)) {
    throw notExecuted(new Error("链接引用已失效，操作未执行。"));
  }
  if (backendNodeId !== undefined) {
    try {
      await callOnBackendNode<boolean>(tabId, backendNodeId, HIT_TEST_AT_JS, [x, y, fragment?.href ?? null]);

      return;
    } catch (e) {
      if (fragment || !isDebuggerUnavailable(e)) {
        if (TARGET_CHECK_REFUSAL.test(oneLine(e))) throw notExecuted(new Error(await explainRefusal(tabId, backendNodeId, e, [x, y])));

        if (e && typeof e === "object" && "executionFact" in e) throw e;
        const msg = oneLine(e);
        throw notExecuted(new Error(
          `ref @${ref} 已失效，操作未执行。请重新 snapshot，确认当前目标并使用新的 ref，不要重试旧 ref（${msg}）`,
        ));
      }
    }
  }

  await ensureDomOps(tabId);

  const res = await callDom(
    tabId,
    (t: string, px: number, py: number, key: string | null, href: string | null): { ok: true } | { ok: false; error: string } => {
      const dom = window.__sideagent?.dom;

      if (!dom) return { ok: false, error: "domops 未注入" };

      try {
        dom.hitTestAt(t, px, py, key, href);

        return { ok: true };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);

        return { ok: false, error: message };
      }
    },
    [target, x, y, fragment && "key" in fragment ? fragment.key : null, fragment?.href ?? null],
  );

  if (!res || !res.ok) {
    throw new Error(res?.ok === false ? res.error : `未找到目标元素：${target}`);
  }
}

type OpenWatch = { workingTabId: number; windowId: number; activeBefore?: number; windowOpens: number; stop: () => void };

async function watchOpenedTabs(tab: chrome.tabs.Tab & { id: number }): Promise<OpenWatch> {
  const watch: OpenWatch = { workingTabId: tab.id, windowId: tab.windowId, windowOpens: 0, stop: () => {} };

  try { watch.activeBefore = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id; } catch {  }
  const onEvent = (source: chrome.debugger.Debuggee, method: string) => { if (source.tabId === tab.id && method === "Page.windowOpen") watch.windowOpens += 1; };
  const onCreated = (created: chrome.tabs.Tab) => { if (created.id !== undefined && openedByAssistant(created, watch, false)) void restoreForeground(created.id, watch); };

  try {
    chrome.debugger.onEvent.addListener(onEvent);
    chrome.tabs.onCreated.addListener(onCreated);
    watch.stop = () => { chrome.debugger.onEvent.removeListener(onEvent); chrome.tabs.onCreated.removeListener(onCreated); };
  } catch {  }

  return watch;
}

function openedByAssistant(tab: chrome.tabs.Tab, watch: OpenWatch, allowUnknownOpener: boolean): boolean {
  if (tab.openerTabId === watch.workingTabId) return true;

  if (tab.openerTabId === undefined) return allowUnknownOpener;

  return watch.windowOpens > 0 && tab.openerTabId === watch.activeBefore && tab.windowId === watch.windowId;
}

async function restoreForeground(openedId: number, watch: OpenWatch): Promise<void> {
  if (watch.activeBefore === undefined || watch.activeBefore === openedId) return;

  try {
    const [active] = await chrome.tabs.query({ active: true, windowId: watch.windowId });

    if (active?.id !== openedId) return;
    await putBackUserTab(watch.activeBefore);
  } catch {  }
}

async function followOpenedTab(before: ReadonlySet<number>, watch: OpenWatch, sessionId: string): Promise<{ tabId: number; url?: string } | undefined> {
  try {
    const tabs = await chrome.tabs.query({});

    const opened = tabs.find((tab) => tab.id !== undefined && tab.id !== watch.workingTabId && !before.has(tab.id)
      && openedByAssistant(tab, watch, true)
      && tab.id > (before.size ? Math.max(...before) : 0));

    if (opened?.id === undefined) return undefined;

    if (openedByAssistant(opened, watch, false)) await restoreForeground(opened.id, watch);

    try {
      await switchTab({ tabId: opened.id }, sessionId);
    } catch {
    }

    const openedTab: OpenedTab = { tabId: opened.id };

    if (opened.url) openedTab.url = opened.url;

    return openedTab;
  } catch {
    return undefined;
  }
}

async function assertNotOwnOverlay(tabId: number, x: number, y: number): Promise<void> {
  const hit = await callDom(
    tabId,
    (px: number, py: number, attr: string): boolean => !!document.elementFromPoint(px, py)?.closest(`[${attr}]`),
    [x, y, OVERLAY_ATTR],
  ).catch(() => false);

  if (hit === true) throw notExecuted(new Error("这里是助手自己在页面上画的确认按钮或状态条，只能由用户来点，操作未执行。请在回复里请用户确认，不要点它。"));
}

async function withUncoveredTarget<T>(params: ClickParams, sessionId: string, beforeDispatch: DispatchGuard | undefined, action: () => Promise<T>): Promise<T> {
  if (!params.target) return action();
  const tab = await resolveWorkingTab(params.tabId, sessionId);
  if (tab.id === undefined) return action();
  const tabId = tab.id;
  await assertObservedDocument(tabId, sessionId, [params.target]);
  const { point: [x, y] } = await resolvePointerTarget(tabId, params, beforeDispatch);
  const token = crypto.randomUUID();
  try {
    await ensureCursor(tabId);
    const backendNodeId = axBackendNodeFor(tabId, parseRef(params.target));
    if (backendNodeId !== undefined) {
      const contextId = await cursorContext(tabId);
      await callOnBackendNode(tabId, backendNodeId, `function(x, y, token) { return window.__sideagent?.uncoverPageTarget?.(this, x, y, token) ?? false; }`, [x, y, token], contextId);
    } else {
      await ensureDomOps(tabId);
      await callDom(tabId, (target: string, px: number, py: number, id: string) => {
        const el = window.__sideagent?.dom?.resolve(target);
        return el ? window.__sideagent?.uncoverPageTarget?.(el, px, py, id) ?? false : false;
      }, [params.target, x, y, token]);
    }
  } catch {  }
  try {
    return await action();
  } finally {
    await callDom(tabId, (id: string) => { window.__sideagent?.restorePageTarget?.(id); }, [token]).catch(() => {});
  }
}

async function callPointGuard(
  tabId: number,
  x: number,
  y: number,
  kind: "remember" | "confirm",
): Promise<void> {
  await ensureDomOps(tabId);

  const res = await callDom(
    tabId,
    (px: number, py: number, mode: "remember" | "confirm"): { ok: true } | { ok: false; error: string } => {
      const dom = window.__sideagent?.dom;

      if (!dom) return { ok: false, error: "domops 未注入" };

      try {
        if (mode === "remember") dom.rememberPoint(px, py);
        else dom.confirmPoint(px, py);

        return { ok: true };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);

        return { ok: false, error: message };
      }
    },
    [x, y, kind],
  );

  if (!res || !res.ok) {
    throw new Error(res?.ok === false ? res.error : "无法确认该坐标操作");
  }
}

export async function hover(
  params: ClickParams,
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: DispatchGuard,
): Promise<{ hovered: true }> {
  await beforeDispatch?.();
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  await assertObservedDocument(tab.id, sessionId, [params.target]);
  const { point: [x, y] } = await resolvePointerTarget(tab.id, params, beforeDispatch);
  const cid = cursorId(sessionId);
  const actionId = beforeDispatch ? "" : await beginCursorAction(tab.id, cid, "hover", params.target, params.label);

  try {
    if (!beforeDispatch) await cursorMove(tab.id, x, y, cid);
    if (beforeDispatch) {
      await callDom(tab.id, (px: number, py: number, id: string) => { window.__sideagent?.cursor?.for(id)?.expect?.(px, py); }, [x, y, cid]).catch(() => {});
      await sendCommand(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, beforeDispatch);
    } else await sendCommand(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await endCursorAction(tab.id, cid, actionId, "done");
  } catch (error) {
    await endCursorAction(tab.id, cid, actionId, "failed");
    throw error;
  }

  if (!beforeDispatch) await recordCursorTrail(tab.id, sessionId, x, y, false);
  await rememberActionTarget(tab.id, params.target, params.label?.trim() ?? "");

  return { hovered: true };
}

const SEND_MULTI_CLICK = "「发送」按钮不能连点：一次确认只能发一条，连点可能发出好几次。这次没有点；要发送请用 click 工具单击（不带 clickCount），扩展会先在网页上问用户。";

type PointerDispatchGuard = DispatchGuard & { notePointerEffect?: () => void };

export async function click(
  params: ClickParams,
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: PointerDispatchGuard,
  sendGuard?: SendGuard,
  showCursor = !beforeDispatch,
): Promise<ClickResult> {
  const clock = phaseClock();

  return withUncoveredTarget(params, sessionId, beforeDispatch, () => {
    clock.mark("uncover");

    return clickTarget(params, sessionId, clock, beforeDispatch, sendGuard, showCursor);
  });
}

async function clickTarget(params: ClickParams, sessionId: string, clock: ReturnType<typeof phaseClock>, beforeDispatch?: PointerDispatchGuard, sendGuard?: SendGuard, showCursor = !beforeDispatch): Promise<ClickResult> {
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  await assertObservedDocument(tab.id, sessionId, [params.target]);
  const tabId = tab.id;
  const cid = cursorId(sessionId);
  const target = params.target;
  const pressGuard = beforeDispatch && Object.assign(async () => beforeDispatch(), { checkNow: beforeDispatch.checkNow, noteEffect: beforeDispatch.notePointerEffect ?? beforeDispatch.noteEffect });

  const tabsBefore = new Set<number>(await (async () => {
    try {
      const tabs = await chrome.tabs.query({});

      return tabs.map((tab) => tab.id).filter((id): id is number => id !== undefined);
    } catch {
      return [];
    }
  })());

  const { point, targetRect } = await resolvePointerTarget(tabId, params, beforeDispatch);

  if (point) await assertNotOwnOverlay(tabId, point[0], point[1]);

  const { plate: name, buttons, frame } = await namesOfClickTarget(tabId, params, point);
  const payName = buttons.find(isPayLabel);

  if (payName) await stopBeforePay(tabId, payName, point[0], point[1]);
  const sendName = buttons.find(isSendLabel) ?? "";

  if (sendName && (params.clickCount ?? 1) > 1) throw notExecuted(new Error(SEND_MULTI_CLICK));

  await beforeDispatch?.();
  clock.mark("locate");
  let [x, y] = point!;
  let sendConfirmed = await confirmSendIfNeeded(tabId, sendName, sendGuard, () => readSendDetails(tabId, x, y));
  clock.mark("sendConfirm");

  if (!target) {
    await callPointGuard(tabId, x, y, "remember");
  }

  const button: MouseButton = params.button ?? "left";
  const clickCount = Math.max(1, Math.floor(params.clickCount ?? 1));
  const force = params.force === true;
  const modifiers = modifierMaskFor(sessionId, tab.id);

  const defaultLinkPoint = !params.point && !params.position && button === "left" && clickCount === 1 ? { key: targetRect?.fragmentKey } : undefined;
  const actionId = showCursor ? await beginCursorAction(tabId, cid, "click", target, name) : "";
  const opens = await watchOpenedTabs({ ...tab, id: tabId });
  clock.mark("prepare");

  try {
    if (showCursor) await cursorMove(tabId, x, y, cid);
    clock.mark("cursor");

    let fragment: FragmentProof | undefined;
    if (target && !force) {
      const confirmed = await confirmPointerTarget(tabId, target, beforeDispatch, defaultLinkPoint);
      fragment = confirmed.fragment;

      if (params.position) {
        [x, y] = pointInElementRect(confirmed.targetRect, params.position);
      } else {
        x = confirmed.point[0];
        y = confirmed.point[1];
      }
      clock.mark("confirm");

      if (x !== point[0] || y !== point[1]) {
        if (showCursor) await cursorMove(tabId, x, y, cid);
        clock.mark("cursor");
      }
    }

    const pointer: { phase: "untouched" | "moved" | "press_dispatched" } = { phase: "untouched" };
    let effect: EffectReport | undefined;
    let undo: Awaited<ReturnType<typeof beforeWrite>> | undefined;

    try {
      const finalNames = x !== point[0] || y !== point[1] ? await sendNamesAt(tabId, x, y).catch(() => ({ buttons: [] as string[] })) : { buttons: [] as string[] };
      if ("unverified" in finalNames && finalNames.unverified) throw notExecuted(new Error("无法核对内嵌页面中的操作目标，未点击；请由用户自己操作。"));
      const finalButtons = finalNames.buttons;
      const finalPay = finalButtons.find(isPayLabel);

      if (finalPay) await stopBeforePay(tabId, finalPay, x, y);

      if (!sendConfirmed && (x !== point[0] || y !== point[1])) {
        const finalName = finalButtons.find(isSendLabel) ?? "";

        if (finalName && clickCount > 1) throw notExecuted(new Error(SEND_MULTI_CLICK));
        sendConfirmed = await confirmSendIfNeeded(tabId, finalName, sendGuard, () => readSendDetails(tabId, x, y));
      }

      await beforeDispatch?.();
      await sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers },beforeDispatch);
      pointer.phase = "moved";
      heldOf(sessionId).pointer = [x, y];
      const effectPending = beginEffect(tabId, { point: [x, y] });
      const undoPending = trackWrite(sessionId, tabId, { point: [x, y] });

      if (!force) {
        if (target) {
          await hitTestPointerTarget(tabId, target, x, y, fragment);
        } else {
          await callPointGuard(tabId, x, y, "confirm");
        }
      }

      const [effectToken, undoMark] = await Promise.all([effectPending, undoPending]);
      undo = undoMark;
      await assertPointerTargetsSafeBeforePress(tabId, x, y, {
        wasFrame: frame,
        sendConfirmed,
        allowSendButton: true,
        sendGuard,
      });
      const dialogWatch = watchDialog(tabId);
      clock.mark("preflight");

      const dispatch = fragment && target ? Object.assign(async () => {
        await pressGuard?.();
        await hitTestPointerTarget(tabId, target, x, y, fragment);
      }, {checkNow: pressGuard?.checkNow, noteEffect: pressGuard?.noteEffect}) : pressGuard;
      const pressing = (async () => {
        for (let n = 1; n <= clickCount; n++) {
          await beforeDispatch?.();
          await sendCommand(tabId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            buttons: pressedButtonsMask(button) | buttonsMaskFor(sessionId),
            clickCount: n,
            modifiers,
          },dispatch);
          pointer.phase = "press_dispatched";
          await sendCommand(tabId, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            buttons: buttonsMaskFor(sessionId),
            clickCount: n,
            modifiers,
          });
        }
        clock.mark("press");

        return await collectEffect(tabId, effectToken, clock.mark);
      })();

      try {
        const settled = await Promise.race([
          pressing.then(report => ({ effect: report })),
          dialogWatch.opened.then(opened => ({ dialog: opened })),
        ]);

        if ("dialog" in settled) {
          pressing.catch(() => {});
          void endCursorAction(tabId, cid, actionId, "done", [x, y]);

          await rememberActionTarget(tabId, target, name);

          return { clicked: true, dialog: settled.dialog, ...(sendConfirmed ? { sendConfirmed: true as const } : {}) };
        }

        effect = settled.effect;
      } finally {
        dialogWatch.stop();
      }
    } catch (e) {
      if (e && typeof e === "object" && "executionFact" in e && e.executionFact === "not_executed") {
        if (pointer.phase !== "untouched" && !isPrePressTargetError(e)) Object.assign(e,{executionFact:"unknown"});
        throw e;
      }
      if (pointer.phase === "press_dispatched") {
        throw new Error(
          `点击可能已送达，后续 CDP 返回异常（${oneLine(e)}）。请 snapshot 看当前页面：点击没生效就再点一次。`,
        );
      }

      if (e instanceof FillRefused || (e as { executionFact?: string })?.executionFact === "not_executed") throw e;

      if (pointer.phase !== "untouched") {
        if (isPrePressTargetError(e)) throw notExecuted(e);
        throw new Error(
          `点击是否送达无法确认，后续 CDP 返回异常（${oneLine(e)}）。请 snapshot 看当前页面：点击没生效就再点一次。`,
        );
      }

      if (target && button === "left" && clickCount === 1 && !force) {
        await ensureDomOps(tabId, beforeDispatch);
        let fallbackEffect: EffectReport | undefined;
        const fallbackToken = await beginEffect(tabId, { point: [x, y] });
        const fallbackWatch = watchDialog(tabId);

        try {
          await beforeDispatch?.();

          const fallbackClick = (async () => {
            await callDom(
              tabId,
              (t: string) => {
                const dom = window.__sideagent?.dom;

                if (!dom) throw new Error("domops 未注入");

                return dom.click(t);
              },
              [target], undefined, pressGuard,
            );

            clock.mark("press");

            return await collectEffect(tabId, fallbackToken, clock.mark);
          })();

          const fallbackSettled = await Promise.race([
            fallbackClick.then(report => ({ effect: report })),
            fallbackWatch.opened.then(opened => ({ dialog: opened })),
          ]);

          if ("dialog" in fallbackSettled) {
            fallbackClick.catch(() => {});
            void endCursorAction(tabId, cid, actionId, "done", [x, y]);

            await rememberActionTarget(tabId, target, name);

            return { clicked: true, dialog: fallbackSettled.dialog, ...(sendConfirmed ? { sendConfirmed: true as const } : {}) };
          }

          fallbackEffect = fallbackSettled.effect;
        } finally {
          fallbackWatch.stop();
        }

        const clicked: Extract<ClickResult, { clicked: true }> = { clicked: true };

        if (fallbackEffect) clicked.effect = fallbackEffect;
        const fallbackAppeared = await pageChangesAfter(tabId, sessionId, fallbackEffect);
        clock.mark("appeared");

        if (fallbackAppeared) clicked.appeared = fallbackAppeared;

        if (sendConfirmed) clicked.sendConfirmed = true;
        await rememberActionTarget(tabId, target, name);
        clicked.timing = clock.phases;

        return clicked;
      }

      throw e;
    }

    await undo?.done();
    await endCursorAction(tabId, cid, actionId, "done", [x, y]);
    await recordCursorTrail(tabId, sessionId, x, y, true);
    const newTab = tabsBefore.size ? await followOpenedTab(tabsBefore, opens, sessionId) : undefined;
    clock.mark("finish");

    const clicked: Extract<ClickResult, { clicked: true }> = { clicked: true };

    if (effect) clicked.effect = effect;
    const appeared = newTab ? undefined : await pageChangesAfter(tabId, sessionId, effect);
    clock.mark("appeared");

    if (appeared) clicked.appeared = appeared;

    if (newTab) clicked.newTab = newTab;

    if (sendConfirmed) clicked.sendConfirmed = true;
    // WHY: 脚本里的连续点击不读新页面，不多等；单独的点击工具马上要读新页面，页面画完才读得到内容。
    if (effect?.documentChanged && !newTab) await noteFieldsNotSaved(tabId, sessionId, effect, !!params.awaitPage);
    clock.mark("pageQuiet");
    await rememberActionTarget(tabId, target, name);
    clicked.timing = clock.phases;

    return clicked;
  } catch (error) {
    const unknown = /可能已送达|是否送达无法确认/.test(oneLine(error));
    await endCursorAction(tabId, cid, actionId, unknown ? "unknown" : "failed");
    throw error;
  } finally {
    opens.stop();
  }
}

type DoubleClickResult =
  | { doubleClicked: true; effect?: EffectReport; appeared?: PageAppeared; newTab?: { tabId: number; url?: string }; dialog?: OpenedDialog }
  | { doubleClicked: false; dialog: OpenedDialog };

export async function doubleClick(
  params: ClickParams,
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: PointerDispatchGuard,
  showCursor = !beforeDispatch,
): Promise<DoubleClickResult> {
  return withUncoveredTarget(params, sessionId, beforeDispatch, () => doubleClickTarget(params, sessionId, beforeDispatch, showCursor));
}

async function doubleClickTarget(params: ClickParams, sessionId: string, beforeDispatch?: PointerDispatchGuard, showCursor = !beforeDispatch): Promise<DoubleClickResult> {
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  await assertObservedDocument(tab.id, sessionId, [params.target]);
  const tabId = tab.id;
  const cid = cursorId(sessionId);

  const tabsBefore = new Set<number>(await (async () => {
    try {
      const tabs = await chrome.tabs.query({});

      return tabs.map(t => t.id).filter((id): id is number => id !== undefined);
    } catch {
      return [];
    }
  })());

  const { point } = await resolvePointerTarget(tabId, params, beforeDispatch);

  if (point) await assertNotOwnOverlay(tabId, point[0], point[1]);
  const { plate: name, buttons, frame } = await namesOfClickTarget(tabId, params, point);
  const payName = buttons.find(isPayLabel);

  if (payName) await stopBeforePay(tabId, payName, point[0], point[1]);

  if (buttons.some(isSendLabel)) throw notExecuted(new Error("「发送」按钮不能双击：双击可能发出两次，也不会先问用户。这次没有点；要发送请用 click 工具单击，扩展会先在网页上问用户。"));

  await beforeDispatch?.();

  let [x, y] = point!;

  if (!params.target) {
    await callPointGuard(tabId, x, y, "remember");
  }

  const button: MouseButton = params.button ?? "left";
  const force = params.force === true;
  const modifiers = modifierMaskFor(sessionId, tab.id);
  const actionId = showCursor ? await beginCursorAction(tabId, cid, "click", params.target, name) : "";
  const opens = await watchOpenedTabs({ ...tab, id: tabId });

  try {
    if (showCursor) await cursorMove(tabId, x, y, cid);

    if (params.target && !force) {
      const confirmed = await confirmPointerTarget(tabId, params.target, beforeDispatch);

      if (params.position) {
        [x, y] = pointInElementRect(confirmed.targetRect, params.position);
      } else {
        x = confirmed.point[0];
        y = confirmed.point[1];
      }

      if (x !== point![0] || y !== point![1]) {
        if (showCursor) await cursorMove(tabId, x, y, cid);
      }
    }

    const pointer: { phase: "untouched" | "moved" | "press_dispatched" } = { phase: "untouched" };
    let effect: EffectReport | undefined;

    try {
      const finalNames = x !== point![0] || y !== point![1] ? await sendNamesAt(tabId, x, y).catch(() => ({ buttons: [] as string[] })) : { buttons: [] as string[] };
      if ("unverified" in finalNames && finalNames.unverified) throw notExecuted(new Error("无法核对内嵌页面中的操作目标，未点击；请由用户自己操作。"));
      const finalButtons = finalNames.buttons;
      const finalPay = finalButtons.find(isPayLabel);

      if (finalPay) await stopBeforePay(tabId, finalPay, x, y);

      if (finalButtons.some(isSendLabel)) {
        throw notExecuted(new Error("「发送」按钮不能双击：双击可能发出两次，也不会先问用户。这次没有点；要发送请用 click 工具单击，扩展会先在网页上问用户。"));
      }

      await beforeDispatch?.();
      await sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers },beforeDispatch);
      pointer.phase = "moved";
      heldOf(sessionId).pointer = [x, y];
      const effectPending = beginEffect(tabId, { point: [x, y] });

      if (!force) {
        if (params.target) {
          await hitTestPointerTarget(tabId, params.target, x, y);
        } else {
          await callPointGuard(tabId, x, y, "confirm");
        }
      }

      const effectToken = await effectPending;
      await assertPointerTargetsSafeBeforePress(tabId, x, y, {
        wasFrame: frame,
        sendConfirmed: false,
        allowSendButton: false,
      });
      const btnMask = pressedButtonsMask(button);
      await beforeDispatch?.();
      const dialogWatch = watchDialog(tabId);
      let interrupted = false;
      let nativeInputs = 0;

      const checkSequence = () => {
        if (interrupted) throw new FillRefused("原生弹窗中断了输入序列，剩余输入未派发。");
        beforeDispatch?.checkNow?.();
      };

      const sequenceGuard = Object.assign(async () => {
        checkSequence();
        await beforeDispatch?.();
        checkSequence();
      }, {checkNow:checkSequence,noteEffect:() => {
        nativeInputs++;
        const held = heldOf(sessionId);
        held.tabId = tabId;

        if (nativeInputs % 2) held.mouseButtons.add(button);
        else held.mouseButtons.delete(button);
        (beforeDispatch?.notePointerEffect ?? beforeDispatch?.noteEffect)?.();
      }});

      const opened = dialogWatch.opened.then(dialog => {
        interrupted = true;

        return { dialog };
      });

      const pressing = (async () => {
        await sendCommand(tabId, "Input.dispatchMouseEvent", {
          type: "mousePressed", x, y, button, buttons: btnMask | buttonsMaskFor(sessionId), clickCount: 1, modifiers,
        },sequenceGuard);
        pointer.phase = "press_dispatched";
        await sendCommand(tabId, "Input.dispatchMouseEvent", {
          type: "mouseReleased", x, y, button, buttons: buttonsMaskFor(sessionId) & ~btnMask, clickCount: 1, modifiers,
        },sequenceGuard);

        if (interrupted) return undefined;
        await beforeDispatch?.();
        await sendCommand(tabId, "Input.dispatchMouseEvent", {
          type: "mousePressed", x, y, button, buttons: btnMask | buttonsMaskFor(sessionId), clickCount: 2, modifiers,
        },sequenceGuard);
        await sendCommand(tabId, "Input.dispatchMouseEvent", {
          type: "mouseReleased", x, y, button, buttons: buttonsMaskFor(sessionId) & ~btnMask, clickCount: 2, modifiers,
        },sequenceGuard);

        return await collectEffect(tabId, effectToken);
      })();

      try {
        const settled = await Promise.race([pressing.then(effect => ({ effect })), opened]);

        if ("dialog" in settled) {
          pressing.catch(() => {});

          return nativeInputs === 4 ? { doubleClicked: true, dialog: settled.dialog } : { doubleClicked: false, dialog: settled.dialog };
        }

        effect = settled.effect;
      } finally {
        dialogWatch.stop();
      }
    } catch (e) {
      if (pointer.phase === "press_dispatched") {
        throw new Error(`双击可能已送达，后续 CDP 返回异常（${oneLine(e)}）。请 snapshot 看当前页面：双击没生效就再双击一次。`);
      }

      if (e instanceof FillRefused || (e as { executionFact?: string })?.executionFact === "not_executed") throw e;

      if (pointer.phase !== "untouched") {
        if (isPrePressTargetError(e)) throw notExecuted(e);
        throw new Error(`双击是否送达无法确认，后续 CDP 返回异常（${oneLine(e)}）。请 snapshot 看当前页面：双击没生效就再双击一次。`);
      }

      if (isPrePressTargetError(e)) throw notExecuted(e);
      throw notExecuted(new Error(`双击未执行（${oneLine(e)}）。本工具不提供 DOM 伪造回退；请 snapshot 核验目标与调试器状态后重试。`));
    }

    await endCursorAction(tabId, cid, actionId, "done", [x, y]);
    await recordCursorTrail(tabId, sessionId, x, y, true);
    const newTab = tabsBefore.size ? await followOpenedTab(tabsBefore, opens, sessionId) : undefined;

    const doubleClicked: Extract<DoubleClickResult, { doubleClicked: true }> = { doubleClicked: true };

    if (effect) doubleClicked.effect = effect;
    const appeared = newTab ? undefined : await pageChangesAfter(tabId, sessionId, effect);

    if (appeared) doubleClicked.appeared = appeared;

    if (newTab) doubleClicked.newTab = newTab;

    return doubleClicked;
  } catch (error) {
    const unknown = /可能已送达|是否送达无法确认/.test(oneLine(error));
    await endCursorAction(tabId, cid, actionId, unknown ? "unknown" : "failed");
    throw error;
  } finally {
    opens.stop();
  }
}


async function markMemoryField(tabId: number, memory: NonNullable<ToolContract["fill"]["params"]["memory"]>, backendNodeId: number | undefined, target: string): Promise<void> {
  const token = crypto.randomUUID();

  try {
    if (backendNodeId !== undefined) await callOnBackendNode(tabId, backendNodeId, "function(t){ this.setAttribute('data-sideagent-memory-field', t); }", [token]);
    else await callDom(tabId, (t: string, k: string) => { window.__sideagent?.dom?.resolve(t)?.setAttribute("data-sideagent-memory-field", k); }, [target, token]);
    const message: PageInteractionMessage = { type: "MEMORY_FIELD_MARK", token, memory };
    await chrome.tabs.sendMessage(tabId, message);
  } catch {  }
}

async function writeField<T extends { range?: InputRangeReadout | null; select?: true }>(tabId: number, run: PageRun, legacy: () => Promise<T>, value: string, guard?: DispatchGuard): Promise<T & { typing?: "keyboard" | "fallback" | "failed" }> {
  const started = Date.now();
  const typed = await typeIntoField(tabId, run, value, guard).catch(error => {
    if (error instanceof TypingInterrupted) throw error;
    return { grade: null, fallback: { beforeLen: -1, beforeHash: 0 } };
  });
  const log = (typing: string) => console.info("[fill-typing]", JSON.stringify({ ms: Date.now() - started, typing }));

  if (typed === "skip") return await legacy();

  if (!typed.fallback) { log("keyboard"); return { typing: "keyboard" } as T & { typing: "keyboard" }; }
  const out = await legacy();
  const typing = typingWritten(await regrade(run, value, typed.fallback)) ? "fallback" as const : "failed" as const;
  log(typing);

  return { ...out, typing };
}

export async function fill(
  params: { target: string; value?: string; from?: FillSource; copyRange?: CopyTextRange; tabId?: number; expectedDocumentId?:string; expectedBackendNodeId?:number; memory?: ToolContract["fill"]["params"]["memory"]; submit?: boolean; blur?: boolean },
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: DispatchGuard,
  showCursor = !beforeDispatch,
): Promise<ToolContract["fill"]["data"]> {
  const hasValue = typeof params.value === "string";

  if (hasValue === (params.from !== undefined)) {
    throw notExecuted(new Error(hasValue ? "fill 的 value 和 from 只能给一个：要写自己的文字给 value，要原样搬页面上已有的文字给 from；填写未执行。" : "fill 需要 value（要写的文字）或 from（文字所在的元素）其中一个；填写未执行。"));
  }

  if (params.from !== undefined && (typeof params.from !== "object" || params.from === null || typeof params.from.target !== "string" || !params.from.target.trim()
    || (params.from.tabId !== undefined && !Number.isSafeInteger(params.from.tabId)))) {
    throw notExecuted(new Error("fill 的 from 要写成 {target, tabId?}：target 是文字所在元素的 @ref 或 CSS；填写未执行。"));
  }

  const range = params.from?.range === undefined ? undefined : parseCopyTextRange(params.from.range);
  const requestedRange = params.copyRange === undefined ? undefined : parseCopyTextRange(params.copyRange);

  if (range === null || requestedRange === null) {
    throw notExecuted(new Error("复制范围无效：range 要写成 {unit: 'sentence' | 'paragraph', first, count}；first 是非零安全整数且绝对值不超过 10000，count 是 1–1000 的安全整数；填写未执行。"));
  }

  if (requestedRange && !params.from) {
    throw notExecuted(new Error("本次需要按指定句或段原样复制，请用 from 指定页面文字来源和正确的 range；填写未执行。"));
  }

  const source = params.from ? await readFillSource({ tabId: params.from.tabId ?? params.tabId, target: params.from.target }, sessionId).catch((error: unknown) => { throw notExecuted(error); }) : undefined;
  let copied = source;

  try {
    if (source !== undefined && range) copied = selectCopyText(source, range);

    if (source !== undefined && copied !== undefined && requestedRange) {
      const unitName = requestedRange.unit === "sentence" ? "句" : "段";
      const selectedCount = copyUnitCount(copied, requestedRange.unit);

      if (selectedCount !== requestedRange.count) {
        throw new Error(`用户要求复制 ${requestedRange.count} ${unitName}，当前来源选区有 ${selectedCount} ${unitName}。请指定正确的 from.range；填写未执行。`);
      }

      const sourceCount = copyUnitCount(source, requestedRange.unit);
      const start = requestedRange.first > 0 ? requestedRange.first - 1 : sourceCount + requestedRange.first;

      if (start >= 0 && start + requestedRange.count <= sourceCount && copied !== selectCopyText(source, requestedRange)) {
        throw new Error("当前来源选区与用户指定的句或段不一致，请指定正确的 from.range；填写未执行。");
      }
    }
  } catch (error) {
    throw notExecuted(error);
  }

  const value = copied ?? params.value!;
  const { copiedTarget, ...written } = await withAppeared(params.tabId, sessionId, () => fillField({ ...params, value, ...(copied !== undefined ? { readbackMax: copied.length + 1 } : {}) }, sessionId, beforeDispatch, showCursor));
  const copyProof = copied !== undefined && copiedTarget ? { ...copiedTarget, sha256: await textSha256(copied), chars: [...copied].length, ...(range ? { range } : {}), ...(requestedRange ? { requestedRange } : {}) } : undefined;
  const data = copied === undefined ? written : { ...written, source: sourceSummary(copied), ...(copyProof ? { copyProof } : {}), ...(written.readback ? { readback: withoutText(written.readback) } : {}) };

  rememberFilled(data.readback, sessionId, value);

  if (params.blur && data.typing !== "failed" && data.readback?.match !== "not_held" && data.readback?.match !== "different") {
    const blurTabId = params.tabId ?? (await resolveWorkingTab(undefined, sessionId)).id;
    if (blurTabId != null) {
      await sendCommand(blurTabId, "Runtime.evaluate", {
        expression: "(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true; })()",
      }).catch(() => {});
    }
  }

  if (!params.submit) return data;

  if (data.typing === "failed" || data.readback?.match === "not_held" || data.readback?.match === "different") {
    return { ...data, submit: { refused: "这一栏没写进去，没有回车。" } };
  }

  return { ...data, submit: await submitAfterFill(params, sessionId, beforeDispatch) };
}

const filledFields = new Map<string, { name: string; value: string }[]>();

function rememberFilled(readback: FieldReadback | undefined, sessionId: string, value: string): void {
  if (!readback?.name || readback.sensitive || readback.match !== "same" || !value) return;
  const fields = (filledFields.get(sessionId) ?? []).filter(field => field.name !== readback.name);
  filledFields.set(sessionId, [...fields, { name: readback.name, value }].slice(-20));
}

async function noteFieldsNotSaved(tabId: number, sessionId: string, effect: EffectReport, awaitPage: boolean): Promise<void> {
  const fields = filledFields.get(sessionId);
  if (awaitPage || fields?.length) await waitForQuietDom(tabId);
  if (!fields?.length) return;
  filledFields.delete(sessionId);
  const changed = await callDom(tabId, (wanted: { name: string; value: string }[]) => {
    const controls = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input:not([type=password]):not([type=hidden]), textarea")];
    const nameOf = (el: HTMLInputElement | HTMLTextAreaElement) => [el.getAttribute("aria-label"), el.labels?.[0]?.innerText, el.placeholder].map(text => text?.trim()).filter(Boolean);
    return wanted.flatMap(({ name, value }) => controls.some(el => nameOf(el).includes(name) && el.value && el.value !== value) ? [name] : []);
  }, [fields]).catch(() => [] as string[]);
  // WHY: 网站可能显示“保存成功”却没存上。新页面同名栏里不是刚填的值是确凿事实；不回显旧值，它可能是用户的隐私。
  if (changed.length) effect.alerts.push(`after this page change, the field(s) ${changed.map(name => JSON.stringify(name)).join(", ")} ${UNSAVED_FIELDS_ALERT}, so the change may not have been saved; do not report it as saved unless you confirm it where the result shows`);
}

const SOURCE_EDGE_CHARS = 20;

function sourceSummary(text: string): NonNullable<ToolContract["fill"]["data"]["source"]> {
  const chars = [...text];

  return { chars: chars.length, head: chars.slice(0, SOURCE_EDGE_CHARS).join(""), tail: chars.length > SOURCE_EDGE_CHARS * 2 ? chars.slice(-SOURCE_EDGE_CHARS).join("") : chars.slice(SOURCE_EDGE_CHARS).join("") };
}

function withoutText(readback: FieldReadback): FieldReadback {
  const { requested: _requested, observed: _observed, ...rest } = readback;

  return rest;
}

async function submitAfterFill(params: { target: string; tabId?: number }, sessionId: string, beforeDispatch?: DispatchGuard): Promise<NonNullable<ToolContract["fill"]["data"]["submit"]>> {
  try {
    const tab = await resolveWorkingTab(params.tabId, sessionId);
    const tabId = tab.id!;
    const backendNodeId = axBackendNodeFor(tabId, parseRef(params.target));
    const probe = backendNodeId !== undefined
      ? await callOnBackendNode<ReturnType<typeof submitProbeInPage>>(tabId, backendNodeId, `function() { return (${submitProbeInPage.toString()}).call(this, null); }`)
      : await ensureDomOps(tabId).then(() => callDom(tabId, submitProbeInPage as (t: string) => ReturnType<typeof submitProbeInPage>, [params.target]));

    if (!probe) return { refused: "读不到这个框，没有回车。" };

    if ("refused" in probe) return probe;
    const risky = probe.labels.find(label => isSendLabel(label) || isPayLabel(label));

    if (risky) return { refused: `这个框旁边有「${risky.slice(0, 12)}」，回车可能直接发出去或付款：已填好，没有回车。要做这一步请点那个按钮，会先问用户。` };
    let pressed: Awaited<ReturnType<typeof pressKey>>;

    try {
      pressed = await pressKey({ key: "Enter", tabId }, sessionId, beforeDispatch);
    } catch (error) {
      return { uncertain: `回车可能已经送到页面，结果不确定（${oneLine(error)}）。先看页面，不要再按一次。` };
    }

    return pressed.pressed ? { pressed: true, ...(pressed.effect ? { effect: pressed.effect } : {}), ...(pressed.appeared ? { appeared: pressed.appeared } : {}), ...(pressed.dialog ? { dialog: pressed.dialog } : {}) } : { pressed: false, dialog: pressed.dialog };
  } catch (error) {
    return { refused: `没能按回车（${oneLine(error)}）：已填好，没有回车。` };
  }
}

async function withAppeared<T extends object>(tabIdParam: number | undefined, sessionId: string, act: () => Promise<T>): Promise<T & { appeared?: PageAppeared }> {
  const started = Date.now();
  const tabId = (await resolveWorkingTab(tabIdParam, sessionId).catch(() => null))?.id;
  const token = tabId == null ? null : await beginWatch(tabId);
  const beginMs = Date.now() - started;
  let data: T;

  try {
    data = await act();
  } catch (error) {
    if (tabId != null && token) endWatch(tabId, token);
    throw error;
  }

  if (tabId == null || !token) return data;
  const appeared = await watchChangesAfter(tabId, sessionId, token, beginMs);

  return appeared ? { ...data, appeared } : data;
}

async function fillField(
  params: { target: string; value: string; tabId?: number; expectedDocumentId?:string; expectedBackendNodeId?:number; memory?: ToolContract["fill"]["params"]["memory"];  readbackMax?: number },
  sessionId: string,
  beforeDispatch?: DispatchGuard,
  showCursor = !beforeDispatch,
): Promise<ToolContract["fill"]["data"] & { copiedTarget?: Awaited<ReturnType<typeof copyTargetIdentity>> }> {
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");

  if(params.expectedDocumentId) {
    try { await assertSameDocument(tab.id,params.expectedDocumentId); }
    catch(error) { throw notExecuted(error); }
  }

  await assertObservedDocument(tab.id, sessionId, [params.target]);
  const tabId = tab.id;
  const cid = cursorId(sessionId);
  await beforeDispatch?.();

  const refound = params.expectedBackendNodeId === undefined && await refindDetachedRef(tabId, params.target);
  const ref = parseRef(params.target);
  const backendNodeId = axBackendNodeFor(tabId, ref);

  if(params.expectedBackendNodeId!==undefined && backendNodeId!==params.expectedBackendNodeId) {
    throw notExecuted(new Error('原 AX 对象身份无法核对，填写未执行。'));
  }

  const copiedTarget = async () => {
    if (params.readbackMax === undefined) return undefined;
    const identity = await copyTargetIdentity({ tabId, target: params.target }, sessionId).catch(() => null);
    return identity && (backendNodeId === undefined || identity.backendNodeId === backendNodeId) ? identity : null;
  };

  let targetRect: DomRect | undefined;

  if (backendNodeId !== undefined) {
    try {
      targetRect = await rectOfBackendNode(tabId, backendNodeId, false, beforeDispatch, true);
    } catch (e) {
      if (params.expectedBackendNodeId!==undefined || !isDebuggerUnavailable(e)) {
        throw new Error(`ref @${ref} 填充失败（${oneLine(e)}）${await hiddenFieldHint(tabId, { backendNodeId })}`);
      }
    }
  }

  if (!targetRect) {
    try {
      await ensureDomOps(tabId, beforeDispatch);

      const res = await callDom(
        tabId,
        readDomTargetRect,
        [params.target], undefined, beforeDispatch,
      );

      if (res?.ok && res.rect && typeof res.rect.x === "number") {
        targetRect = res.rect;
      } else if (backendNodeId === undefined) {
        throw notExecuted(new Error(res?.ok === false ? res.error + await hiddenFieldHint(tabId, { target: params.target }) : `未找到目标元素：${params.target}`));
      }
    } catch (e) {
      if (backendNodeId === undefined) {
        throw notExecuted(e);
      }
    }
  }

  const actionId = showCursor ? await beginCursorAction(tabId, cid, "fill", params.target) : "";

  try {
    if (targetRect) {
      if (showCursor) await cursorMove(tabId, Math.round(targetRect.x + targetRect.width / 2), Math.round(targetRect.y + targetRect.height / 2), cid);
    }

    if(params.expectedDocumentId) {
      try { await assertSameDocument(tabId,params.expectedDocumentId); }
      catch(error) { throw notExecuted(error); }
    }

    if (backendNodeId !== undefined) {
      try {
        await beforeDispatch?.();
        const undo = await trackWrite(sessionId, tabId, { backendNodeId }, true, { value: params.value });
        const run: PageRun = (fn, args) => callOnBackendNode(tabId, backendNodeId, `function(...a) { return (${fn.toString()}).call(this, null, ...a); }`, args, undefined, params.expectedDocumentId, beforeDispatch);
        const { range, select, typing } = await writeField(tabId, run, () => fillBackendNode(tabId, backendNodeId, params.value, params.expectedDocumentId, beforeDispatch), params.value, beforeDispatch);
        await undo.done();

        if (targetRect) {
          await recordCursorTrail(
            tabId,
            sessionId,
            Math.round(targetRect.x + targetRect.width / 2),
            Math.round(targetRect.y + targetRect.height / 2),
            false,
          );
        }

        await endCursorAction(tabId, cid, actionId, "done");

        if (params.memory) await markMemoryField(tabId, params.memory, backendNodeId, params.target);

        const filled = { ...filledResult(range, await readBackField(tabId, { backendNodeId }, params.value, "replace", params.readbackMax), select), ...(typing === "failed" ? { typing } : {}) };
        await rememberActionTarget(tabId, params.target, params.target);

        return { ...filled, ...(refound ? { refound } : {}), copiedTarget: await copiedTarget() };
      } catch (e) {
        if (params.expectedBackendNodeId!==undefined || !isDebuggerUnavailable(e)) {
          const reason = `ref @${ref} 填充失败（${oneLine(e)}）`;

          throw e instanceof FillRefused ? new FillRefused(reason) : new Error(reason);
        }
      }
    }

    await ensureDomOps(tabId, beforeDispatch);
    const undo = await trackWrite(sessionId, tabId, { target: params.target }, true, { value: params.value });

    await beforeDispatch?.();
    const run: PageRun = (fn, args) => callDom(tabId, fn as (...a: unknown[]) => unknown, [params.target, ...args], params.expectedDocumentId, beforeDispatch) as never;
    let typing: Awaited<ReturnType<typeof writeField>>["typing"];
    const filled = await writeField(tabId, run, () => callDom(
      tabId,
      (t: string, v: string) => {
        const dom = window.__sideagent?.dom;

        if (!dom) throw new Error("domops 未注入");

        const el = dom.resolve(t);

        if (el?.tagName === "INPUT" && (el as HTMLInputElement).type === "time" && v !== "") {
          const probe = el.ownerDocument.createElement("input");
          probe.type = "time";
          probe.value = v;

          if (probe.value === "") return { refused: "时间格式无效，请使用 HH:mm（如 19:30）；原值保留，操作未执行" };
        }

        const result = dom.fill(t, v);

        return el?.tagName === "SELECT" && "filled" in result ? { ...result, select: true as const } : result;
      },
      [params.target, params.value],
      params.expectedDocumentId, beforeDispatch,
    ).then(out => {
      if (out && "refused" in out) throw new FillRefused(out.refused);

      return out ?? {};
    }), params.value, beforeDispatch).then(out => { typing = out.typing; return out; });
    await undo.done();

    if (targetRect) {
      await recordCursorTrail(
        tabId,
        sessionId,
        Math.round(targetRect.x + targetRect.width / 2),
        Math.round(targetRect.y + targetRect.height / 2),
        false,
      );
    }

    await endCursorAction(tabId, cid, actionId, "done");

    if (params.memory) await markMemoryField(tabId, params.memory, undefined, params.target);

    await rememberActionTarget(tabId, params.target, params.target);

    return { ...filledResult(filled.range, await readBackField(tabId, { target: params.target }, params.value, "replace", params.readbackMax), "select" in filled && filled.select === true), ...(typing === "failed" ? { typing } : {}), copiedTarget: await copiedTarget() };
  } catch (error) {
    await endCursorAction(tabId, cid, actionId, error instanceof FillRefused ? "failed" : "unknown");
    throw error;
  }
}

type SelectOptionValue =
  | string
  | { value?: string; label?: string; index?: number }
  | null;

export async function selectOption(
  params: Parameters<typeof selectOptions>[0],
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: (() => Promise<void>) & {checkNow?: () => void},
): Promise<{ selected: string[]; labels: string[]; refound?: true; appeared?: PageAppeared }> {
  return await withAppeared(params.tabId, sessionId, () => selectOptions(params, sessionId, beforeDispatch));
}

async function selectOptions(
  params: {
    target: string;
    values: SelectOptionValue | SelectOptionValue[];
    tabId?: number;
    expectedDocumentId?: string;
    expectedBackendNodeId?: number;
  },
  sessionId: string,
  beforeDispatch?: (() => Promise<void>) & {checkNow?: () => void},
): Promise<{ selected: string[]; labels: string[]; refound?: true }> {
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");

  if (params.expectedDocumentId) {
    try {
      await assertSameDocument(tab.id, params.expectedDocumentId);
    } catch (error) {
      throw notExecuted(error);
    }
  }

  await assertObservedDocument(tab.id, sessionId, [params.target]);
  const tabId = tab.id;
  await beforeDispatch?.();

  const refound = params.expectedBackendNodeId === undefined && await refindDetachedRef(tabId, params.target);
  const ref = parseRef(params.target);
  const backendNodeId = axBackendNodeFor(tabId, ref);

  if (params.expectedBackendNodeId !== undefined && backendNodeId !== params.expectedBackendNodeId) {
    throw notExecuted(new Error("原 AX 对象身份无法核对，选择未执行。"));
  }

  if (backendNodeId !== undefined) {
    try {
      await beforeDispatch?.();
      const undo = await trackWrite(sessionId, tabId, { backendNodeId }, true);
      const result = await callOnBackendNode<{ selected: string[]; labels: string[] }>(
        tabId,
        backendNodeId,
        `function(values) {
          const el = this;
          if (String(el.tagName || "").toLowerCase() !== "select") throw new Error("selectOption 仅用于原生 <select>");
          const requested = values === null ? [] : Array.isArray(values) ? values : [values];
          if (!el.multiple && requested.length > 1) throw new Error("非 multiple 的 select 不能一次选多项");
          for (let i = 0; i < el.options.length; i++) el.options[i].selected = false;
          for (const item of requested) {
            if (item === null) continue;
            let match;
            if (typeof item === "string") {
              const wanted = String(item).trim();
              match = [...el.options].find((o) => o.value === wanted || o.text.trim() === wanted)
                || [...el.options].find((o) => o.text.includes(wanted) || (wanted && wanted.includes(o.text.trim())));
            } else if (typeof item.index === "number") {
              match = el.options[item.index];
              if (!match) throw new Error("select 没有该 index");
            } else if (typeof item.value === "string") {
              match = [...el.options].find((o) => o.value === item.value);
            } else if (typeof item.label === "string") {
              const wanted = item.label.trim();
              match = [...el.options].find((o) => o.text.trim() === wanted)
                || [...el.options].find((o) => o.label === wanted || o.text.includes(wanted));
            }
            if (!match) throw new Error("下拉框没有匹配选项");
            match.selected = true;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return {
            selected: [...el.selectedOptions].map((o) => o.value),
            labels: [...el.selectedOptions].map((o) => o.text.trim()),
          };
        }`,
        [params.values],
        undefined,
        params.expectedDocumentId, beforeDispatch,
      );

      await undo.done();

      return refound ? { ...result, refound } : result;
    } catch (e) {
      if (params.expectedBackendNodeId !== undefined || !isDebuggerUnavailable(e)) {
        throw new Error(`ref @${ref} selectOption 失败（${oneLine(e)}）`);
      }
    }
  }

  await ensureDomOps(tabId, beforeDispatch);
  const undo = await trackWrite(sessionId, tabId, { target: params.target }, true);

  await beforeDispatch?.();
  const selected = await callDom(
    tabId,
    (t: string, values: unknown) => {
      const dom = window.__sideagent?.dom;

      if (!dom?.selectOption) throw new Error("domops 未注入 selectOption");

      return dom.selectOption(t, values as Parameters<NonNullable<typeof dom.selectOption>>[1]);
    },
    [params.target, params.values],
    params.expectedDocumentId, beforeDispatch,
  );
  await undo.done();

  return selected;
}

type UploadOutcome = ToolContract["upload_file"]["data"] | { refused: string };

function putFilesInPage(where: Element | string | null, files: ToolContract["upload_file"]["params"]["files"]): UploadOutcome {
  const isFileInput = (el: Element | null | undefined): el is HTMLInputElement => el?.tagName === "INPUT" && (el as HTMLInputElement).type === "file";

  const fileInputsIn = (root: ParentNode): HTMLInputElement[] => [...root.querySelectorAll("*")].flatMap(el =>
    [...(isFileInput(el) ? [el] : []), ...(el.shadowRoot ? fileInputsIn(el.shadowRoot) : [])]);

  let input: HTMLInputElement | undefined;

  if (where === null) {
    const found = fileInputsIn(document);
    const [only] = found;

    const locator = (el: HTMLInputElement) => el.id ? `#${CSS.escape(el.id)}` : el.name ? `input[type=file][name="${el.name}"]` : el.classList.length ? `input[type=file].${[...el.classList].map(c => CSS.escape(c)).join(".")}` : "input[type=file]（无 id/name/class）";

    if (found.length !== 1 || !only) return { refused: found.length === 0 ? "页面上没有文件选择框（input type=file），操作未执行。" : `页面上有 ${found.length} 个文件选择框，请用 target 指定其中一个，操作未执行。候选：${found.slice(0, 6).map(locator).join("、")}` };
    input = only;
  } else {
    const el = typeof where === "string" ? window.__sideagent?.dom?.resolve(where) ?? null : where;

    if (!el) return { refused: "找不到目标元素，操作未执行。请重新 snapshot 后再定位。" };
    const control = el.tagName === "LABEL" ? (el as HTMLLabelElement).control : null;
    const inside = fileInputsIn(el);
    input = isFileInput(el) ? el : isFileInput(control) ? control : inside.length === 1 ? inside[0] : undefined;

    if (!input) return { refused: inside.length > 1 ? `目标里有 ${inside.length} 个文件选择框，请指定其中一个，操作未执行。` : "目标不是文件选择框（input type=file），也不包含文件选择框，操作未执行。" };
  }

  if (input.disabled) return { refused: "文件选择框已禁用，操作未执行。" };

  if (files.length > 1 && !input.multiple) return { refused: `这个文件选择框一次只收一个文件，给了 ${files.length} 个，操作未执行。` };
  const transfer = new DataTransfer();

  for (const file of files) {
    const body = file.base64 !== undefined ? Uint8Array.from(atob(file.base64), c => c.charCodeAt(0)) : file.text ?? "";
    transfer.items.add(new File([body], file.name, { type: file.type }));
  }

  input.files = transfer.files;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));

  return { files: [...(input.files ?? [])].map(f => ({ name: f.name, size: f.size, type: f.type })) };
}

export async function uploadFile(
  params: ToolContract["upload_file"]["params"],
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: (() => Promise<void>) & {checkNow?: () => void},
): Promise<ToolContract["upload_file"]["data"]> {
  if (!Array.isArray(params.files) || params.files.length < 1 || params.files.length > 8 || params.files.some(file =>
    !file || typeof file !== "object" || typeof file.name !== "string" || !file.name.trim() || typeof file.type !== "string"
    || (typeof file.text === "string") === (typeof file.base64 === "string"))) {
    throw notExecuted(new Error("没有收到有效的文件原件，上传未执行。"));
  }
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  const tabId = tab.id;
  await assertObservedDocument(tabId, sessionId, [params.target]);
  await beforeDispatch?.();

  const target = params.target ?? null;
  const backendNodeId = target === null ? undefined : axBackendNodeFor(tabId, parseRef(target));
  let outcome: UploadOutcome;

  if (backendNodeId !== undefined) {
    outcome = await callOnBackendNode<UploadOutcome>(tabId, backendNodeId,
      `function(files) { return (${putFilesInPage.toString()})(this, files); }`, [params.files], undefined, undefined, beforeDispatch);
  } else {
    if (target !== null) await ensureDomOps(tabId, beforeDispatch);
    outcome = await callDom(tabId, putFilesInPage, [target, params.files], undefined, beforeDispatch);
  }

  if ("refused" in outcome) throw notExecuted(new Error(outcome.refused));

  return outcome;
}

export async function typeText(
  params: { text: string; tabId?: number; },
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: (() => Promise<void>) & {checkNow?: () => void},
): Promise<ToolContract["type_text"]["data"]> {
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  await beforeDispatch?.();
  await beforeDispatch?.();
  const undo = await trackWrite(sessionId, tab.id, { focused: true }, true);
  await callDom(tab.id, function prepareEditableCaret() {
    let active = document.activeElement as HTMLElement | null;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement as HTMLElement;
    if (!active || !active.isContentEditable) return null;
    const sel = active.ownerDocument.getSelection();
    if (!sel) return null;
    if (sel.rangeCount === 0 || (sel.isCollapsed && sel.anchorNode === active && sel.anchorOffset === 0 && (active.textContent?.length ?? 0) > 0)) {
      const range = active.ownerDocument.createRange();
      range.selectNodeContents(active);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return (active.innerText ?? "").replace(/\n$/, "");
  }, []).catch(() => null);
  await sendCommand(tab.id, "Input.insertText", { text: params.text },beforeDispatch);
  await undo.done();
  return { typed: true, readback: await readBackField(tab.id, { target: null }, params.text, "insert") };
}

function keyPayCandidatesInPage(enter: boolean): { focused: boolean; frame: boolean; names: string[] } {
  let el = document.activeElement as HTMLElement | null;
  while (el && (el as HTMLIFrameElement).contentDocument === undefined && el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
  const focused = document.hasFocus();
  if (!el) return { focused, frame: false, names: [] };
  if (/^(IFRAME|FRAME)$/.test(el.tagName)) return { focused, frame: true, names: [] };
  const nameOf = (node: Element) => (node.getAttribute("aria-label") || (node.tagName === "INPUT" ? (node as HTMLInputElement).value : (node as HTMLElement).innerText ?? node.textContent ?? "") || node.getAttribute("title") || "").trim().replace(/\s+/g, " ");
  const own = el.closest('button,[role="button"],input[type="submit"],input[type="button"],input[type="image"],a');
  if (own) return { focused, frame: false, names: [nameOf(own)] };
  if (!enter || el.tagName === "TEXTAREA" || el.isContentEditable) return { focused, frame: false, names: [] };
  const form = (el as HTMLInputElement).form ?? el.closest("form");
  let region: Element | null = form ?? el.closest('[role="dialog"],[role="form"]');
  if (!region) {
    region = el.parentElement;
    for (let n = 1; n < 3 && region?.parentElement && region.parentElement !== el.ownerDocument.body; n++) region = region.parentElement;
  }
  const BUTTONS = 'button,[role="button"],input[type="submit"],input[type="button"],input[type="image"]';
  const nodes = [...(form ? [...form.elements] : []), ...(region && region !== el.ownerDocument.body && region !== el.ownerDocument.documentElement ? region.querySelectorAll(`${BUTTONS},a,[onclick]`) : [])];
  const names: string[] = [];
  for (const node of nodes) {
    if (node === el) continue;
    const button = node.matches(BUTTONS);
    if (!button && !node.matches("a,[onclick]")) continue;
    const name = nameOf(node);
    if (name && (button || name.length <= 40)) names.push(name);
  }
  return { focused, frame: false, names };
}

function isKeyPayCandidates(value: unknown): value is ReturnType<typeof keyPayCandidatesInPage> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.focused === "boolean" && typeof candidate.frame === "boolean" && Array.isArray(candidate.names) && candidate.names.every(name => typeof name === "string");
}

function enterWouldSendInPage(kindOf: (text: string) => "send" | "reply" | null): { label: string; content: string; rect: { left: number; top: number; width: number; height: number } | null; send: boolean } | null {
  let el = document.activeElement as HTMLElement | null;
  while (el && (el as HTMLIFrameElement).contentDocument === undefined && el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
  if (!el) return null;
  Object.defineProperty(window, "__sideagentEnterTarget", { value: el, configurable: true, enumerable: false });
  const multi = el.tagName === "TEXTAREA" || el.isContentEditable;
  const content = ((el as HTMLTextAreaElement).value ?? el.innerText ?? "").replace(/\s+/g, " ").trim();
  const isSend = (t: string) => { const kind = kindOf(t); return kind === "send" || (kind === "reply" && !!content); };
  const scope = el.closest("form,[role=dialog],[role=form]") ?? el.parentElement?.parentElement?.parentElement ?? null;
  const sendBtn = scope ? [...scope.querySelectorAll<HTMLElement>("button,[role=button],input[type=submit]")].find(b => isSend(b.getAttribute("aria-label") || b.innerText || (b as HTMLInputElement).value || "")) : undefined;
  const send = (multi && !!content) || (!!sendBtn && !!el.closest("form"));
  let r = (sendBtn ?? el).getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight) { (sendBtn ?? el).scrollIntoView({ block: "center" }); r = (sendBtn ?? el).getBoundingClientRect(); }
  return { label: sendBtn ? (sendBtn.getAttribute("aria-label") || sendBtn.innerText || (sendBtn as HTMLInputElement).value || "发送").trim() : "回车发送", content: content.length > 120 ? content.slice(0, 120) + "…" : content, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, send };
}

async function readEnterSendDetails(tabId: number, rect: SendDetails["rect"] | null): Promise<SendDetails> {
  try {
    const expression = `(() => { const el = window.__sideagentEnterTarget; if (!el?.isConnected) return null; const read = ${readFieldInPage.toString()}; return { field: read.call(el, null, 1000000, ${JSON.stringify(SENSITIVE_FIELD_NAME.source)}), scope: (${snapshotSendScopeInPage.toString()})(el, read, ${JSON.stringify(SENSITIVE_FIELD_NAME.source)}), recipient: (${readRecipientInPage.toString()})(null, null, 65536, el) }; })()`;
    const v = (await sendCommand<{ result?: { value?: { field: PageField | null; scope: string | null; recipient: string | null } | null } }>(tabId, "Runtime.evaluate", { expression, returnByValue: true })).result?.value;
    if (!v || typeof v.scope !== "string" || v.field?.sensitive || v.field?.truncated || (v.field && v.field.value === undefined) || (v.recipient?.length ?? 0) > 65536) return { binding: "unavailable", route: "enter" };
    const raw = v.field?.value ?? "";
    const text = raw.replace(/\s+/g, " ").trim();
    const binding = await sendFingerprint(`${v.field ? "field" : "none"}\0${raw}\0${v.scope}\0${v.recipient ?? ""}`);
    return { binding, ...(text ? { content: text.length > SEND_CONTENT_MAX ? `${text.slice(0, SEND_CONTENT_MAX)}…` : text } : {}), ...(v.recipient ? { recipient: v.recipient.length > 40 ? `${v.recipient.slice(0, 40)}…` : v.recipient } : {}), ...(rect ? { rect } : {}), route: "enter" };
  } catch { return { binding: "unavailable", route: "enter" }; }
}

export async function pressKeyGuarded(params: { key: string; tabId?: number }, sessionId: string, sendGuard: SendGuard, beforeDispatch?: DispatchGuard) {
  const info = resolveKey(params.key);
  const tab = await resolveWorkingTab(params.tabId, sessionId);
  let confirmed = false;
  const shift = info && tab.id != null ? ((info.modifiers | modifierMaskFor(sessionId, tab.id)) & 8) !== 0 : false;

  if (info && tab.id != null && ((info.key === "Enter" && !shift) || info.key === " ")) {
    const read = await sendCommand<{ result?: { value?: unknown } }>(tab.id, "Runtime.evaluate", { expression: `(${keyPayCandidatesInPage.toString()})(${info.key === "Enter"})`, returnByValue: true }).catch(() => undefined);
    if (!isKeyPayCandidates(read?.result?.value)) throw notExecuted(new Error("无法核对焦点所在页面中回车或空格的作用，没有按；请由用户自己操作。"));
    let names = read.result.value.names;
    if (read.result.value.frame) {
      const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, world: "ISOLATED", func: keyPayCandidatesInPage, args: [info.key === "Enter"] }).catch(() => []);
      const focused = frames.flatMap(frame => isKeyPayCandidates(frame.result) && frame.result.focused && !frame.result.frame ? [frame.result] : []);
      if (!focused.length) throw notExecuted(new Error("无法核对内嵌页面中回车或空格的作用，没有按；请由用户自己操作。"));
      names = focused.flatMap(frame => frame.names);
    }
    const pay = names.find(isPayLabel)?.slice(0, 40);

    if (pay) throw notExecuted(new Error(`焦点所在的表单里有「${pay}」，按${info.key === "Enter" ? "回车" : "空格"}可能直接付款：没有按。要做别的事请点对应的按钮；付款按钮要用户自己点，点它会停下交给用户。`));
  }

  if (info && tab.id != null && info.key === "Enter" && !shift) {
    const tabId = tab.id;
    const read = await sendCommand<{ result?: { value?: ReturnType<typeof enterWouldSendInPage> } }>(tabId, "Runtime.evaluate", { expression: `(${enterWouldSendInPage.toString()})(${sendLabelKind.toString()})`, returnByValue: true }).catch(() => undefined);
    const hit = read?.result?.value;

    if (hit?.send) {
      try {
        confirmed = await confirmSend(tabId, hit.label, sendGuard, () => readEnterSendDetails(tabId, hit.rect));
        await sendCommand(tabId, "Runtime.evaluate", { expression: `(() => { window.__sideagentEnterTarget?.focus(); return true; })()` }).catch(() => undefined);
        if (confirmed) await recheckConfirmedSend(sendGuard);
      } finally {
        await sendCommand(tabId, "Runtime.evaluate", { expression: `(() => { delete window.__sideagentEnterTarget; return true; })()` }).catch(() => undefined);
      }
    }
  }
  const result = await pressKey(params, sessionId, beforeDispatch);

  return Object.assign(result, confirmed ? { sendConfirmed: true as const } : {}) as typeof result & { sendConfirmed?: true };
}

function focusIsSingleLineInput(): boolean {
  const el = document.activeElement;
  return el instanceof HTMLInputElement && ["text", "search", "email", "url", "tel", "password", "number"].includes(el.type);
}

export async function pressKey(
  params: { key: string; tabId?: number },
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: DispatchGuard,
): Promise<{ pressed: true; dialog?: OpenedDialog; effect?: EffectReport; appeared?: PageAppeared; singleLineInput?: true } | { pressed: false; dialog: OpenedDialog }> {
  const info = resolveKey(params.key);

  if (!info) throw new Error(`不支持的按键: ${params.key}`);
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  await beforeDispatch?.();

  const heldMods = modifierMaskFor(sessionId, tab.id);


  const base = {
    key: info.key,
    code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode,
    modifiers: info.modifiers | heldMods,
  };

  const rawKeyDown: KeyEventParams = { type: info.text === undefined ? "rawKeyDown" : "keyDown", ...base };

  if (info.code === "KeyA" && (info.modifiers | heldMods) === 4 && navigator.platform.startsWith("Mac")) {
    rawKeyDown.commands = ["selectAll"];
  }

  if (info.code === "KeyV" && ((info.modifiers | heldMods) & 6) !== 0) {
    rawKeyDown.commands = ["paste"];
  }

  if (info.text !== undefined) rawKeyDown.text = info.text;

  await beforeDispatch?.();
  const keyboardTabId = tab.id;
  const dialogWatch = watchDialog(keyboardTabId);
  let interrupted = false;
  let nativeInputs = 0;

  const checkSequence = () => {
    if (interrupted) throw new FillRefused("原生弹窗中断了按键，剩余输入未派发。");
    beforeDispatch?.checkNow?.();
  };

  const sequenceGuard = Object.assign(async () => {
    checkSequence();
    await beforeDispatch?.();
    checkSequence();
  }, {checkNow:checkSequence,noteEffect:() => {
    nativeInputs++;
    const held = heldOf(sessionId);
    held.tabId = keyboardTabId;

    if (nativeInputs === 1) held.keys.set(info.key, info);
    else held.keys.delete(info.key);
    beforeDispatch?.noteEffect?.();
  }});

  const opened = dialogWatch.opened.then(dialog => {
    interrupted = true;

    return { dialog };
  });

  const effectToken = info.key === "Enter" ? await beginEffect(keyboardTabId) : null;
  const singleLine = effectToken
    ? (await sendCommand<{ result?: { value?: unknown } }>(keyboardTabId, "Runtime.evaluate", { expression: `(${focusIsSingleLineInput.toString()})()`, returnByValue: true }).catch(() => undefined))?.result?.value === true
    : false;

  const pressing = (async () => {
    await sendCommand(keyboardTabId, "Input.dispatchKeyEvent", rawKeyDown,sequenceGuard);
    await sendCommand(keyboardTabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base },sequenceGuard);

    return await collectEffect(keyboardTabId, effectToken);
  })();

  try {
    const settled = await Promise.race([pressing.then(effect => ({ effect })), opened]);

    if ("dialog" in settled) {
      pressing.catch(() => {});

      return nativeInputs ? { pressed: true, dialog: settled.dialog } : { pressed: false, dialog: settled.dialog };
    }

    if (!settled.effect) return { pressed: true };
    const appeared = await pageChangesAfter(keyboardTabId, sessionId, settled.effect);
    const focus = singleLine ? { singleLineInput: true as const } : {};

    return appeared ? { pressed: true, effect: settled.effect, appeared, ...focus } : { pressed: true, effect: settled.effect, ...focus };
  } finally {
    dialogWatch.stop();
  }
}


export async function scroll(
  params: { dy?: number; toBottom?: boolean; tabId?: number },
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: DispatchGuard,
): Promise<{ atBottom: boolean }> {
  await beforeDispatch?.();
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  await ensureDomOps(tab.id, beforeDispatch);

  if (params.toBottom) {
    const res = await callDom(
      tab.id,
      (maxSteps: number) => {
        const dom = window.__sideagent?.dom;

        if (!dom) throw new Error("domops 未注入");

        return dom.scrollToBottom(maxSteps);
      },
      [20], undefined, beforeDispatch,
    );

    return { atBottom: res.atBottom };
  }

  const res = await callDom(
    tab.id,
    (dy: number | null) => {
      const dom = window.__sideagent?.dom;

      if (!dom) throw new Error("domops 未注入");

      return dom.scrollBy(dy);
    },
    [params.dy ?? null], undefined, beforeDispatch,
  );

  return { atBottom: res.atBottom };
}

export async function mark(
  params: {
    tabId?: number;
    target?: string;
    through?: string;
    label?: string;
    actions?: unknown;
    style?: "rect" | "sketch";
    motion?: "grow" | "boil";
    text?: string[];
  },
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: DispatchGuard,
): Promise<ToolContract["mark"]["data"]> {
  await beforeDispatch?.();
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  if (params.text?.length) return markText(tab.id, params.text, sessionId, beforeDispatch);
  if (!params.target) throw notExecuted(new Error("mark 需要 target 或 text"));
  const observedDocument = await assertObservedDocument(tab.id, sessionId, [params.target, params.through]);
  const tabId = tab.id;
  const cid = cursorId(sessionId);

  const backendNodeId = axBackendNodeFor(tabId, parseRef(params.target));
  const throughNodeId = params.through === undefined ? undefined : axBackendNodeFor(tabId, parseRef(params.through));

  if (params.through !== undefined && (backendNodeId === undefined || throughNodeId === undefined)) {
    throw notExecuted(new Error(`through 只能配合当前快照里的 @ref：target 和 through 都要是同一张快照的 @N（收到 ${params.target} → ${params.through}）`));
  }

  let prepared = false;
  try {
    const located = await locateTarget(tabId, params.target, beforeDispatch);
    prepared = true;

    await ensureCursor(tabId, beforeDispatch);
    const actions = resolveImplicitMarkActions(params.label, params.actions) ?? null;
    const motion = await getMarkMotion();
    const style = params.style ?? "sketch";
    await assertSameDocument(tabId, observedDocument);

    if (backendNodeId !== undefined && throughNodeId !== undefined) {
      const contextId = await cursorContext(tabId);
      const end = await sendCommand<{ object?: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId: throughNodeId, executionContextId: contextId });

      if (!end.object?.objectId) throw notExecuted(new Error(`ref ${params.through} 已失效，操作未执行。请重新 snapshot 后使用新的 ref`));
      await assertSameDocument(tabId, observedDocument);

      {
        await callOnBackendNode(tabId, backendNodeId, `function(end,label,target,id,actions,options) {
          const {range, rect} = (${observedNodeRange.toString()}).call(this,end,(${observedNodeRect.toString()}));
          window.__sideagent.cursor.for(id).mark(rect,label ?? undefined,target,actions ?? undefined,options,range);
        }`, [new CdpObjectArg(end.object.objectId), params.label ?? null, params.target, cid, actions, { style, motion }], contextId, undefined, beforeDispatch);
      }

      return { marked: true };
    }

    await callCursorAt(tabId, located, cid, "mark", [params.label ?? null, params.target, actions, { style, motion }], observedDocument, beforeDispatch);
    if (backendNodeId !== undefined) recordCircled(tabId, backendNodeId);

    return { marked: true };
  } catch (error) {
    if (beforeDispatch && prepared) throw Object.assign(error instanceof Error ? error : new Error(String(error)), {executionFact: "unknown"});
    throw error;
  }
}

async function locateTarget(tabId: number, target: string, beforeDispatch?: DispatchGuard): Promise<{ backendNodeId?: number; rect: DomRect }> {
  const ref = parseRef(target);
  const backendNodeId = axBackendNodeFor(tabId, ref);

  if (backendNodeId !== undefined) {
    try {
      return { backendNodeId, rect: await rectOfBackendNode(tabId, backendNodeId, true, beforeDispatch) };
    } catch (e) {
      if (!isDebuggerUnavailable(e)) {
        if (e && typeof e === "object" && "executionFact" in e) throw e;
        throw notExecuted(new Error(`ref @${ref} 已失效，操作未执行。请重新 snapshot，确认当前目标并使用新的 ref，不要重试旧 ref（${oneLine(e)}）`));
      }
    }
  }

  await ensureDomOps(tabId, beforeDispatch);

  const res = await callDom(
    tabId,
    (t: string): { ok: true; rect: DomRect } | { ok: false; error: string } => {
      const dom = window.__sideagent?.dom;

      if (!dom) return { ok: false, error: "domops 未注入" };

      try {
        const element = dom.resolve(t);

        if (element === document.body || element === document.documentElement) throw new Error("请定位具体内容元素，不能用整页作为标注目标");

        return { ok: true, rect: dom.rectOf(t) };
      } catch (e: any) {
        return { ok: false, error: e?.message ?? String(e) };
      }
    },
    [target], undefined, beforeDispatch,
  );

  if (!res || !res.ok) throw notExecuted(new Error(res?.ok === false ? res.error : `未找到目标元素：${target}`));

  if (!res.rect || typeof res.rect.x !== "number") throw notExecuted(new Error(`未找到目标元素：${target}`));

  return { backendNodeId, rect: res.rect };
}

async function callCursorAt<T>(tabId: number, located: { backendNodeId?: number; rect: DomRect }, cid: string, method: "mark" | "guide" | "handoffMark", args: unknown[], observedDocument: string | null, beforeDispatch?: DispatchGuard): Promise<T> {
  if (located.backendNodeId !== undefined) {
    const contextId = await cursorContext(tabId);
    await assertSameDocument(tabId, observedDocument);

    return callOnBackendNode<T>(tabId, located.backendNodeId, `function(id,method,args) {
      const rect = (${observedNodeRect.toString()}).call(this,true);
      return window.__sideagent.cursor.for(id)[method](rect,...args.map(a => a ?? undefined),this);
    }`, [cid, method, args], contextId, undefined, beforeDispatch);
  }

  return callDom(
    tabId,
    (r: DomRect, id: string, m: "mark" | "guide" | "handoffMark", a: unknown[]) => {
      const cursor = window.__sideagent?.cursor?.for(id);
      const fn = cursor?.[m] as ((...values: unknown[]) => unknown) | undefined;

      if (!fn) throw new Error("cursor 未注入");

      return fn.call(cursor, r, ...a.map(v => v ?? undefined));
    },
    [located.rect, cid, method, args], undefined, beforeDispatch,
  ) as Promise<T>;
}

export async function showGuide(tabId: number, target: string, say: string, portName: string, sessionId: string, step?: number): Promise<{ name: string }> {
  const observedDocument = await assertObservedDocument(tabId, sessionId, [target]);
  const located = await locateTarget(tabId, target);
  await ensureDomOps(tabId);
  await ensureCursor(tabId);
  const motion = await getMarkMotion();
  await assertSameDocument(tabId, observedDocument);

  return callCursorAt(tabId, located, cursorId(sessionId), "guide", [say, target, portName, { style: "sketch", motion, ...(step ? { step } : {}) }], observedDocument);
}

export async function showHandoffMarks(tabId: number, targets: string[], sessionId: string): Promise<void> {
  try {
    await ensureDomOps(tabId);
    await ensureCursor(tabId);
  } catch {
    return;
  }

  const cid = cursorId(sessionId);
  const motion = await getMarkMotion();

  for (const target of targets) {
    try {
      const located = await locateTarget(tabId, target);
      await callCursorAt(tabId, located, cid, "handoffMark", [target, { style: "sketch", motion }], null);
    } catch {  }
  }

  await callDom(tabId, () => window.__sideagent?.cursor?.handoffLabels?.(), []).catch(() => {});
}

async function markText(tabId: number, terms: string[], sessionId: string, beforeDispatch?: DispatchGuard): Promise<ToolContract["mark"]["data"]> {
  await ensureCursor(tabId, beforeDispatch);
  const motion = await getMarkMotion();

  try {
    const counts = await callDom(
      tabId,
      (words: string[], id: string, overlay: string, opts: { style: "sketch"; motion?: "grow" | "boil" }) => {
        const cursor = window.__sideagent?.cursor?.for(id);

        if (!cursor?.mark) throw new Error("cursor 未注入");
        const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA"]);
        const hits = words.map(() => [] as Range[]);
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: (n) => {
            const el = n.parentElement;

            return !el || skip.has(el.tagName) || el.closest(`[${overlay}]`) || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
          },
        });

        const BLOCK = "p,li,td,th,dd,dt,h1,h2,h3,h4,h5,h6,blockquote,pre,figcaption,caption,summary,label,button,div,section,article,header,footer,aside,nav,main,ul,ol,dl,table,tr,form,fieldset,body";
        const groups: Text[][] = [];
        let block: Element | null | undefined;

        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (!(n instanceof Text) || !n.parentElement) continue;
          const own = n.parentElement.closest(BLOCK);

          if (own !== block || !groups.length) groups.push([]);
          block = own;
          groups.at(-1)!.push(n);
        }

        for (const group of groups) {
          const starts: number[] = [];
          let text = "";

          for (const n of group) { starts.push(text.length); text += (n.textContent ?? "").replace(/ /g, " "); }
          const nodeAt = (pos: number) => { let i = 0; while (i + 1 < starts.length && starts[i + 1]! <= pos) i++; return i; };

          words.forEach((word, i) => {
            const term = word.replace(/ /g, " ");

            for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
              const first = nodeAt(at);
              const last = nodeAt(at + term.length - 1);
              const range = document.createRange();
              range.setStart(group[first]!, at - starts[first]!);
              range.setEnd(group[last]!, at + term.length - starts[last]!);
              const r = range.getBoundingClientRect();

              if (r.width && r.height) hits[i]!.push(range);
            }
          });
        }

        hits.flat()[0]?.startContainer.parentElement?.scrollIntoView({ block: "center" });

        return words.map((word, i) => {
          hits[i]!.forEach((range, k) => {
            const r = range.getBoundingClientRect();
            cursor.mark!({ x: r.x, y: r.y, width: r.width, height: r.height }, k === 0 ? `${word} ×${hits[i]!.length}` : undefined, `text=${word}`, undefined, opts, range);
          });

          return { text: word, count: hits[i]!.length };
        });
      },
      [terms, cursorId(sessionId), OVERLAY_ATTR, { style: "sketch" as const, motion }], undefined, beforeDispatch,
    );

    return { marked: true, counts };
  } catch (error) {
    if (beforeDispatch) throw Object.assign(error instanceof Error ? error : new Error(String(error)), { executionFact: "unknown" });
    throw error;
  }
}

export async function clearMarks(sessionId: string = LEAD_SESSION_ID, tabId?: number, beforeDispatch?: DispatchGuard): Promise<{ cleared: true }> {
  await beforeDispatch?.();
  const tab = await resolveWorkingTab(tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");

  try {
    await ensureCursor(tab.id, beforeDispatch);
    await callDom(tab.id, () => window.__sideagent?.cursor?.clearMarks?.(), [], undefined, beforeDispatch);
  } catch (error) {
    if (beforeDispatch) throw error;
  }

  return { cleared: true };
}

const VISIBLE_RECT_OF_LOCATED = `function() {
  const el = this.nodeType === 3 ? this.parentElement : this;
  if (!el || !el.isConnected || typeof el.getBoundingClientRect !== "function") return null;
  const doc = document.documentElement;
  const seen = (node) => {
    const r = node.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || Number(style.opacity) === 0) return null;
    return r.right + scrollX > 0 && r.bottom + scrollY > 0 && r.left + scrollX < doc.scrollWidth && r.top + scrollY < doc.scrollHeight ? r : null;
  };
  let r = seen(el);
  if (!r && el.labels) for (const label of el.labels) { r = seen(label); if (r) break; }
  return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
}`;

async function visibleRectOfLocated(tabId: number, backendNodeId: number): Promise<DomRect | null> {
  try {
    return await callOnBackendNode<DomRect | null>(tabId, backendNodeId, VISIBLE_RECT_OF_LOCATED) ?? null;
  } catch {
    return null;
  }
}

export async function locatedStillThere(tabId: number, backendNodeId: number): Promise<boolean> {
  return (await visibleRectOfLocated(tabId, backendNodeId)) !== null;
}

export async function pointAtLocated(tabId: number, backendNodeId: number, caption = ""): Promise<boolean> {
  const rect = await visibleRectOfLocated(tabId, backendNodeId);

  if (!rect) return false;

  const cid = cursorId(LEAD_SESSION_ID);
  await cursorMove(tabId, rect.x + rect.width / 2, rect.y + rect.height / 2, cid);

  try {
    await callDom(tabId, (x: number, y: number, w: number, h: number, id: string, cap: string) => {
      window.__sideagent?.cursor?.for(id)?.inspect?.({ x, y, width: w, height: h }, cap, true);
    }, [rect.x, rect.y, rect.width, rect.height, cid, caption]);
  } catch {
    return false;
  }

  return true;
}
