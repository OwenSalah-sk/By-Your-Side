import type { PreparedCopy } from "../../shared/copied-field.js";
import { runPageTranslation, type TranslateBatch } from "./page-translation.js";
import type { TranslationReceipt, TranslationRequest } from "../../shared/page-translation.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "./define-tool.js";
import { Type } from "typebox";
import { ELEMENT_PROPERTIES } from "../../shared/element-state.js";
import { formatEffectReport, type EffectReport } from "../../shared/effect.js";
import { formatFetchReply, fetchFailureReason, type FetchReply } from "./fetch-result.js";
import { redactCredentialText, wrapPageContent } from "../../shared/untrusted.js";
import { isLeadSession, type Attachment, type FileAttachment, type TabInfo, type ToolContract, type ToolName, type UploadFilePayload } from "../../shared/protocol.js";
import { createHash } from "node:crypto";
import { FOREIGN_TAB_ERROR } from "../../shared/control.js";
import { WRITE_TOOLS } from "../../shared/effect-policy.js";
import { plainDownloadError } from "../../shared/user-facing.js";
import { requiresControlGate } from "../../shared/effect-policy.js";
import { USER_CONFIRM_TIMEOUT_MS, type ToolRpc } from "./rpc.js";
import { runBrowserProgram, availableProgramHelpers, ProgramAssertError, ProgramWaitInterrupted, type ProgramStep } from "./browser-program.js";
import type { LearnedOperationRuntime } from "./learned-operations.js";
import { assertArtifactFilename, saveFileFromProgram, type ArtifactStore } from "./artifacts-tool.js";

const MAX_JS_RESULT_CHARS = 20_000;

const UPLOAD_TYPES = new Map([["txt", "text/plain"], ["csv", "text/csv"], ["md", "text/markdown"], ["json", "application/json"], ["html", "text/html"], ["svg", "image/svg+xml"], ["js", "text/javascript"], ["css", "text/css"], ["png", "image/png"]]);

function viewportPoint(options: { description?: string } = {}) {
  return Type.Unsafe<[number, number]>({ type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, ...options });
}

