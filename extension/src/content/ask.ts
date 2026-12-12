import { autoUpdate, computePosition, flip, inline, offset, shift, size } from "@floating-ui/dom";
import { plainError } from "../../../shared/user-facing.js";
import { installDragFeed } from "./drag-feed.js";
import { installGhostHud } from "./ghost-hud.js";
import { installMarginaliaTracker } from "./marginalia-tracker.js";
import { installNudge } from "./nudge.js";
import { installDemonstrationCapture } from "./demonstration.js";
import { installBrowseLog } from "./browse-log.js";
import { installFloatCard } from "./float-card.js";
import { installSonarPinpoint } from "./sonar-pinpoint.js";
import { installMemoryMark } from "./memory-mark.js";
import { installPhase2Bridge } from "./phase2-bridge.js";
import { installPushToTalkKeys } from "./ptt.js";
import { PTT_CAPSULE, PTT_LEVEL, PTT_WARM, READING_VOICE, type PttCapsuleAction, type ReadingVoiceMessage } from "../shared/ptt.js";
import { extensionAlive } from "./alive.js";
import { createElement as icon, ArrowUp, Square, X, PanelRight, Volume2, Ellipsis, Mic, Copy, Check, Sparkles, Languages, SpellCheck, CircleHelp, BookOpenText, MousePointerClick } from 'lucide';
import { sanitizeAnswerHtml } from '../shared/answer-html.js';
import { clipSelection, isDirectAskTypingKey, isEditableTarget, isSelectionArrowOrShiftKey, EXPLAIN_PROMPT, TEACH_SELECTION_DRAFT, SELECTION_BAR_KEY, READING_ALOUD_KEY, isSelectionBarOff, isReadingAloudOn, READING_CARD_SIZE_KEY, readReadingCardSize, type ReadingCardSize } from '../shared/ask-selection.js';
import { isReadingTranslation, READING_TRANSLATE_QUESTION, READING_CONTEXT_LIMIT, READING_SELECTION_LIMIT, READING_KINDS, READING_KIND_SELECTION_LIMIT, type ReadingKind, type ReadingSource } from '../../../shared/reading.js';
import { judgeReadingKindFast } from '../../../shared/reading-fast-kind.js';
import { DEFAULT_SEND_SHORTCUT, parseSendShortcut, SEND_SHORTCUT_KEY, shouldSendOnKeydown, type SendShortcut } from '../../../shared/send-shortcut.js';
import { readingBusy, type ReadingRecord } from '../shared/reading-state.js';
import { renderMarkdownHtml } from '../shared/markdown.js';
import { ASK_STYLES } from './ask-styles.js';
import { selectionSurrounding } from './selection-context.js';
import { createReadAloud } from './read-aloud.js';
import { CHART_QUESTION, parseSelectionTable, renderSelectionChartWidget, type ChartViewMode, type SelectionChartMenu } from '../shared/table-chart.js';
import { EVENT_QUESTION, parseSelectionEvent, renderSelectionEvent } from './selection-event.js';
import { syncColorTone } from '../shared/color-tone.js';
import { inPageNote, installPageNotes, NOTE_HIGHLIGHT } from './page-notes.js';

const HOST = 'data-sideagent-ask';

const RETIRED = 'data-sideagent-ask-retired';

interface SelectionSnapshot {
  source: ReadingSource;
  range: Range | null;
  rect: DOMRect;
}

function selectionLocation(range: Range): string {
  const path = (node: Node): number[] => {
    const result: number[] = [];
    while (node.parentNode) {
      result.push(Array.prototype.indexOf.call(node.parentNode.childNodes, node));
      node = node.parentNode;
    }
    return result.reverse();
  };
  const location = JSON.stringify([path(range.startContainer), range.startOffset, path(range.endContainer), range.endOffset]);
  return location.length <= 2000 ? location : '';
}

function sameSelection(a: SelectionSnapshot | null, b: SelectionSnapshot | null): boolean {
  if (!a || !b) return false;
  if (a.range && b.range) return a.range.startContainer === b.range.startContainer && a.range.startOffset === b.range.startOffset && a.range.endContainer === b.range.endContainer && a.range.endOffset === b.range.endOffset;
  return !!a.source.location && a.source.location === b.source.location;
}

export function selectionSnapshot(): SelectionSnapshot | null {
  const selection = getSelection();

  if (!selection || selection.isCollapsed || !selection.rangeCount) {
    return null;
  }

  if (isEditableTarget(selection.anchorNode?.parentElement ?? null) || isEditableTarget(selection.focusNode?.parentElement ?? null)) {
    return null;
  }

  if (inPageNote(selection.anchorNode) || inPageNote(selection.focusNode)) {
    return null;
  }

  const raw = selection.toString().trim();
  const text = clipSelection(raw);

  if (!text) {
    return null;
  }

  const range = selection.getRangeAt(0).cloneRange();
  const rect = range.getBoundingClientRect();

  if (!rect.width && !rect.height) {
    return null;
  }

  const surrounding = selectionSurrounding(range, raw, READING_CONTEXT_LIMIT);

  return { source: { text, surrounding, location: selectionLocation(range), truncated: raw.length > READING_SELECTION_LIMIT, tabId: 0, title: document.title, url: location.href }, range, rect };
}

const CARD_WIDTH = 400;

const CARD_MIN_WIDTH = 320;
const CARD_MIN_HEIGHT = 240;

const PLACE_MARGIN = 12;

const BESIDE_GAP = 40;
const LINK_INSET = 10;

const LENS_GAP = 6;

const PROMPTS = [
  { id: 'translate', label: '翻译', question: READING_TRANSLATE_QUESTION },
  { id: 'define', label: '定义', question: '这段里的关键词是什么意思？' },
  { id: 'example', label: '举个例子', question: '举个例子' },
  { id: 'why', label: '为什么重要', question: '这段话为什么重要？' },
  { id: 'evidence', label: '证据是什么', question: '作者的证据是什么？' },
] as const;

const PROMPT_ICONS = {
  translate: Languages,
  define: SpellCheck,
  example: Sparkles,
  why: CircleHelp,
  evidence: BookOpenText,
};

const QUICK_QUESTIONS = PROMPTS.filter(prompt => ['example', 'why', 'evidence'].includes(prompt.id));

interface ContextAttachment {
  element: HTMLElement;
  replacesQuote?: boolean;
  chart?: SelectionChartMenu;
  settle?(answer: string | null): void;
}

const ROUTE_QUESTION = '查一下去这个地址怎么走：打开地图查路线，告诉我最方便的走法和大概要多久。';

const CHECK_QUESTION = '查证这句话：上网找原始出处和相反的说法，说清哪部分站得住、哪部分没有依据，并给出来源。';

const JUDGE_DELAY_MS = 250;

const JUDGED_LIMIT = 50;

const CONTEXT_ACTIONS: Array<{ label: string; question: string; fits(text: string, kind: ReadingKind): boolean; attach?(source: { text: string; title: string; url: string }): ContextAttachment | null }> = [
  {
    label: '生成图表', question: CHART_QUESTION,
    fits: text => parseSelectionTable(text) !== null,
    attach: source => {
      const table = parseSelectionTable(source.text);
      const chart = table ? renderSelectionChartWidget(table, { externalMenu: true }) : null;

      return chart ? { element: chart.element, chart: chart.menu, replacesQuote: true } : null;
    },
  },
  {
    label: '加日程', question: EVENT_QUESTION,
    fits: text => parseSelectionEvent(text) !== null,
    attach: source => {
      const event = parseSelectionEvent(source.text);

      return event ? { ...renderSelectionEvent(event, source), replacesQuote: true } : null;
    },
  },
  { label: '查路线', question: ROUTE_QUESTION, fits: (_text, kind) => kind === 'address' },
  { label: '查证', question: CHECK_QUESTION, fits: (_text, kind) => kind === 'claim' },
];

const MULTI_CLICK_MS = 420;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));

function contentBlockOf(range: Range | null): Element | null {
  if (!range?.startContainer.isConnected) return null;
  const node = range.commonAncestorContainer;
  const parent = node instanceof Element ? node : node.parentElement;

  return parent?.closest('p,li,pre,blockquote,h1,h2,h3,h4,h5,h6,dd,dt,figcaption,td') ?? null;
}

function paints(style: CSSStyleDeclaration): boolean {
  const bg = style.backgroundColor;

  if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') return true;

  if (style.backgroundImage && style.backgroundImage !== 'none') return true;

  return Boolean(style.boxShadow && style.boxShadow !== 'none');
}

function gutterOccupied(host: HTMLElement, block: Element, x: number, y: number): boolean {
  for (const el of document.elementsFromPoint(x, y)) {
    if (el === host || host.contains(el) || el === document.documentElement || el === document.body) continue;
    const style = getComputedStyle(el);

    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;

    if (el.contains(block)) continue;
    const tag = el.tagName;

    if (tag === 'IMG' || tag === 'PICTURE' || tag === 'VIDEO' || tag === 'CANVAS' || tag === 'IFRAME' || tag === 'SVG' || tag === 'OBJECT') return true;

    if (paints(style) || (el.textContent ?? '').trim()) return true;
  }

  return false;
}

function gutterBlank(host: HTMLElement, block: Element, region: { left: number; right: number; top: number; bottom: number }): boolean {
  const width = region.right - region.left;
  const height = region.bottom - region.top;

  if (width < 8 || height < 8) return false;
  const columns = [0.12, 0.5, 0.88].map(part => region.left + width * part);
  const rows = Math.min(6, Math.max(3, Math.round(height / 140)));

  for (let row = 0; row < rows; row++) {
    const y = region.top + height * ((row + 0.5) / rows);

    for (const x of columns) if (gutterOccupied(host, block, x, y)) return false;
  }

  return true;
}

const BOOTED = '__sideagentContentAlive';

const WORDS = new Intl.Segmenter('zh', { granularity: 'word' });

function markLead(block: Element, length: number): void {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const text = block.textContent ?? '';
  let left = length + text.length - text.trimStart().length;

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = node.textContent!.length;

    if (left <= size) {
      const range = document.createRange();
      range.setStart(block, 0);
      range.setEnd(node, left);
      const lead = document.createElement('span');
      lead.className = 'lead';
      lead.append(range.extractContents());
      range.insertNode(lead);

      return;
    }

    left -= size;
  }
}

function fadeNewWords(root: HTMLElement, shown: number): number {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: node => node.parentElement?.closest('pre, code') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
  let count = 0;

  for (const text of texts) {
    const parts = [...WORDS.segment(text.data)].map(part => part.segment);
    const start = count;
    count += parts.length;
    if (count <= shown) continue;
    const fragment = document.createDocumentFragment();

    for (const [index, part] of parts.entries()) {
      if (start + index < shown || !part.trim()) {
        fragment.append(part);
        continue;
      }
      const word = document.createElement('span');
      word.className = 'fresh';
      word.textContent = part;
      fragment.append(word);
    }

    text.replaceWith(fragment);
  }

  return count;
}

function installedAlready(): boolean {
  const slot = window as unknown as Record<string, (() => boolean) | undefined>;
  let alive = false;

  try {
    alive = !!slot[BOOTED]?.();
  } catch {
    alive = false;
  }

  if (!alive) slot[BOOTED] = extensionAlive;

  return alive;
}

function latestChartOf(answers: ReadonlyArray<{ extra?: ContextAttachment }>): SelectionChartMenu | undefined {
  for (let i = answers.length - 1; i >= 0; i--) {
    const chart = answers[i]!.extra?.chart;
    if (chart) return chart;
  }
  return undefined;
}