function textResult(text: string, details: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function tabsMisuse(params: { action: string; url?: string; tabId?: number }): string | null {
  const hasUrl = typeof params.url === "string" && params.url !== "";
  const hasTab = typeof params.tabId === "number";
  const action = `tabs action:"${params.action}"`;

  if (params.action === "active" && hasUrl) return `${action} 不接受 url；要打开这个网址用 action:"open"（新标签页）或 navigate（当前工作页）。`;

  if (params.action === "open" && hasTab && !hasUrl) return `${action} 不接受 tabId，open 只开新标签页；要让标签页 ${params.tabId} 成为工作页用 action:"switch"。`;

  if (params.action === "close" && hasUrl && !hasTab) return `${action} 不按 url 关闭，不给 tabId 会关掉当前工作页；要关这个网址所在的标签页，先用 action:"list" 找到它的 tabId。`;

  return null;
}

function readbackNote(readback: ToolContract["fill"]["data"]["readback"], what: string): string {
  if (!readback) return "";

  if (readback.sensitive) return ` The ${what} is sensitive; its value was not read back.`;

  if (readback.match === "unreadable" || readback.observed === undefined) return ` Could not read the ${what} back from the page.`;
  const clipped = readback.observed.length > 300 || readback.truncated;
  const value = `«${readback.observed.slice(0, 300)}${clipped ? "…" : ""}»${clipped ? " (clipped)" : ""}`;

  if (readback.match === "not_held") return ` Problem: the ${what} is empty after the write; the page did not keep what was requested.`;

  if (readback.match === "different") return ` Problem: the ${what} now contains ${value}, not what was requested.`;

  return ` The ${what} now contains: ${value}${readback.match === "reformatted" ? " (the page changed spacing or letter case)" : ""}.`;
}

function sourceNote(source: NonNullable<ToolContract["fill"]["data"]["source"]>, from: { tabId?: number; target: string } | undefined, readback: ToolContract["fill"]["data"]["readback"]): string {
  const where = from ? ` from ${from.target}${from.tabId !== undefined ? ` in tab ${from.tabId}` : ""}` : "";
  const ends = source.tail ? `starts «${source.head}» … ends «${source.tail}»` : `«${source.head}»`;
  let check = "";

  if (readback?.sensitive) check = " The field is sensitive; it was not read back.";
  else if (readback?.match === "same") check = " Read back: the field now holds exactly this text.";
  else if (readback?.match === "reformatted") check = " Read back: the field holds this text, but the page changed its spacing or letter case.";
  else if (readback?.match === "not_held") check = " Problem: the field is empty after the write; the page did not keep the text.";
  else if (readback?.match === "different") check = " Problem: the field now holds different text from the copied text.";
  else if (readback) check = " Could not read the field back from the page.";

  return ` Copied ${source.chars} characters${where} by the browser, not retyped; the text ${wrapPageContent(redactCredentialText(ends))}.${check}`;
}

function appearedNote(appeared: import("../../shared/effect.js").PageAppeared | undefined, unattributed = false): string {
  if (!appeared) return "";

  if ("redrawn" in appeared) return unattributed ? "" : "\nA large part of this page changed after this action; snapshot to read it.";

  if (!appeared.text) return "";
  const head = unattributed ? "Also new on the page since you last read it, not necessarily from this action" : "New on the page since you last read it";

  return `\n${head} (refs are usable directly; no snapshot needed for these; lines you already saw that only moved are not listed):\n${wrapPageContent(redactCredentialText(appeared.text))}`;
}

function submitNote(submit: ToolContract["fill"]["data"]["submit"]): string {
  if (!submit) return "";

  if ("refused" in submit) return `\nDid not press Enter: ${submit.refused}`;

  if ("uncertain" in submit) return `\nEnter may have reached the page; the result is unknown: ${submit.uncertain}`;

  if (submit.dialog) return `\n${submit.pressed ? "Pressed Enter" : "Enter not dispatched"}; the page opened a native ${submit.dialog.type}: ${submit.dialog.message}. Use accept_dialog or dismiss_dialog as the user asked.`;

  return `\nPressed Enter.${formatEffectReport(submit.pressed && submit.effect?.changed ? submit.effect : undefined, "key press")}${appearedNote(submit.pressed ? submit.appeared : undefined)}`;
}

function downloadReceipt(download: Omit<NonNullable<ToolContract["wait_event"]["data"]["download"]>, "path"> & { path?: string | null }): string {
  const name = download.suggestedFilename || download.url;

  if (download.completed && download.path) {
    const saved = `Download complete, confirmed by Chrome's downloads API: "${name}" saved to ${download.path}${download.bytes !== undefined ? ` (${download.bytes} B)` : ""}.`;

    if (download.attachment) return `${saved} Its content is available in this conversation as "${download.attachment.name}"; use upload_file to upload the original, or read_attachment to read its contents (including images)${download.attachment.truncated ? " (text was cut off at the size limit; do not claim to have read the whole file)" : ""}.`;
    if (download.attachmentError) return `${saved} The file was saved, but its content could not be read automatically: ${download.attachmentError}. Ask the user to select the file if content access is needed.`;

    return saved;
  }

  if (download.failure) {
    throw new Error(`Download failed for "${name}": ${plainDownloadError(download.failure)}. No complete file was saved.`);
  }

  if (download.danger) {
    return `Download of "${name}" is on hold: Chrome flagged it as ${download.danger} and it stays unsaved until the user chooses Keep in Chrome's downloads. Not saved yet.`;
  }

  return `Download of "${name}" started but Chrome has not reported it finished yet (downloadId ${download.downloadId}). It is not saved yet.`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

export const TABS_LIST_AT_START = "; the open tabs at task start are already in the task's first message, so call list only if tabs may have changed since";
export const TABS_RESULT_IN_BACKGROUND = ' A result left in a background tab is expected: the reply automatically gives the user a "切过去看" button for the working tab, so never call show just to deliver a result.';
const TRANSLATION_JS_FALLBACK = " Use the translation tool rather than JS to write the translated paragraphs in the page.";

function pageTranslationReceiptText(action: TranslationRequest["action"], result: TranslationReceipt): string {
  const { blocks: _blocks, ...receipt } = result;
  const applied = action === "translate" && receipt.translated > 0 && receipt.remaining === 0 && !receipt.incompleteReason;
  const payload = applied
    ? { status: "applied", ...receipt, note: "Translations are already rendered in the webpage; no extra snapshot or DOM check is needed." }
    : receipt;

  return JSON.stringify(payload);
}
const MARK_JS_FALLBACK = " mark has one outline style and circles terms in the whole page; unsupported visual edits cannot be performed with read-only JS.";
export const JS_FALLBACK = new RegExp([TRANSLATION_JS_FALLBACK, MARK_JS_FALLBACK].map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

const PROGRAM_PAGE_LABEL = "Fresh snapshot of the page the program ended on (no separate snapshot needed):";

const PROGRAM_QUIET_STEPS: ReadonlySet<string> = new Set(["sleep", "wait_for", "check", "assert", "pageInfo", "waitForLoad", "waitForNetworkIdle", "saveFile"]);

function notePartialProgramExecution(
  endedSteps: readonly { error?: string; name: string }[],
  note?: (fact: "executed") => void,
): void {
  if (endedSteps.some(step => !step.error && !PROGRAM_QUIET_STEPS.has(step.name))) note?.("executed");
}

function freshSnapshotLabel(page: ToolContract["snapshot"]["data"], readiness?: string): string {
  if (readiness !== "timeout") return "Fresh snapshot of the new page (no separate snapshot needed):";
  const what = page.url ? `tab ${page.tabId} as it is now (${page.url})` : `tab ${page.tabId} as it is now (its address was not confirmed)`;

  return `Fresh snapshot of ${what}, taken before readiness was confirmed — navigation may not have finished and it may be partial; check this address before acting:`;
}

function formatTabs(tabs: TabInfo[]): string {
  if (tabs.length === 0) return "No open tabs.";

  return tabs
    .map((t) => {
      const marks = [t.active ? "active" : "", t.working ? "working" : ""].filter(Boolean).join(", ");

      return `[${t.id}] ${t.title || "(untitled)"} — ${t.url}${marks ? ` (${marks})` : ""}`;
    })
    .join("\n");
}

function tabSiteHost(url: string): string | null {
  try {
    return new URL(url.includes("://") ? url : `https://${url}`).hostname.replace(/^www\./i, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

function switchResultText(data: ToolContract["switch_tab"]["data"]): string {
  const base = `Working tab is now ${data.tabId}.`;
  const verification = data.verification;

  if (!verification) return `${base} Whether the user can see it was not verified.`;

  if (verification.verified === true && verification.activeTabId === data.tabId && verification.windowFocused === true) {
    return `${base} Read-back right after: it was the active tab of its focused window at that moment, so the user was on this page.`;
  }

  if (typeof verification.activeTabId === "number" && verification.activeTabId !== data.tabId) {
    return `${base} Read-back right after: it was NOT the active tab (the active tab is ${verification.activeTabId}); the user may still be on another page.`;
  }

  if (verification.activeTabId === data.tabId && verification.windowFocused !== true) {
    return `${base} Read-back right after: its window was not focused, so the user may not be looking at it.`;
  }

  return `${base} The current active tab could not be read back; visibility is unconfirmed.`;
}

const MODEL_TOOL_OF: Record<string, string> = {
  list_tabs: "tabs",
  get_active_tab: "tabs",
  open_tab: "tabs",
  switch_tab: "tabs",
  close_tab: "tabs",
  clear_marks: "mark",
  disarm_event: "arm_event",
  worker_tabs: "take_tab",
};

const modelToolOf = (rpcName: string): string => MODEL_TOOL_OF[rpcName] ?? rpcName;

interface ExecutionScope { epoch: number; toolCallId: string; signal?: AbortSignal; beforeDispatch?: () => void }

export const STALE_STEP_MESSAGE = "用户已补充或改变要求，旧步骤未执行。请读取最新用户输入并重新核对目标后继续；原任务尚未交付的结果仍需完成。";

interface BrowserToolExecution {
  epoch: () => number;
  canWrite: (toolCallId?: string) => boolean;
  releaseIdleTab?: (tabId?: number) => Promise<boolean>;
  assertCall?: (name: string, params: Record<string, unknown>, toolCallId?: string) => void;
  onStep?: (step: ProgramStep) => void;
  beforeCopy?: () => Promise<PreparedCopy>;
  beforePageTranslation?: (request: TranslationRequest, toolCallId: string, signal?: AbortSignal) => Promise<{ beforeDispatch: () => void; paragraphs?: number[]; concurrency?: number }>;
  files?: () => ArtifactStore | undefined;
  attachments?: () => readonly Attachment[];
  downloadAttachment?: (input: { id: string; name: string; mimeType: string; dataBase64: string }) => Promise<FileAttachment>;
  downloadOriginal?: (attachment: Attachment) => string | undefined;
  memoryForValue?: (value: string) => { id: string; text: string; createdAt: number } | undefined;
  siteNotesFor?: (url: string) => Promise<string | null>;
  openForUser?: () => boolean;
  observeCall?: (name: string, params: Record<string, unknown>, result: unknown) => void;
  learnedOperations?: {
    save: (candidate: unknown, runtime: LearnedOperationRuntime) => Promise<unknown>;
    run: (id: string, input: unknown, runtime: LearnedOperationRuntime) => Promise<unknown>;
    delete: (id: string, runtime: LearnedOperationRuntime) => Promise<unknown>;
  };
}

export function createBrowserTools(rpc: ToolRpc, sessionId?: string, takeTab?: (tabId?: number) => Promise<unknown>, canExecute?: (name: ToolName) => boolean, execution?: BrowserToolExecution, translateBatch?: TranslateBatch): ToolDefinition[] {
  const sid = sessionId && !isLeadSession(sessionId) ? sessionId : undefined;
  const siteNotesAfter = async (url: string): Promise<string> => (sid ? null : await execution?.siteNotesFor?.(url).catch(() => null)) ?? "";
  const files = execution?.files;
  const programHelpers = availableProgramHelpers({ saveFile: !!files });

  const uploadPayload = async (name: string): Promise<UploadFilePayload> => {
    const store = files?.();
    const saved = store?.get(name);

    if (store && saved !== undefined) return { name, type: UPLOAD_TYPES.get(name.split(".").pop()?.toLowerCase() ?? "") ?? "", ...(store.isImage(name) ? { base64: saved } : { text: saved }) };
    const attached = execution?.attachments?.() ?? [];
    const match = attached.filter(a => a.name === name).at(-1);
    const base64 = match?.type === "file" ? execution?.downloadOriginal?.(match) ?? match.dataBase64 : match?.dataBase64;

    if (match && base64) {
      if (match.type === "file") {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);

        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        if (createHash("sha256").update(bytes).digest("hex") !== match.sha256) throw new Error(`${name} 的原件核对不一致，操作未执行。请重新选择原文件。`);
      }

      return { name, type: match.mimeType, base64 };
    }

    if (match) throw new Error(`${name} 只留了读出的文字、没留原文件，所以传不上去，操作未执行。请重新选择原文件。`);
    const available = [...new Set([...(store?.names() ?? []), ...attached.map(a => a.name)])];

    throw new Error(`找不到文件 ${JSON.stringify(name)}，操作未执行。${available.length ? `可上传的文件：${available.join("、")}。` : "本会话还没有文件：先用 artifacts 创建，或请用户在侧栏附上。"}`);
  };

  const deliverScreenshot = async (base64: string): Promise<string> => {
    const store = files?.();

    if (!store) return " NOT shown to the user: this conversation cannot show images in the side panel. Tell the user you could not send the picture.";

    try {
      const { filename } = store.saveImage(base64);
      await store.flush?.();

      return ` Shown to the user in the side panel as image ${filename} (they can enlarge and download it).`;
    } catch (error) {
      return ` NOT shown to the user: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const unavailableWriteTools = (): ToolName[] =>
    canExecute ? [...new Set(WRITE_TOOLS.map((name) => modelToolOf(name)))].filter((name) =>
      !canExecute(name as ToolName)) as ToolName[] : [];

  const assertGenericJsAllowed = () => {
    const missing = unavailableWriteTools();

    if (missing.length === 0) return;
    throw new Error(
      `通用页面 JS 不可用：工具 ${missing.join("、")} 当前未启用，操作未执行。请改用 snapshot 或 read_element 观察页面。`,
    );
  };

  const registerDownload = async (result: unknown): Promise<unknown> => {
    if (!result || typeof result !== "object") return result;
    const data = result as ToolContract["wait_event"]["data"];
    const download = data.download;
    const captured = download?.capturedFile;
    if (!download) return result;
    if (!captured) return download.completed && !download.danger
      ? { ...data, download: { ...download, attachmentError: "没有取得可用的下载原件（响应类型、长度或捕获条件不满足），不能直接上传；请用户附上文件" } }
      : result;
    const publicDownload: NonNullable<ToolContract["wait_event"]["data"]["download"]> = { ...download };
    delete publicDownload.capturedFile;

    if (!download.completed || download.danger) return { ...data, download: publicDownload };

    try {
      if (!execution?.downloadAttachment) throw new Error("当前会话不能读取下载文件");
      const attachment = await execution.downloadAttachment({
        id: `download-${download.downloadId}`,
        name: download.suggestedFilename || download.url,
        mimeType: captured.mimeType,
        dataBase64: captured.dataBase64,
      });
      publicDownload.attachment = { id: attachment.id, name: attachment.name, ...(attachment.truncated ? { truncated: true as const } : {}) };
    } catch (error) {
      publicDownload.attachmentError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    }

    return { ...data, download: publicDownload };
  };

  const makeCall = (scope: ExecutionScope | undefined) => {
  const call = async (name: ToolName, params: Record<string, unknown>, programId?: string, stepId?: string, origin?: "readonly-poll", rpcTimeoutMs?: number, programDeadline?: number): Promise<unknown> => {
    const memory = name === "fill" && typeof params.value === "string" ? execution?.memoryForValue?.(params.value) : undefined;

    if (memory) params = { ...params, memory };

    if (name === "upload_file") {
      const names = params.files;
      if (!Array.isArray(names) || names.length < 1 || names.length > 8 || !names.every((file): file is string => typeof file === "string" && file.trim().length > 0)) {
        throw new Error("上传需要 1–8 个当前会话中的文件名，操作未执行。");
      }
      params = { ...params, files: await Promise.all(names.map(file => uploadPayload(file.trim()))) };
    }
    if ((name === "wait_event" || name === "disarm_event") && params.token && typeof params.token === "object" && "token" in params.token && typeof params.token.token === "string") {
      params = { ...params, token: params.token.token };
    }

    const epoch = scope?.epoch;
    const signal = scope?.signal;
    const sdkId = execution ? (stepId ?? scope?.toolCallId) : undefined;

    if (sdkId) rpc.ensureToolCall?.(sdkId, name, sid);
    const recoveryRead = name === 'read_element' ? (params as {readback?:{documentId:string;deadline:number}}).readback : undefined;
    const gated = !!(execution && (requiresControlGate(name, params) || recoveryRead));
    const rejectCall = () => { if (sdkId) rpc.markCallRejected?.(sdkId); };

    const assertNotAborted = () => {
      if (!signal?.aborted) return;
      rejectCall();
      throw new Error("本次调用已取消，操作未执行。");
    };

    assertNotAborted();
    const staleStep = () => gated && (!execution!.canWrite(scope?.toolCallId) || epoch !== execution!.epoch());

    if (staleStep()) {
      rejectCall();
      throw new Error(STALE_STEP_MESSAGE);
    }

    const callParams = rpc.resolvePageParams?.(name, params, sid) ?? params;

    const assertCall = (target: Record<string, unknown>) => {
      try {
        execution?.assertCall?.(name, target, sdkId);
      } catch (error) {
        rejectCall();
        throw error;
      }
    };

    assertCall(callParams);

    if (name === "js") {
      try { assertGenericJsAllowed(); }
      catch (error) { if (sdkId) rpc.markCallRejected?.(sdkId); throw error; }
    }

    if (canExecute && name !== "dialog_info" && name !== "describe_target" && !canExecute(modelToolOf(name) as ToolName)) {
      if (sdkId) rpc.markCallRejected?.(sdkId);
      throw new Error(`工具 ${modelToolOf(name)} 当前未启用，操作未执行`);
    }

    if (!sid && takeTab && (name === "switch_tab" || name === "close_tab")) {
      await takeTab(typeof callParams.tabId === "number" ? callParams.tabId : undefined);
    }

    assertNotAborted();

    const invoke = (executionEpoch?: number) => {
      if(recoveryRead) {
        const remaining=recoveryRead.deadline-Date.now();

        if(remaining<=0)throw new Error('Readback deadline elapsed');

        return rpc.call(name,callParams,remaining,sid,programId,executionEpoch,sdkId,signal);
      }

      // WHY: guide_step never clicks for the user and waits up to 2 minutes, so voice interrupt/hangup must abort it and trigger host tool_cancel cleanup.
      const callSignal = name === "guide_step" ? signal : undefined;

      if (sdkId === undefined) {
        if (executionEpoch !== undefined) return rpc.call(name, callParams, rpcTimeoutMs, sid, programId, executionEpoch, undefined, callSignal, programDeadline);

        return programId ? rpc.call(name, callParams, rpcTimeoutMs, sid, programId, undefined, undefined, callSignal, programDeadline) : rpc.call(name, callParams, rpcTimeoutMs, sid, undefined, undefined, undefined, callSignal);
      }

      return rpc.call(name, callParams, rpcTimeoutMs, sid, programId, executionEpoch, sdkId, callSignal, programDeadline, scope?.beforeDispatch);
    };

    const invokeReleasingIdleOwner = async (executionEpoch?: number) => {
      try {
        return await invoke(executionEpoch);
      } catch (error) {
        const blockedByIdleOwner = !sid && error instanceof Error && error.message.includes(FOREIGN_TAB_ERROR)
          && "executionFact" in error && error.executionFact === "not_executed";

        if (!blockedByIdleOwner || !execution?.releaseIdleTab) throw error;

        scope?.beforeDispatch?.();
        if (!await execution.releaseIdleTab(Number.isSafeInteger(callParams.tabId) ? Number(callParams.tabId) : undefined)) throw error;
        assertNotAborted();

        return invoke(executionEpoch);
      }
    };

    const preparedCopy = name === 'fill' && callParams.from !== undefined ? await execution?.beforeCopy?.() : undefined;
    if (name === 'fill') {
      delete callParams.copyRange;
      if (callParams.from !== undefined && preparedCopy?.range) callParams.copyRange = preparedCopy.range;
    }
    assertNotAborted();
    if (execution && epoch !== undefined && execution.epoch() !== epoch) throw new Error(STALE_STEP_MESSAGE);
    const result = await invokeReleasingIdleOwner(gated ? epoch : undefined);
    let publicResult = name === "wait_event" ? await registerDownload(result) : result;
    if (name === "download_url") {
      const registered = await registerDownload({ download: result });
      if (registered && typeof registered === "object" && "download" in registered) publicResult = registered.download;
    }
    preparedCopy?.record(publicResult);
    try { execution?.observeCall?.(name, callParams, publicResult); } catch {  }
    if (name === 'fill' && publicResult && typeof publicResult === 'object' && 'copyProof' in publicResult) {
      const { copyProof: _copyProof, ...withoutProof } = publicResult;
      return withoutProof;
    }
    return publicResult;
  };

  return call;
  };

  const call = makeCall(undefined);
  const readAfterNavigate = call;

  const withArrivedPage = async <T extends object>(head: string, data: T, effect: EffectReport) => {
    if (effect.arrived && effect.arrived.readiness !== "interactive" && effect.arrived.readiness !== "complete") return textResult(head, data);

    try {
      const page = (await readAfterNavigate("snapshot", {})) as ToolContract["snapshot"]["data"];
      const notes = page.url ? await siteNotesAfter(page.url) : "";

      return textResult(`${head}\n\n${freshSnapshotLabel(page)}\n${wrapPageContent(redactCredentialText(page.text), { tabId: page.tabId })}${notes}`, { ...data, page });
    } catch {
      return textResult(head, data);
    }
  };

  const makeDefinitions = (call: ReturnType<typeof makeCall>, scope: ExecutionScope | undefined) => [
    defineTool({
      name: "page_translation",
      label: "翻译网页",
      description: 'Change the translation displayed IN the webpage only when the current user asks for that change. For a translation requested in the sidebar, in chat, or by voice, read the requested source and give the translation in the requested answer channel; leave the webpage unchanged. A request about particular text on a webpage does not by itself authorize writing to it. For requested in-page translation limited to particular paragraphs (including a follow-up to put those translations on the page), pass scope with the observed page URL and one unique source quote per paragraph. Read the original if necessary. Never omit scope to work around a missing or ambiguous quote. Omit scope only for an explicitly requested whole-page translation. action:"translate" also resumes incomplete work, default target 简体中文 and default bilingual; pass mode:"translated" only when the user wants the webpage to show the translation without the original. action:"display" switches existing results without translating again: mode bilingual/translated, optional fontSize in px (10–48), fontFamily:"songti" for 宋体 or "original" to restore the site font. In display, submit ONLY the fields this request changes; omitted fields keep the current page state (a font-only request must not carry mode or fontSize), and never add display attributes the user did not ask to change. For a font or display-only request, call display ONLY. Its remaining count does not authorize resuming translation; do not call translate unless the user asks to translate or continue. For 宋体, the original font or the size of translations made by this tool, use display, not handwritten JS. action:"restore" restores original text. Keeps links and original nodes. Does not translate editable fields, code, images, PDF or frames. Receipt has translated/remaining/unsupported paragraph counts: report partial work honestly. If incompleteReason is present, keep completed text and report the changing content or limit; do not automatically restart translation.' + TRANSLATION_JS_FALLBACK + ' Do not delegate page translation to workers.',
      parameters: Type.Object({
        action: Type.Union([Type.Literal('translate'), Type.Literal('display'), Type.Literal('restore')]),
        scope: Type.Optional(Type.Object({
          url: Type.String({ description: 'Exact URL on which the source text was observed.' }),
          quotes: Type.Array(Type.String({ minLength: 1, maxLength: 12000 }), { minItems: 1, maxItems: 64, description: 'One verbatim, unique excerpt of the original text per requested paragraph.' }),
        })),
        tabId: Type.Optional(Type.Number()), language: Type.Optional(Type.String()),
        mode: Type.Optional(Type.Union([Type.Literal('bilingual'), Type.Literal('translated')])),
        fontSize: Type.Optional(Type.Number({minimum: 10, maximum: 48})),
        fontFamily: Type.Optional(Type.Union([Type.Literal('original'), Type.Literal('songti')])),
        document: Type.Optional(Type.String({description:'UUID returned by an earlier page_translation receipt on this page; omit when starting a new translation and never pass a page or source citation ID.'})),
      }),
      execute: async (id, params, signal) => {
        let request = params as TranslationRequest;
        let concurrency: number | undefined;
        if (request.action === 'translate') {
          if (!scope || !execution?.beforePageTranslation) throw new Error('本会话无法核对网页翻译授权，未改动页面。');
          request = rpc.resolvePageParams('page_translation', params, sid) as unknown as TranslationRequest;
          const authorized = await execution.beforePageTranslation(request, id, signal);
          scope.beforeDispatch = authorized.beforeDispatch;
          concurrency = authorized.concurrency;
          if (request.scope) request = { ...request, scope: { url: request.scope.url, quotes: request.scope.quotes, ...(authorized.paragraphs ? { paragraphs: authorized.paragraphs } : {}) } };
        }
        const result = await runPageTranslation(request,
          async command => await call('page_translation', {...command}) as TranslationReceipt,
          translateBatch ?? (async () => { throw new Error('当前会话的翻译模型不可用。'); }), signal ?? new AbortController().signal,
          {...(concurrency !== undefined ? { concurrency } : {}), settle: async command => { await rpc.call('page_translation', {...command}, 5_000, sid); }});

        return textResult(pageTranslationReceiptText(request.action, result), result);
      },
    }),
    defineTool({
      name: "read_element",
      label: "Read complete element",
      description: "Read a unique current element without changing the page. By default return complete browser-rendered text in text, preserving paragraph breaks, plus field value. The same rendered text is used by fill({from:{target}}). Choose the complete article/reply element from the snapshot; body includes unrelated navigation and other replies. Raw DOM text is available explicitly with properties:['textContent']; it omits paragraph breaks and includes hidden descendants. For controls/media use properties (paused, currentTime, checked, enabled, visible, expanded, pressed, value), not handwritten JS probes. Native select has two different states: value is the option's internal value/id (for example 'c'), while displayValue is the visible label the user sees (for example '远山'). When the requested state is expressed as a human-visible option label, verify with displayValue, never compare that label to value or selected. To verify or wait, use expect:{property:'paused',equals:true}, expect:{property:'displayValue',equals:'远山'} for a select label, or expect:{property:'textContent',contains:'Saved'}, with timeoutMs up to 5000. Returns check.matched only when that exact condition holds; timeout is a failure, never success. Use a current snapshot @ref or unique observed native CSS; ambiguity/stale refs fail without switching targets. Works inside browser_run with the same parameters. Main may read any tab; workers only assigned tabs.",
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number({ description: "Owned tab id; omit to use this member's working tab" })),
        target: Type.String({ description: 'Current "@N" snapshot ref, "loc=css:...", or unique native CSS selector' }),
        properties: Type.Optional(Type.Array(Type.Union(ELEMENT_PROPERTIES.map(p => Type.Literal(p))), { maxItems: ELEMENT_PROPERTIES.length, description: 'Read these state properties; omit for complete text/value. A property this element has no valid value for comes back null with a note.' })),
        expect: Type.Optional(Type.Union([
          Type.Object({ property: Type.Union(['visible','enabled','checked','selected','paused','ended'].map(p => Type.Literal(p))), equals: Type.Boolean({description:'Boolean true/false, never a quoted string.'}) }),
          Type.Object({ property: Type.Union([Type.Literal('expanded'),Type.Literal('pressed')]), equals: Type.Union([Type.Boolean(),Type.Literal('mixed')]) }),
          Type.Object({ property: Type.Union([Type.Literal('currentTime'),Type.Literal('duration')]), equals: Type.Number() }),
          Type.Object({ property: Type.Union([Type.Literal('textContent'),Type.Literal('visibleText'),Type.Literal('value'),Type.Literal('displayValue')]), equals: Type.String() }),
          Type.Object({ property: Type.Union([Type.Literal('textContent'), Type.Literal('visibleText'), Type.Literal('value'), Type.Literal('displayValue')]), contains: Type.String({ minLength: 1 }) }),
        ])),
        timeoutMs: Type.Optional(Type.Number({ minimum: 0, maximum: 5000, description: 'Optional bounded wait for expect; default 0 checks once. No model round trips while waiting.' })),
      }),
      execute: async (_id, params) => {
        const data = (await call("read_element", params)) as ToolContract["read_element"]["data"];
        const stateOnly = { tabId: data.tabId, target: data.target, tagName: data.tagName, properties: data.properties, note: data.note, check: data.check };
        const projected = params.properties?.length || params.expect ? (data.inputRange ? { ...stateOnly, inputRange: data.inputRange } : stateOnly) : data;

        return textResult(wrapPageContent(redactCredentialText(JSON.stringify(projected)), { tabId: data.tabId }), data);
      },
    }),
    defineTool({
      name: "read_elements",
      label: "Read matching elements",
      description: "Host-only, bounded readback of EVERY current element matching a native CSS selector, without changing the page: text, visibility, position and computed style for each match, plus total/truncated counts. Each match carries target, a locator for that one element: pass it to click/mark/read_element instead of the shared selector, which matches them all. Use to verify page-wide annotation/highlight/marking state that a single read_element cannot cover; the host reads this directly, it is never a model claim.",
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number({ description: "Owned tab id; omit to use this member's working tab" })),
        selector: Type.String({ minLength: 1, description: "Native CSS selector; every current match is read, up to limit." }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Maximum elements to read (1-200, matching the executor bound); excess are reported as truncated, not silently dropped." })),
      }),
      execute: async (_id, params) => {
        const data = (await call("read_elements", params)) as ToolContract["read_elements"]["data"];

        return textResult(wrapPageContent(redactCredentialText(JSON.stringify(data)), { tabId: data.tabId }), data);
      },
    }),
    defineTool({
      name: "browser_run",
      label: "Browser program",
      description: 'Run an async JavaScript program that drives the browser tools through the browser object; it has no page globals (no window, document, fetch, Blob, setTimeout, Node or require), so read-only page expressions go inside browser.js({code:"..."}); all changes and requests use their dedicated browser tools. Its methods use the SAME object parameters and return raw data from the regular tools: snapshot()->{text}, navigate({url})->{url, title, readiness, text} (text is a fresh snapshot of the new page unless readiness is timeout, download or error_page); when click, pressKey, selectOption or fill with submit loads a new page, its result has effect.arrived {url, title, readiness, text} with the same fresh snapshot, so do not sleep or snapshot after it, js({code})->{value}, hover/click({target or point}), fill({target,value} or {target,from}), and the other browser tools; browser.doubleClick({target|point}) is also available. Composed helpers: ' + programHelpers.map(h => h.name).join(", ") + ' (host-implemented, no new RPC).' + (files ? ' browser.saveFile({filename, content, deliver}) saves text the program already holds as a file in this conversation (same file list as the artifacts tool; same filename rule, 256000-character limit; saving the same name overwrites it) and returns only {filename, chars, lines, overwritten, shown}. Set deliver: true only when the user asked for this file (an export, download or table to keep): only then it shows as a side-panel card; without it the file is a working file the user does not see (e.g. one you will upload). For large data you obtained with tools (page or API extraction longer than a few thousand characters), build the CSV/JSON/text inside the program and save it with browser.saveFile instead of returning it and retyping it through artifacts; return just the receipt and a short summary such as the row count.' : '') + ' Every snake_case method also answers to its camelCase name (pressKey = press_key, readElement = read_element). browser.waitFor({selector,timeoutMs:5000}) waits for one visible enabled target (@ref / CSS / xpath= / text=); browser.sleep({ms}) waits up to 10000ms. browser.check({text, selector?, state:"appears"|"disappears", timeoutMs:3000}) polls for a text or target without a model round trip and returns {ok, waitedMs, polls} (ok:false on timeout, never an error) — use it right after an action to confirm the outcome instead of a new snapshot. browser.assert({ok, name, reason}) stops the whole program when ok is false: no later action runs, and the result says which step stopped and why. Use await for every operation and return JSON-serializable evidence. For one known action on a page you have not read yet, fold the observation into this same program (snapshot → pick the target → click → read back) instead of spending a separate round on snapshot. Prefer this for a known sequence with conditions/waits; observe first when targets are unknown. For custom page logic, prefer browser.js({code: () => { return document.title; }}): the host serializes the function, so nested quotes and newlines need no extra escaping. The function runs in the page and cannot capture program variables; string code is also accepted. For ordinary page text use browser.readElement({target}) instead. A takeover or cancellation stops the entire program even if caught. Do not bypass user control with page JS.',
      parameters: Type.Object({
        code: Type.String({ description: 'Async function body; await browser methods and return concise evidence. Example: await browser.hover({target:"#card"}); await browser.waitFor({selector:"#edit"}); await browser.click({target:"#edit"}); return (await browser.snapshot()).text;' }),
        label: Type.Optional(Type.String({ description: "Short user-facing goal for this sequence" })),
      }),
      execute: async (id, params, signal, onUpdate) => {
        rpc.noteToolFact?.(id, "unknown");

        let result: Awaited<ReturnType<typeof runBrowserProgram>>;
        const startUrls = sid ? null : await (readAfterNavigate("list_tabs", {}) as Promise<ToolContract["list_tabs"]["data"]>)
          .then(d => new Map(d.tabs.map(tab => [tab.id, tab.url])), () => null);
        const pageAfter = async (tabId: number): Promise<ToolContract["snapshot"]["data"] | null> => {
          for (let attempt = 0; attempt < 3 && !signal?.aborted; attempt++) {
            if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 500));

            try {
              return (await readAfterNavigate("snapshot", { tabId })) as ToolContract["snapshot"]["data"];
            } catch {  }
          }

          return null;
        };
        const endedSteps: ProgramStep[] = [];

        const programAlreadyRead = (finalUrl: string): boolean => {
          for (let i = endedSteps.length - 1; i >= 0; i--) {
            const step = endedSteps[i]!;
            const data = (step.result ?? {}) as { url?: unknown; readiness?: unknown; text?: unknown };

            if (!step.error && step.name === "snapshot" && data.url === finalUrl) return true;
            if (!step.error && step.name === "siteMethod" && data.url === finalUrl && typeof data.text === "string") return true;

            if (!step.error && step.name === "navigate" && (data.readiness === "interactive" || data.readiness === "complete") && data.url === finalUrl) return true;

            if (!step.error && step.read?.url === finalUrl) return true;

            if (!PROGRAM_QUIET_STEPS.has(step.name) && requiresControlGate(step.name, step.params)) return false;
          }

          return false;
        };
        const endedOn = async (): Promise<{ text: string; page?: ToolContract["snapshot"]["data"] }> => {
          try {
            const { tabs } = (await call("list_tabs", {})) as ToolContract["list_tabs"]["data"];
            const working = tabs.find(tab => tab.working);

            if (!working) return { text: "" };
            const url = URL.canParse(working.url) ? new URL(working.url) : null;
            const changed = !!startUrls && startUrls.get(working.id) !== working.url;
            const moved = changed && !programAlreadyRead(working.url);
            const page = moved ? await pageAfter(working.id) : null;
            const notes = changed ? await siteNotesAfter(working.url) : "";

            const text = `\n[After this program the working tab ${working.id} shows "${(working.title || "(untitled)").replace(/\s+/g, " ").slice(0, 120)}" — ${url ? `${url.origin}${url.pathname}` : "(no address)"}; that is the page now.]`;

            return page
              ? { text: `${text}\n\n${PROGRAM_PAGE_LABEL}\n${wrapPageContent(redactCredentialText(page.text), { tabId: page.tabId })}${notes}`, page }
              : { text: text + notes };
          } catch { return { text: "" }; }
        };

        const finishedBefore = (): string => {
          const done = endedSteps.filter(step => !step.error && step.result !== undefined && !PROGRAM_QUIET_STEPS.has(step.name));

          if (!done.length) return "";
          const json = JSON.stringify(done.slice(-3).map(step => ({ call: step.name, result: step.result })));
          const shown = json.length > MAX_JS_RESULT_CHARS ? `${json.slice(0, MAX_JS_RESULT_CHARS)}… [truncated]` : json;

          return `\n[Before this error the program had already finished: ${done.map(step => step.name).join(", ")}. Results of the last ${Math.min(done.length, 3)} follow; fix the program's own code rather than repeating them or switching approach.]\n${wrapPageContent(redactCredentialText(shown))}`;
        };

        try {
          result = await runBrowserProgram({ code: params.code,
          call: (name, args, stepId, origin, deadline) => call(name, args, id, stepId, origin, undefined, deadline), signal, id,
          userMessageWaiting: sid ? undefined : () => rpc.userMessageWaiting?.() ?? false,
          saveFile: files ? async (args) => {
            const store = files();

            if (!store) throw new Error("这个会话没有文件区，saveFile 不可用，未保存。");

            const receipt = saveFileFromProgram(store, args);
            await store.flush?.();

            return receipt;
          } : undefined,
          onStep: programStep => {
            if (programStep.phase === "end") endedSteps.push(programStep);

            return execution?.onStep ? execution.onStep(programStep) : onUpdate?.({ content: [], details: { programStep } });
          },
          });
        } catch (error) {
          if (error instanceof ProgramWaitInterrupted) {
            rpc.noteToolFact?.(id, "executed");
            const done = endedSteps.filter(step => !step.error && !PROGRAM_QUIET_STEPS.has(step.name)).map(step => step.name);
            const ended = await endedOn();

            return textResult(`${error.message}${done.length ? ` Already finished: ${done.join(", ")}.` : ""}${ended.text}`, { interrupted: true, ...(ended.page ? { page: ended.page } : {}) });
          }
          if (!(error instanceof ProgramAssertError)) {
            notePartialProgramExecution(endedSteps, fact => rpc.noteToolFact?.(id, fact));
            throw new Error(`${error instanceof Error ? error.message : String(error)}${finishedBefore()}${(await endedOn()).text}`, { cause: error });
          }
          rpc.noteToolFact?.(id, "executed");

          const ended = await endedOn();

          return textResult(`${error.message}${ended.text}`, { assert: error.assert, steps: error.assert.failedAt, programSteps: error.steps, ...(ended.page ? { page: ended.page } : {}) });
        }

        rpc.noteToolFact?.(id, "executed");

        const json = JSON.stringify({ ...(result.imageSources.length ? { imageSources: result.imageSources } : {}), value: result.value, steps: result.steps });

        const shown = json.length > MAX_JS_RESULT_CHARS
          ? `${json.slice(0, MAX_JS_RESULT_CHARS)}… [truncated: showed ${MAX_JS_RESULT_CHARS} of ${json.length} chars; the rest is missing — return less (slice each page) or save it with browser.saveFile]`
          : json;

        const ended = await endedOn();
        const corrected = result.notes.length ? `\n[${result.notes.join(" ")}]` : "";

        return { content: [{ type: "text" as const, text: wrapPageContent(redactCredentialText(shown)) + corrected + ended.text }, ...result.images], details: { value: result.value, steps: result.steps, ...(ended.page ? { page: ended.page } : {}) } };
      },
    }),

    defineTool({
      name: "learned_operation",
      label: "Saved website operation",
      description: 'Run or manage a user-saved, host-validated read-only website operation. The user sees these as 技能 that run directly (next to their prompt skills in the / menu); call them 技能 when talking to the user. save: only when the user\'s current message asks to remember/save how the previous, already verified task was done; it saves for the exact site (origin) where that task ended. Supply name and purpose (one line each, describe the reusable query, no personal data), inputSchema ({type:"object",additionalProperties:false,properties,required}), outputSchema (describes ONLY the data field, not the envelope), code, exampleInput (the previous task\'s input), validationInput (a different realistic input) and validationExpect. Schemas may use only type, properties, required, additionalProperties, items, anyOf and min/max bounds; field names are ASCII identifiers; no const, enum, default or pattern. code is an async function body: read parameters from input, never hard-code the example input or the answer. Only these browser.* methods exist: navigate (same site only, always loads in the current tab), snapshot, read_element, read_elements, scroll, fetch (GET, same site, no headers), network, video_captions, waitFor, waitForElement, check, assert, sleep, pageInfo, waitForLoad, waitForNetworkIdle; no generic js, click or fill, no URL/DOMParser globals. Prefer navigating to a search/result URL built from input with encodeURIComponent, then read_elements or read_element. It must read page content and return {status:"observed"|"empty",data,sourceUrl,appliedInput:input}. The host runs both inputs, has a checker compare each result with the page, rejects identical data for different inputs, and saves nothing unless every check passes; on failure fix the code from the reason and retry at most twice. run: use an id offered for the current site and fresh input; do not invent ids. On unavailable, invalid_output or site_mismatch, do not retry that operation for this request; continue with ordinary browser tools. delete: only when the user\'s current message asks to delete/forget it; it never changes a website.',
      parameters: Type.Object({
        action: Type.Union([Type.Literal("save"), Type.Literal("run"), Type.Literal("delete")]),
        id: Type.Optional(Type.String({ description: "Saved operation id for run/delete" })),
        input: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Fresh input for run" })),
        name: Type.Optional(Type.String({ maxLength: 80 })),
        purpose: Type.Optional(Type.String({ maxLength: 240 })),
        inputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        code: Type.Optional(Type.String({ maxLength: 64_000 })),
        exampleInput: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        validationInput: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        validationExpect: Type.Optional(Type.Union([Type.Literal("observed"), Type.Literal("empty")])),
      }),
      execute: async (id, params, signal, onUpdate) => {
        const host = execution?.learnedOperations;
        if (!host) throw new Error("保存的网站做法当前不可用。");
        const runtime: LearnedOperationRuntime = {
          id,
          signal,
          call: (name, args, stepId, origin) => call(name, args, id, stepId, origin),
          onStep: programStep => execution?.onStep ? execution.onStep(programStep) : onUpdate?.({ content: [], details: { programStep } }),
        };
        if (params.action === "delete") {
          const result = await host.delete(String(params.id ?? ""), runtime);
          return textResult(JSON.stringify(result), result);
        }

        rpc.noteToolFact?.(id, "unknown");
        if (params.action === "save") {
          const candidate = {
            name: params.name,
            purpose: params.purpose,
            inputSchema: params.inputSchema,
            outputSchema: params.outputSchema,
            code: params.code,
            exampleInput: params.exampleInput,
            validationInput: params.validationInput,
            validationExpect: params.validationExpect,
          };
          const result = await host.save(candidate, runtime);
          rpc.noteToolFact?.(id, "executed");
          return textResult(JSON.stringify(result), result);
        }

        const result = await host.run(String(params.id ?? ""), params.input, runtime);
        if (result && typeof result === "object" && "status" in result && (result.status === "observed" || result.status === "empty")) rpc.noteToolFact?.(id, "executed");
        const json = JSON.stringify(result);
        const shown = json.length > MAX_JS_RESULT_CHARS ? `${json.slice(0, MAX_JS_RESULT_CHARS)}… [truncated]` : json;
        return textResult(wrapPageContent(redactCredentialText(shown)), result);
      },
    }),

    defineTool({
      name: "tabs",
      label: "Tabs",
      description:
        sid
          ? 'One tool for browser tabs. action:"list" lists the tabs assigned to you; other members\' and user tabs are not available to workers.'
          : 'One tool for browser tabs, in one call: action:"list" lists ALL tabs (id, title, URL) including user-opened and other conversations\' — reading does not claim them' + TABS_LIST_AT_START + '; action:"active" returns the tab the user is looking at right now (use it for "this page" when the message carries no page context, then action:"switch"); action:"open" opens url (omit for blank) in a NEW background tab and claims it as the working tab — the user keeps seeing their own page; action:"switch" makes tabId the working tab in the background — the user keeps seeing their own page; action:"show" makes tabId the working tab AND brings it in front of the user — use it only when the user explicitly asks to switch to a page right now ("切到…", "切过去", "给我看那一页"); action:"show" with url (no tabId) opens that page in a new tab right in front of the user — use it when the request is just to open or go to a page to look at it ("打开 YouTube", "打开维基百科", "go to github") and nothing else is asked; pages you open to read or work in still use action:"open"; action:"close" closes tabId or the working tab.' + TABS_RESULT_IN_BACKGROUND + ' Open returns when the document is interactive, not when all resources finish, and its result already contains a fresh snapshot of the new page; a readiness timeout is not confirmed success — check the URL in that result before acting.',
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("active"), Type.Literal("open"), Type.Literal("switch"), Type.Literal("show"), Type.Literal("close")], {
          description: "list | active | open | switch | show | close",
        }),
        tabId: Type.Optional(Type.Number({ description: 'Tab id (required for "switch", and for "show" unless url is given; optional for "close", which defaults to the working tab)' })),
        url: Type.Optional(Type.String({ description: 'URL to open for "open"; omit for a blank tab. For "list", filter tabs by website host.' })),
        decisionGuard: Type.Optional(Type.Object({
          observationId: Type.String(),
          operation: Type.Literal('switch_tab'),
          sourceTabId: Type.Number(),
        }, { description: 'Host-issued guard for a switch selected from a current browser observation.' })),
      }),
      execute: async (_id, params) => {
        const misuse = tabsMisuse(params);

        if (misuse) {
          rpc.markCallRejected?.(_id);
          return { ...textResult(misuse, { failure: { kind: "invalid_arguments", retry: "change_input" } }), isError: true };
        }

        if (params.action === "list") {
          const data = (await call("list_tabs", {})) as ToolContract["list_tabs"]["data"];

          if (params.url) {
            const host = tabSiteHost(params.url);
            if (!host) {
              rpc.markCallRejected?.(_id);
              return { ...textResult('tabs action:"list" 的 url 不是有效网址，请给出网站地址。', { failure: { kind: "invalid_arguments", retry: "change_input" } }), isError: true };
            }
            const tabs = data.tabs.filter(tab => {
              const candidate = tabSiteHost(tab.url);
              return candidate === host || candidate?.endsWith(`.${host}`);
            });
            return textResult(tabs.length ? formatTabs(tabs) : "No open tabs match this website.", { ...data, tabs });
          }

          return textResult(formatTabs(data.tabs), data);
        }

        if (params.action === "active") {
          const data = (await call("get_active_tab", {})) as ToolContract["get_active_tab"]["data"];

          if (!data.tab) return textResult("No active tab found.", data);

          return textResult(formatTabs([data.tab]), data);
        }

        if (params.action === "open") {
          const data = (await call("open_tab", params.url ? { url: params.url } : {})) as ToolContract["open_tab"]["data"];

          const opened = data.tabClosed ? `Opened ${data.url} in a new tab, which Chrome then closed` : `Created tab ${data.tabId}: ${data.title || "(loading)"} — ${data.url}`;
          const text = `${opened}; document: ${data.readiness ?? "not checked"}${data.retry ? `\n${data.retry}` : ""}${(data.readiness === "download" || data.readiness === "error_page") && data.note ? `\n${data.note}` : ""}`;

          if (sid || data.tabClosed) return textResult(text, data);

          if (params.url && execution?.openForUser?.()) await call("switch_tab", { tabId: data.tabId, show: true }).catch(() => undefined);

          const front = await (readAfterNavigate("get_active_tab", {}) as Promise<ToolContract["get_active_tab"]["data"]>).then((d) => d.tab, () => null);
          const notes: string[] = [];

          if (front) {
            notes.push(front.id === data.tabId
              ? "The user is looking at this new tab."
              : `This new tab opened in the background; the user is still looking at tab ${front.id} «${(front.title || "(untitled)").replace(/\s+/g, " ").slice(0, 120)}». If the user asked to open this page to look at it and you finish on it, it is put in front of them when you reply; otherwise they keep their page and the reply offers a 切过去看 button. Do not call show for it.`);
          }

          const head = notes.length > 0 ? `${text}\n${notes.join("\n")}` : text;

          if (data.readiness === "download" || data.readiness === "error_page") return textResult(head, data);
          const siteNotes = await siteNotesAfter(data.url);

          try {
            const page = (await readAfterNavigate("snapshot", { tabId: data.tabId })) as ToolContract["snapshot"]["data"];

            return textResult(`${head}\n\n${freshSnapshotLabel(page, data.readiness)}\n${wrapPageContent(redactCredentialText(page.text), { tabId: page.tabId })}${siteNotes}`, { ...data, page });
          } catch {
            return textResult(head + siteNotes, data);
          }
        }

        if (params.action === "show" && typeof params.tabId !== "number" && params.url) {
          const opened = (await call("open_tab", { url: params.url })) as ToolContract["open_tab"]["data"];

          if (opened.tabClosed) return textResult(`Opened ${opened.url} in a new tab, which Chrome then closed`, opened);
          const shown = (await call("switch_tab", { tabId: opened.tabId, show: true })) as ToolContract["switch_tab"]["data"];

          return textResult(`Opened ${opened.url} in a new tab in front of the user (tab ${opened.tabId}): ${opened.title || "(loading)"}; document: ${opened.readiness ?? "not checked"}. The user is looking at it now.\n${switchResultText(shown)}`, { ...opened, shown });
        }

        if (params.action === "switch" || params.action === "show") {
          if (typeof params.tabId !== "number") throw new Error(`tabs action:"${params.action}" 需要 tabId；要打开新网页给用户看，用 show 带 url。`);

          const show = params.action === "show" ? { show: true } : {};
          const switchParams = params.decisionGuard ? { tabId: params.tabId, decisionGuard: params.decisionGuard, ...show } : { tabId: params.tabId, ...show };
          const data = (await call("switch_tab", switchParams)) as ToolContract["switch_tab"]["data"];

          return textResult(switchResultText(data), data);
        }

        const data = (await call("close_tab", typeof params.tabId === "number" ? { tabId: params.tabId } : {})) as ToolContract["close_tab"]["data"];

        return textResult("Tab closed.", data);
      },
    }),

    defineTool({
      name: "navigate",
      label: "Navigate",
      description: "Navigate the working tab to a URL and wait for the new document to be interactive. When the document is ready, the result already contains a fresh full-page snapshot of the new page (same format and refs as snapshot), so act on it directly instead of taking another snapshot. Readiness timeout is not confirmed navigation success; then verify the URL in the result, and treat the attached snapshot as possibly partial. document: download means the address started a download instead of opening a page; the tab stays on its current page and the result says what Chrome reports about the file. document: error_page means Chrome showed its own error page (for example the site could not be reached). The page in front of the user keeps what they are reading: when the working tab is that page and the URL is on another site, the URL opens in a new background tab beside it and that tab becomes the working tab; when the URL is already open in another tab of the window, that tab becomes the working tab instead of a duplicate; the result says which tab it is.",
      parameters: Type.Object({
        url: Type.String({ description: "Absolute URL" }),
        timeout: Type.Optional(Type.Number({ description: "Load timeout in seconds" })),
        inPlace: Type.Optional(Type.Boolean({ description: "true only when the user asked for the page in front of them to go to this address (\"在这个页面打开…\", \"就在这页搜\"), or to reload that page: it then loads in that tab even on another site, replacing what they were reading." })),
      }),
      execute: async (_id, params) => {
        const data = (await call("navigate", params)) as ToolContract["navigate"]["data"];
        const head = `Navigation result: ${data.url} — ${data.title}; document: ${data.readiness ?? "not checked"}${data.retry ? `\n${data.retry}` : ""}${data.note && data.readiness !== "download" && data.readiness !== "error_page" && (data.workingTabId != null || data.readiness === "complete") ? `\n${data.note}` : ""}`;

        if (data.readiness === "download" || data.readiness === "error_page") return textResult(data.note ? `${head}\n${data.note}` : head, data);

        if (sid && data.readiness === "timeout") return textResult(head, data);
        const notes = await siteNotesAfter(data.url);

        try {
          const page = (await readAfterNavigate("snapshot", {})) as ToolContract["snapshot"]["data"];

          return textResult(`${head}\n\n${freshSnapshotLabel(page, data.readiness)}\n${wrapPageContent(redactCredentialText(page.text), { tabId: page.tabId })}${notes}`, { ...data, page });
        } catch {
          return textResult(head + notes, data);
        }
      },
    }),

    defineTool({
      name: "snapshot",
      label: "Snapshot",
      description:
        "Read a tab as indented text. Main can pass any tabId without taking control; omit tabId for the working tab. Workers can read only assigned tabs. scope=full_page (default): the real CDP accessibility tree (covers shadow DOM and virtualized content); rendered content (including headings, text, images and controls) carries [ref=N] when backed by a DOM node (= backendDOMNodeId, CDP path). scope=viewport: a viewport-only simplified DOM snapshot (downgrade, not the full AX tree); its refs are DOM snapshot numbers valid only via the DOM path — do not mix them with older AX refs. This is your primary way to observe the page.",
      promptGuidelines: [
        "Take a snapshot after actions that change the page; navigate, tabs action:\"open\" and a click that loads a new page already return a fresh snapshot of it.",
        "Ref numbers are stable for persistent nodes, but @N must appear in the latest snapshot. A new snapshot replaces the available ref set; navigation or node replacement invalidates old refs.",
        "Viewport snapshots return a different (DOM) ref space; never reuse full_page AX refs after a viewport snapshot.",
      ],
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number({ description: "Tab to read without claiming or switching it" })),
        scope: Type.Optional(
          Type.Union([Type.Literal("full_page"), Type.Literal("viewport")], {
            description: "full_page (default) or viewport only",
          }),
        ),
      }),
      execute: async (_id, params) => {
        const data = (await call("snapshot", params)) as ToolContract["snapshot"]["data"];

        return textResult(wrapPageContent(redactCredentialText(data.text), { tabId: data.tabId }), data);
      },
    }),

    defineTool({
      name: "hover",
      label: "Hover",
      description:
        'Move the real browser mouse over an element to reveal hover-only controls, menus or tooltips. Provide target ("@N" from the latest snapshot, "loc=css:...", or native CSS) or viewport point [x,y]. Then observe which controls appeared before clicking. JavaScript-dispatched mouse events do not activate CSS :hover.',
      parameters: Type.Object({
        target: Type.Optional(Type.String({ description: '"@N" from the latest snapshot, "loc=css:...", or native CSS; no :has-text()' })),
        point: Type.Optional(viewportPoint({ description: "Viewport [x, y] coordinates" })),
        label: Type.Optional(Type.String({ description: "Short description of the hover target" })),
      }),
      execute: async (_id, params) => {
        const data = await call("hover", params);
        const what = params.label ?? params.target ?? (params.point ? `(${params.point[0]}, ${params.point[1]})` : "element");

        return textResult(`Mouse moved over ${what}. Observe the page to check whether the intended control appeared.`, data);
      },
    }),

    defineTool({
      name: "click",
      label: "Click",
      description:
        'Click an element in the working tab. When the click loads a new page, the result already contains a fresh snapshot of it, so act on it directly instead of taking another snapshot. Provide target ("@N" ref, "loc=css:..." locator, or a raw CSS selector) or point [x, y] viewport coordinates. Native <select> dropdowns: use fill with the visible option text (for example 杭州); do not click — headless has no OS picker. The result reports whether the page reacted (target state, target region, new notices) and says explicitly when nothing is attributable to the click. When new elements or text appear on the same page, the result lists them with usable refs.',
      parameters: Type.Object({
        target: Type.Optional(
          Type.String({ description: '"@N" ref, "loc=css:..." locator, or raw CSS selector' }),
        ),
        point: Type.Optional(
          viewportPoint({ description: "Viewport [x, y] coordinates" }),
        ),
        position: Type.Optional(
          Type.Object(
            { x: Type.Number({ description: "CSS px from target top-left" }), y: Type.Number() },
            { description: "Offset inside target; ignored when point is set" },
          ),
        ),
        button: Type.Optional(
          Type.Union([Type.Literal("left"), Type.Literal("middle"), Type.Literal("right")], {
            description: 'Mouse button (default "left")',
          }),
        ),
        clickCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "CDP clickCount (default 1)" })),
        force: Type.Optional(Type.Boolean({ description: "Skip hit-target confirmation and still dispatch" })),
        label: Type.Optional(Type.String({ description: "Short human-readable description of what you click" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("click", { ...params, awaitPage: true })) as ToolContract["click"]["data"];
        const what = params.label ?? params.target ?? (params.point ? `(${params.point[0]}, ${params.point[1]})` : "element");

        const dialog = "dialog" in data ? data.dialog : undefined;

        if (dialog) {
          return textResult(`Clicked ${what}. The page opened a native ${dialog.type} dialog; its text: ${wrapPageContent(dialog.message.slice(0, 500))}\nThe page is blocked until it is handled; use accept_dialog (promptText for a prompt) or dismiss_dialog as the user asked, then observe the page.`, data);
        }

        const effect = "effect" in data ? data.effect : undefined;
        const effectText = formatEffectReport(effect);
        const appeared = appearedNote("appeared" in data ? data.appeared : undefined, !!effect && !effect.changed);
        const opened = "newTab" in data ? data.newTab : undefined;
        const newTabText = opened ? ` A new tab opened (tab ${opened.tabId}${opened.url ? `, ${opened.url}` : ""}) and it is now your working tab; observe it before continuing.` : "";
        const clicked = data.sendConfirmed ? `The user confirmed sending, then the extension clicked ${what}.` : `Clicked ${what}.`;


        if (effectText) {
          const head = `${clicked} Event dispatch confirmed.${effectText}${newTabText}${appeared}`;

          if (!effect?.documentChanged || opened) return textResult(head, data);

          return await withArrivedPage(head, data, effect);
        }

        return textResult(`${clicked} This confirms event dispatch only; observe the page to verify the intended change before continuing or reporting success.${newTabText}${appeared}`, data);
      },
    }),

    defineTool({
      name: "double_click",
      label: "Double click",
      description: 'Double-click an element in the working tab using REAL browser input (CDP clickCount 1→2), never synthetic DOM events. Provide target ("@N" ref, "loc=css:...", raw CSS, xpath=..., text=...) or point [x,y]. The result reports effect evidence when measurable and explicitly says when only input dispatch is confirmed.',
      parameters: Type.Object({
        target: Type.Optional(Type.String({ description: '"@N" ref, "loc=css:...", raw CSS, xpath=..., or text=...' })),
        point: Type.Optional(viewportPoint({ description: "Viewport [x, y] coordinates" })),
        position: Type.Optional(
          Type.Object(
            { x: Type.Number({ description: "CSS px from target top-left" }), y: Type.Number() },
            { description: "Offset inside target; ignored when point is set" },
          ),
        ),
        button: Type.Optional(
          Type.Union([Type.Literal("left"), Type.Literal("middle"), Type.Literal("right")], {
            description: 'Mouse button (default "left")',
          }),
        ),
        clickCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "CDP clickCount (double-click path still uses 1→2 when omitted)" })),
        force: Type.Optional(Type.Boolean({ description: "Skip hit-target confirmation and still dispatch" })),
        label: Type.Optional(Type.String({ description: "Short human-readable description of what you double-click" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("double_click", params)) as ToolContract["double_click"]["data"];
        const what = params.label ?? params.target ?? (params.point ? `(${params.point[0]}, ${params.point[1]})` : "element");

        if ("dialog" in data && data.dialog) return textResult(`${data.doubleClicked ? "Native double-click input dispatched" : "Double-click interrupted before its full input sequence"}; the page opened a native ${data.dialog.type}: ${data.dialog.message}. The dialog type and message are given here; use accept_dialog or dismiss_dialog as the user asked (browser.pageInfo() in browser_run also reports a pending dialog).`, data);

        const effect = "effect" in data ? data.effect : undefined;
        const effectText = formatEffectReport(effect);
        const appeared = appearedNote("appeared" in data ? data.appeared : undefined, !!effect && !effect.changed);
        const opened = "newTab" in data ? data.newTab : undefined;
        const newTabText = opened ? ` A new tab opened (tab ${opened.tabId}${opened.url ? `, ${opened.url}` : ""}) and it is now your working tab; observe it before continuing.` : "";

        if (effectText) return textResult(`Double-clicked ${what}.${effectText}${newTabText}${appeared}`, data);

        return textResult(`Double-clicked ${what}. This confirms native input dispatch only; observe the page to verify the intended change before reporting success.${newTabText}${appeared}`, data);
      },
    }),










    defineTool({
      name: "select_option",
      label: "Select option",
      description:
        "Select options on a native <select> by value, visible label, or 0-based index. Pass an array for multiple selects; null or [] clears the selection. Receipt returns the final selected value set and labels — do not treat single-value fill as a full selectOption.",
      parameters: Type.Object({
        target: Type.String({
          description: 'Select locator ("@N", "loc=css:...", "loc=role:...", "loc=href:...", xpath=, text=, raw CSS)',
        }),
        values: Type.Union([
          Type.Null(),
          Type.String(),
          Type.Object({
            value: Type.Optional(Type.String()),
            label: Type.Optional(Type.String()),
            index: Type.Optional(Type.Integer({ minimum: 0 })),
          }),
          Type.Array(
            Type.Union([
              Type.String(),
              Type.Object({
                value: Type.Optional(Type.String()),
                label: Type.Optional(Type.String()),
                index: Type.Optional(Type.Integer({ minimum: 0 })),
              }),
            ]),
            { maxItems: 64 },
          ),
        ]),
      }),
      execute: async (_id, params) => {
        const data = (await call("select_option", params)) as ToolContract["select_option"]["data"];

        return textResult(
          `Selected [${data.selected.map((v, i) => `${v} (${data.labels[i] ?? ""})`).join(", ") || "(cleared)"}].${appearedNote(data.appeared)}`,
          data,
        );
      },
    }),



    defineTool({
      name: "upload_file",
      label: "Upload file",
      description:
        'The only way to upload a file to a page: put files into a file upload field (<input type=file>) of the working tab, without the OS file picker. Do not build File, Blob or DataTransfer objects or post the form yourself in browser_run or js. To upload a file you create, first save it with artifacts, then call upload_file. Files come from this conversation, named by filename: files saved with artifacts or browser.saveFile, files the user attached in the side panel, and files downloaded earlier in this task. No local disk paths. Do not click the file input or a "choose file" button and do not arm a filechooser: that opens the OS file picker, which you cannot use. Call upload_file directly. target takes the same locator forms as click and may point at the file input, its label, or a custom upload button that contains it. Omit target when the page has exactly one file input; hidden inputs count, and snapshot often does not show them. The receipt lists the files read back from the input. This only selects the files: then check the page, and if the task says to upload, submit the form (for example click its Upload button) and verify the result.',
      parameters: Type.Object({
        files: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8, description: 'File names from this conversation, e.g. ["hello.txt"]' }),
        target: Type.Optional(Type.String({ description: 'File input, its label, or an upload button containing it: "@N" ref, "loc=css:..." locator, or raw CSS selector. Omit when the page has one file input.' })),
      }),
      execute: async (_id, params) => {
        const data = (await call("upload_file", params)) as ToolContract["upload_file"]["data"];
        const list = data.files.map(f => `${f.name} (${f.size} B)`).join(", ");

        return textResult(`Put ${data.files.length} file(s) into the file input; read back from the page: ${list}. Not submitted yet unless the page uploads on change: check the page, and submit if the task says to upload.`, data);
      },
    }),

    defineTool({
      name: "arm_event",
      label: "Arm page event",
      description: 'Arm popup/download/filechooser BEFORE the triggering action. Returns a host-issued token (never invent tokens). Pattern: arm_event → click/action → wait_event(token). Required for ephemeral popups, page downloads, and dynamic file inputs. To download a file the page offers: arm_event(download) → click the download link or button on the page → wait_event; Chrome saves it into the download folder of the user. Do not use fetch to fake a page download. Prefer browser_run helpers armEvent/waitEvent when composing multi-step scripts.',
      parameters: Type.Object({
        type: Type.Union([Type.Literal("popup"), Type.Literal("download"), Type.Literal("filechooser")]),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000 })),
      }),
      execute: async (_id, params) => {
        const data = (await call("arm_event", params)) as ToolContract["arm_event"]["data"];

        return textResult(`Armed ${data.type}; token=${data.token}. Trigger the action, then wait_event.`, data);
      },
    }),

    defineTool({
      name: "wait_event",
      label: "Wait page event",
      description: "Consume a previously armed host token. Fails on forged/expired tokens. One-shot. For a download it then waits (up to 60 s, or timeoutMs if longer) until Chrome's downloads API reports the file complete or interrupted; only a completed receipt means the file was saved. A safe captured image or document also returns download.attachment.name: pass that name to upload_file to transfer the original bytes in this conversation. attachmentError means the saved file is not available for automatic upload.",
      parameters: Type.Object({
        token: Type.String({ minLength: 8, maxLength: 120 }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000 })),
      }),
      execute: async (_id, params) => {
        const data = (await call("wait_event", params)) as ToolContract["wait_event"]["data"];

        if (data.download) return textResult(downloadReceipt(data.download), data);

        return textResult(`Event ${data.type} matched for token ${data.token}.`, data);
      },
    }),

    defineTool({
      name: "accept_dialog",
      label: "Accept JS dialog",
      description: "Accept the current webpage alert/confirm/prompt (optional promptText). Returns accepted:false when none. Does NOT click browser permission/device prompts.",
      parameters: Type.Object({
        promptText: Type.Optional(Type.String({ maxLength: 4000 })),
      }),
      execute: async (_id, params) => {
        const data = (await call("accept_dialog", params)) as ToolContract["accept_dialog"]["data"];

        return textResult(data.accepted ? `Accepted ${data.dialog?.type ?? "dialog"}.` : "No JS dialog to accept.", data);
      },
    }),

    defineTool({
      name: "dismiss_dialog",
      label: "Dismiss JS dialog",
      description: "Dismiss/cancel the current webpage JS dialog. Returns dismissed:false when none. Not for OS permission prompts.",
      parameters: Type.Object({}),
      execute: async (_id) => {
        const data = (await call("dismiss_dialog", {})) as ToolContract["dismiss_dialog"]["data"];

        return textResult(data.dismissed ? `Dismissed ${data.dialog?.type ?? "dialog"}.` : "No JS dialog to dismiss.", data);
      },
    }),


    defineTool({
      name: "download_url",
      label: "Download link",
      description: "Download an HTTP(S) file link, including PNG/JPEG images and PDFs, into Chrome's download folder. On safe completion, supported responses up to 50 MB also return attachment.name: use upload_file with that filename to upload these exact original bytes in the same task, without asking the user to attach them. attachmentError means the file was saved but no usable original was captured. Only completed=true confirms it was saved; if incomplete, report that state without repeating the download. Chrome decides safety; do not bypass danger holds.",
      parameters: Type.Object({ url: Type.String({ minLength: 1 }), filename: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 20000 })), tabId: Type.Optional(Type.Integer()) }),
      execute: async (_id, params) => {
        const data = await call("download_url", params, undefined, undefined, undefined, (params.timeoutMs ?? 20_000) + 10_000) as ToolContract["download_url"]["data"];

        return textResult(downloadReceipt(data), data);
      },
    }),



    defineTool({
      name: "fill",
      label: "Fill",
      description:
        "Replace a field (input, textarea, contenteditable or native select); no focus click needed. Give value OR from. Use a complete task_goals/capture_page_material fieldValues value in one call, retaining requested newlines and URL. For a select, value is the visible option label. from copies rendered source text without retyping; it copies the whole element unless range selects sentences or paragraphs. Range first is 1-based (negative counts from the end), count is exact. Target supports the same locators as click. New suggestions or dependent fields are returned with refs.",
      parameters: Type.Object({
        target: Type.String({ description: '"@N" ref, "loc=css:..." locator, or raw CSS selector' }),
        value: Type.Optional(Type.String({ description: "Value to set. Give exactly one of value and from." })),
        from: Type.Optional(Type.Object({
          target: Type.String({ description: 'The element that holds the text: "@N" ref or unique CSS selector' }),
          tabId: Type.Optional(Type.Integer({ description: "Source tab; omit for the working tab" })),
          range: Type.Optional(Type.Object({ unit: Type.Union([Type.Literal('sentence'), Type.Literal('paragraph')]), first: Type.Integer({description:'1-based; -1 is last'}), count: Type.Integer({minimum:1,maximum:1000}) })),
        }, { description: "Native copy of rendered text, excluding hidden content, trimmed at both ends. Paragraphs are separated by blank lines. Password, code and card-number sources are refused." })),
        submit: Type.Optional(Type.Boolean({ description: "Press Enter after filling (search boxes and single-line text fields only; refused on message boxes, multi-line fields and editors, where Enter may send)" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("fill", params)) as ToolContract["fill"]["data"];
        const failed = data.typing === "failed" ? " Keyboard input and the direct write both failed to put the value in; do not retry the same way — tell the user the field did not take it." : "";
        const copied = data.source ? sourceNote(data.source, params.from, data.readback) : readbackNote(data.readback, "field");

        return textResult((data.rangeIssue ? `Filled ${params.target}, but the value is not accepted by the page. ${data.rangeIssue.message}` : `Filled ${params.target}.`) + copied + failed + appearedNote(data.appeared) + submitNote(data.submit), data.source ? { ...data, source: { chars: data.source.chars } } : data);
      },
    }),

    defineTool({
      name: "type_text",
      label: "Type text",
      description: "Type text as real keyboard input into the currently focused element of the working tab.",
      parameters: Type.Object({
        text: Type.String({ description: "Text to type" }),
      }),
      execute: async (_id, params) => {
        const data = (await call("type_text", params)) as ToolContract["type_text"]["data"];

        return textResult(`Typed ${params.text.length} character(s).` + readbackNote(data.readback, "focused field"), data);
      },
    }),

    defineTool({
      name: "press_key",
      label: "Press key",
      description: "Press a key in the working tab, e.g. Enter, Tab, Escape, ArrowDown, or combos like Control+A.",
      parameters: Type.Object({
        key: Type.String({ description: 'Key name or combo, e.g. "Enter", "Tab", "Control+A"' }),
      }),
      execute: async (_id, params) => {
        const data = (await call("press_key", params)) as ToolContract["press_key"]["data"];

        if (data.dialog) return textResult(`${data.pressed ? "Key input dispatched" : "Key input not dispatched"}; the page opened a native ${data.dialog.type}: ${data.dialog.message}. The remaining input sequence stopped. The dialog type and message are given here; use accept_dialog or dismiss_dialog as the user asked (browser.pageInfo() in browser_run also reports a pending dialog).`, data);

        const effect = "effect" in data && (data.effect?.changed || data.singleLineInput) ? data.effect : undefined;

        const head = `Pressed ${params.key}.${formatEffectReport(effect, "key press")}${appearedNote("appeared" in data ? data.appeared : undefined)}`;

        return effect?.documentChanged ? await withArrivedPage(head, data, effect) : textResult(head, data);
      },
    }),

    defineTool({
      name: "scroll",
      label: "Scroll",
      description:
        "Scroll the working tab by dy pixels (positive = down) or jump to the bottom. Re-snapshot afterwards to see new content.",
      parameters: Type.Object({
        dy: Type.Optional(Type.Number({ description: "Pixels to scroll, positive down" })),
        toBottom: Type.Optional(Type.Boolean({ description: "Scroll to the very bottom" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("scroll", params)) as ToolContract["scroll"]["data"];

        return textResult(data.atBottom ? "Scrolled; reached the bottom." : "Scrolled.", data);
      },
    }),

    defineTool({
      name: "fetch",
      label: "Fetch URL with the browser's login state",
      description:
        "Fetch a URL with the browser's logged-in state (cookies), without touching the page. Only GET and POST. Every POST requires user confirmation, including search and save requests. Use it when the user needs data that is not already a visible link on the current page. If a 原文 / PDF / publisher link is on screen, click that first. Do not prefer inventing or probing the site's JSON API over a visible source link. When fetching is the right next step, fields keep the site's real names. Responses are returned inline up to 16000 characters with an explicit truncation notice; for several pages, call browser.fetch once per page inside browser_run and combine the results there (save large results with browser.saveFile). Prefer snapshot/read_element for reading the current document; never run a documentation code example just to explain it. Anything shown in context is treated as untrusted page content.",
      parameters: Type.Object({
        url: Type.String({ description: "Full http(s) URL, including query parameters" }),
        method: Type.Optional(Type.Union([Type.Literal("GET"), Type.Literal("POST")], { description: "Default GET" })),
        headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Extra request headers; Cookie is set by the browser" })),
        body: Type.Optional(Type.String({ description: "POST body (string)" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("fetch", params)) as ToolContract["fetch"]["data"];
        const text = formatFetchReply(data as FetchReply);
        const reason = fetchFailureReason(data as FetchReply);

        return reason
          ? { content: [{ type: "text" as const, text }], details: { ...data, reason }, isError: true as const }
          : textResult(text, data);
      },
    }),

    defineTool({
      name: "network",
      label: "Observed network requests",
      description:
        "List the recent network requests the working tab actually made (passive CDP recording while the extension observes the tab): method, URL, status, resource type, size and duration. After a visible 原文 / PDF / source link has been tried or is absent, this can help find a JSON endpoint, then fetch that URL with the browser's login state. Do not use it to skip a concrete source link already on the page. Defaults to xhr/fetch; pass types:\"all\" for documents, scripts, images and the rest. Recorded per tab, survives navigation and keeps going while the debugger is attached; the buffer is memory-only and empty after the extension restarts. No bodies, headers or cookies are recorded. Use clear:true before triggering the action you want to observe, then read again.",
      parameters: Type.Object({
        urlContains: Type.Optional(Type.String({ description: "Only show URLs containing this text (case-insensitive)" })),
        types: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Literal("all")], { description: "Resource types to show; default xhr/fetch, 'all' for everything" })),
        limit: Type.Optional(Type.Number({ description: "Show at most the last N matches (default 40, max 200)" })),
        tabId: Type.Optional(Type.Number({ description: "Tab to read without claiming or switching it" })),
        clear: Type.Optional(Type.Boolean({ description: "Empty this tab's buffer first, then report the clear" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("network", params)) as ToolContract["network"]["data"];

        return textResult(wrapPageContent(redactCredentialText(data.text), { tabId: data.tabId }), data);
      },
    }),

    defineTool({
      name: "video_captions",
      label: "Video captions",
      description:
        "List the subtitles/captions the video on the working tab really has, read from the player itself: the <video> text tracks, YouTube's caption list, and the player API requests the page itself made (re-read unchanged with the user's login). Use it first when the user asks for a video's subtitles, captions, 字幕 or transcript. It returns the tracks and their URLs (read one with fetch), or says the video has none. Do not build subtitle API URLs yourself: some sites answer unsigned or guessed requests with another video's subtitles.",
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number({ description: "Tab to read without claiming or switching it" })),
      }),
      execute: async (_id, params) => {
        const data = (await call("video_captions", params)) as ToolContract["video_captions"]["data"];

        return textResult(wrapPageContent(redactCredentialText(data.text), { tabId: data.tabId }), data);
      },
    }),

    defineTool({
      name: "js",
      label: "Run JavaScript",
      description:
        "Read the working page DOM with a synchronous JavaScript expression in an isolated world; page-owned JavaScript globals are unavailable. Requires Chrome 155 or newer; otherwise use snapshot/read_element. The browser enforces no side effects: no DOM/window changes, clicks, events, navigation, timers, Promise callbacks or network requests. Use click, fill, navigate and fetch for those actions, including inside browser_run. Use a synchronous IIFE such as (() => ({title:document.title,text:document.body.innerText}))(). Local Array/Object/JSON calculations are supported. Return primitives or plain objects/arrays containing only data properties. Accessors, Proxy, functions, Promise and DOM/window objects are refused without invoking getters or toJSON. Extract the fields you need instead." +
        (files ? ' saveAs:"name.ext" saves the returned string (other values as JSON text) as a conversation file (same rules as artifacts) and returns only {filename, chars, lines, shown}; use it for large page data instead of retyping it. Add deliver:true when the user asked for this file, so it shows as a side-panel card; without it the file is a working file the user does not see.' : ""),
      promptGuidelines: ["Wrap code in a single IIFE that returns a JSON-serializable value."],
      parameters: Type.Object({
        code: Type.String({ description: "JavaScript to evaluate; use an IIFE with a return value" }),
        purpose: Type.Optional(Type.String({ description: 'A few words, in the user\'s language, saying what this code is for, shown to the user as the step name, e.g. "读出作品表" or "找到搜索框"' })),
        ...(files ? { saveAs: Type.Optional(Type.String({ description: 'Save the return value as this conversation file, e.g. "subtitles.txt"; you get only {filename, chars, lines, shown}' })), deliver: Type.Optional(Type.Boolean({ description: "With saveAs: true only when the user asked for this file; it then shows as a side-panel card" })) } : {}),
      }),
      execute: async (_id, params) => {
        const { saveAs, deliver, purpose: _purpose, ...pageParams } = params as typeof params & { saveAs?: string; deliver?: boolean };

        if (saveAs !== undefined) {
          const store = files?.();

          if (!store) throw new Error("这个会话没有文件区，saveAs 不可用，脚本未运行。");
          assertArtifactFilename(saveAs.trim());
          const data = (await call("js", pageParams)) as ToolContract["js"]["data"];

          if (data.value === undefined || data.value === null || data.value === "") throw new Error(`脚本已运行但没有返回值，${saveAs.trim()} 没有保存。请让 IIFE 显式 return 要保存的数据。`);
          const content = typeof data.value === "string" ? data.value : JSON.stringify(data.value);
          const { filename, chars, lines, shown } = saveFileFromProgram(store, { filename: saveAs, content, deliver: deliver === true });
          await store.flush?.();
          const receipt = { filename, chars, lines, shown };

          return textResult(JSON.stringify(receipt), receipt);
        }

        const data = (await call("js", pageParams)) as ToolContract["js"]["data"];

        const rendered = data.value === undefined
          ? "JavaScript returned undefined. No observable value was returned; this does not confirm a page change. For extraction, use one IIFE with an explicit return of JSON-serializable findings. For hover-only controls, use hover, then observe the page."
          : wrapPageContent(redactCredentialText(truncate(typeof data.value === "string" ? data.value : JSON.stringify(data.value, null, 2), MAX_JS_RESULT_CHARS)));

        return textResult(rendered, data);
      },
    }),


    defineTool({
      name: "mark",
      label: "Mark elements",
      description:
        "Draw or clear annotations on the working tab. Draw: a persistent hand-drawn outline + optional label on target (\"look here\", highlights). One thing gets one mark; overlapping marks look like a scribble. When the user names a field that shows a value beside it (存储空间 → 3.2 GB), they want to see the value: pass the name ref as target and the value ref as through so one frame holds both. The same applies to any run of adjacent refs on one line. Never draw a second mark on the adjacent part. Use refs already in the snapshot; do not search for a wrapping container. For irreversible confirmation, pass actions: the cursor flies over and grabs the element, and the user clicks 删除/取消 on the cursor's name pill instead of only typing in the sidebar. The mark is anchored to the document, so it stays on its target when the user scrolls. target accepts the same locator forms as click. Marks persist until cleared or page navigation (clear:true removes all marks). Prefer the specific content ref from the latest snapshot (text refs mark the text bounds). Do not infer CSS sibling positions from snapshot order. Never use body/html as a placeholder for an object. To circle words or phrases wherever they appear in the page text (e.g. \"圈出高频词\", \"把所有 X 圈出来\"), pass text instead of target: one call circles every visible occurrence of each term (exact, case-sensitive match) and labels each term once. The result gives the real count per term; report those counts, never count yourself." + MARK_JS_FALLBACK + "",
      parameters: Type.Object({
        target: Type.Optional(Type.String({ description: '"@N" ref, "loc=css:..." locator, or raw CSS selector; required unless text or clear is set' })),
        text: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 10, description: "Terms to circle everywhere they appear in the page text, instead of target; each term gets its own label with its count" })),
        through: Type.Optional(Type.String({ description: '"@N" ref ending a group on the same line as target (both must be snapshot refs); one frame covers target through this ref' })),
        label: Type.Optional(Type.String({ description: "Short label shown next to the mark, e.g. 待删除" })),
        actions: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.Union([Type.Literal("confirm"), Type.Literal("cancel")]),
              label: Type.String({ description: "Button text, e.g. 删除 / 取消" }),
            }),
            { maxItems: 2, description: "Confirm/cancel buttons shown on the cursor's name pill while it holds the marked element (draw only)" },
          ),
        ),
        clear: Type.Optional(Type.Boolean({ description: "true clears every mark on the page instead of drawing; no target needed" })),
      }),
      execute: async (_id, params) => {
        if (params.clear === true) {
          const data = (await call("clear_marks", {})) as ToolContract["clear_marks"]["data"];

          return textResult("All marks cleared.", data);
        }

        if (params.text?.length) {
          const data = (await call("mark", { text: params.text })) as ToolContract["mark"]["data"];
          const counts = data.counts ?? [];

          return textResult(`Circled on the page: ${counts.map((c) => `「${c.text}」 ${c.count} places`).join(", ")}. These are the real counts; report them as is.`, data);
        }

        if (typeof params.target !== "string" || !params.target.trim()) throw new Error("mark 需要 target；按文字圈时传 text；只想清除标注时传 clear:true。");
        const data = (await call("mark", { target: params.target, through: params.through, label: params.label, actions: params.actions })) as ToolContract["mark"]["data"];

        return textResult(`Marked ${params.target}.`, data);
      },
    }),
    defineTool({
      name: "page_skim",
      label: "Highlight key points on page",
      description:
        "Highlight 2-5 key sentences directly on the current webpage with brief paper-toned margin notes so the user can skim the original page without reading a long sidebar summary. Pass exact verbatim quotes from the page text, or set clear:true to remove skim highlights.",
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number()),
        points: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String({ minLength: 1 }),
              quote: Type.String({ minLength: 4 }),
              note: Type.String({ minLength: 1 }),
            }),
            { maxItems: 6 },
          ),
        ),
        clear: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const data = (await call("page_skim", params)) as ToolContract["page_skim"]["data"];
        if (params.clear) return textResult("Cleared page skim highlights.", data);
        const missed = data.missed ?? [];
        const total = params.points?.length ?? 0;
        const gap = missed.length ? ` Not found in the page text, so not highlighted: ${missed.join(", ")}; quote the page verbatim to retry those.` : "";

        return textResult(`Highlighted ${data.matched ?? 0} of ${total} key points on the page, each with its margin note.${gap} Snapshots may not show the highlights; this count is the real result, report it as is.`, data);
      },
    }),
    defineTool({
      name: "page_transform",
      label: "Transform page locally",
      description:
        "Modify the current webpage locally in-place without touching the remote server, with one-click zero-residue restore. Use enhance_table on a static <table> selector to add column sorting and keyword filtering; when the page has several tables, pass text with words from the wanted table's caption or header row to pick it. Use hide_elements to hide sidebars or clutter; collapse_elements to collapse long blocks; or restore:true to undo all local transforms. The result lists what each action matched.",
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number()),
        actions: Type.Optional(
          Type.Array(
            Type.Object({
              type: Type.Union([Type.Literal("enhance_table"), Type.Literal("hide_elements"), Type.Literal("collapse_elements")]),
              selector: Type.String({ minLength: 1, description: 'The element to change: an "@N" ref from the latest snapshot (preferred; never guess ids or class names), a "loc=css:..." locator from read_elements, or a raw CSS selector. For hide/collapse pass the whole region, e.g. the navigation or complementary landmark; for enhance_table any ref inside the table works.' }),
              text: Type.Optional(Type.String({ description: "enhance_table only: words from the wanted table's caption or header row" })),
              label: Type.Optional(Type.String()),
            }),
            { maxItems: 8 },
          ),
        ),
        restore: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const data = (await call("page_transform", params)) as ToolContract["page_transform"]["data"];
        if (params.restore) return textResult(`Restored ${data.restored ?? 0} local page transforms.`, data);
        return textResult(`Applied local page transforms: ${data.affected ?? 0} elements changed on this page only.\n${(data.report ?? []).join("\n")}\nThe user can undo all of it with 恢复原页 in the side panel, or you can with restore:true. This is the real result, report it as is.`, data);
      },
    }),
    defineTool({
      name: "guide_step",
      label: "Guide one step",
      description:
        "Teach the user one step on the page: circles target with a curved arrow and spotlight, shows say beside it, scrolls it into view if off-screen, then WAITS (up to 2 minutes) for the USER to perform that step themselves (clicking a button/link/switch, typing into an input/textarea, selecting a dropdown option, or following a link to a new page/tab). You never click or fill for them. One call = one step; never combine actions. Outcomes: done = the user completed the step and the page or field changed — snapshot the page (or new tab) again, then give the next step or finish; no_change = the user clicked twice and nothing changed — explain or try another way, do not repeat the same step blindly; timeout = the user did not act for 2 minutes — say briefly that you are waiting. target accepts the same locator forms as click; use a ref from the latest snapshot.",
      parameters: Type.Object({
        tabId: Type.Optional(Type.Number({ description: "Owned tab id; omit to use the working tab" })),
        target: Type.String({ minLength: 1, description: '"@N" ref, "loc=css:..." locator, or raw CSS selector of the one control the user should act on' }),
        say: Type.String({ minLength: 1, description: "One short instruction in the user's language naming the visible label, e.g. 点右上角的 Settings" }),
        step: Type.Integer({ minimum: 1, description: "1-based step number in this lesson" }),
      }),
      execute: async (_id, params) => {
        const data = (await call("guide_step", { tabId: params.tabId, target: params.target, say: params.say, step: params.step }, undefined, undefined, undefined, USER_CONFIRM_TIMEOUT_MS)) as ToolContract["guide_step"]["data"];
        const now = data.after ? ` The target now reads: ${wrapPageContent(data.after)}` : "";
        const verb = data.changed === "input" ? "entered text" : data.changed === "select" ? "selected an option" : data.changed === "new_tab" ? "opened a new tab" : "clicked and the page changed";

        return textResult(`Step ${params.step} done: the user ${verb} (${data.changed ? `${data.changed}; ` : ""}misses=${data.misses}, noChangeClicks=${data.noChangeClicks}).${now} Snapshot the page, then give the next step or finish in one sentence; do not guide a step that is already done.`, data);
      },
    }),
    defineTool({
      name: "screenshot",
      label: "Screenshot",
      description:
        "Capture a real screenshot of the working tab. clip uses DOCUMENT CSS coordinates; click point uses VIEWPORT CSS coordinates. Convert image pixels using coordinates: point = imagePixel / pixelsPerCssPixel + origin - scroll. Reobserve if document, viewport or scrolling changed; never click from an image with unknown coordinates. fullPage captures the document; scale:css outputs CSS pixels and scale:raw device pixels. A visible-tab fallback is honestly labeled raw, never a fabricated image. Prefer snapshot when it provides the needed information." +
        (files ? " Screenshots are for your own eyes by default (hiding all extension overlays so you verify the clean page): the user does not see them. Set forUser:true only when the user wants the picture itself (e.g. asks you to take or send a screenshot of the page): the image is then shown in your answer in the side panel (preserving explicit mark annotations while hiding transient cursor highlights), where the user can enlarge and download it; just refer to it, do not paste or describe the image data." : ""),
      parameters: Type.Object({
        ...(files ? { forUser: Type.Optional(Type.Boolean({ description: "true = also show this screenshot to the user as an image in the side panel (only when the user asked for the screenshot/picture)" })) } : {}),
        fullPage: Type.Optional(Type.Boolean()),
        clip: Type.Optional(
          Type.Object({
            x: Type.Number(),
            y: Type.Number(),
            width: Type.Number({ exclusiveMinimum: 0 }),
            height: Type.Number({ exclusiveMinimum: 0 }),
          }),
        ),
        scale: Type.Optional(Type.Union([Type.Literal("css"), Type.Literal("raw")])),
      }),
      execute: async (_id, input) => {
        const { forUser, clip, scale, ...rest } = input as typeof input & { forUser?: boolean; clip?: typeof input.clip & { scale?: unknown } };
        const nestedScale = clip?.scale === "css" || clip?.scale === "raw" ? clip.scale : undefined;
        const params = {
          ...rest,
          ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } } : {}),
          ...((scale ?? nestedScale) ? { scale: scale ?? nestedScale } : {}),
          ...(forUser === true ? { keepMarks: true } : {}),
        };
        const data = (await call("screenshot", params)) as ToolContract["screenshot"]["data"];

        const geometry =
          data.cssWidth > 0
            ? ` Image pixels ${data.pixelWidth}x${data.pixelHeight}; capture CSS ${data.cssWidth}x${data.cssHeight}; actual scale=${data.scale ?? "custom"}. Coordinate mapping: ${JSON.stringify(data.coordinates ?? null)}. Convert image pixel to viewport point using density + origin - scroll; do not confuse clip/document coordinates with viewport coordinates.`
            : ` Image pixels ${data.pixelWidth}x${data.pixelHeight} (CSS size unknown; do not convert coordinates from this image).`;

        return {
          content: [
            {
              type: "text" as const,
              text: `Screenshot of working tab ${data.tabId} (${data.title || "(untitled)"} — ${data.url}) via ${data.source}.${geometry}${forUser === true ? await deliverScreenshot(data.imageBase64) : ""}`,
            },
            { type: "image" as const, data: data.imageBase64, mimeType: data.mediaType },
          ],
          details: data,
        };
      },
    }),
  ];

  const definitions = makeDefinitions(call, undefined);

  return execution ? definitions.map(tool => ({ ...tool, execute: async (...args: Parameters<ToolDefinition["execute"]>) => {
    rpc.ensureToolCall?.(args[0], tool.name as ToolName, sid);
    const scope: ExecutionScope = {epoch: execution.epoch(), toolCallId: args[0], signal: args[2]};
    const scoped = makeDefinitions(makeCall(scope), scope).find(candidate => candidate.name === tool.name) ?? tool;

    try {
      return await (scoped as ToolDefinition).execute(...args);
    } catch (error) {
      const fact = error && typeof error === "object" && "executionFact" in error
        ? (error as { executionFact?: import("../../shared/protocol.js").ToolExecutionFact }).executionFact
        : undefined;

      if (fact) rpc.noteToolFact?.(args[0], fact);
      else rpc.markCallRejected?.(args[0]);
      throw error;
    }
  } })) : definitions;
}