function syncChartMenu(answerMenu: Element, chart: SelectionChartMenu | undefined, hasOther: boolean): void {
  const section = answerMenu.querySelector<HTMLElement>('.answer-menu-chart');
  if (!section) return;
  section.hidden = !chart;
  if (!chart) return;
  const active = chart.viewMode();
  for (const btn of section.querySelectorAll<HTMLButtonElement>('[data-act="chart-mode"]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.mode === active));
  }
  const sort = section.querySelector<HTMLButtonElement>('[data-act="chart-sort"]');
  if (sort) {
    sort.hidden = !chart.canSort();
    sort.setAttribute('aria-checked', String(chart.isSorted()));
  }
  const rule = section.querySelector<HTMLElement>('.answer-menu-chart-rule');
  if (rule) rule.hidden = !hasOther;
}

function syncAnswerMenu(
  answerMenu: Element,
  answerMore: HTMLElement,
  chartMenu: SelectionChartMenu | undefined,
  state: { index: number; detailed: boolean; hasDetails: boolean; done: boolean; deep: boolean; sending: boolean },
): void {
  const detailButton = answerMenu.querySelector<HTMLButtonElement>('[data-act="details"]');
  if (detailButton) {
    detailButton.hidden = !state.hasDetails;
    detailButton.textContent = state.detailed ? '收起回答' : '展开全文';
    detailButton.dataset.turn = String(state.index);
  }
  const deepButton = answerMenu.querySelector<HTMLButtonElement>('[data-act="deep"]');
  if (deepButton) {
    deepButton.hidden = !state.done || state.deep;
    deepButton.disabled = state.sending;
  }
  syncChartMenu(answerMenu, chartMenu, state.hasDetails || (state.done && !state.deep));
  answerMore.hidden = !chartMenu && !state.hasDetails && (!state.done || state.deep);
}

async function handleChartMenuAction(
  action: string | undefined,
  target: HTMLElement,
  answerMenu: Element,
  answers: ReadonlyArray<{ extra?: ContextAttachment }>,
  closeMenu: () => void,
  notify: (message: string) => void,
): Promise<void> {
  if (!action?.startsWith('chart-')) return;
  closeMenu();
  const chart = latestChartOf(answers);
  if (!chart) return;
  if (action === 'chart-mode') {
    const mode = target.dataset.mode as ChartViewMode | undefined;
    if (mode === 'bar' || mode === 'hbar' || mode === 'line') chart.setViewMode(mode);
  } else if (action === 'chart-sort') {
    chart.toggleSort();
  } else if (action === 'chart-csv') {
    notify(chart.exportCsv());
  } else if (action === 'chart-copy') {
    const note = await chart.copyImage();
    if (note) notify(note);
  }
  const hasOther = !answerMenu.querySelector<HTMLElement>('[data-act="details"]')?.hidden
    || !answerMenu.querySelector<HTMLElement>('[data-act="deep"]')?.hidden;
  syncChartMenu(answerMenu, chart, hasOther);
}

function boot(): void {
  if (window !== window.top || document.contentType !== 'text/html' || installedAlready()) {
    return;
  }

  installSonarPinpoint();
  installMemoryMark();
installPhase2Bridge();
  installDragFeed();
  installMarginaliaTracker();
  installGhostHud();
  installNudge();
  installBrowseLog(installDemonstrationCapture());
  installFloatCard();
  const previous = document.querySelector(`[${HOST}]`);
  previous?.setAttribute(RETIRED, '1');
  previous?.remove();
  const host = document.createElement('div');
  host.setAttribute(HOST, '1');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483645';
  syncColorTone(host);
  const root = host.attachShadow({ mode: 'closed' });
  for (const type of ['keydown', 'keypress', 'keyup'] as const) host.addEventListener(type, event => event.stopPropagation());
  root.innerHTML = `<style>${ASK_STYLES}</style>
    <section class="surface" role="dialog" aria-label="划词阅读" hidden>
      <div class="bar" role="toolbar" aria-label="划词"><button class="ctx" hidden></button><button class="ask" data-act="ask">问这段</button><button data-act="explain">解释</button><button data-prompt="translate">翻译</button><span class="sep" aria-hidden="true"></span><button class="icon more" data-act="more" data-tip="更多问法" aria-label="更多问法" aria-haspopup="menu" aria-expanded="false"></button><button class="icon dismiss" data-act="dismiss" data-tip="关闭" aria-label="关闭"></button></div>
      <div class="bar-tip" id="toolbar-tip" role="tooltip" hidden></div>
      <div class="head" hidden><strong class="title"></strong><button class="icon small" data-act="close" aria-label="收起" title="收起"></button></div>
      <div class="messages" tabindex="0" aria-label="阅读问答" hidden></div>
      <div class="foot" hidden><span class="grow"></span><button type="button" class="icon" data-act="copy" aria-label="复制" title="复制"></button><button type="button" class="icon" data-act="speak" aria-label="朗读" title="朗读" hidden></button><button type="button" class="icon" data-act="answer-more" hidden aria-label="更多回答操作" title="更多回答操作" aria-haspopup="menu" aria-expanded="false"></button><button type="button" class="handoff" data-act="handoff" aria-label="继续聊天" title="继续聊天"></button></div>
      <div class="error" role="status" hidden></div>
      <form class="composer" hidden><textarea rows="1" maxlength="2000" aria-label="关于这段继续提问" placeholder="问这段…"></textarea><button type="button" class="depth" data-act="depth" aria-pressed="false" title="换成深度回答">快速回答</button><button class="send" type="submit" aria-label="发送问题" title="发送问题"></button></form>
      <div class="chips" role="group" aria-label="常用问题" hidden>${QUICK_QUESTIONS.map(prompt => `<button type="button" data-ask="${prompt.question}">${prompt.label}</button>`).join('')}</div>
      <div class="resize" title="拖动调整大小，双击恢复" aria-hidden="true"></div>
      <span class="tail" aria-hidden="true"></span>
    </section>
    <div class="menu" role="menu" aria-label="更多问法" hidden><button class="menu-action" role="menuitem" data-act="copy-selection"><span class="menu-action-icon menu-copy-icon" aria-hidden="true"></span>复制所选文字</button><button class="menu-action" role="menuitem" data-act="read-selection" hidden><span class="menu-action-icon menu-read-icon" aria-hidden="true"></span>朗读所选文字</button><div class="rule" role="separator"></div><div class="menu-label">更多问法</div>${PROMPTS.map(prompt => `<div class="menu-row"><span class="menu-glyph" aria-hidden="true"></span><button role="menuitem" data-prompt="${prompt.id}">${prompt.label}</button></div>`).join('')}<div class="rule" role="separator"></div><button class="menu-action" role="menuitem" data-act="teach"><span class="menu-action-icon menu-teach-icon" aria-hidden="true"></span>教我一步步操作</button><button class="menu-action" role="menuitem" data-act="transfer"><span class="menu-action-icon menu-transfer-icon" aria-hidden="true"></span>在侧栏打开</button><div class="rule" role="separator"></div><div class="menu-label">自动显示</div><button role="menuitem" class="dim" data-act="mute-page">此页不再自动显示</button><button role="menuitem" class="dim" data-act="mute-all">所有网页不再自动显示</button></div>
    <div class="menu answer-menu" role="menu" aria-label="更多回答操作" hidden><div class="answer-menu-chart" hidden><div class="menu-label">图型</div><button role="menuitemradio" data-act="chart-mode" data-mode="bar">柱状图</button><button role="menuitemradio" data-act="chart-mode" data-mode="hbar">横向条形图</button><button role="menuitemradio" data-act="chart-mode" data-mode="line">折线图</button><button role="menuitemcheckbox" data-act="chart-sort">按值降序</button><div class="rule" role="separator"></div><button role="menuitem" data-act="chart-copy">复制图片</button><button role="menuitem" data-act="chart-csv">导出 CSV</button><div class="rule answer-menu-chart-rule" role="separator"></div></div><button role="menuitem" data-act="deep">用深度回答重答</button><button role="menuitem" data-act="details">收起回答</button></div>
    <div class="link" aria-hidden="true" hidden></div>
    <button class="restore" data-act="restore" hidden>继续阅读</button>`;
  document.documentElement.append(host);
  const el = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;

  el('[data-act="more"]').append(icon(Ellipsis));
  el('[data-act="close"]').append(icon(X));
  el('[data-act="answer-more"]').append(icon(Ellipsis));
  el('[data-act="handoff"]').replaceChildren(icon(PanelRight), document.createTextNode('继续聊天'));
  el('.answer-menu [data-act="deep"]').prepend(icon(Sparkles));
  el('[data-act="dismiss"]').append(icon(X));
  el('[data-act="copy"]').prepend(icon(Copy));
  el('[data-act="copy"]').append(Object.assign(document.createElement('span'), { className: 'copy-label', textContent: '复制' }));
  el('[data-act="speak"]').prepend(icon(Volume2));
  el('.menu-copy-icon').append(icon(Copy));
  el('.menu-read-icon').append(icon(Volume2));
  el('.menu-teach-icon').append(icon(MousePointerClick));
  el('.menu-transfer-icon').append(icon(PanelRight));
  for (const [index, glyph] of [...root.querySelectorAll('.menu-glyph')].entries()) glyph.append(icon(PROMPT_ICONS[PROMPTS[index]!.id]));

  const notes = installPageNotes({ blockOf: contentBlockOf, gutterBlank: (block, region) => gutterBlank(host, block, region), fade: fadeNewWords, wake: (kept, range) => void wake(kept, range).catch(err => report(plainError(err, '这一步没有成功，请再试一次。'))) });
  const surface = el('.surface');
  const bar = el('.bar');
  const barTip = el('.bar-tip');
  const head = el('.head');
  const resizeHandle = el('.resize');
  const link = el('.link');
  head.addEventListener('pointerdown', startDrag);
  head.addEventListener('pointermove', moveDrag);
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
  head.addEventListener('lostpointercapture', endDrag);
  resizeHandle.addEventListener('pointerdown', startResize);
  resizeHandle.addEventListener('pointermove', moveResize);
  resizeHandle.addEventListener('pointerup', endResize);
  resizeHandle.addEventListener('pointercancel', endResize);
  resizeHandle.addEventListener('lostpointercapture', endResize);
  resizeHandle.addEventListener('dblclick', resetSize);
  const menu = el('.menu');
  const more = el('[data-act="more"]');
  const answerMore = el('[data-act="answer-more"]');
  const answerMenu = el('.answer-menu');
  const messages = el('.messages');
  const input = el<HTMLTextAreaElement>('textarea');
  const submit = el<HTMLButtonElement>('.send');
  const restore = el('.restore');
  const error = el('.error');
  const reader = createReadAloud(root);
  let barTipTimer: ReturnType<typeof setTimeout> | undefined;
  let barTipTarget: HTMLElement | null = null;
  let snapshot: SelectionSnapshot | null = null;
  const judged = new Map<string, ReadingKind>();
  let judging = 0;
  let record: ReadingRecord | undefined;
  let opening: Promise<void> | null = null;
  let surfaceMode: "toolbar" | "card" = "toolbar";
  const isCard = () => surfaceMode === "card";
  const isVisible = () => !surface.hidden;
  let sending = false;
  let pageMuted = false;
  let selectionVersion = 0;
  let lastFocus: HTMLElement | null = null;
  let pageUrl = location.href;
  let renderedThread = '';
  let renderedTurns = 0;

  const answers: Array<{
    turn: HTMLElement;
    question: HTMLElement;
    node: HTMLElement;
    summary: HTMLElement;
    meta: HTMLElement;
    metaKey: string;
    detailed: boolean;
    text: string;
    words: number;
    extra?: ContextAttachment;
  }> = [];

  const deepTurns = new Set<number>();

  const drafts = new Map<string, string>();
  let typedDepth: 'fast' | 'deep' = 'fast';
  let aloudEnabled = false;
  let pinned = false;

  function hideBarTip(): void {
    clearTimeout(barTipTimer);
    barTip.hidden = true;
    barTipTarget?.removeAttribute('aria-describedby');
    barTipTarget = null;
  }

  function placeBarTip(target: HTMLElement): void {
    void computePosition(target, barTip, {
      strategy: 'fixed',
      placement: 'top',
      middleware: [offset(9), flip({ padding: 8 }), shift({ padding: 8 })],
    }).then(({ x, y, placement }) => {
      if (barTipTarget !== target || barTip.hidden) return;
      const targetRect = target.getBoundingClientRect();
      const tipRect = barTip.getBoundingClientRect();
      const center = targetRect.left + targetRect.width / 2;
      barTip.style.left = `${x}px`;
      barTip.style.top = `${y}px`;
      barTip.style.setProperty('--tip-x', `${clamp(center - x, 12, Math.max(12, tipRect.width - 12))}px`);
      barTip.dataset.side = placement.startsWith('top') ? 'top' : 'bottom';
    });
  }

  function showBarTip(target: HTMLElement, immediate = false): void {
    clearTimeout(barTipTimer);
    barTipTarget?.removeAttribute('aria-describedby');
    barTipTarget = target;

    const reveal = () => {
      if (!target.isConnected || target.hidden || isCard() || !target.dataset.tip) return;
      barTip.textContent = target.dataset.tip;
      barTip.hidden = false;
      target.setAttribute('aria-describedby', 'toolbar-tip');
      placeBarTip(target);
    };

    if (immediate) reveal();
    else barTipTimer = setTimeout(reveal, 160);
  }

  let voice: { phase: 'listening' | 'transcribing' | 'thinking'; target: SelectionSnapshot; heard: string; previous: SelectionSnapshot | null } | null = null;
  const awaitingVoiceAnswer = () => !!voice && voice.phase !== 'listening';
  let companion = false;
  let speakingThread = '';
  let quiet = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let followTimer: ReturnType<typeof setInterval> | undefined;
  let swallowEscape = false;
  let dismissOnUp = false;
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;
  let candidate: SelectionSnapshot | null = null;
  let pendingTurn: HTMLElement | null = null;
  let side: 'above' | 'below' | null = null;
  let manualPos: { left: number; top: number } | null = null;
  let manualSize: ReadingCardSize | null = null;
  let pendingCardSize: ReadingCardSize | null = null;
  let liveResizedHeight = false;
  let appliedSize: (ReadingCardSize & { fixedHeight: boolean }) | null = null;
  type PointerOrigin = { pointerId: number; startX: number; startY: number; left: number; top: number; moved: boolean };
  let gesture: (PointerOrigin & ({ kind: "drag" } | { kind: "resize"; width: number; height: number })) | null = null;
  const highlightName = `by-your-side-reading`;

  const highlights = (CSS as typeof CSS & {
    highlights?: Map<string, unknown>;
  }).highlights;

  const HighlightClass = (globalThis as unknown as {
    Highlight?: new (...ranges: Range[]) => unknown;
  }).Highlight;

  const highlightStyle = document.createElement('style');
  const markInk = 'rgba(242, 196, 56, .46)';
  highlightStyle.textContent = `::highlight(${highlightName}) { background: ${markInk}; color: inherit; } ::highlight(${NOTE_HIGHLIGHT}) { text-decoration: underline; text-decoration-color: ${markInk}; text-decoration-thickness: 3px; text-underline-offset: 3px; }`;
  document.documentElement.append(highlightStyle);

  const report = (message = '', informational = false) => {
    error.textContent = message;
    error.hidden = !message;
    error.classList.toggle('info', informational);
  };

  async function rpc(type: string, extra: Record<string, unknown> = {}): Promise<any> {
    const result = await chrome.runtime.sendMessage({ type, threadId: record?.threadId, ...extra });

    if (!result?.ok) {
      throw new Error(result?.error ?? '扩展断开了。刷新页面，再试一次。');
    }

    return result;
  }

  const rememberDraft = () => {
    if (record) {
      drafts.set(record.threadId, input.value);
    }
  };

  let stopMenuPosition: (() => void) | undefined;

  function closeMenu(): void {
    stopMenuPosition?.();
    stopMenuPosition = undefined;
    menu.hidden = true;
    answerMenu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
    answerMore.setAttribute('aria-expanded', 'false');
  }

  function openMenu(button = more, sheet = menu): void {
    closeMenu();
    sheet.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    stopMenuPosition = autoUpdate(button, sheet, () => {
      void computePosition(button, sheet, {
        strategy: 'fixed',
        placement: 'bottom-end',
        middleware: [
          offset(8),
          flip({ fallbackPlacements: ['top-end', 'bottom-start', 'top-start'] }),
          shift({ padding: PLACE_MARGIN }),
          size({
            apply({ availableHeight }) {
              sheet.style.maxHeight = `${Math.max(120, availableHeight)}px`;
              sheet.style.overflowY = 'auto';
            },
          }),
        ],
      }).then(({ x, y }) => {
        sheet.style.left = `${x}px`;
        sheet.style.top = `${y}px`;
      });
    });
  }

  function animate(name: 'enter' | 'morph'): void {
    surface.classList.remove('enter', 'morph');
    void surface.offsetWidth;
    surface.classList.add(name);
  }

  let cardPositionVersion = 0;

  function position(): void {
    if (!isVisible()) return;
    const version = ++cardPositionVersion;
    const margin = PLACE_MARGIN;
    link.hidden = true;

    if (manualPos) {
      delete surface.dataset.tail;
      surface.dataset.place = 'manual';
      if (!manualSize) surface.style.maxHeight = `${innerHeight - margin * 2}px`;
      const box = surface.getBoundingClientRect();
      manualPos.left = clamp(manualPos.left, margin, Math.max(margin, innerWidth - box.width - margin));
      manualPos.top = clamp(manualPos.top, margin, Math.max(margin, innerHeight - box.height - margin));
      surface.style.left = `${manualPos.left}px`;
      surface.style.top = `${manualPos.top}px`;
      return;
    }

    const anchor = voice?.target ?? snapshot;

    if (!anchor) {
      const box = surface.getBoundingClientRect();
      surface.style.left = `${clamp(box.left, margin, Math.max(margin, innerWidth - box.width - margin))}px`;
      surface.style.top = `${clamp(box.top, margin, Math.max(margin, innerHeight - box.height - margin))}px`;
      return;
    }

    const live = anchor.range?.startContainer.isConnected ? anchor.range : null;
    const r = live ? live.getBoundingClientRect() : anchor.rect;
    const lines = live ? [...live.getClientRects()].filter(line => line.width > 0 && line.height > 0) : [];
    const first = lines[0] ?? r;
    const last = lines.at(-1) ?? r;
    const reference = { getBoundingClientRect: () => r, getClientRects: () => lines.length ? lines : [r] };

    if (!isCard() || (!record?.turns.length && !awaitingVoiceAnswer())) {
      if (!manualSize) surface.style.maxHeight = '';
      const box = surface.getBoundingClientRect();
      const above = first.top - LENS_GAP - box.height >= margin;
      void computePosition(reference, surface, {
        strategy: 'fixed',
        placement: above ? 'top' : 'bottom',
        middleware: [inline(), offset(LENS_GAP), shift({ padding: margin, crossAxis: true })],
      }).then(({ x, y }) => {
        if (version !== cardPositionVersion) return;
        const line = above ? first : last;
        const center = line.left + line.width / 2;
        surface.style.left = `${x}px`;
        surface.style.top = `${y}px`;
        surface.dataset.place = 'lens';
        surface.dataset.tail = above ? 'down' : 'up';
        surface.style.setProperty('--tail-x', `${clamp(center - x, 18, box.width - 18)}px`);
        surface.style.setProperty('--origin', `${clamp(center - x, 18, box.width - 18)}px ${above ? 'bottom' : 'top'}`);
      });
      return;
    }

    delete surface.dataset.tail;
    pinned = r.bottom < 0 || r.top > innerHeight;

    if (pinned) {
      if (!manualSize) surface.style.maxHeight = `${Math.min(innerHeight - margin * 2, 540)}px`;
      const box = surface.getBoundingClientRect();
      surface.dataset.place = 'dock';
      surface.style.left = `${innerWidth - box.width - margin}px`;
      surface.style.top = `${margin}px`;
      surface.style.setProperty('--origin', 'right top');
      return;
    }

    const block = contentBlockOf(anchor.range);
    const blockRect = block?.getBoundingClientRect();
    const cardWidth = surface.getBoundingClientRect().width || CARD_WIDTH;
    const roomy = !!blockRect && innerWidth - blockRect.right >= cardWidth + BESIDE_GAP + margin;
    const besideRegion = roomy && block && blockRect ? {
      left: blockRect.right + 1,
      right: innerWidth - 1,
      top: Math.max(0, Math.min(blockRect.top, r.top)),
      bottom: Math.min(innerHeight, Math.max(blockRect.bottom, r.top + Math.min(540, innerHeight - margin * 2))),
    } : null;
    const beside = !!besideRegion && !!block && gutterBlank(host, block, besideRegion);
    const room = { above: r.top - margin - 8, below: innerHeight - r.bottom - margin - 8 };
    side ??= room.below >= 220 || room.below >= room.above ? 'below' : 'above';
    if (!manualSize) {
      const cap = beside ? innerHeight - margin * 2 : Math.max(220, room[side]);
      surface.style.maxHeight = `${Math.min(innerHeight - margin * 2, cap)}px`;
    }
    const box = surface.getBoundingClientRect();

    if (beside && blockRect) {
      const top = clamp(first.top - 6, margin, innerHeight - box.height - margin);
      surface.style.left = `${blockRect.right + BESIDE_GAP}px`;
      surface.style.top = `${top}px`;
      surface.style.setProperty('--origin', 'left top');
      surface.dataset.place = 'beside';
      const lineY = first.top + first.height / 2;

      if (lineY > top + LINK_INSET && lineY < top + box.height - LINK_INSET) {
        link.hidden = false;
        link.style.left = `${blockRect.right + LINK_INSET}px`;
        link.style.top = `${lineY}px`;
        link.style.width = `${BESIDE_GAP - LINK_INSET}px`;
      }
      return;
    }

    surface.dataset.place = 'float';
    void computePosition(reference, surface, {
      strategy: 'fixed',
      placement: side === 'below' ? 'bottom' : 'top',
      middleware: [
        inline(),
        offset(LENS_GAP),
        flip({ fallbackPlacements: [side === 'below' ? 'top' : 'bottom'] }),
        shift({ padding: margin }),
        size({
          apply({ availableHeight }) {
            if (version !== cardPositionVersion || manualSize) return;
            surface.style.maxHeight = `${Math.min(innerHeight - margin * 2, Math.max(220, availableHeight))}px`;
          },
        }),
      ],
    }).then(({ x, y, placement }) => {
      if (version !== cardPositionVersion) return;
      side = placement.startsWith('top') ? 'above' : 'below';
      const height = surface.getBoundingClientRect().height;
      surface.style.left = `${x}px`;
      surface.style.top = `${clamp(y, margin, Math.max(margin, innerHeight - height - margin))}px`;
      surface.style.setProperty('--origin', side === 'above' ? 'bottom center' : 'top center');
    });
  }

  function applyManualSize(): void {
    if (!isCard() || !manualSize) {
      if (!appliedSize) return;

      appliedSize = null;
      surface.classList.remove('resized');
      surface.style.removeProperty('width');
      surface.style.removeProperty('height');
      surface.style.removeProperty('max-height');

      return;
    }

    const margin = PLACE_MARGIN;
    const maxWidth = Math.max(200, innerWidth - margin * 2);
    const maxHeight = Math.max(160, innerHeight - margin * 2);
    const width = clamp(manualSize.width, Math.min(CARD_MIN_WIDTH, maxWidth), maxWidth);
    const height = clamp(manualSize.height, Math.min(CARD_MIN_HEIGHT, maxHeight), maxHeight);
    const fixedHeight = liveResizedHeight;

    if (appliedSize?.width === width && appliedSize.height === height && appliedSize.fixedHeight === fixedHeight) return;

    appliedSize = { width, height, fixedHeight };
    surface.classList.add('resized');
    surface.style.width = `${width}px`;

    if (fixedHeight) {
      surface.style.height = `${height}px`;
      surface.style.maxHeight = 'none';
    }
    else {
      surface.style.removeProperty('height');
      surface.style.maxHeight = `${height}px`;
    }
  }

  function highlight(): void {
    const range = (voice?.target ?? snapshot)?.range;

    if (range && HighlightClass) {
      highlights?.set(highlightName, new HighlightClass(range));
    }
  }

  function show(keyboard = false): void {
    surface.hidden = false;
    restore.hidden = true;

    if (!keyboard) animate('enter');
    position();
  }

  function hide(): void {
    const restoreFocus = Boolean(root.activeElement);
    const shown = isVisible() && isCard();
    rememberDraft();
    hideBarTip();
    closeMenu();
    cardPositionVersion++;
    surface.hidden = true;
    link.hidden = true;
    const kept = shown && !!record && !record.turns.some(turn => CONTEXT_ACTIONS.some(action => action.attach && action.question === turn.question)) && notes.keep(record, snapshot?.range ?? null);
    restore.hidden = kept || !record?.turns.length;
    highlights?.delete(highlightName);
    candidate = null;
    dismissOnUp = false;
    liveResizedHeight = false;

    if (voice?.phase !== 'listening') endCompanion();

    if (restoreFocus && lastFocus?.isConnected) {
      lastFocus.focus({ preventScroll: true });
    }
  }

  function startDrag(event: PointerEvent): void {
    if (event.button !== 0 || !isCard() || gesture || (event.target as Element).closest('button')) return;

    const box = surface.getBoundingClientRect();
    gesture = { kind: "drag", pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: box.left, top: box.top, moved: false };
    surface.classList.add('dragging');
    surface.classList.remove('glide', 'receding');
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function moveDrag(event: PointerEvent): void {
    if (gesture?.kind !== "drag" || event.pointerId !== gesture.pointerId) return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;

    if (!gesture.moved && Math.abs(dx) + Math.abs(dy) < 3) return;

    gesture.moved = true;
    manualPos = { left: gesture.left + dx, top: gesture.top + dy };
    position();
  }

  function endDrag(event: PointerEvent): void {
    if (gesture?.kind !== "drag" || event.pointerId !== gesture.pointerId) return;

    gesture = null;
    surface.classList.remove('dragging');
  }

  function startResize(event: PointerEvent): void {
    if (event.button !== 0 || !isCard() || gesture) return;

    const box = surface.getBoundingClientRect();
    gesture = { kind: "resize", pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: box.left, top: box.top, width: box.width, height: box.height, moved: false };
    surface.classList.add('resizing');
    surface.classList.remove('glide', 'receding');
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function moveResize(event: PointerEvent): void {
    if (gesture?.kind !== "resize" || event.pointerId !== gesture.pointerId) return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;

    if (!gesture.moved && Math.abs(dx) + Math.abs(dy) < 3) return;

    gesture.moved = true;
    liveResizedHeight = true;
    manualPos ??= { left: gesture.left, top: gesture.top };
    const margin = PLACE_MARGIN;
    const maxWidth = Math.max(200, innerWidth - margin * 2);
    const maxHeight = Math.max(160, innerHeight - margin * 2);
    manualSize = {
      width: clamp(gesture.width + dx, Math.min(CARD_MIN_WIDTH, maxWidth), maxWidth),
      height: clamp(gesture.height + dy, Math.min(CARD_MIN_HEIGHT, maxHeight), maxHeight),
    };
    applyManualSize();
    position();
  }

  function endResize(event: PointerEvent): void {
    if (gesture?.kind !== "resize" || event.pointerId !== gesture.pointerId) return;

    const moved = gesture.moved;
    gesture = null;
    surface.classList.remove('resizing');

    if (moved && manualSize) {
      pendingCardSize = null;
      void chrome.storage.local.set({ [READING_CARD_SIZE_KEY]: manualSize }).catch(() => {  });
    }
    else if (pendingCardSize) {
      manualSize = pendingCardSize;
      pendingCardSize = null;
      applyManualSize();
      position();
    }
  }

  function resetSize(event: MouseEvent): void {
    event.preventDefault();
    manualSize = null;
    liveResizedHeight = false;
    if (gesture?.kind === "resize") gesture = null;
    applyManualSize();
    void chrome.storage.local.remove(READING_CARD_SIZE_KEY).catch(() => {  });
    position();
  }

  let renderedReceipt = '';

  function update(next: ReadingRecord): void {
    if (record?.threadId === next.threadId && record.updatedAt > next.updatedAt) {
      return;
    }

    record = next;

    if (next.handoffError) {
      report(plainError(next.handoffError, '没能转到侧栏，请再试一次。'));
    }
    else if (next.transferredConversationId) {
      report();
    }

    if (isCard()) {
      render();
      const turn = next.turns.at(-1);
      const key = `${next.requestId}:${turn?.state}:${turn?.answer}`;
      if (turn && next.requestId && !readingBusy(next) && key !== renderedReceipt) {
        renderedReceipt = key;
        void rpc('reading_rendered', { requestId: next.requestId, text: answers.at(-1)?.node.innerText ?? '' }).catch(() => { renderedReceipt = ''; });
      }
    }
  }

  const named = (question: string) => [...PROMPTS, ...CONTEXT_ACTIONS].find(prompt => prompt.question === question)?.label;
  const questionLabel = (question: string) => question === EXPLAIN_PROMPT ? '解释这段文字' : named(question) ?? question;
  const preset = (question: string) => question === EXPLAIN_PROMPT || named(question) !== undefined;
  const actionName = (question: string) => question === EXPLAIN_PROMPT ? '解释' : named(question) ?? '问这段';

  function metaButton(label: string, act: string, turn: number): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.act = act;
    button.dataset.turn = String(turn);
    button.textContent = label;

    return button;
  }

  function render(): void {
    const turns = record?.turns ?? [];
    const waiting = awaitingVoiceAnswer();
    const answering = isCard() && (turns.length > 0 || waiting);
    const composing = isCard() && !turns.length && !waiting;
    if (isCard()) hideBarTip();
    surface.classList.toggle('expanded', isCard());
    surface.classList.toggle('composing', composing);
    applyManualSize();
    el('.bar').hidden = isCard();
    el('.head').hidden = !isCard();
    const hasAnswer = turns.some(turn => turn.answer.trim());
    el('.foot').hidden = !isCard() || !hasAnswer;
    for (const action of ['copy', 'handoff']) el(`[data-act="${action}"]`).hidden = !hasAnswer;
    el('[data-act="read-selection"]').hidden = !aloudEnabled;
    el('[data-act="speak"]').hidden = !hasAnswer || !aloudEnabled;
    answerMore.hidden = !hasAnswer;
    messages.hidden = !answering;
    surface.classList.toggle('live', turns.some(turn => turn.state === 'pending' || turn.state === 'streaming') || waiting);
    el('.composer').hidden = !isCard();
    el('.chips').hidden = !composing;
    const fitting = isCard() || !snapshot ? undefined : CONTEXT_ACTIONS.find(action => action.fits(snapshot!.source.text, judged.get(snapshot!.source.text) ?? 'none'));
    const ctx = el('.ctx');
    ctx.hidden = !fitting;
    el('.bar').classList.toggle('has-ctx', !!fitting);

    if (fitting && ctx.dataset.ask !== fitting.question) {
      ctx.dataset.ask = fitting.question;
      ctx.textContent = fitting.label;
    }

    if (!isCard()) {
      position();

      return;
    }

    const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 36;

    if (renderedThread !== record?.threadId || renderedTurns > turns.length) {
      messages.replaceChildren();
      answers.length = 0;
      deepTurns.clear();
      renderedThread = record?.threadId ?? '';
      renderedTurns = 0;
    }

    const corrected = record?.correctedTurns ?? [];
    const lastIndex = turns.length - 1;
    const sources = turns.map((_, index) => sourceOf(index));
    const waitingSource = waiting ? voice!.target.source.text : undefined;
    const several = turns.some(turn => !!turn.source) || new Set([...sources, ...(waitingSource ? [waitingSource] : [])]).size > 1;

    for (const [index, turn] of turns.entries()) {
      if (!answers[index]) {
        const wrapper = document.createElement('article');
        wrapper.className = 'turn';
        const question = document.createElement('div');
        question.className = 'question';
        const node = document.createElement('div');
        node.className = 'answer';
        node.id = `reading-answer-${index}`;
        const summary = document.createElement('div');
        summary.className = 'answer-summary';
        const meta = document.createElement('div');
        meta.className = 'meta';
        wrapper.append(question, summary, node, meta);
        const extra = CONTEXT_ACTIONS.find(action => action.question === turn.question)?.attach?.({ text: sourceOf(index), title: record!.source.title, url: record!.source.url }) ?? undefined;
        if (extra) wrapper.insertBefore(extra.element, summary);
        messages.append(wrapper);
        answers.push({ turn: wrapper, question, node, summary, meta, metaKey: '', detailed: true, text: '', words: 0, extra });
      }

      const item = answers[index]!;
      const showsSource = !item.extra?.replacesQuote && (index === 0 || (several && !!turn.source));
      setSourceQuote(item.turn, showsSource ? sources[index]! : '', index);
      const fixed = corrected.includes(index);
      item.question.replaceChildren(...turn.spoken ? [icon(Mic, { 'aria-label': '说的' })] : [], questionLabel(turn.question));
      item.question.hidden = index === 0 && preset(turn.question) && !corrected.includes(index);

      if (fixed) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = ' · 已按新要求回答';
        item.question.append(tag);
      }

      const interrupted = turn.state === 'stopped' && corrected.includes(index + 1);

      if (item.text !== turn.answer) {
        item.node.innerHTML = sanitizeAnswerHtml(renderMarkdownHtml(turn.answer), { images: false });

        for (const anchor of item.node.querySelectorAll('a')) {
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
        }

        item.text = turn.answer;
        const live = turn.state === 'pending' || turn.state === 'streaming';
        item.words = live ? fadeNewWords(item.node, item.words) : 0;
      }

      item.node.classList.toggle('thinking', (turn.state === 'pending' || turn.state === 'streaming') && !turn.answer.trim());

      const first = [...item.node.children].find(child => !/^H[1-6]$/.test(child.tagName) && child.textContent?.trim()) ?? item.node.firstElementChild;
      const summaryText = (first?.textContent ?? item.node.textContent ?? '').trim();
      const sentenceEnd = summaryText.search(/[。！？]|[.!?](?=\s|$)/u);
      const summaryLimit = sentenceEnd >= 0 && sentenceEnd < 100 ? sentenceEnd + 1 : 100;
      const hasMoreText = summaryText.length > summaryLimit;
      const done = turn.state === 'done';
      const hasDetails = done && (item.node.childElementCount > 1 || hasMoreText || Boolean(first && first.tagName !== 'P'));
      if (first?.tagName === 'P' && sentenceEnd >= 0 && sentenceEnd < 100 && (hasMoreText || item.node.childElementCount > 1) && !first.querySelector('.lead')) markLead(first, sentenceEnd + 1);
      item.summary.textContent = summaryText.slice(0, summaryLimit) + (hasMoreText && summaryLimit === 100 ? '…' : '');
      item.summary.hidden = !hasDetails || item.detailed;
      item.node.hidden = hasDetails && !item.detailed;

      if (item.extra?.settle) {
        item.node.hidden = true;
        item.summary.hidden = true;
        item.extra.settle(turn.state === 'done' ? turn.answer : turn.state === 'error' || turn.state === 'stopped' ? '' : null);
      }

      const deep = deepTurns.has(index) || (index === lastIndex && record?.depth === 'deep');
      const metaKey = [turn.state, turn.error ?? '', turn.agent ?? '', turn.step ?? '', hasDetails, item.detailed, interrupted, deep, index === lastIndex, sending].join('|');

      if (metaKey !== item.metaKey) {
        item.metaKey = metaKey;
        const parts: Node[] = [];
        const say = (text: string, error = false) => {
          const span = document.createElement('span');
          span.className = error ? 'status err' : 'status';
          span.setAttribute('role', 'status');
          span.textContent = text;
          parts.push(span);
        };

        if (turn.agent && (turn.state === 'pending' || turn.state === 'streaming')) say(`助手在做：${turn.step ?? '交给助手'}`);
        else if (turn.state === 'pending' || turn.state === 'streaming') say('正在回答…');
        else if (turn.state === 'error') say(turn.error ?? '回答没有完成，可以重试。', true);
        else if (interrupted) say('已停在这里，按新要求接着答');
        else if (turn.state === 'stopped') say('已中止，内容已保留');

        if (hasDetails && index !== lastIndex) parts.push(metaButton(item.detailed ? '收起' : '展开全文', 'details', index));

        if (index === lastIndex && (turn.state === 'error' || turn.state === 'stopped')) parts.push(metaButton('重试', 'retry', index));


        item.meta.replaceChildren(...parts);
      }
      if (index === lastIndex) {
        syncAnswerMenu(answerMenu, answerMore, latestChartOf(answers), { index, detailed: item.detailed, hasDetails, done, deep, sending });
      }
    }

    renderedTurns = turns.length;
    renderWaitingTurn(several && waitingSource !== sources.at(-1) ? waitingSource! : '');

    if (atBottom) {
      messages.scrollTop = messages.scrollHeight;
    }

    const latestQuestion = turns.at(-1)?.question ?? '';
    el('.title').textContent = actionName(latestQuestion);
    const busy = readingBusy(record);
    const stops = busy && !input.value.trim();
    const label = stops ? '停止回答' : busy ? '停止这条回答，按新问题重新回答' : '发送问题';
    submit.replaceChildren(icon(stops ? Square : ArrowUp));
    submit.setAttribute('aria-label', label);
    submit.title = label;
    submit.disabled = sending || (!busy && !input.value.trim());
    input.placeholder = turns.length ? '继续提问…' : '输入问题…';
    const handoff = el<HTMLButtonElement>('[data-act="handoff"]');
    handoff.disabled = busy || sending;
    const handoffLabel = record?.transferredConversationId ? '回到侧栏' : '继续聊天';
    handoff.replaceChildren(icon(PanelRight), document.createTextNode(handoffLabel));
    handoff.setAttribute('aria-label', handoffLabel);
    handoff.title = handoffLabel;
    const depth = el<HTMLButtonElement>('.depth');
    depth.textContent = typedDepth === 'deep' ? '深度回答' : '快速回答';
    depth.setAttribute('aria-pressed', String(typedDepth === 'deep'));
    depth.title = typedDepth === 'deep' ? '现在用深度回答，点一下换回快速回答' : '现在用快速回答，点一下换成深度回答';
    position();
    pushPointer();
  }

  function flash(button: HTMLElement): void {
    const glyph = button.querySelector('svg');

    if (!glyph) return;
    glyph.replaceWith(icon(Check));
    button.dataset.copied = '1';
    button.setAttribute('aria-label', '已复制');
    setTimeout(() => {
      button.querySelector('svg')?.replaceWith(icon(Copy));
      delete button.dataset.copied;
      button.setAttribute('aria-label', '复制');
    }, 1200);
  }

  function revealSource(node: Node | null | undefined): void {
    const element = node instanceof Element ? node : node?.parentElement;

    if (!element) return;
    const rect = element.getBoundingClientRect();
    const far = rect.bottom < -innerHeight || rect.top > innerHeight * 2;
    element.scrollIntoView({ block: 'center', behavior: far ? 'auto' : 'smooth' });
  }

  function sourceOf(index: number): string {
    const turns = record?.turns ?? [];

    for (let i = index; i >= 0; i--) {
      const own = turns[i]?.source;

      if (own) return own.text;
    }

    return record?.source.text ?? '';
  }

  function setSourceQuote(turn: HTMLElement, text: string, index?: number): void {
    let quote = turn.querySelector<HTMLElement>(':scope > .source');

    if (!text) {
      quote?.remove();

      return;
    }

    if (!quote) {
      quote = document.createElement('button');
      quote.setAttribute('type', 'button');
      quote.className = 'source';
      if (index !== undefined) { quote.dataset.act = 'source-turn'; quote.dataset.turn = String(index); }
      turn.prepend(quote);
    }

    quote.textContent = text;
    quote.title = text.slice(0, 400);
  }

  function renderWaitingTurn(sourceText: string): void {
    if (!voice || voice.phase === 'listening') {
      pendingTurn?.remove();
      pendingTurn = null;

      return;
    }

    if (!pendingTurn) {
      pendingTurn = document.createElement('article');
      pendingTurn.className = 'turn voice-pending';
      pendingTurn.innerHTML = '<div class="question"></div><div class="meta"><span class="status" role="status"></span></div>';
    }

    setSourceQuote(pendingTurn, sourceText);
    pendingTurn.querySelector('.question')!.replaceChildren(icon(Mic, { 'aria-label': '说的' }), voice.heard || '听写中…');
    pendingTurn.querySelector('.status')!.textContent = voice.phase === 'thinking' ? '正在回答…' : '正在听写…';

    if (pendingTurn.parentElement !== messages || pendingTurn !== messages.lastElementChild) messages.append(pendingTurn);
  }

  function openReading(keyboard = false): Promise<void> {
    if (!snapshot) {
      return Promise.resolve();
    }

    const version = selectionVersion;
    const source = snapshot.source;
    rememberDraft();
    closeMenu();
    report();
    record = undefined;
    surfaceMode = "card";
    pinned = false;
    side = null;
    manualPos = null;
    gesture = null;
    lastFocus = document.activeElement instanceof HTMLElement && !host.contains(document.activeElement) ? document.activeElement : lastFocus;
    input.value = '';
    render();

    if (isVisible()) animate('morph');
    else show(keyboard);
    highlight();
    input.focus({ preventScroll: true });

    const pending = rpc('reading_open', { source }).then(result => {
      if (version !== selectionVersion) {
        return;
      }

      record = result.record;
      const draft = drafts.get(record!.threadId);

      if (draft && !input.value) input.value = draft;
      render();
    });

    const tracked: Promise<void> = pending.finally(() => {
      if (opening === tracked) opening = null;
    });
    opening = tracked;

    return tracked;
  }

  function voiceTarget(): { selection?: string; asked?: string; source?: { text: string; surrounding: string; location?: string; truncated?: boolean } } {
    const card = isVisible() && isCard() && record?.turns.length ? record : undefined;
    const target = voice?.target ?? selectionSnapshot() ?? (card ? snapshot : null);

    if (!target) return {};
    const asked = card?.turns.at(-1)?.question;

    return { selection: target.source.text, source: { text: target.source.text, surrounding: target.source.surrounding, location: target.source.location, truncated: target.source.truncated }, ...(asked ? { asked: questionLabel(asked) } : {}) };
  }

  async function voiceAsk(question: string): Promise<void> {
    const exchange = voice;
    const target = exchange?.target ?? selectionSnapshot();

    const stale = () => exchange ? voice !== exchange || exchange.phase === 'listening' : !!voice;

    if (stale()) throw new Error('又按住说话了。');

    if (opening) await opening.catch(() => {});

    if (!(isVisible() && isCard() && record)) {
      if (!target) throw new Error('没有选中的文字。');
      snapshot = target;
      selectionVersion++;
      await voiceOpen();
    }

    if (stale()) throw new Error('又按住说话了。');

    await send(question, false, true, 'fast', true, target?.source, () => {
      if (voice === exchange) voice = null;
    });

    if (record?.turns.at(-1)?.question !== question) throw new Error('没能交给阅读卡。');
  }

  function voiceOpen(): Promise<void> {
    if (!snapshot) return Promise.resolve();
    const version = selectionVersion;
    const source = snapshot.source;
    rememberDraft();
    closeMenu();
    report();
    record = undefined;
    surfaceMode = "card";
    pinned = false;
    side = null;
    manualPos = null;
    gesture = null;
    render();

    if (isVisible()) animate('morph');
    else show();
    growFromCursor();
    highlight();

    const pending = rpc('reading_open', { source }).then(result => {
      if (version !== selectionVersion) return;
      record = result.record;
      render();
    });

    const tracked: Promise<void> = pending.finally(() => {
      if (opening === tracked) opening = null;
    });
    opening = tracked;

    return tracked;
  }

  function growFromCursor(): void {
    const tip = window.__sideagent?.cursorState?.();

    if (!tip || tip.hidden) return;
    const box = surface.getBoundingClientRect();
    surface.style.setProperty('--origin', `${Math.round(clamp(tip.x - box.left, 0, box.width))}px ${Math.round(clamp(tip.y - box.top, 0, box.height))}px`);
  }

  function pointerPoint(): { x: number; y: number } | null {
    const range = (voice?.target ?? snapshot)?.range;
    const live = range?.startContainer.isConnected && !range.collapsed ? range : null;
    const last = live ? [...live.getClientRects()].filter(line => line.width > 0 && line.height > 0).at(-1) : undefined;

    if (last && last.bottom > 0 && last.top < innerHeight && last.right > 0 && last.left < innerWidth) {
      return { x: Math.round(Math.min(last.right + 3, innerWidth - 12)), y: Math.round(last.bottom - 3) };
    }

    if (isVisible() && isCard()) {
      const box = surface.getBoundingClientRect();

      return { x: Math.round(Math.max(8, box.left - 4)), y: Math.round(box.top + 10) };
    }

    return null;
  }

  type CompanionPhase = 'listening' | 'transcribing' | 'thinking' | 'answering' | 'speaking' | 'idle';

  function companionPhase(): CompanionPhase | null {
    if (!companion) return null;

    if (voice) return voice.phase;

    if (record && speakingThread === record.threadId) return 'speaking';
    const last = record?.turns.at(-1);

    if (last?.state === 'pending') return 'thinking';

    return last?.state === 'streaming' ? 'answering' : 'idle';
  }

  function pushPointer(fly = false): void {
    if (!companion) return;
    const phase = companionPhase();
    const said = phase === 'listening' || phase === 'transcribing' || phase === 'thinking' || phase === 'speaking' ? phase : null;
    const card = isVisible() && isCard() ? surface.getBoundingClientRect() : null;
    window.__sideagent?.cursor?.companion?.({ point: pointerPoint(), voice: said, fly, quiet, ...(card ? { avoid: { x: card.x, y: card.y, width: card.width, height: card.height } } : {}) });
  }

  function endCompanion(): void {
    if (!companion) return;
    companion = false;
    voice = null;
    quiet = false;
    clearInterval(followTimer);
    surface.classList.remove('receding');

    if (speakingThread) {
      speakingThread = '';
      void chrome.runtime.sendMessage({ type: 'ptt_capsule_action', action: 'hush' } satisfies PttCapsuleAction).catch(() => {});
    }

    window.__sideagent?.cursor?.companion?.(null);
  }

  function companionStart(): boolean {
    if (retired()) return false;
    const live = selectionSnapshot();
    const card = isVisible() && isCard() && !!record?.turns.length;
    const target = live ?? (card ? snapshot : null);

    if (!target) return false;
    voice = { phase: 'listening', target, heard: '', previous: card ? snapshot : null };
    companion = true;
    closeMenu();

    if (isVisible() && !isCard()) {
      surface.hidden = true;
    }

    if (card && !sameSelection(target, snapshot)) {
      side = null;
      glide();
      position();
    }

    highlight();
    pushPointer(true);
    clearInterval(followTimer);
    followTimer = setInterval(() => pushPointer(), 300);

    return true;
  }

  function companionStop(): boolean {
    if (voice?.phase !== 'listening') return false;
    voice.phase = 'transcribing';
    const target = voice.target;
    const onCard = isVisible() && isCard() && !!record?.turns.length;
    const moved = !sameSelection(target, snapshot);
    selectionVersion++;
    snapshot = target;

    if (onCard) {
      if (moved) {
        side = null;
        glide();
      }

      render();
    }
    else void voiceOpen().catch(err => report(plainError(err, '这一步没有成功，请再试一次。')));
    pushPointer();

    return true;
  }

  function companionCancel(): void {
    if (voice?.phase !== 'listening') return;
    swallowEscape = true;
    setTimeout(() => { swallowEscape = false; }, 0);
    retract();
  }

  function retract(): void {
    if (!voice) return;
    const previous = voice.previous;
    voice = null;

    if (!(isVisible() && isCard() && record?.turns.length)) {
      hide();
      highlights?.delete(highlightName);
      endCompanion();

      return;
    }

    if (previous && !sameSelection(previous, snapshot)) snapshot = previous;
    side = null;
    glide();

    render();
    highlight();
    pushPointer(true);
  }

  function glide(): void {
    surface.classList.add('glide');
    setTimeout(() => surface.classList.remove('glide'), 320);
  }

  function recede(): void {
    if (!isVisible() || !isCard()) return;
    quiet = true;
    if (!manualPos) surface.classList.toggle('receding', surface.dataset.place !== 'beside');
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quiet = false;
      surface.classList.remove('receding');
      pushPointer();
    }, 600);
  }

  async function send(question: string, retry = false, correction = false, depth: 'fast' | 'deep' = 'fast', spoken = false, source?: ReadingSource, accepted?: () => void): Promise<void> {
    if (opening) await opening.catch(() => {});

    if (!record || sending || !question.trim()) {
      return;
    }

    const threadId = record.threadId;
    sending = true;
    report();
    render();

    try {
      const result = await rpc('reading_send', { question, retry, correction, depth, spoken, ...(source ? { source: { text: source.text, surrounding: source.surrounding, location: source.location, truncated: source.truncated } } : {}) });

      if (record?.threadId !== threadId) {
        return;
      }

      accepted?.();
      update(result.record);
      const index = (record?.turns.length ?? 1) - 1;

      if (depth === 'deep') deepTurns.add(index);
      else deepTurns.delete(index);

      if (!spoken && record?.turns.at(-1)?.state !== 'error') {
        input.value = '';
        rememberDraft();
      }
    }
    catch (err) {
      report(plainError(err, '这一步没有成功，请再试一次。'));
    }
    finally {
      sending = false;
      render();
    }
  }

  async function inPage(question: string): Promise<boolean> {
    const target = snapshot;

    if (!target?.range || !notes.fits(target.range)) return false;
    const opened = await rpc('reading_open', { source: target.source });

    if (!notes.reveal(opened.record.threadId)) {
      const sent = await rpc('reading_send', { threadId: opened.record.threadId, question, depth: 'fast' });

      if (!notes.keep(sent.record, target.range)) return false;
    }

    selectionVersion++;
    snapshot = null;
    hide();
    getSelection()?.removeAllRanges();

    return true;
  }

  async function wake(kept: ReadingRecord, range: Range): Promise<void> {
    if (isVisible()) hide();
    const threadId = kept.threadId;
    const restored = await rpc('reading_get', { threadId }).catch(() => null);

    if (!restored?.record) {
      selectionVersion++;
      snapshot = { source: kept.source, range, rect: range.getBoundingClientRect() };
      await openReading();

      return;
    }

    record = restored.record;
    const latest = [...record!.turns].reverse().find(turn => turn.source)?.source;
    selectionVersion++;
    snapshot = { source: latest ? { ...record!.source, ...latest } : record!.source, range, rect: range.getBoundingClientRect() };
    surfaceMode = "card";
    pinned = false;
    side = null;
    manualPos = null;
    notes.sleep(threadId);
    render();
    show();
    highlight();
  }

  function typed(question: string, depth: 'fast' | 'deep' = typedDepth): Promise<void> {
    const next = candidate;

    if (!next || !question.trim()) return send(question, false, readingBusy(record), depth);
    return send(question, false, readingBusy(record), depth, false, next.source, () => {
      if (candidate === next) candidate = null;
      snapshot = next;
      side = null;
      glide();
      highlight();
    });
  }

  bar.addEventListener('pointerover', event => {
    const button = (event.target as Element).closest<HTMLElement>('[data-tip]');
    const related = event.relatedTarget;

    if (!button || (related instanceof Node && button.contains(related))) return;
    showBarTip(button);
  });
  bar.addEventListener('pointerout', event => {
    const button = (event.target as Element).closest<HTMLElement>('[data-tip]');
    const related = event.relatedTarget;

    if (!button || (related instanceof Node && button.contains(related))) return;
    hideBarTip();
  });
  bar.addEventListener('focusin', event => {
    const button = (event.target as Element).closest<HTMLElement>('[data-tip]');

    if (button) showBarTip(button, true);
  });
  bar.addEventListener('focusout', hideBarTip);

  async function transferSelection(draft?: string): Promise<void> {
    const source = snapshot?.source ?? record?.source;

    if (!source) throw new Error('先选中一段文字。');
    await rpc('ASK_SELECTION_TO_PANEL', draft ? { text: source.text, draft } : { text: source.text });
    hide();
  }

  root.addEventListener('click', event => {
    const target = (event.target as Element).closest<HTMLElement>('[data-act],[data-ask],[data-prompt]');

    if (!target) {
      return;
    }

    hideBarTip();
    const action = target.dataset.act;
    const quick = target.dataset.ask ?? PROMPTS.find(prompt => prompt.id === target.dataset.prompt)?.question;
    void (async () => {
      report();

      if (quick) {
        closeMenu();

        if (!isCard() && isReadingTranslation(quick) && await inPage(quick)) return;

        if (!isCard()) await openReading();
        await typed(quick, 'fast');
      }
      else if (action === 'ask') {
        await openReading();
      }
      else if (action === 'explain') {
        const opened = openReading();
        await opened;
        await typed(EXPLAIN_PROMPT, 'fast');
      }
      else if (action === 'more') {
        if (menu.hidden) openMenu();
        else closeMenu();
      }
      else if (action === 'answer-more') {
        if (answerMenu.hidden) openMenu(answerMore, answerMenu);
        else closeMenu();
      }
      else if (action === 'read-selection') {
        const current = snapshot;
        hide();

        if (current) {
          await reader.start(current.source.text, current.range);
        }
      }
      else if (action === 'close' || action === 'dismiss') {
        hide();
      }
      else if (action === 'copy-selection' || action === 'copy') {
        const text = action === 'copy' ? answers.at(-1)?.node.innerText ?? '' : snapshot?.source.text ?? '';

        await navigator.clipboard.writeText(text);
        flash(target);

        if (action === 'copy-selection') setTimeout(hide, 500);
      }
      else if (action === 'speak') {
        const text = answers.at(-1)?.node.innerText ?? '';

        if (text) await reader.start(text, null);
      }
      else if (action === 'depth') {
        typedDepth = typedDepth === 'fast' ? 'deep' : 'fast';
        render();
      }
      else if (action === 'mute-page') {
        pageMuted = true;
        hide();
      }
      else if (action === 'mute-all') {
        hide();
        await chrome.storage.local.set({ [SELECTION_BAR_KEY]: false });
      }
      else if (action === 'restore') {
        const restored = await rpc('reading_get');

        if (!restored.record) {
          throw new Error('这段问答已过期。重新选中文字。');
        }

        record = restored.record;
        const latest = [...record!.turns].reverse().find(turn => turn.source)?.source;
        snapshot ??= { source: latest ? { ...record!.source, ...latest } : record!.source, range: null, rect: new DOMRect(innerWidth - 400, 80, 0, 0) };
        surfaceMode = "card";
        render();
        show();
        highlight();
      }
      else if (action === 'details') {
        closeMenu();
        const item = answers[Number(target.dataset.turn)];

        if (item) item.detailed = !item.detailed;
        render();
      }
      else if (action === 'retry') {
        const index = Number(target.dataset.turn);
        await send(record!.turns.at(-1)!.question, true, false, deepTurns.has(index) ? 'deep' : 'fast');
      }
      else if (action === 'deep') {
        closeMenu();
        await send(record!.turns.at(-1)!.question, false, false, 'deep');
      }
      else if (action === 'source-turn') {
        let located = false;
        const index = Number(target.dataset.turn);
        let source: Pick<ReadingSource, 'text' | 'surrounding' | 'location'> | undefined = record?.source;
        for (let i = 0; i <= index; i++) {
          const next = record?.turns[i]?.source;
          if (next) source = next;
        }
        if (source?.location) {
          try {
            const [start, startOffset, end, endOffset] = JSON.parse(source.location) as [number[], number, number[], number];
            const find = (path: number[]) => path.reduce<Node | undefined>((parent, child) => parent?.childNodes[child], document);
            const startNode = find(start), endNode = find(end);
            if (startNode && endNode) {
              const range = document.createRange();
              range.setStart(startNode, startOffset);
              range.setEnd(endNode, endOffset);
              if (clipSelection(range.toString().trim()) === source.text && selectionSurrounding(range, range.toString().trim(), READING_CONTEXT_LIMIT) === source.surrounding) {
                revealSource(startNode);
                located = true;
              }
            }
          } catch {  }
        }
        if (!located) report('原文位置已变化，摘录仍保留。');
      }
      else if (action === 'teach' || action === 'transfer' || action === 'handoff') {
        closeMenu();

        if (action !== 'handoff' || !record?.turns.length) {
          await transferSelection(action === 'teach' ? TEACH_SELECTION_DRAFT : undefined);

          return;
        }

        await rpc('reading_handoff');

        if (!record?.transferredConversationId) {
          report('正在转到侧栏…', true);
        }
      }
      else {
        await handleChartMenuAction(action, target, answerMenu, answers, closeMenu, (note) => {
          report(note, true);
          setTimeout(() => { if (error.textContent === note) report(); }, 1800);
        });
      }
    })().catch(err => {
      report(plainError(err, '这一步没有成功，请再试一次。'));

      if (!isVisible()) {
        surfaceMode = "card";
        render();
        show();
      }
    });
  });
  for (const part of [el('.bar'), menu, el('.chips'), el('.depth')]) part.addEventListener('pointerdown', event => event.preventDefault());
  el<HTMLFormElement>('.composer').addEventListener('submit', event => {
    event.preventDefault();

    if (readingBusy(record) && !input.value.trim()) {
      void rpc('reading_stop').then(result => update(result.record)).catch(err => report(plainError(err, '这一步没有成功，请再试一次。')));
    }
    else {
      void typed(input.value);
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(100, input.scrollHeight)}px`;
    rememberDraft();
    render();
  });
  input.addEventListener('keydown', event => {
    if (shouldSendOnKeydown(event, sendShortcut)) {
      event.preventDefault();
      void typed(input.value);
    }
  });

  let barEnabled = true;
  let sendShortcut: SendShortcut = DEFAULT_SEND_SHORTCUT;

  const applyBarSetting = (off: boolean) => {
    barEnabled = !off;

    if (!barEnabled && isVisible() && !isCard()) {
      hide();
    }
  };

  const applyAloudSetting = (on: boolean) => {
    aloudEnabled = on;
    el('[data-act="read-selection"]').hidden = !on;
    if (!on) el('[data-act="speak"]').hidden = true;
    if (isVisible()) render();
  };

  const applyCardSize = (value: unknown) => {
    const next = readReadingCardSize(value);

    if (gesture?.kind === "resize") {
      pendingCardSize = next;

      return;
    }

    manualSize = next;
    if (isVisible()) {
      applyManualSize();
      position();
    }
  };

  void chrome.storage.local.get([SELECTION_BAR_KEY, READING_ALOUD_KEY, READING_CARD_SIZE_KEY, SEND_SHORTCUT_KEY]).then(stored => {
    applyBarSetting(isSelectionBarOff(stored[SELECTION_BAR_KEY]));
    applyAloudSetting(isReadingAloudOn(stored[READING_ALOUD_KEY]));
    applyCardSize(stored[READING_CARD_SIZE_KEY]);
    sendShortcut = parseSendShortcut(stored[SEND_SHORTCUT_KEY]);
  }).catch(() => {
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (retired()) {
      return;
    }

    if (area === 'local' && SELECTION_BAR_KEY in changes) {
      applyBarSetting(isSelectionBarOff(changes[SELECTION_BAR_KEY]!.newValue));
    }

    if (area === 'local' && READING_ALOUD_KEY in changes) applyAloudSetting(isReadingAloudOn(changes[READING_ALOUD_KEY]!.newValue));
    if (area === 'local' && READING_CARD_SIZE_KEY in changes) applyCardSize(changes[READING_CARD_SIZE_KEY]!.newValue);
    if (area === 'local' && SEND_SHORTCUT_KEY in changes) sendShortcut = parseSendShortcut(changes[SEND_SHORTCUT_KEY]?.newValue);
  });

  function judge(target: SelectionSnapshot): void {
    clearTimeout(judging);
    const text = target.source.text;

    if (text.length > READING_KIND_SELECTION_LIMIT || judged.has(text) || CONTEXT_ACTIONS.some(action => action.fits(text, 'none'))) return;
    const fast = judgeReadingKindFast(text);
    if (fast.decided) {
      if (judged.size >= JUDGED_LIMIT) judged.delete(judged.keys().next().value!);
      judged.set(text, fast.kind);
      if (snapshot === target && isVisible() && !isCard()) render();
      return;
    }
    judging = window.setTimeout(() => {
      void rpc('reading_kind', { text }).then(result => {
        if (judged.size >= JUDGED_LIMIT) judged.delete(judged.keys().next().value!);
        judged.set(text, READING_KINDS.find(kind => kind === result.kind) ?? 'none');
        if (snapshot === target && isVisible() && !isCard()) render();
      }, () => {});
    }, JUDGE_DELAY_MS);
  }

  function changedSelection(keyboard = false): void {
    const next = selectionSnapshot();

    if (next) {
      void chrome.runtime.sendMessage({ type: PTT_WARM }).catch(() => {});
    }

    if (isVisible() && isCard() && record?.turns.length) {
      if (next) {
        candidate = !sameSelection(next, snapshot) ? next : null;
        render();
      }

      return;
    }

    if (!barEnabled || pageMuted) {
      return;
    }

    if (!next || root.activeElement || sameSelection(next, snapshot) && isVisible()) {
      return;
    }

    rememberDraft();
    selectionVersion++;
    snapshot = next;
    surfaceMode = "toolbar";
    pinned = false;
    side = null;
    manualPos = null;
    closeMenu();
    report();
    render();
    show(keyboard);
    judge(next);
  }

  const listening = new AbortController();
  const { signal } = listening;
  const resizes = new ResizeObserver(position);

  function retired(): boolean {
    if (!host.hasAttribute(RETIRED)) {
      return false;
    }

    closeMenu();
    cardPositionVersion++;
    listening.abort();
    notes.dispose();
    resizes.disconnect();
    clearInterval(navigationTimer);

    return true;
  }

  document.addEventListener('pointerdown', event => {
    if (retired()) return;
    clearTimeout(dismissTimer);
    dismissOnUp = false;

    if (event.composedPath().includes(host)) return;

    if (isVisible() && isCard() && record?.turns.length) dismissOnUp = true;
    else hide();
  }, { capture: true, signal });
  document.addEventListener('pointerup', event => {
    if (event.isTrusted && !retired() && !event.composedPath().includes(host)) {
      setTimeout(() => {
        if (!dismissOnUp || selectionSnapshot()) {
          dismissOnUp = false;
          changedSelection();

          return;
        }

        dismissTimer = setTimeout(() => {
          dismissOnUp = false;

          if (selectionSnapshot()) changedSelection();
          else hide();
        }, MULTI_CLICK_MS);
      }, 0);
    }
  }, { signal });
  document.addEventListener('keyup', event => {
    if (event.isTrusted && !retired() && isSelectionArrowOrShiftKey(event.key)) {
      changedSelection(true);
    }
  }, { signal });
  document.addEventListener('keydown', event => {
    if (!event.isTrusted || retired()) {
      return;
    }

    if (event.key === 'Escape') {
      if (swallowEscape) return;

      if (!menu.hidden || !answerMenu.hidden) closeMenu();
      else hide();

      return;
    }

    if (!isVisible() || isCard() || event.metaKey || event.ctrlKey || event.altKey || event.composedPath().includes(host) || isEditableTarget(event.target)) {
      return;
    }

    if (!isDirectAskTypingKey(event.key, event.keyCode)) {
      return;
    }

    event.stopPropagation();
    void openReading(true).catch(err => report(plainError(err, '这一步没有成功，请再试一次。')));
  }, { capture: true, signal });
  window.addEventListener('scroll', () => {
    if (retired()) {
      return;
    }

    hideBarTip();
    closeMenu();

    if (isCard()) {
      position();
      recede();
    }
    else if (isVisible()) {
      hide();
    }

    pushPointer();
  }, { capture: true, signal });
  const relayout = () => {
    if (!retired()) {
      hideBarTip();
      closeMenu();
      applyManualSize();
      position();
      pushPointer();
    }
  };
  window.addEventListener('resize', relayout, { signal });
  visualViewport?.addEventListener('resize', relayout, { signal });
  visualViewport?.addEventListener('scroll', relayout, { signal });
  const endGestures = (event: PointerEvent) => {
    endDrag(event);
    endResize(event);
  };
  window.addEventListener('pointerup', endGestures, { capture: true, signal });
  window.addEventListener('pointercancel', endGestures, { capture: true, signal });
  resizes.observe(surface);
  window.addEventListener('pagehide', event => {
    if (event.isTrusted && !retired()) {
      void rpc('reading_leave').catch(() => {
      });
    }
  }, { signal });

  const navigation = () => {
    if (retired() || location.href === pageUrl) {
      return;
    }

    void rpc('reading_leave').catch(() => {
    });
    pageUrl = location.href;
    pageMuted = false;
    selectionVersion++;
    snapshot = null;
    record = undefined;
    surfaceMode = "toolbar";
    manualPos = null;
    gesture = null;
    hide();
    restore.hidden = true;
    notes.clear();
  };

  window.addEventListener('popstate', navigation, { signal });
  const navigationTimer = setInterval(navigation, 1000);
  chrome.runtime.onMessage.addListener(raw => {
    if (retired()) {
      return;
    }

    if (raw?.type === 'reading_update' && raw.record?.threadId === record?.threadId) {
      update(raw.record);
    }

    if (raw?.type === 'reading_update' && raw.record) notes.update(raw.record);

    if (raw?.type === 'ask-open' || raw?.type === 'ask-hotkey') {
      snapshot = selectionSnapshot();

      if (!snapshot && typeof raw.text === 'string' && clipSelection(raw.text)) {
        snapshot = { source: { text: clipSelection(raw.text)!, surrounding: '', truncated: raw.text.length > READING_SELECTION_LIMIT, tabId: 0, title: document.title, url: location.href }, range: null, rect: new DOMRect(200, 100, 0, 0) };
      }

      if (snapshot) {
        selectionVersion++;
        void openReading(true).catch(err => report(plainError(err, '这一步没有成功，请再试一次。')));
      }
      else if (record) {
        surfaceMode = "card";
        render();
        show(true);
        input.focus();
      }
    }
  });
  chrome.runtime.onMessage.addListener((raw, _sender, respond) => {
    if (raw?.type !== 'reading_voice_probe' && raw?.type !== 'reading_voice_ask') return;

    if (retired()) return;

    if (raw.type === 'reading_voice_probe') {
      respond(voiceTarget());

      return;
    }

    void voiceAsk(String(raw.question ?? '').trim()).then(() => respond({ ok: true }), () => respond({ ok: false }));

    return true;
  });
  chrome.runtime.onMessage.addListener((raw: { type?: unknown; capsule?: unknown; level?: unknown } | Partial<ReadingVoiceMessage> | undefined, sender) => {
    if (sender.id !== chrome.runtime.id || retired() || !raw) return;

    if (raw.type === PTT_LEVEL && 'level' in raw && typeof raw.level === 'number' && voice?.phase === 'listening') window.__sideagent?.cursor?.companionLevel?.(raw.level);

    if (raw.type === PTT_CAPSULE && 'capsule' in raw && raw.capsule && voice) {
      retract();
      endCompanion();
    }

    if (raw.type !== READING_VOICE || !('phase' in raw)) return;
    const message = raw as ReadingVoiceMessage;

    if (message.phase === 'heard' && !!voice && voice.phase !== 'listening') {
      voice.heard = message.text.trim();
      voice.phase = voice.heard ? 'thinking' : 'transcribing';
      render();
    }
    else if (message.phase === 'speaking') speakingThread = message.threadId;
    else if (message.phase === 'quiet' && speakingThread === message.threadId) speakingThread = '';

    pushPointer();
  });

  installPushToTalkKeys({ start: companionStart, stop: companionStop, cancel: companionCancel });

  const ns = (window.__sideagent ??= {});
  ns.companionState = () => {
    const target = voice?.target ?? snapshot;
    const range = target?.range?.startContainer.isConnected ? target.range : null;
    const last = range ? [...range.getClientRects()].filter(line => line.width > 0 && line.height > 0).at(-1) : undefined;
    const tip = ns.cursorState?.();
    const point = companion ? pointerPoint() : null;

    return {
      phase: companionPhase(),
      pointer: companion && tip ? { x: tip.x, y: tip.y, shown: !tip.hidden && !!point && !quiet } : null,
      target: companion && target ? {
        text: target.source.text,
        rect: last ? { x: last.x, y: last.y, width: last.width, height: last.height } : { x: 0, y: 0, width: 0, height: 0 },
        inView: !!last && last.bottom > 0 && last.top < innerHeight,
      } : null,
    };
  };

  void rpc('reading_get').then(result => {
    if (result.record && !record) {
      record = result.record;
      restore.hidden = !record?.turns.length;
    }
  }).catch(() => {
  });
}

boot();
