import { D_LAYOUT, D_MICRO, D_STATE, E_EXIT, E_MOVE, MOTION_CSS_VARS } from "../shared/motion-tokens.js";
import { isMarkActionId, resolveImplicitMarkActions } from "../shared/mark-actions.js";
import { markLabelPlacement } from "../shared/mark-label.js";
import type { MarkAction } from "../../../shared/protocol.js";
import { cursorColor, LEAD_CURSOR_ID } from "../shared/palette.js";
import { displayNameFor } from "../../../shared/cast.js";
import { cursorLabelPosition, type CursorLabelPlacement } from "../shared/cursor-label.js";
import {
  CURSOR_ARROW_PATH,
  CURSOR_STROKE_HALO,
  CURSOR_STROKE_WHITE,
  CURSOR_SVG_SIZE,
  CURSOR_TIP,
} from "../shared/cursor-visual.js";
import {
  PARK_AFTER_MS,
  flightMs,
  pointOnArc,
  restOnRight,
  restPoint,
  springFor,
  springSettled,
  springStep,
} from "../shared/cursor-path.js";
import {
  HIGHLIGHT_PAD,
  MARK_PAD,
  OVERLAY_ATTR,
  OVERLAY_KIND_CURSOR,
  OVERLAY_KIND_MARKS,
  highlightBounds,
  sweepStaleOverlayHosts,
  viewportRectToDocumentBox,
} from "../shared/overlay.js";
import { GUIDE_ROUGHNESS, classifyViewportVisibility, placeGuideBubble, sketchFrame, sketchLabelPosition } from "../shared/rough/index.js";
import { createGuideCanvas, GUIDE_CANVAS_STYLES, type GuideCanvas } from "./guide-canvas.js";
import { createTutorGuide } from "./tutor-guide.js";
import { feedbackLifetimeMs, type FeedbackPillView } from "../shared/feedback-pill.js";
import { EDGE_PILL_GET, EDGE_PILL_OPEN, EDGE_PILL_SHOW, EDGE_TASK_ABORT, EDGE_TASK_STEER, isEdgePill, isEdgeTask, type EdgePill } from "../shared/edge-pill.js";
import { CURSOR_SPOT_SAVE, CURSOR_SPOT_TAKE, isCursorSpots, type CursorSpot } from "../shared/cursor-spot.js";
import { EDGE_ENTRY_KEY, EDGE_Y_KEY, edgeY, isEdgeEntryOff } from "../shared/edge-entry.js";
import { IDLE_CURSOR_KEY, isIdleCursorOff } from "../shared/idle-cursor.js";
import { createEdgeTab, type EdgeTab, type EdgeTabOther, type EdgeTabView } from "./edge-tab.js";
import { MODE_FRAMES, resolvePreset } from "../vendor/thinking-orbs.js";

(function () {
  const ns = (window.__sideagent ??= {});

  if (!ns.cursor) sweepStaleOverlayHosts(document);

  if (ns.cursor) return;

  const SCALE = CURSOR_SVG_SIZE / 24;
  const DEFAULT_ID = LEAD_CURSOR_ID;
  const DEFAULT_LABEL = "By Your Side";

  const STATUS_COPY: Record<CursorStatusState, { text: string; sub?: string; color: string; autoHideMs?: number }> = {
    waiting: { text: "正在思考", color: "#f59e0b" },
    reading: { text: "正在读这个页面", color: "#2d4a86" },
    translating: { text: "正在翻译这一页", color: "#2d4a86" },
    done: { text: "本轮已结束", color: "#16a34a", autoHideMs: 1500 },
    failed: { text: "这一步没做成", sub: "可以让我重试", color: "#e2554f" },
  };

  interface Instance {
    el: HTMLDivElement;
    color: string;
    visible: boolean;
    restIndex: number;
    pos: { x: number; y: number };
    aim?: { x: number; y: number };
    resting: boolean;
    raf?: number;
    parkTimer?: ReturnType<typeof setTimeout>;
    labelAnimation?: Animation;
    labelPlacement?: CursorLabelPlacement;
    pressTimer?: ReturnType<typeof setTimeout>;
    replayTimer?: ReturnType<typeof setTimeout>;
    replayGen?: number;
    highlightEl?: HTMLDivElement;
    action?: { id: string; kind: "click" | "fill" | "hover"; phase: "active" | "done" | "failed" | "unknown"; anchor?: Element; rect?: SideAgentRect; name: string; arrived?: boolean;  at: number };
    labelSize?: { width: number; height: number };
    name: string;
    status?: CursorStatus;
    hold?: { point: { x: number; y: number }; target?: string; anchor: Element | null; name: string; mark?: HTMLDivElement;  corner?: boolean };
    gazeEl?: HTMLDivElement;
    gazeTimers?: ReturnType<typeof setTimeout>[];
    gazeConvergeUntil?: number;
    flyDelay?: ReturnType<typeof setTimeout>;
    companion?: { point: { x: number; y: number } | null; voice: CompanionVoice | null; level: number; avoid?: SideAgentRect };
  }

  type CompanionVoice = "listening" | "transcribing" | "thinking" | "speaking";

  const COMPANION_WORD: Record<CompanionVoice, string> = { listening: "在听", transcribing: "听写中", thinking: "在想", speaking: "在念" };

  const COMPANION_BARS = [0.4, 0.7, 1, 0.7, 0.4];

  type CursorStatusState = "waiting" | "reading" | "translating" | "done" | "failed";

  interface CursorStatus {
    state: CursorStatusState;
    text: string;
    detail: string;
    sub: string;
    autoHideMs?: number;
    clearTimer?: ReturnType<typeof setTimeout>;
  }

  interface CursorStatusView {
    state: CursorStatusState;
    text?: string;
    detail?: string;
    autoHideMs?: number;
  }

  interface CompanionView {
    point: { x: number; y: number } | null;
    voice: CompanionVoice | null;
    fly?: boolean;
    quiet?: boolean;
    avoid?: SideAgentRect;
  }

  interface MarkOptions {
    style?: "rect" | "sketch";
    motion?: "grow" | "boil";
    seed?: number;
    step?: number;
  }

  interface LiveMark {
    el: HTMLDivElement;
    anchor: Element | null;
    observedNode?: Node | Range;
    textRange?: Range;
    target?: string;
    pad: number;
    label?: string;
    options?: MarkOptions;
    seed?: number;
    drawn?: { w: number; h: number };
    frame?: { x: number; y: number; w: number; h: number };
  }

  let defaultMarkOptions: MarkOptions = { style: "rect", motion: "grow" };

  let host: HTMLDivElement | null = null;
  let marksHost: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let highlightLayer: HTMLDivElement | null = null;
  let inspectEl: HTMLDivElement | null = null;
  let rippleLayer: HTMLDivElement | null = null;
  let marksLayer: HTMLDivElement | null = null;
  let guideCanvas: GuideCanvas | null = null;
  let viewportHooked = false;
  let idleCursorOff = false;
  let idleCursorKnown = false;
  let tornDown = false;
  const instances = new Map<string, Instance>();
  const liveMarks: LiveMark[] = [];
  let actionFrame: number | undefined;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
    const node = document.createElementNS(SVG_NS, tag);

    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));

    return node;
  }

  function ensureDom(): void {
    if (host) return;
    try {
      CSS.registerProperty({ name: "--sideagent-border-angle", syntax: "<angle>", inherits: false, initialValue: "0deg" });
    } catch {  }
    host = document.createElement("div");
    host.setAttribute(OVERLAY_ATTR, OVERLAY_KIND_CURSOR);
    host.setAttribute("aria-label", "助手操作与状态");
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    host.classList.toggle("idle-cursor-off", idleCursorOff);
    shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      :host { ${MOTION_CSS_VARS} }
      .cursor {
        position: absolute; top: 0; left: 0;
        transition: opacity var(--d-micro) var(--e-exit);
      }
      /* 常驻的光标闲置时不长期占用独立合成层。 */
      .cursor:not(.rest) { will-change: transform; }
      .cursor.hidden { opacity: 0; }
      :host(.user-active) .cursor:not(.holding):not(.guiding):not(.hidden) { opacity: .3; }
      :host(.user-active) .cursor:not(.holding):not(.guiding):not(.hidden) .label { opacity: 0; }
      .cursor.rest { opacity: .78; }
      .cursor.rest .label { opacity: 0; }
      .cursor.guiding .label { opacity: 0; pointer-events: none; }
      .cursor.flip .label { left: auto; right: ${Math.round(CURSOR_SVG_SIZE * 0.51)}px; }
      .svg-wrap {
        position: absolute; left: 0; top: 0;
        transition: transform 130ms ease;
        transform-origin: ${(CURSOR_TIP.x * SCALE).toFixed(1)}px ${(CURSOR_TIP.y * SCALE).toFixed(1)}px;
      }
      .cursor.pressing .svg-wrap { transform: scale(.8); }
      .cursor svg {
        position: absolute; display: block; overflow: visible;
        left: ${(-CURSOR_TIP.x * SCALE).toFixed(1)}px; top: ${(-CURSOR_TIP.y * SCALE).toFixed(1)}px;
        filter: drop-shadow(0 0 1px #fff) drop-shadow(0 1px 3px rgba(20,20,19,.32));
      }
      .cursor path.fill { fill: var(--c); }
      .cursor path.halo { fill: none; }
      .label {
        position: absolute; left: ${Math.round(CURSOR_SVG_SIZE * 0.63)}px; top: ${Math.round(CURSOR_SVG_SIZE * 0.69)}px;
        padding: 2px 9px; border-radius: 999px;
        background: var(--c); color: #fff;
        font: 600 12px/1.7 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
        letter-spacing: .02em; white-space: nowrap;
        box-shadow: 0 0 0 1px rgba(255,255,255,.7), 0 2px 8px rgba(15,23,42,.35);
        text-shadow: 0 1px 1px rgba(15,23,42,.35);
        transition: opacity 160ms ease;
        pointer-events: none;
      }
      /* 左上角接近光标，让短句看起来属于当前动作。 */
      .cursor.acting .label, .cursor.stating .label, .cursor.companion .label {
        display: inline-flex; align-items: center; gap: 0;
        background: #f9fafb; color: #3b4650;
        border: 1px solid rgba(20,20,19,.08); border-radius: 4px 12px 12px 12px;
        padding: 3px 9px;
        width: max-content; max-width: min(200px, calc(100vw - 16px)); box-sizing: border-box;
        font: 400 12px/1.4 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
        letter-spacing: 0; white-space: normal; overflow-wrap: anywhere;
        text-shadow: none; opacity: 1;
        box-shadow: 0 2px 5px rgba(20,20,19,.04);
      }
      .action-text { display: block; }
      .think-orb { width: 16px; height: 16px; flex: none; margin-right: 6px; }
      .agent-name { display: none; }
      .cursor.rest.stating .label { opacity: 1; }
      /* 拿住：名牌保持成员色，内嵌确认红 / 取消灰双键（C 案） */
      .cursor.holding .label {
        display: inline-flex; align-items: center; gap: 6px;
        padding: 3px 4px; pointer-events: auto;
        text-shadow: none;
      }
      .hold-action {
        pointer-events: auto; cursor: pointer; border: 0; border-radius: 999px;
        padding: 2px 10px;
        font: 600 11px/1.7 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
        letter-spacing: .02em; white-space: nowrap;
      }
      .hold-action.confirm { background: #c43c32; color: #fff; }
      .hold-action.cancel { background: #eceef1; color: #1c1f24; }
      .hold-action:disabled { opacity: .5; cursor: default; }
      .ripple {
        position: absolute; width: 12px; height: 12px; margin: -6px 0 0 -6px;
        border-radius: 50%; border: 2px solid;
        animation: rip 560ms cubic-bezier(.16,1,.3,1) forwards;
      }
      .ripple.r2 {
        width: 6px; height: 6px; margin: -3px 0 0 -3px;
        border-width: 1.5px; animation-delay: 120ms;
      }
      @keyframes rip {
        from { transform: scale(.5); opacity: .95; }
        to { transform: scale(4.2); opacity: 0; }
      }
      /* 执行状态只留在页边；教学、确认和阅读语音仍留在对应目标旁。 */
      .cursor:not(.holding):not(.guiding):not(.companion) .label, .cursor.guiding .label { display: none !important; }
      .cursor.rest.thinking { opacity: 1; }
      /* 主助手停靠时可见；多个协作光标闲置时仍收起，以免挡住正文。 */
      .cursor.rest:not(.holding):not([data-primary="true"]),
      :host(.idle-cursor-off) .cursor.rest:not(.holding) { visibility: hidden; }
      .cursor.holding .label { display:flex; flex-wrap:wrap; gap:6px; width:170px; max-width:calc(100vw - 48px); background:#ffffff; color:#141413; border:1px solid #e3e1d9; border-radius:8px; padding:8px 10px; box-shadow:0 2px 8px #2928210d; }
      .hold-prompt { flex-basis:100%; font-size:12px; white-space:normal; }
      .hold-action.confirm { background:#141413; color:#fff; }
      .hold-action.cancel { background:#f0eee6; color:#514b42; }
      .hold-action:focus-visible { outline:2px solid #2d4a86; outline-offset:2px; }
      /* 陪读：名牌是声音状态（在听 / 听写中 / 在想 / 在念），和状态名牌同一块浅色牌子。 */
      .cursor.companion.voicing:not(.holding) .label { display: inline-flex !important; gap: 6px; opacity: 1; white-space: nowrap; }
      .cursor.companion .think-orb { margin-right: 0; }
      .cursor.companion.away { opacity: 0; }
      /* 用户在滚动读正文：光标淡下去让开，停下再回来。 */
      .cursor.companion.quiet { opacity: .22; }
      .cursor.companion.quiet .label { opacity: 0; }
      .voice-bars { display: inline-flex; align-items: center; gap: 2px; height: 12px; }
      .voice-bars i { width: 2px; height: 3px; border-radius: 1px; background: var(--c); transition: height 90ms linear; }
      .cursor.companion[data-voice="speaking"] .voice-bars i { animation: voice-bar 900ms ease-in-out infinite; }
      .cursor.companion[data-voice="speaking"] .voice-bars i:nth-child(2) { animation-delay: -150ms; }
      .cursor.companion[data-voice="speaking"] .voice-bars i:nth-child(3) { animation-delay: -300ms; }
      .cursor.companion[data-voice="speaking"] .voice-bars i:nth-child(4) { animation-delay: -450ms; }
      .cursor.companion[data-voice="speaking"] .voice-bars i:nth-child(5) { animation-delay: -600ms; }
      @keyframes voice-bar { 0%, 100% { height: 3px; } 50% { height: 11px; } }
      @media (prefers-reduced-motion: reduce) {
        .cursor.companion[data-voice="speaking"] .voice-bars i { animation: none; height: 7px; }
        .voice-bars i { transition: none; }
      }
      .highlight {
        position: absolute;
        box-sizing: border-box;
        pointer-events: none;
        border-radius: 6px;
        border: 2px solid var(--c);
        background: color-mix(in srgb, var(--c) 14%, transparent);
        mix-blend-mode: multiply;
        box-shadow: 0 0 0 1px rgba(255,255,255,0.4), 0 0 14px color-mix(in srgb, var(--c) 35%, transparent);
        /* 三段：出现 ~125ms → 保持 → 消退 ~250ms。500ms 内连消失一起播完的话，看不清标了哪。 */
        animation: highlightTrace 1800ms cubic-bezier(.16,1,.3,1) forwards;
        will-change: opacity, transform;
      }
      .highlight.action-target {
        animation: none; background: transparent; mix-blend-mode: normal;
        border-width: 2px; box-shadow: none;
      }
      /* 操作完成：先留一小会儿让人看清点了哪，再消退 */
      .highlight.action-target.fading {
        animation: targetFade 400ms cubic-bezier(.16,1,.3,1) 500ms forwards;
      }
      @media (prefers-reduced-motion: reduce) {
        .cursor, .label, .svg-wrap { transition: none; }
        .cursor.pressing .svg-wrap { transform: none; }
        .ripple, .ripple.r2 { animation: rip-reduced 200ms ease-out forwards; }
        .highlight { animation: highlight-reduced 1600ms linear forwards; }
        @keyframes rip-reduced { from { opacity: .95; } to { opacity: 0; } }
        @keyframes highlight-reduced { 0% { opacity: 0; } 8% { opacity: 1; } 84% { opacity: 1; } 100% { opacity: 0; } }
      }
      @keyframes highlightTrace {
        0%   { opacity: 0; transform: scale(0.985); }
        7%   { opacity: 1; transform: scale(1); }
        86%  { opacity: 1; transform: scale(1); }
        100% { opacity: 0; transform: scale(1.012); }
      }
      @keyframes targetFade {
        from { opacity: 1; }
        to { opacity: 0; }
      }
      .inspect {
        position: absolute; box-sizing: border-box; pointer-events: none;
        border-radius: 6px; border: 2px solid var(--c, #2d4a86);
        background: transparent; opacity: 0; transform: scale(0.985);
        transition: opacity var(--d-state) var(--e-enter), transform var(--d-state) var(--e-enter);
      }
      .inspect.on { opacity: 1; transform: scale(1); }
      .inspect.out {
        opacity: 0;
        transition-duration: var(--d-micro);
        transition-timing-function: var(--e-exit);
      }
      /* 回答里点名的按钮：白色内圈 + 深色描边 + 外发光，橙色页眉、深色页面上都看得见。 */
      .inspect.point {
        border: 3px solid #fff; border-radius: 8px;
        box-shadow: 0 0 0 2px #111, inset 0 0 0 1.5px #111, 0 0 0 6px rgba(255,255,255,.55), 0 0 16px 6px rgba(0,0,0,.35);
      }
      .point-cap {
        position: absolute; pointer-events: none; white-space: nowrap; max-width: 260px; overflow: hidden; text-overflow: ellipsis;
        padding: 3px 9px; border-radius: 99px; background: #111; color: #fff; border: 1.5px solid #fff;
        font: 600 12px/16px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
        box-shadow: 0 2px 8px rgba(0,0,0,.35); opacity: 0; transition: opacity var(--d-state) var(--e-enter);
      }
      .point-cap.on { opacity: 1; }
      .point-cap.small { padding: 1px 6px; font-size: 11px; line-height: 14px; }
      .inspect .cap {
        position: absolute; left: 0; top: -18px; white-space: nowrap;
        font: 600 11px/16px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
        color: var(--c, #2d4a86);
      }
      /* 注视区：只画真实发生的读：读具体元素落到元素上，动手前收拢到目标再交给箭头。 */
      .gaze {
        position: absolute; box-sizing: border-box; pointer-events: none; border-radius: 10px;
        background: color-mix(in srgb, var(--c, #2d4a86) 8%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--c, #2d4a86) 24%, transparent);
        opacity: 0;
        transition: left var(--d-layout) var(--e-move), top var(--d-layout) var(--e-move),
          width var(--d-layout) var(--e-move), height var(--d-layout) var(--e-move),
          opacity var(--d-state) var(--e-enter);
      }
      .gaze.jump { transition: opacity var(--d-state) var(--e-enter); }
      .gaze.on { opacity: 1; }
      .gaze.on.rest { opacity: .5; }
      .gaze.converge { background: color-mix(in srgb, var(--c, #2d4a86) 12%, transparent); }
      :host(.user-active) .gaze.on { opacity: .15; transition-duration: var(--d-state); }
      @media (prefers-reduced-motion: reduce) { .gaze { transition: opacity var(--d-micro) linear; } }
    `;
    shadow.appendChild(style);

    highlightLayer = document.createElement("div");
    shadow.appendChild(highlightLayer);

    rippleLayer = document.createElement("div");
    shadow.appendChild(rippleLayer);
    (document.documentElement ?? document.body).appendChild(host);
    hookViewport();
  }

  function ensureMarksDom(): void {
    if (marksLayer) return;
    marksHost = document.createElement("div");
    marksHost.setAttribute(OVERLAY_ATTR, OVERLAY_KIND_MARKS);
    marksHost.setAttribute("aria-hidden", "true");
    marksHost.style.cssText =
      "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none;";
    const marksShadow = marksHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      /* 目标轮廓与文字标记共用颜色，标签不再另起一块实底。 */
      .mark {
        position: absolute; box-sizing: border-box; pointer-events: none;
        border: 1.5px solid var(--mark-ink, var(--c)); border-radius: 6px;
        box-shadow: none;
        background: transparent;
      }
      .mark-label {
        position: absolute; left: -3px; top: -28px;
        padding: 1px 8px; border-radius: 99px;
        background: transparent; color: var(--mark-ink, var(--c)); border: 0;
        box-shadow: none;
        font: 400 12px/1.6 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
        letter-spacing: .02em; white-space: nowrap;
      }
      .mark-label.below { top: calc(100% + 6px); }
      .mark-label.small { padding: 0 5px; font-size: 10.5px; line-height: 1.5; }
      .mark.sketch {
        border: 0;
        border-radius: 0;
        background: transparent;
        box-shadow: none;
      }
      .sketch-svg {
        position: absolute; left: 0; top: 0; width: 100%; height: 100%;
        overflow: visible; pointer-events: none;
      }
      .sketch-svg {
        filter: none;
      }
      .sketch-svg path {
        fill: none;
        stroke: var(--mark-ink, var(--c));
        stroke-width: 1.3;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .mark.sketch.grow path {
        stroke-dasharray: 1200;
        stroke-dashoffset: 1200;
        animation: markStrokeGrow 420ms cubic-bezier(.16, 1, .3, 1) forwards;
      }
      @keyframes markStrokeGrow {
        to { stroke-dashoffset: 0; }
      }
      @property --mark-boil-frame {
        syntax: "<integer>";
        inherits: true;
        initial-value: 0;
      }
      .mark.sketch.boil .sketch-svg {
        --mark-boil-frame: 0;
        animation: markBoilFrames 1200ms step-end infinite;
      }
      @keyframes markBoilFrames {
        0% { --mark-boil-frame: 0; }
        33.33% { --mark-boil-frame: 1; }
        66.67% { --mark-boil-frame: 2; }
      }
      .mark.sketch.boil .boil-path {
        --path-i: 0;
        opacity: clamp(0, 1 - (var(--mark-boil-frame) - var(--path-i)) * (var(--mark-boil-frame) - var(--path-i)), 1);
      }
      .mark.sketch.boil .boil-path[data-i="1"] { --path-i: 1; }
      .mark.sketch.boil .boil-path[data-i="2"] { --path-i: 2; }

      ${GUIDE_CANVAS_STYLES}
      .mark.text { border:0; box-shadow:none; }
      .mark.text .mark-label { left:0; top:calc(100% + 2px); padding:0; line-height:1.2; }
      .mark-stroke { position:absolute; background:color-mix(in srgb, var(--c) 22%, transparent); }
      .mark.handoff { transition: opacity .35s ease; }
      .mark.handoff.faded { opacity: 0; }
      @media (prefers-reduced-motion: reduce) {
        .mark.handoff { transition: none; }
        .mark.sketch.grow path { animation: none !important; stroke-dashoffset: 0 !important; }
        .mark.sketch.boil .sketch-svg { animation: none !important; }
        .mark.sketch.boil .boil-path { opacity: 1 !important; }
        .mark.sketch.boil .boil-path:not([data-i="0"]) { display: none !important; }
      }
    `;
    marksShadow.appendChild(style);
    guideCanvas = createGuideCanvas(marksShadow, reducedMotion);
    marksLayer = document.createElement("div");
    marksShadow.appendChild(marksLayer);
    (document.documentElement ?? document.body).appendChild(marksHost);
    hookViewport();
  }

  function hookViewport(): void {
    if (viewportHooked) return;
    viewportHooked = true;
    window.addEventListener("resize", onViewportResize);
    window.visualViewport?.addEventListener("resize", onViewportResize);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.visualViewport?.addEventListener("scroll", onScroll, { passive: true });
  }

  function homeFor(index: number, primary: boolean): { x: number; y: number } {
    if (!primary) return restPoint(index, window.innerWidth);

    return { x: Math.max(28, window.innerWidth - 41), y: Math.max(48, window.innerHeight - 102) };
  }

  let viewportRaf = 0;

  function scheduleViewportRelayout(): void {
    if (viewportRaf) return;
    viewportRaf = requestAnimationFrame(() => {
      viewportRaf = 0;
      relayoutMarks();
      relayoutHolds();
      relayoutActions();
    });
  }

  function onViewportResize(): void {
    for (const inst of instances.values()) {
      if (inst.action) {
        inst.labelSize = undefined;
        continue;
      }

      if (inst.highlightEl) {
        inst.highlightEl.remove();
        inst.highlightEl = undefined;
      }

      if (!inst.visible || inst.hold) continue;

      if (inst.resting) {
        cancelFly(inst);
        setPos(inst, homeFor(inst.restIndex, inst.el.dataset.primary === "true"));
      } else if (inst.raf === undefined && inst.flyDelay === undefined) {
        setPos(inst, insideViewport(inst.pos));
      }
    }

    scheduleViewportRelayout();
  }

  function onScroll(): void {
    scheduleViewportRelayout();
  }

  function liveAnchor(holder: { anchor: Element | null; target?: string }): Element | null {
    if (holder.anchor?.isConnected) return holder.anchor;

    if (holder.target) {
      const el = window.__sideagent?.dom?.resolve?.(holder.target) ?? null;

      if (el) holder.anchor = el;

      return el;
    }

    return null;
  }

  function parentAcrossShadow(el: Element): Element | null {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();

    return root instanceof ShadowRoot ? root.host : null;
  }

  function clipRectByAncestors(node: Node | Range, rect: SideAgentRect): SideAgentRect | null {
    let left = rect.x;
    let top = rect.y;
    let right = rect.x + rect.width;
    let bottom = rect.y + rect.height;
    const base = node instanceof Range ? node.startContainer : node;
    const start = base instanceof Element ? base : base.parentElement;

    if (start && getComputedStyle(start).position === "fixed") return rect;
    let cur = start ? parentAcrossShadow(start) : null;

    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = getComputedStyle(cur);
      const clipX = /^(auto|scroll|hidden|clip)$/.test(st.overflowX);
      const clipY = /^(auto|scroll|hidden|clip)$/.test(st.overflowY);

      if (clipX || clipY) {
        const ar = cur.getBoundingClientRect();

        if (clipX) { left = Math.max(left, ar.left); right = Math.min(right, ar.right); }
        if (clipY) { top = Math.max(top, ar.top); bottom = Math.min(bottom, ar.bottom); }
        if (right - left < 2 || bottom - top < 2) return null;
      }

      if (st.position === "fixed") break;
      cur = parentAcrossShadow(cur);
    }

    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  function relayoutMarks(): void {
    if (liveMarks.length === 0) return;

    for (const mark of liveMarks) {
      if (mark.observedNode) {
        const node = mark.observedNode;

        if (node instanceof Range ? !node.startContainer.isConnected : !node.isConnected) {mark.el.style.visibility = "hidden";continue;}

        let rect: DOMRect;

        if (node instanceof Range) rect = node.getBoundingClientRect();
        else if (node.nodeType === Node.TEXT_NODE) {
          const range = document.createRange();range.selectNodeContents(node);rect = range.getBoundingClientRect();
        } else rect = (node as Element).getBoundingClientRect();
        const visible = rect.width && rect.height ? clipRectByAncestors(node, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }) : null;

        if (!visible) { mark.el.style.visibility = "hidden"; continue; }
        mark.el.style.visibility = "";
        placeMark(mark, visible);
        continue;
      }

      const anchor = liveAnchor(mark);

      if (!anchor) {
        mark.el.style.visibility = "hidden";
        continue;
      }

      const r = anchor.getBoundingClientRect();
      const visible = r.width && r.height ? clipRectByAncestors(anchor, { x: r.x, y: r.y, width: r.width, height: r.height }) : null;

      if (!visible) { mark.el.style.visibility = "hidden"; continue; }
      mark.el.style.visibility = "";
      placeMark(mark, visible);
    }
  }

  function placeMark(mark: LiveMark, rect: SideAgentRect): void {
    applyMarkBox(mark.el, rect, mark.pad, mark.label);
    if (mark.textRange) { drawTextMark(mark.el, mark.textRange); return; }

    if (!mark.drawn || !rect.width || !rect.height) return;

    const resized = Math.abs(mark.drawn.w - rect.width) > 1 || Math.abs(mark.drawn.h - rect.height) > 1;

    if (resized) {
      mark.drawn = { w: rect.width, h: rect.height };
      mark.frame = drawSketchPaths(mark.el, { x: mark.pad, y: mark.pad, w: rect.width, h: rect.height }, mark.seed ?? 1);
    }

    const activeGuide = tutorGuide.active();

    if (activeGuide && mark.el === activeGuide.mark && mark.frame) {
      const offscreen = classifyViewportVisibility(rect, { width: window.innerWidth, height: window.innerHeight });

      if (offscreen) {
        const targetEl = activeGuide.targetElement();
        guideCanvas?.showOffscreenBeacon(offscreen, activeGuide.step, activeGuide.name, () => {
          targetEl?.scrollIntoView({ block: "center", inline: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
          scheduleViewportRelayout();
        });

        return;
      }

      guideCanvas?.showSpotlight(rect);
      const labelEl = mark.el.querySelector<HTMLElement>(".mark-label");

      if (labelEl) {
        guideCanvas?.renderGuideOverlay({
          markEl: mark.el,
          labelEl,
          targetFrame: mark.frame,
          targetEl: activeGuide.targetElement(),
          seed: mark.seed ?? 1,
          animate: false,
          warn: activeGuide.warn,
          step: activeGuide.step,
          cursorPoint: holdPoint(rect, true),
        });
      }

      return;
    }

    if (!mark.frame) return;
    const labelEl = mark.el.querySelector<HTMLElement>(".sketch-label");
    const handoff = handoffMarks.find((m) => m.el === mark.el);

    if (labelEl && handoff) placeHandoffLabel(handoff, labelEl, mark.frame);
    else if (labelEl) placeSketchLabel(mark.el, labelEl, mark.frame);
  }

  function relayoutHolds(): void {
    for (const inst of instances.values()) {
      const hold = inst.hold;

      if (!hold) continue;
      const anchor = liveAnchor(hold);
      const before = hold.point;

      if (anchor) hold.point = holdPoint(anchor.getBoundingClientRect(), hold.corner);

      if (inst.visible) inst.el.classList.remove("hidden");

      if (hold.corner && inst.raf !== undefined) {
        if (Math.hypot(hold.point.x - before.x, hold.point.y - before.y) > 1) flyTo(inst, hold.point);
        continue;
      }

      cancelFly(inst);
      setPos(inst, hold.point);
    }
  }

  function getInstance(id: string): Instance {
    const existing = instances.get(id);

    if (existing) return existing;
    ensureDom();
    const el = document.createElement("div");
    el.className = "cursor hidden";
    const svgWrap = document.createElement("div");
    svgWrap.className = "svg-wrap";
    const cursorSvg = svgEl("svg", { width: CURSOR_SVG_SIZE, height: CURSOR_SVG_SIZE, viewBox: "0 0 24 24" });
    cursorSvg.append(
      svgEl("path", { class: "halo", d: CURSOR_ARROW_PATH, fill: "none", stroke: "#0f172a", "stroke-width": CURSOR_STROKE_HALO, "stroke-linejoin": "round" }),
      svgEl("path", { class: "fill", d: CURSOR_ARROW_PATH, stroke: "#ffffff", "stroke-width": CURSOR_STROKE_WHITE, "stroke-linejoin": "round" }),
    );
    svgWrap.appendChild(cursorSvg);
    const nameLabel = document.createElement("div");
    nameLabel.className = "label";
    nameLabel.textContent = id === DEFAULT_ID ? DEFAULT_LABEL : displayNameFor(id);
    el.replaceChildren(svgWrap, nameLabel);
    const color = cursorColor(id);
    el.style.setProperty("--c", color);
    el.dataset.primary = String(id === DEFAULT_ID);
    shadow!.appendChild(el);
    const restIndex = instances.size;
    const home = homeFor(restIndex, id === DEFAULT_ID);

    const inst: Instance = {
      el,
      color,
      visible: false,
      restIndex,
      pos: home,
      resting: true,
      name: id === DEFAULT_ID ? DEFAULT_LABEL : displayNameFor(id),
    };

    instances.set(id, inst);

    return inst;
  }

  function setPos(inst: Instance, p: { x: number; y: number }): void {
    inst.pos = p;
    inst.el.style.transform = `translate(${p.x}px, ${p.y}px)`;

    if (inst.action) positionActionLabel(inst);
    else if (inst.status && !inst.hold) inst.el.classList.toggle("flip", p.x > window.innerWidth * 0.6);
  }

  function positionActionLabel(inst: Instance): void {
    if (!inst.action) return;
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    const size = inst.labelSize ??= { width: label.offsetWidth, height: label.offsetHeight };
    const p = cursorLabelPosition(inst.pos, size, { width: window.innerWidth, height: window.innerHeight }, inst.action.rect, inst.labelPlacement);
    inst.labelPlacement = p.placement;
    label.style.left = `${p.x - inst.pos.x}px`;
    label.style.top = `${p.y - inst.pos.y}px`;
  }

  function clearAction(inst: Instance): void {
    inst.labelAnimation?.cancel();
    inst.labelAnimation = undefined;
    inst.action = undefined;
    inst.labelSize = undefined;
    inst.labelPlacement = undefined;
    inst.el.classList.remove("acting");
    inst.highlightEl?.remove();
    inst.highlightEl = undefined;
    refreshLabel(inst);
    renderAmbient();
  }

  function paintLabel(inst: Instance, main: string, sub: string): void {
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    const line = document.createElement("span");
    line.className = "action-text";
    line.textContent = main;
    const name = document.createElement("span");
    name.className = "agent-name";
    name.textContent = sub;
    inst.labelAnimation?.cancel();
    inst.labelAnimation = undefined;
    label.replaceChildren(line, name);
    inst.labelSize = undefined;
    inst.labelPlacement = undefined;
    positionActionLabel(inst);

    if (inst.action && !reducedMotion.matches) {
      inst.labelAnimation = label.animate(
        [{ opacity: 0, transform: "translateY(3px)" }, { opacity: 1, transform: "translateY(0)" }],
        { duration: 160, easing: "cubic-bezier(.16,1,.3,1)" },
      );
    }
  }

  function refreshLabel(inst: Instance): void {
    if (inst.hold) return;

    if (inst.companion) {
      renderCompanionLabel(inst);

      return;
    }

    if (inst.action) {
      inst.el.classList.remove("stating");
      renderActionLabel(inst);

      return;
    }

    if (inst.status) {
      renderStatusLabel(inst);

      return;
    }

    inst.el.classList.remove("stating");
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    label.removeAttribute("style");
    label.textContent = inst.name;
    inst.labelSize = undefined;
  }

  function renderActionLabel(inst: Instance): void {
    const action = inst.action!;
    const verb = { click: "点", fill: "填", hover: "看" }[action.kind];
    const name = action.name.length > 6 ? `${action.name.slice(0, 5)}…` : action.name;

    const target = action.kind === "click" ? `「${name}」` : name;

    const text = action.phase === "active" ? (name ? `我在${verb}${target}` : { click: "我在点这里", fill: "我在填这一栏", hover: "我在看这里" }[action.kind])
      : action.phase === "failed" ? "没做成"
      : action.phase === "unknown" ? "结果未知"
      : `${verb}好了`;

    paintLabel(inst, text, "");
  }

  function relayoutActions(): void {
    for (const inst of instances.values()) {
      const action = inst.action;

      if (!action) continue;

      if (action.anchor) {
        if (!action.anchor.isConnected) {
          clearAction(inst);
          continue;
        }

        const r = action.anchor.getBoundingClientRect();
        action.rect = { x: r.x, y: r.y, width: r.width, height: r.height };
      }

      const r = action.rect;

      if (r && inst.highlightEl) {
        const b = highlightBounds(r);
        const visible = b && r.x + r.width > 0 && r.y + r.height > 0 && r.x < innerWidth && r.y < innerHeight;
        inst.highlightEl.style.visibility = visible ? "" : "hidden";

        if (b) Object.assign(inst.highlightEl.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });

        if (visible && inst.action?.arrived && inst.raf === undefined) setPos(inst, { x: r.x + r.width / 2, y: r.y + r.height / 2 });
      }

      positionActionLabel(inst);
    }
  }

  function followActions(): void {
    if (actionFrame !== undefined) return;

    const tick = () => {
      actionFrame = undefined;
      relayoutActions();

      if ([...instances.values()].some(inst => inst.action)) actionFrame = requestAnimationFrame(tick);
    };

    actionFrame = requestAnimationFrame(tick);
  }

  function actionName(anchor?: Element, fallback?: string): string {
    const root = anchor?.getRootNode() as Document | ShadowRoot | undefined;
    const labelledBy = anchor?.getAttribute("aria-labelledby")?.split(/\s+/).map(id => root?.getElementById?.(id)?.textContent ?? "").join(" ");
    const labels = anchor && "labels" in anchor ? Array.from((anchor as HTMLInputElement).labels ?? []).map(el => el.textContent).join(" ") : "";
    const editable = anchor?.matches("input, textarea, [contenteditable]");

    const text = anchor?.getAttribute("aria-label") || labelledBy || labels || anchor?.getAttribute("title") ||
      anchor?.getAttribute("placeholder") || (!editable ? anchor?.textContent : "") || fallback || "";

    return text.trim().replace(/\s+/g, " ").slice(0, 40);
  }

  function setResting(inst: Instance, on: boolean): void {
    inst.resting = on;
    inst.el.classList.toggle("rest", on);
    inst.el.classList.toggle("flip", on && restOnRight(inst.restIndex));
  }

  function isHiddenAtRest(inst: Instance): boolean {
    return inst.resting && !inst.hold && (idleCursorOff || inst.el.dataset.primary !== "true");
  }

  function insideViewport(p: { x: number; y: number }): { x: number; y: number } {
    return { x: Math.min(Math.max(p.x, 8), Math.max(8, window.innerWidth - 8)), y: Math.min(Math.max(p.y, 8), Math.max(8, window.innerHeight - 8)) };
  }

  function statusSub(inst: Instance): string {
    const status = inst.status!;

    return status.detail || status.sub || inst.name;
  }

  function renderStatusLabel(inst: Instance): void {
    const status = inst.status!;
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    label.removeAttribute("style");
    inst.labelSize = undefined;
    inst.el.classList.add("stating");
    inst.el.style.setProperty("--s", STATUS_COPY[status.state].color);
    const thinking = status.state === "waiting";
    inst.el.classList.toggle("flip", !thinking && inst.pos.x > window.innerWidth * 0.6);
    paintLabel(inst, status.text, statusSub(inst));
    inst.el.classList.toggle("thinking", thinking);

    if (!thinking) return;
    label.prepend(thinkOrb());
    const p = cursorLabelPosition(inst.pos, { width: label.offsetWidth, height: label.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
    label.style.left = `${p.x - inst.pos.x}px`;
    label.style.top = `${p.y - inst.pos.y}px`;
  }

  const THINK_PRESET = resolvePreset("solving", 20);
  const THINK_INK = "20,20,19";
  const THINK_BOX = 16;

  function thinkOrb(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    canvas.className = "think-orb";
    canvas.width = canvas.height = Math.round(THINK_BOX * dpr);
    const ctx = canvas.getContext("2d");
    const frameOf = MODE_FRAMES[THINK_PRESET.mode];

    if (!ctx || !frameOf) return canvas;
    const k = (dpr * THINK_BOX) / 20;
    const draw = (t: number) => {
      const frame = frameOf(20, t, THINK_PRESET.opts);
      ctx.setTransform(k, 0, 0, k, 0, 0);
      ctx.clearRect(0, 0, 20, 20);

      for (const l of frame.lines) {
        ctx.strokeStyle = `rgba(${THINK_INK},${Math.min(1, (l.a ?? 1) * 1.3) * (1 - l.white * 0.45)})`;
        ctx.lineWidth = l.w * 1.2;
        ctx.beginPath();
        ctx.moveTo(l.x1, l.y1);
        ctx.lineTo(l.x2, l.y2);
        ctx.stroke();
      }

      for (const d of frame.dots) {
        ctx.fillStyle = `rgba(${THINK_INK},${Math.min(1, (d.a ?? 1) * 1.3) * (1 - d.white * 0.45)})`;
        ctx.beginPath();
        ctx.arc(d.x, d.y, d.r * 1.15, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const tick = (now: number) => {
      if (!canvas.isConnected) return;

      if (reducedMotion.matches) {
        draw(0.6);
        reducedMotion.addEventListener("change", () => requestAnimationFrame(tick), { once: true });

        return;
      }
      draw((now / 1000) * THINK_PRESET.speed);
      requestAnimationFrame(tick);
    };

    if (reducedMotion.matches) draw(0.6);
    requestAnimationFrame(tick);

    return canvas;
  }

  function voiceBars(): HTMLSpanElement {
    const bars = document.createElement("span");
    bars.className = "voice-bars";

    for (let i = 0; i < COMPANION_BARS.length; i++) bars.append(document.createElement("i"));

    return bars;
  }

  function renderCompanionLabel(inst: Instance): void {
    const voice = inst.companion!.voice;
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    inst.el.classList.remove("stating", "thinking");
    inst.el.classList.toggle("voicing", !!voice);
    label.removeAttribute("style");
    inst.labelSize = undefined;

    if (!voice) {
      delete inst.el.dataset.voice;
      label.textContent = inst.name;

      return;
    }

    inst.el.dataset.voice = voice;
    const word = document.createElement("span");
    word.className = "action-text";
    word.textContent = COMPANION_WORD[voice];
    label.replaceChildren(voice === "thinking" || voice === "transcribing" ? thinkOrb() : voiceBars(), word);
    placeCompanionLabel(inst);
  }

  function placeCompanionLabel(inst: Instance): void {
    if (!inst.companion?.voice) return;
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    const size = inst.labelSize ??= { width: label.offsetWidth, height: label.offsetHeight };
    const p = cursorLabelPosition(inst.pos, size, { width: window.innerWidth, height: window.innerHeight }, inst.companion.avoid, inst.labelPlacement);
    inst.labelPlacement = p.placement;
    label.style.left = `${p.x - inst.pos.x}px`;
    label.style.top = `${p.y - inst.pos.y}px`;
  }

  function drawCompanionLevel(inst: Instance, level: number): void {
    inst.companion!.level = level;

    if (inst.companion!.voice !== "listening") return;
    const bars = inst.el.querySelectorAll<HTMLElement>(".voice-bars i");
    bars.forEach((bar, i) => { bar.style.height = `${(3 + 9 * Math.min(1, level * 1.6) * COMPANION_BARS[i]!).toFixed(1)}px`; });
  }

  function companionFly(inst: Instance): void {
    cancelFly(inst);
    const from = inst.pos;
    const target = () => inst.companion?.point ?? inst.aim ?? from;
    const first = target();
    inst.aim = first;

    if (Math.hypot(first.x - from.x, first.y - from.y) < 2 || reducedMotion.matches) {
      setPos(inst, first);

      return;
    }

    const ms = Math.round(flightMs(from, first) * 1.5);
    const spring = springFor(ms);
    let s = 0;
    let v = 0;
    let last = performance.now();
    let elapsed = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      elapsed += dt * 1000;
      [s, v] = springStep(s, v, dt, spring);
      const to = target();

      if (!springSettled(s, v) && elapsed < ms * 2) {
        setPos(inst, pointOnArc(from, to, s));
        inst.raf = requestAnimationFrame(tick);
      } else {
        inst.raf = undefined;
        setPos(inst, to);
        placeCompanionLabel(inst);
      }
    };

    inst.raf = requestAnimationFrame(tick);
  }

  function setCompanion(inst: Instance, view: CompanionView | null): void {
    if (!view) {
      if (!inst.companion) return;
      inst.companion = undefined;
      inst.el.classList.remove("companion", "voicing", "quiet", "away");
      delete inst.el.dataset.voice;
      refreshLabel(inst);

      if (inst.visible && !inst.hold) parkNow(inst);

      return;
    }

    if (inst.hold || inst.action?.phase === "active") return;
    const was = inst.companion;
    inst.companion = { point: view.point, voice: view.voice, level: was?.level ?? 0, avoid: view.avoid };
    clearTimeout(inst.parkTimer);

    if (!inst.visible) showAtRest(inst);
    setResting(inst, false);
    inst.el.classList.remove("hidden", "flip");
    inst.el.classList.add("companion");
    inst.el.classList.toggle("quiet", view.quiet === true);
    inst.el.classList.toggle("away", !view.point);

    if (!was || was.voice !== view.voice) refreshLabel(inst);

    if (!view.point) return;

    if (view.fly) companionFly(inst);
    else if (inst.raf === undefined) {
      setPos(inst, view.point);
      placeCompanionLabel(inst);
    }
  }

  function clearStatusTimers(inst: Instance): void {
    if (inst.status?.clearTimer !== undefined) clearTimeout(inst.status.clearTimer);
  }

  function startStatusTimers(inst: Instance): void {
    const status = inst.status!;
    const copy = STATUS_COPY[status.state];
    const hideAfter = status.autoHideMs ?? copy.autoHideMs;

    if (hideAfter !== undefined) {
      status.clearTimer = setTimeout(() => {
        clearStatusInst(inst);
        parkNow(inst);
      }, hideAfter);
    }
  }

  function setStatusInst(inst: Instance, view: CursorStatusView): void {
    const copy = STATUS_COPY[view.state];

    if (!copy) return;
    clearStatusTimers(inst);
    inst.status = {
      state: view.state,
      text: view.text || copy.text,
      detail: view.detail || "",
      sub: copy.sub || "",
      autoHideMs: view.autoHideMs,
    };

    if (!inst.visible) showAtRest(inst);

    if (view.state === "failed" && (!idleCursorOff || !inst.resting)) {
      clearTimeout(inst.parkTimer);
      setResting(inst, false);
    }

    startStatusTimers(inst);

    refreshLabel(inst);
    renderAmbient();
  }

  function clearStatusInst(inst: Instance): void {
    if (!inst.status) return;
    clearStatusTimers(inst);
    inst.status = undefined;
    refreshLabel(inst);
    renderAmbient();
  }

  function cancelFly(inst: Instance): void {
    clearTimeout(inst.flyDelay);
    inst.flyDelay = undefined;

    if (inst.raf !== undefined) {
      cancelAnimationFrame(inst.raf);
      inst.raf = undefined;
    }
  }

  function showAtRest(inst: Instance): void {
    const home = homeFor(inst.restIndex, inst.el.dataset.primary === "true");
    setPos(inst, home);
    setResting(inst, true);
    inst.el.classList.remove("hidden");
    inst.visible = true;
  }

  function flyTo(inst: Instance, to: { x: number; y: number }): number {
    cancelFly(inst);
    inst.aim = to;
    const from = inst.pos;
    const dist = Math.hypot(to.x - from.x, to.y - from.y);

    if (dist < 2 || reducedMotion.matches) {
      setPos(inst, to);

      if (inst.action) inst.action.arrived = true;

      return 0;
    }

    const ms = flightMs(from, to);
    const spring = springFor(ms);
    let s = 0;
    let v = 0;
    let last = performance.now();
    let elapsed = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      elapsed += dt * 1000;
      [s, v] = springStep(s, v, dt, spring);
      setPos(inst, pointOnArc(from, to, s));

      if (!springSettled(s, v) && elapsed < ms * 2) inst.raf = requestAnimationFrame(tick);
      else {
        inst.raf = undefined;

        if (inst.action) inst.action.arrived = true;
        setPos(inst, to);
      }
    };

    inst.raf = requestAnimationFrame(tick);

    return ms;
  }

  function schedulePark(inst: Instance, delay = PARK_AFTER_MS): void {
    clearTimeout(inst.parkTimer);
    inst.parkTimer = setTimeout(() => parkNow(inst), delay);
  }

  function scheduleSettle(inst: Instance, delay = PARK_AFTER_MS): void {
    clearTimeout(inst.parkTimer);
    inst.parkTimer = setTimeout(() => afterLabelFades(inst, () => clearDoneAction(inst)), delay);
  }

  function clearDoneAction(inst: Instance): void {
    if (inst.action?.phase === "done") clearAction(inst);
  }

  function finishPark(inst: Instance): void {
    clearDoneAction(inst);
    const home = homeFor(inst.restIndex, inst.el.dataset.primary === "true");
    setResting(inst, true);
    if (isHiddenAtRest(inst)) {
      cancelFly(inst);
      setPos(inst, home);

      return;
    }
    flyTo(inst, home);
  }

  function parkNow(inst: Instance): void {
    clearTimeout(inst.parkTimer);
    afterLabelFades(inst, () => finishPark(inst));
  }

  function afterLabelFades(inst: Instance, then: () => void): void {
    if (inst.action?.phase === "active" || inst.hold) return;
    if (!inst.action || reducedMotion.matches) { then(); return; }

    const actionId = inst.action.id;
    const label = inst.el.querySelector<HTMLDivElement>(".label")!;
    inst.labelAnimation?.cancel();
    const animation = label.animate(
      [{ opacity: 1, transform: "translateY(0)" }, { opacity: 0, transform: "translateY(-3px)" }],
      { duration: 200, easing: "ease-out", fill: "forwards" },
    );
    inst.labelAnimation = animation;
    animation.onfinish = () => {
      if (inst.labelAnimation !== animation || inst.action?.id !== actionId) return;
      then();
    };
  }

  function spawnRipple(x: number, y: number, cls: string, color: string): void {
    const ripple = document.createElement("div");
    ripple.className = cls;
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    ripple.style.borderColor = color;
    ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
    rippleLayer!.appendChild(ripple);
  }

  function spawnHighlight(inst: Instance, rect: SideAgentRect): void {
    const bounds = highlightBounds(rect, HIGHLIGHT_PAD);

    if (!bounds) return;
    ensureDom();

    if (inst.highlightEl) {
      inst.highlightEl.remove();
      inst.highlightEl = undefined;
    }

    const el = document.createElement("div");
    el.className = "highlight";
    el.style.setProperty("--c", inst.color);
    el.style.left = `${bounds.left}px`;
    el.style.top = `${bounds.top}px`;
    el.style.width = `${bounds.width}px`;
    el.style.height = `${bounds.height}px`;

    const remove = () => {
      el.remove();

      if (inst.highlightEl === el) {
        inst.highlightEl = undefined;
      }
    };

    el.addEventListener("animationend", remove, { once: true });
    setTimeout(remove, 1900);
    inst.highlightEl = el;
    highlightLayer!.appendChild(el);
  }

  function resolveAnchor(rect: SideAgentRect, target?: string): Element | null {
    if (target) {
      const el = window.__sideagent?.dom?.resolve?.(target);

      if (el) return el;
    }

    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;

    return document.elementFromPoint(cx, cy);
  }

  function applyMarkBox(
    el: HTMLDivElement,
    rect: SideAgentRect,
    pad: number,
    label?: string,
  ): void {
    const box = viewportRectToDocumentBox(rect, window.scrollX, window.scrollY, pad);

    if (!box) return;
    el.style.left = `${box.x}px`;
    el.style.top = `${box.y}px`;
    el.style.width = `${box.width}px`;
    el.style.height = `${box.height}px`;
    const labelEl = el.querySelector(".mark-label");

    if (labelEl && label) {
      labelEl.classList.toggle("below", markLabelPlacement(rect.y) === "below");
    }
  }

  function armHoldLabel(inst: Instance, actions: MarkAction[]): void {
    const labelEl = inst.el.querySelector<HTMLDivElement>(".label");

    if (!labelEl) return;
    inst.el.classList.remove("stating");
    labelEl.replaceChildren();
    const prompt = document.createElement("span");
    prompt.className = "hold-prompt";
    prompt.textContent = "要做这一步吗？";
    labelEl.appendChild(prompt);
    inst.el.dataset.armed = "1";

    for (const action of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `hold-action ${action.id}`;
      btn.dataset.action = action.id;
      btn.textContent = action.label;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();

        if (inst.el.dataset.armed === "0") return;
        inst.el.dataset.armed = "0";

        for (const b of labelEl.querySelectorAll("button")) b.disabled = true;

        try {
          chrome.runtime.sendMessage({ type: "mark_action", action: action.id }, () => {
            void chrome.runtime.lastError;
          });
        } catch {
        }
      });
      labelEl.appendChild(btn);
    }
  }

  function releaseHoldInst(inst: Instance): void {
    const hold = inst.hold;

    if (!hold) return;
    inst.hold = undefined;
    clearTimeout(inst.pressTimer);
    inst.el.classList.remove("pressing", "holding", "guiding");
    delete inst.el.dataset.armed;

    if (hold.mark) removeMark(hold.mark);
    refreshLabel(inst);
    renderAmbient();
  }

  function holdPoint(r: SideAgentRect, corner?: boolean): { x: number; y: number } {
    return corner ? { x: Math.round(r.x + r.width - 6), y: Math.round(r.y + r.height - 6) } : { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }

  function holdInst(
    inst: Instance,
    x: number,
    y: number,
    actions: MarkAction[] | null,
    target?: string,
    anchorMark?: HTMLDivElement | null,
    guideAnchor?: Element,
  ): void {
    releaseHoldInst(inst);

    if (inst.action) clearAction(inst);
    clearTimeout(inst.parkTimer);
    clearTimeout(inst.pressTimer);

    if (!inst.visible) showAtRest(inst);
    setResting(inst, false);
    inst.el.classList.remove("hidden");
    inst.visible = true;
    const name = inst.el.querySelector(".label")?.textContent ?? "";
    inst.hold = {
      point: { x, y },
      target,
      anchor: guideAnchor ?? resolveAnchor({ x: x - 1, y: y - 1, width: 2, height: 2 }, target),
      name,
      mark: anchorMark ?? undefined,
      corner: guideAnchor ? true : undefined,
    };

    if (actions) {
      armHoldLabel(inst, actions);
      inst.el.classList.add("pressing", "holding");
    } else inst.el.classList.add("guiding");
    renderAmbient();
    flyTo(inst, { x, y });
  }

  const tutorGuide = createTutorGuide<Instance>({
    reducedMotion,
    guideCanvas: () => guideCanvas,
    actionName,
    holdPoint,
    holdAt: (inst, point, target, el) => holdInst(inst, point.x, point.y, null, target, null, el),
    releaseHold: releaseHoldInst,
    hideCursor: hide,
    finishPark,
    scheduleSettle,
    isHoldingCorner: (inst) => Boolean(inst.hold?.corner),
    spawnMark: (inst, rect, label, target, options, node) => spawnMark(inst, rect, label, target, options, node),
    removeMark,
    frameOfMark: (el) => {
      const m = liveMarks.find((x) => x.el === el);

      return m?.frame ? { frame: m.frame, seed: m.seed ?? 1 } : null;
    },
  });

  function spawnMark(
    inst: Instance,
    rect: SideAgentRect,
    label?: string,
    target?: string,
    options?: MarkOptions,
    observedNode?: Node | Range,
    explainText = false,
  ): HTMLDivElement | null {
    const opts = { ...defaultMarkOptions, ...options };
    const anchor = observedNode ?? resolveAnchor(rect, target);
    const textRange = explainText ? textMarkRange(anchor) : null;
    const isSketch = !textRange && opts.style === "sketch";
    const motion = opts.motion ?? "grow";
    const pad = isSketch ? 10 : MARK_PAD;
    const box = viewportRectToDocumentBox(rect, window.scrollX, window.scrollY, pad);

    if (!box) return null;
    ensureMarksDom();
    const el = document.createElement("div");
    el.className = textRange ? "mark text" : isSketch ? `mark sketch ${motion === "boil" ? "boil" : "grow"}` : "mark";
    const node = anchor instanceof Range ? anchor.commonAncestorContainer : anchor;
    const element = node instanceof Element ? node : node?.parentElement;
    if (element) el.style.setProperty("--mark-ink", getComputedStyle(element).color);
    el.classList.toggle("guidance", !explainText);
    el.style.setProperty("--c", inst.color);

    const seed = opts.seed ?? (Math.floor(Math.random() * 1000000) + 1);

    const targetBox = { x: pad, y: pad, w: rect.width, h: rect.height };
    let frame = targetBox;

    if (isSketch) {
      const svg = svgEl("svg", { class: motion === "boil" ? "sketch-svg" : "sketch-svg anim-stroke-grow", style: "left:0;top:0;width:100%;height:100%;" });

      if (motion === "boil") {
        [0, 1, 2].forEach((i) => svg.appendChild(svgEl("path", { class: `boil-path sketch-frame-path frame-${i}`, "data-i": i })));
      } else svg.appendChild(svgEl("path", { class: "sketch-frame-path" }));

      el.replaceChildren(svg);
      frame = drawSketchPaths(el, targetBox, seed);

      if (motion === "grow") guideCanvas?.syncStrokeDraw(svg, true);

      if (label) {
        const markLabel = document.createElement("div");
        markLabel.className = "mark-label sketch-label";
        el.appendChild(markLabel);
      }
    } else {
      if (label) {
        const markLabel = document.createElement("div");
        markLabel.className = "mark-label";
        el.appendChild(markLabel);
      }
    }

    const labelEl = label ? el.querySelector<HTMLElement>(".mark-label") : null;

    if (labelEl && label) labelEl.textContent = label;
    applyMarkBox(el, rect, pad, label);
    marksLayer!.appendChild(el);

    if (textRange) drawTextMark(el, textRange);
    if (labelEl && isSketch) placeSketchLabel(el, labelEl, frame);
    liveMarks.push({
      el,
      anchor: observedNode ? null : resolveAnchor(rect, target),
      observedNode,
      textRange: textRange ?? undefined,
      target,
      pad,
      label,
      options: opts,
      seed,
      drawn: isSketch ? { w: rect.width, h: rect.height } : undefined,
      frame: isSketch ? frame : undefined,
    });

    return el;
  }

  function textMarkRange(node: Node | Range | null): Range | null {
    if (!node) return null;
    if (node instanceof Range) return node.cloneRange();
    const element = node instanceof Element ? node : node.parentElement;
    if (!element || element.closest('button,a,input,textarea,select,[role="button"],[contenteditable="true"]')) return null;
    if (node.nodeType !== Node.TEXT_NODE && !element.matches('p,li,blockquote,h1,h2,h3,h4,h5,h6,span')) return null;
    if (element.querySelector('button,input,textarea,select,[role="button"]')) return null;
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.toString().trim() ? range : null;
  }

  function drawTextMark(el: HTMLElement, range: Range): void {
    const origin = el.getBoundingClientRect();
    const lines: Array<{ left: number; right: number; top: number; bottom: number }> = [];
    for (const rect of Array.from(range.getClientRects())) {
      if (!rect.width || !rect.height) continue;
      const line = lines.find(r => Math.abs(r.bottom - rect.bottom) < 3 && rect.left <= r.right + 2 && rect.right >= r.left - 2);
      if (line) { line.left = Math.min(line.left, rect.left); line.right = Math.max(line.right, rect.right); line.top = Math.min(line.top, rect.top); line.bottom = Math.max(line.bottom, rect.bottom); }
      else lines.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    }
    const label = el.querySelector<HTMLElement>('.mark-label');
    if (label) {
      const bounds = range.getBoundingClientRect();
      label.style.left = `${bounds.left - origin.left}px`;
      label.style.top = `${bounds.bottom - origin.top + 4}px`;
    }
    el.querySelectorAll('.mark-stroke').forEach(stroke => stroke.remove());
    for (const line of lines) {
      const stroke = document.createElement('span');
      stroke.className = 'mark-stroke';
      const height = Math.max(3, Math.min(7, (line.bottom - line.top) * .24));
      Object.assign(stroke.style, { left: `${line.left - origin.left}px`, top: `${line.bottom - origin.top - height}px`, width: `${line.right - line.left}px`, height: `${height}px` });
      el.prepend(stroke);
    }
  }

  function drawSketchPaths(el: HTMLElement, targetBox: { x: number; y: number; w: number; h: number }, seed: number) {
    const paths = [...el.querySelectorAll<SVGPathElement>(".sketch-frame-path")];
    const boil = paths.length > 1;
    let frame = targetBox;

    paths.forEach((path, i) => {
      const outline = sketchFrame(targetBox, boil ? { seed, roughness: GUIDE_ROUGHNESS, boil: 0.45, boilSeed: seed + (i + 1) * 7919 } : { seed, roughness: GUIDE_ROUGHNESS });
      frame = outline.frame;
      path.setAttribute("d", outline.d);
    });

    return frame;
  }

  function onPageContent(v: { x: number; y: number; w: number; h: number }): boolean {
    const painted = document.elementsFromPoint(v.x + v.w / 2, v.y + v.h / 2).find((e) => {
      if (e === marksHost || marksHost?.contains(e) || e === host) return false;
      const cs = getComputedStyle(e);

      return e === document.documentElement || e === document.body || /^(IMG|VIDEO|CANVAS|SVG|INPUT|BUTTON|TEXTAREA|SELECT)$/i.test(e.tagName)
        || cs.backgroundImage !== "none" || !/rgba\(.*,\s*0\)$|transparent/.test(cs.backgroundColor);
    });

    return !!painted && painted !== document.documentElement && painted !== document.body;
  }

  function placeSketchLabel(el: HTMLElement, labelEl: HTMLElement, frame: { x: number; y: number; w: number; h: number }): void {
    labelEl.style.display = "";
    const size = labelEl.getBoundingClientRect();
    const originX = (parseFloat(el.style.left) || 0) - window.scrollX;
    const originY = (parseFloat(el.style.top) || 0) - window.scrollY;
    type Position = { left: number; top: number };
    const clamp = (p: Position): Position => ({
      left: Math.max(4 - originX, Math.min(p.left, innerWidth - 4 - size.width - originX)),
      top: Math.max(4 - originY, Math.min(p.top, innerHeight - 4 - size.height - originY)),
    });
    const clear = (p: Position) => {
      const overlaps = p.left < frame.x + frame.w && p.left + size.width > frame.x && p.top < frame.y + frame.h && p.top + size.height > frame.y;
      return !overlaps && !coversControl({ x: originX + p.left, y: originY + p.top, w: size.width, h: size.height });
    };
    const candidates = [
      { left: frame.x + frame.w + 8, top: frame.y + (frame.h - size.height) / 2 },
      { left: frame.x, top: frame.y + frame.h + 6 },
      { left: frame.x, top: frame.y - size.height - 6 },
      { left: frame.x - size.width - 8, top: frame.y + (frame.h - size.height) / 2 },
    ].map(clamp);
    const at = candidates.find(clear);

    if (!at) {
      const fallback = placeGuideBubble(
        frame,
        { w: Math.max(48, size.width || 120), h: Math.max(24, size.height || 28) },
        { x: -originX, y: -originY, w: innerWidth, h: innerHeight },
        [],
        { margin: 8 },
      );
      labelEl.style.left = `${fallback.left}px`;
      labelEl.style.top = `${fallback.top}px`;

      return;
    }

    labelEl.style.left = `${at.left}px`;
    labelEl.style.top = `${at.top}px`;
  }

  function removeMark(el: HTMLDivElement): void {
    const at = liveMarks.findIndex((mark) => mark.el === el);

    if (at >= 0) liveMarks.splice(at, 1);
    el.remove();
  }

  function stopReplayInst(inst: Instance): void {
    inst.replayGen = (inst.replayGen ?? 0) + 1;
    cancelFly(inst);
    clearTimeout(inst.replayTimer);
  }

  function waitReplay(inst: Instance, ms: number): Promise<void> {
    return new Promise((resolve) => {
      clearTimeout(inst.replayTimer);
      inst.replayTimer = setTimeout(resolve, Math.max(0, ms));
    });
  }

  async function runReplay(
    inst: Instance,
    points: Array<{ x: number; y: number; click: boolean }>,
  ): Promise<void> {
    const gen = (inst.replayGen ?? 0) + 1;
    inst.replayGen = gen;
    cancelFly(inst);
    clearTimeout(inst.parkTimer);

    if (!inst.visible) showAtRest(inst);
    setResting(inst, false);
    inst.el.classList.remove("hidden");
    inst.visible = true;

    for (const p of points) {
      if (inst.replayGen !== gen) return;

      if (
        p.x - window.scrollX < 8 ||
        p.y - window.scrollY < 8 ||
        p.x - window.scrollX > window.innerWidth - 8 ||
        p.y - window.scrollY > window.innerHeight - 8
      ) {
        window.scrollTo(Math.max(0, p.x - window.innerWidth / 2), Math.max(0, p.y - window.innerHeight / 2));
      }

      const to = { x: p.x - window.scrollX, y: p.y - window.scrollY };
      const ms = flyTo(inst, to);
      await waitReplay(inst, ms);

      if (inst.replayGen !== gen) return;

      if (p.click) {
        spawnRipple(to.x, to.y, "ripple", inst.color);
        spawnRipple(to.x, to.y, "ripple r2", inst.color);
        inst.el.classList.add("pressing");
        clearTimeout(inst.pressTimer);
        inst.pressTimer = setTimeout(() => inst.el.classList.remove("pressing"), 160);
        await waitReplay(inst, 180);
      }
    }

    if (inst.replayGen === gen) schedulePark(inst);
  }

  function showUserControl(view?: ControlView): void {
    pageControl = view ?? {};
    renderAmbient();
  }

  function hideUserControl(): void {
    clearHandoff();
    pageControl = null;
    renderAmbient();
  }

  const HANDOFF_COLOR = "#d2602a";

  const HANDOFF_INNER_FIELD = "input:not([type=button],[type=submit],[type=reset],[type=image],[type=hidden]),textarea,select,[contenteditable]:not([contenteditable=false])";

  interface HandoffMark { el: HTMLDivElement; node: Element; control: Element; kind: "field" | "button"; name: string; phase: "untouched" | "touched" | "done" }

  let handoffMarks: HandoffMark[] = [];
  let handoffListening = false;

  function isHandoffField(el: Element): boolean {
    if (el instanceof HTMLInputElement) return !["button", "submit", "reset", "image"].includes(el.type);

    return el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el instanceof HTMLElement && el.isContentEditable);
  }

  function handoffKind(node: Element): { kind: "field" | "button"; control: Element } {
    if (isHandoffField(node) || node instanceof HTMLIFrameElement) return { kind: "field", control: node };

    if (node.matches("button,a,input,[role=button]")) return { kind: "button", control: node };
    const inner = node.querySelector(HANDOFF_INNER_FIELD);

    return inner ? { kind: "field", control: inner } : { kind: "button", control: node };
  }

  function isHandoffFilled(el: Element): boolean {
    if (el instanceof HTMLIFrameElement) return false;

    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) return el.checked;

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el.value.trim() !== "";

    return (el.textContent ?? "").trim() !== "";
  }

  function addHandoffMark(inst: Instance, rect: SideAgentRect, target: string, options?: MarkOptions, observedNode?: Node): void {
    if (!pageControl) return;
    const node = observedNode instanceof Element ? observedNode : resolveAnchor(rect, target);

    if (!node || handoffMarks.some((m) => m.node === node)) return;
    const { kind, control } = handoffKind(node);
    const el = spawnMark(inst, rect, undefined, target, { ...options, style: "sketch" }, observedNode);

    if (!el) return;
    el.style.setProperty("--c", HANDOFF_COLOR);
    el.classList.add("handoff");
    handoffMarks.push({ el, node, control, kind, name: actionName(control) || actionName(node), phase: "untouched" });

    if (!handoffListening) {
      handoffListening = true;
      window.addEventListener("input", onHandoffInput, true);
      window.addEventListener("change", onHandoffInput, true);
      window.addEventListener("click", onHandoffClick, true);
    }
  }

  function coversControl(r: { x: number; y: number; w: number; h: number }): boolean {
    for (let i = 0; i <= 4; i++) {
      for (let j = 0; j <= 2; j++) {
        const hit = document.elementsFromPoint(r.x + 1 + ((r.w - 2) * i) / 4, r.y + 1 + ((r.h - 2) * j) / 2).find((e) => !e.closest(`[${OVERLAY_ATTR}]`));

        if (hit?.closest("input,textarea,select,button,a,iframe,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[contenteditable=true]")) return true;
      }
    }

    return false;
  }

  function placeHandoffLabel(m: HandoffMark, labelEl: HTMLElement, frame: { x: number; y: number; w: number; h: number }): void {
    const size = labelEl.getBoundingClientRect();
    const label = { w: size.width, h: size.height };
    const originX = (parseFloat(m.el.style.left) || 0) - window.scrollX;
    const originY = (parseFloat(m.el.style.top) || 0) - window.scrollY;
    type Box = { x: number; y: number; w: number; h: number };
    const toView = (b: Box) => ({ x: originX + b.x, y: originY + b.y, w: b.w, h: b.h });
    const inView = (b: Box) => {
      const v = toView(b);

      return v.x >= 4 && v.y >= 0 && v.x + v.w <= window.innerWidth - 4 && v.y + v.h <= window.innerHeight;
    };
    const adjacent = (b: Box) => (b.x < frame.x + frame.w && b.x + b.w > frame.x) || (b.y < frame.y + frame.h && b.y + b.h > frame.y);
    const others = handoffMarks.filter((o) => o !== m && o.phase !== "done");
    const hits = (rects: DOMRect[], v: Box) => rects.some((r) => Math.min(r.right, v.x + v.w) > Math.max(r.left, v.x) && Math.min(r.bottom, v.y + v.h) > Math.max(r.top, v.y));
    const rings = others.map((o) => o.el.getBoundingClientRect());
    const labels = others.flatMap((o) => o.el.querySelector(".mark-label")?.getBoundingClientRect() ?? []);
    const best = (b: Box) => adjacent(b) && !hits(labels, toView(b)) && onPageContent(toView(b)) && !coversControl(toView(b)) && !hits(rings, toView(b));
    let at = sketchLabelPosition(frame, label, { inView, clear: best });

    if (!best({ x: at.left, y: at.top, ...label })) at = sketchLabelPosition(frame, label, { inView, clear: (b) => adjacent(b) && !hits(labels, toView(b)) && onPageContent(toView(b)) });
    labelEl.style.left = `${Math.max(4 - originX, Math.min(at.left, window.innerWidth - 4 - size.width - originX))}px`;
    labelEl.style.top = `${Math.max(4 - originY, Math.min(at.top, window.innerHeight - 4 - size.height - originY))}px`;
    const placed = labelEl.getBoundingClientRect();
    if (coversControl({ x: placed.x, y: placed.y, w: placed.width, h: placed.height })) placeSketchLabel(m.el, labelEl, frame);
  }

  function setHandoffLabel(m: HandoffMark, text: string | undefined): void {
    const live = liveMarks.find((l) => l.el === m.el);
    const current = m.el.querySelector<HTMLElement>(".mark-label");

    if (!live || (current?.textContent ?? undefined) === text) return;
    current?.remove();
    live.label = text;

    if (!text) return;
    const labelEl = document.createElement("div");
    labelEl.className = "mark-label sketch-label";
    labelEl.textContent = text;
    m.el.appendChild(labelEl);
    placeHandoffLabel(m, labelEl, drawSketchPaths(m.el, { x: live.pad, y: live.pad, w: live.drawn?.w ?? 0, h: live.drawn?.h ?? 0 }, live.seed ?? 1));
  }

  function syncHandoff(): void {
    for (const m of handoffMarks) {
      if (m.kind === "field" && m.phase !== "untouched") m.phase = isHandoffFilled(m.control) ? "done" : "touched";
      m.el.classList.toggle("faded", m.phase === "done");
    }

    const left = handoffMarks.filter((m) => m.kind === "field" && m.phase !== "done");
    const names = left.map((m) => m.name).filter(Boolean);
    const anyField = handoffMarks.some((m) => m.kind === "field");

    for (const m of handoffMarks) if (m.kind === "button") setHandoffLabel(m, anyField ? "填完点这里" : "点这里");

    for (const m of handoffMarks) if (m.kind === "field") setHandoffLabel(m, m === left[0] ? (names.length ? `你来填 · ${names.join("、")}` : "你来填") : undefined);
  }

  function onHandoffInput(event: Event): void {
    if (!event.isTrusted) return;
    const path = event.composedPath();

    for (const m of handoffMarks) if (m.kind === "field" && path.includes(m.node)) m.phase = "touched";
    syncHandoff();
  }

  function onHandoffClick(event: MouseEvent): void {
    if (!event.isTrusted) return;
    const path = event.composedPath();
    let hit = false;

    for (const m of handoffMarks) {
      if (m.kind === "button" && m.phase !== "done" && path.includes(m.node)) { m.phase = "done"; hit = true; }
    }

    if (hit) syncHandoff();
  }

  function placeHandoffLabels(): void {
    if (!pageControl) { clearHandoff(); return; }
    const first = handoffMarks.find((m) => m.kind === "field") ?? handoffMarks[0];

    first?.node.scrollIntoView({ block: "nearest" });
    syncHandoff();
  }

  function clearHandoff(): void {
    if (handoffListening) {
      handoffListening = false;
      window.removeEventListener("input", onHandoffInput, true);
      window.removeEventListener("change", onHandoffInput, true);
      window.removeEventListener("click", onHandoffClick, true);
    }

    for (const m of handoffMarks) removeMark(m.el);
    handoffMarks = [];
  }

  function hide(inst: Instance): void {
    stopReplayInst(inst);
    cancelFly(inst);
    gazeOff(inst);
    clearTimeout(inst.parkTimer);
    releaseHoldInst(inst);
    clearStatusInst(inst);

    if (inst.action) clearAction(inst);
    inst.el.classList.add("hidden");
    inst.el.classList.remove("pressing", "rest", "flip");
    inst.visible = false;
    inst.resting = true;

    if (inst.highlightEl) {
      inst.highlightEl.remove();
      inst.highlightEl = undefined;
    }
  }

  function playMotion(el: Element, keyframes: Keyframe[], duration: number, easing: string): Promise<void> {
    const ms = reducedMotion.matches ? D_MICRO : duration;
    const anim = el.animate(keyframes, { duration: ms, easing: reducedMotion.matches ? E_EXIT : easing, fill: "forwards" });

    return anim.finished.then(() => { anim.commitStyles(); anim.cancel(); }).catch(() => { anim.cancel(); });
  }

  let pointCapEl: HTMLSpanElement | null = null;

  function showInspect(rect: SideAgentRect, caption: string, color: string, point = false): void {
    ensureDom();
    pointCapEl?.remove();
    pointCapEl = null;
    const bounds = highlightBounds(rect, HIGHLIGHT_PAD);

    if (!bounds || !highlightLayer) return;
    inspectEl?.remove();
    inspectEl = document.createElement("div");
    inspectEl.className = "inspect";
    inspectEl.style.setProperty("--c", color);
    inspectEl.style.left = `${bounds.left}px`;
    inspectEl.style.top = `${bounds.top}px`;
    inspectEl.style.width = `${bounds.width}px`;
    inspectEl.style.height = `${bounds.height}px`;
    const cap = document.createElement("span");
    cap.className = "cap";
    if (!point) cap.textContent = caption;
    inspectEl.append(cap);
    if (point) inspectEl.classList.add("point");
    highlightLayer.append(inspectEl);

    if (point && caption) {
      const tag = document.createElement("span");
      tag.className = "point-cap";
      tag.textContent = caption;
      highlightLayer.append(tag);
      const vw = document.documentElement.clientWidth || window.innerWidth, vh = window.innerHeight, gap = 8;
      const r = { left: bounds.left, top: bounds.top, right: bounds.left + bounds.width, bottom: bounds.top + bounds.height };
      const markLabels = liveMarks.flatMap((m) => { const l = m.el.querySelector<HTMLElement>(".mark-label"); return l && l.style.display !== "none" ? [l.getBoundingClientRect()] : []; });
      const overLabel = (x: number, y: number, w: number, h: number) => markLabels.some((l) => Math.min(l.right, x + w) > Math.max(l.left, x) && Math.min(l.bottom, y + h) > Math.max(l.top, y));
      const fits = (x: number, y: number, w: number, h: number) => x >= 4 && y >= 4 && x + w <= vw - 4 && y + h <= vh - 4 && !coversControl({ x, y, w, h }) && !overLabel(x, y, w, h);
      const place = (): boolean => {
        const w = tag.offsetWidth, h = tag.offsetHeight, midY = r.top + bounds.height / 2 - h / 2;
        const spots: Array<[number, number]> = [[r.right + gap, midY], [r.left - gap - w, midY], [r.left, r.bottom + gap], [r.right - w, r.bottom + gap], [r.left, r.top - gap - h], [r.right - w, r.top - gap - h]];
        const spot = spots.find(([x, y]) => fits(x, y, w, h));

        if (!spot) return false;
        tag.style.left = `${spot[0]}px`;
        tag.style.top = `${spot[1]}px`;

        return true;
      };

      if (!place()) {
        tag.textContent = "在这里";
        tag.classList.add("small");
        if (!place()) tag.style.display = "none";
      }
      tag.getBoundingClientRect();
      tag.classList.add("on");
      pointCapEl = tag;
    }
    inspectEl.getBoundingClientRect();
    inspectEl.classList.add("on");
  }

  function clearInspectOverlay(): Promise<void> {
    const el = inspectEl;
    pointCapEl?.remove();
    pointCapEl = null;

    if (!el) return Promise.resolve();
    el.classList.add("out");
    el.classList.remove("on");

    return playMotion(el, [{ opacity: 1 }, { opacity: 0 }], D_MICRO, E_EXIT).finally(() => {
      el.remove();
      if (inspectEl === el) inspectEl = null;
    });
  }

  const GAZE_DWELL_MS = 300;
  const GAZE_MAX_STOPS = 12;
  const GAZE_REST_MS = 10_000;
  const GAZE_PAD = 6;

  type GazeBox = { left: number; top: number; width: number; height: number };

  function ensureGaze(inst: Instance): HTMLDivElement {
    ensureDom();

    if (inst.gazeEl?.isConnected) return inst.gazeEl;
    const el = document.createElement("div");
    el.className = "gaze";
    el.style.setProperty("--c", inst.color);
    highlightLayer!.appendChild(el);
    inst.gazeEl = el;

    return el;
  }

  function placeGaze(el: HTMLDivElement, b: GazeBox, jump = false): void {
    if (jump) el.classList.add("jump");
    el.style.left = `${b.left}px`;
    el.style.top = `${b.top}px`;
    el.style.width = `${b.width}px`;
    el.style.height = `${b.height}px`;

    if (jump) {
      el.getBoundingClientRect();
      el.classList.remove("jump");
    }
  }

  function stopGazeMotion(inst: Instance): void {
    for (const t of inst.gazeTimers ?? []) clearTimeout(t);
    inst.gazeTimers = [];
  }

  function gazeAt(inst: Instance, rects: SideAgentRect[]): void {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const stops = rects
      .filter((r) => r.width > 0 && r.height > 0 && r.x < vw && r.y < vh && r.x + r.width > 0 && r.y + r.height > 0)
      .slice(0, GAZE_MAX_STOPS)
      .map((r) => highlightBounds(r, GAZE_PAD))
      .filter((b): b is GazeBox => b !== null);

    if (stops.length === 0) return;
    stopGazeMotion(inst);
    inst.gazeConvergeUntil = undefined;
    const el = ensureGaze(inst);
    const fresh = !el.classList.contains("on");
    el.classList.remove("rest", "converge");
    placeGaze(el, stops[0]!, fresh);
    el.classList.add("on");

    stops.slice(1).forEach((b, i) => {
      inst.gazeTimers!.push(setTimeout(() => placeGaze(el, b), GAZE_DWELL_MS * (i + 1)));
    });
  }

  function gazeRest(inst: Instance): void {
    const el = inst.gazeEl;

    if (!el?.classList.contains("on")) return;
    el.classList.add("rest");
    inst.gazeTimers = [...(inst.gazeTimers ?? []), setTimeout(() => gazeOff(inst), GAZE_REST_MS)];
  }

  function gazeOff(inst: Instance): void {
    stopGazeMotion(inst);
    inst.gazeConvergeUntil = undefined;
    const el = inst.gazeEl;

    if (!el) return;
    inst.gazeEl = undefined;
    el.classList.remove("on");
    setTimeout(() => el.remove(), D_STATE + 40);
  }

  function gazeConverge(inst: Instance, rect: SideAgentRect): void {
    const el = inst.gazeEl;
    const b = highlightBounds(rect, HIGHLIGHT_PAD);

    if (!el?.classList.contains("on") || !b) return;
    stopGazeMotion(inst);
    el.classList.remove("rest");
    el.classList.add("converge");
    placeGaze(el, b);

    if (reducedMotion.matches) {
      gazeOff(inst);

      return;
    }
    inst.gazeConvergeUntil = performance.now() + D_LAYOUT;
    inst.gazeTimers!.push(setTimeout(() => gazeOff(inst), D_LAYOUT + D_STATE));
  }

  async function leaveTowardPanel(inst: Instance): Promise<void> {
    if (!inst.visible && inst.el.classList.contains("hidden")) return;

    await playMotion(inst.el, [
      { transform: inst.el.style.transform || "translate(0, 0)", opacity: 1 },
      { transform: `${inst.el.style.transform || "translate(0, 0)"} translateX(12px)`, opacity: 0 },
    ], D_MICRO, E_EXIT);
    hide(inst);
    inst.el.style.removeProperty("opacity");
  }

  async function returnFromPanel(inst: Instance): Promise<void> {
    if (idleCursorOff) {
      const home = homeFor(inst.restIndex, inst.el.dataset.primary === "true");
      cancelFly(inst);
      setPos(inst, home);
      setResting(inst, true);

      return;
    }
    showAtRest(inst);
    const current = inst.el.style.transform || "translate(0, 0)";

    await playMotion(inst.el, [
      { transform: `${current} translateX(12px)`, opacity: 0 },
      { transform: current, opacity: 1 },
    ], D_LAYOUT, E_MOVE);
  }

  const activeMembers = new Set<string>();

  const USER_MOVE_PX = 6;
  const USER_IDLE_MS = 1100;
  let userIdle: ReturnType<typeof setTimeout> | undefined;
  let userSettle: ReturnType<typeof setTimeout> | undefined;
  let expected: Array<{ x: number; y: number; at: number }> = [];
  let userAnchor: { x: number; y: number } | null = null;

  function onUserPointer(e: PointerEvent): void {
    const now = Date.now();
    expected = expected.filter(p => now - p.at < 3000);
    const near = (p?: { x: number; y: number }) => !!p && Math.abs(p.x - e.clientX) <= 6 && Math.abs(p.y - e.clientY) <= 6;

    if (expected.some(near)) return;

    for (const inst of instances.values()) {
      if (near(inst.aim) || near(inst.pos)) return;
    }

    const at = { x: e.clientX, y: e.clientY };
    clearTimeout(userSettle);
    userSettle = setTimeout(() => { userAnchor = at; }, USER_IDLE_MS);

    const anchor = userAnchor;
    const moved = !!anchor && Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > USER_MOVE_PX;

    if (e.type !== "pointerdown" && !moved) {
      if (!anchor) userAnchor = at;

      return;
    }

    userAnchor = at;

    if (!host?.classList.contains("user-active")) host?.classList.add("user-active");
    clearTimeout(userIdle);
    userIdle = setTimeout(() => host?.classList.remove("user-active"), USER_IDLE_MS);
  }

  function watchUser(on: boolean): void {
    if (on) {
      window.addEventListener("pointermove", onUserPointer, { capture: true, passive: true });
      window.addEventListener("pointerdown", onUserPointer, { capture: true, passive: true });

      return;
    }

    window.removeEventListener("pointermove", onUserPointer, { capture: true });
    window.removeEventListener("pointerdown", onUserPointer, { capture: true });
    userAnchor = null;
    clearTimeout(userSettle);
    clearTimeout(userIdle);
    host?.classList.remove("user-active");
  }

  function watchActivePage(): void {
    if (activeMembers.size) ensureDom();
    watchUser(activeMembers.size > 0);
  }

  type ControlView = { status?: string; sub?: string; ask?: string; action?: string; actionEnabled?: boolean; members?: Array<{ id: string; initial: string; color: string }> };

  const VERB = { click: "点", fill: "填", hover: "看" } as const;
  const ACTION_NAME = /^(加入|添加|提交|保存|发送|确认|确定|登录|注册|搜索|购买|下单|结算|支付|删除|移除|取消|关注|收藏|预订|领取|上传|下载|分享|复制|发布|申请|报名|订阅|预约)/;

  let remoteMembers: CrossPageMember[] = [];
  let edgeTab: EdgeTab | null = null;
  let pageControl: ControlView | null = null;
  let taskPill: EdgePill = null;
  let voiceHere = false;
  let feedback: (FeedbackPillView & { at: number }) | null = null;
  let feedbackTimer: number | undefined;
  let lastAction: { kind: "click" | "fill" | "hover"; name: string; at: number } | null = null;
  let lastDoneAt = 0;
  let mainRemote: CrossPageMember | null = null;

  const SAME_RESULT_MS = 3000;

  function send(message: Record<string, unknown>): Promise<boolean> {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(message, (res: { ok?: boolean } | undefined) => resolve(!chrome.runtime.lastError && res?.ok === true));
      } catch { resolve(false); }
    });
  }

  function jumpToMember(member: CrossPageMember): void {
    void send({ type: "cross_page_click", sessionId: member.sessionId, tabId: member.tabId }).then(ok => { if (!ok) hideCrossPill(); });
  }

  function openPanel(): void {
    try { void chrome.runtime.sendMessage({ type: EDGE_PILL_OPEN }).catch(() => {  }); } catch {  }
  }

  let entryPeek = false;
  let entryOff = false;
  let entryShown = false;
  let entryLeave: ReturnType<typeof setTimeout> | undefined;

  function entryView(): EdgeTabView {
    return document.querySelector('[data-bys-translation="true"]') ? { tone: "idle", a: "还原", b: "原文", hint: "⌥T" } : { tone: "idle", a: "翻译", b: "这一页", hint: "⌥T" };
  }

  function tab(): EdgeTab {
    return edgeTab ??= createEdgeTab({
      peek: on => {
        clearTimeout(entryLeave);

        if (on) { entryPeek = true; renderAmbient(); return; }
        entryLeave = setTimeout(() => { entryPeek = false; renderAmbient(); }, 400);
      },
      capsule: () => {
        if (entryShown) { entryPeek = false; void send({ type: "page_translate_click" }); return; }

        if (mainRemote) { jumpToMember(mainRemote); return; }
        dismissResults();
        openPanel();
      },
      stop: () => send({ type: "page_stop_click" }),
      action: () => { void send({ type: "handback_click" }); },
      other: other => {
        const member = remoteMembers.find(m => m.sessionId === other.id);

        if (member) jumpToMember(member);
      },
      steer: text => send({ type: EDGE_TASK_STEER, text }),
      abort: () => { void send({ type: EDGE_TASK_ABORT }); },
      open: openPanel,
      moved: dy => { try { void chrome.storage.local.set({ [EDGE_Y_KEY]: dy }); } catch {  } },
    });
  }

  function dismissResults(): void {
    for (const inst of instances.values()) {
      if (inst.action && inst.action.phase !== "active") clearAction(inst);

      if (inst.status?.state === "failed") clearStatusInst(inst);
    }

    if (feedback && feedback.kind !== "pending") clearFeedback();
    renderAmbient();
  }

  function actionView(a: NonNullable<Instance["action"]>): EdgeTabView {
    const verb = VERB[a.kind];

    if (a.phase === "active") return { tone: "work", a: `在${verb}`, b: a.name || (a.kind === "fill" ? "这一栏" : "这里"), end: "stop" };

    if (a.phase === "done") return a.name ? (a.kind === "click" && ACTION_NAME.test(a.name) ? { tone: "ok", a: "已", b: a.name, tight: true } : { tone: "ok", a: `已${verb}`, b: a.name }) : { tone: "ok", a: "", b: `${verb}好了` };

    if (a.phase === "unknown") return { tone: "unk", a: `${verb}了${a.name || "这里"}`, b: "结果还不确定" };

    return { tone: "err", a: a.name || "这一步", b: a.kind === "fill" ? "没填进去" : a.kind === "click" ? "没点成" : "没做成" };
  }

  function feedbackView(f: FeedbackPillView & { at: number }): EdgeTabView {
    const hint = f.detail;
    const last = lastAction && f.at - lastAction.at < SAME_RESULT_MS ? lastAction : null;

    if (f.kind === "pending") return { tone: "wait", a: "在等", b: "页面响应", end: "stop" };

    if (f.kind === "success") return { tone: "ok", a: "", b: f.text };

    if (f.kind === "unknown") return { tone: "unk", a: last ? `${VERB[last.kind]}了${last.name || "这里"}` : "", b: "结果还不确定", hint };

    return { tone: "err", a: last?.name || "这一步", b: f.text, hint };
  }

  function statusView(status: CursorStatus): EdgeTabView {
    if (status.state === "failed") return { tone: "err", a: "这一步", b: "没做成", hint: status.detail || undefined };

    if (status.state === "reading") return { tone: "work", a: "在读", b: "这个页面", end: "stop" };

    if (status.state === "translating") return { tone: "work", a: "在翻译", b: "这一页", end: "stop" };

    return { tone: "work", a: "正在思考", b: "", end: "stop" };
  }

  function controlView(c: ControlView): EdgeTabView {
    const team = (c.members?.length ?? 0) > 1;
    const view: EdgeTabView = { tone: "hand", a: c.status || "现在归你", b: c.ask || (team ? c.sub ?? "" : ""), lead: true };

    if (c.action) view.end = { label: c.action, enabled: c.actionEnabled !== false };

    return view;
  }

  function pillView(p: NonNullable<EdgePill>): EdgeTabView {
    if (p.state === "paused") return { tone: "hand", a: "现在归你", b: p.goal, lead: true, hint: "打开侧栏" };

    if (p.state === "error") return { tone: "err", a: p.goal || "这次任务", b: "没做成", hint: "打开侧栏" };

    return { tone: "work", a: "在做", b: p.goal || "任务", hint: "打开侧栏" };
  }

  function renderAmbient(): void {
    mainRemote = null;
    const local = [...instances.entries()].filter(([, inst]) => !inst.hold);
    const newest = (list: typeof local) => list.sort(([, x], [, y]) => (y.action?.at ?? 0) - (x.action?.at ?? 0))[0];
    const active = newest(local.filter(([, inst]) => inst.action?.phase === "active"));
    const finished = newest(local.filter(([, inst]) => inst.action && inst.action.phase !== "active"));
    const status = local.find(([, inst]) => inst.status && inst.status.state !== "done");
    let view: EdgeTabView | null = null;
    let owner: string | null = null;
    const remote = [...remoteMembers];

    if (pageControl) view = controlView(pageControl);
    else if (voiceHere) view = null;
    else if (active) [owner, view] = [active[0], actionView(active[1].action!)];
    else if (finished && (!feedback || finished[1].action!.at >= feedback.at)) [owner, view] = [finished[0], actionView(finished[1].action!)];
    else if (feedback) [owner, view] = [DEFAULT_ID, feedbackView(feedback)];
    else if (status) [owner, view] = [status[0], statusView(status[1].status!)];
    else if (activeMembers.size) [owner, view] = [DEFAULT_ID, statusView({ state: "waiting", text: "", detail: "", sub: "" })];
    else if (remote.length) {
      mainRemote = remote.shift()!;
      view = { tone: "away", a: "在", b: mainRemote.title, end: "arrow", hint: "切换到那一页" };
    } else if (taskPill) view = pillView(taskPill);
    else if (entryPeek && !voiceHere) view = entryView();

    entryShown = view?.tone === "idle";

    if (view && !view.end && (view.tone === "unk" || view.tone === "err") && (activeMembers.size || local.some(([, inst]) => inst.status?.state === "waiting" || inst.status?.state === "reading" || inst.status?.state === "translating"))) view = { ...view, end: "stop" };

    const others: EdgeTabOther[] = remote.map(m => ({ id: m.sessionId, name: displayNameFor(m.sessionId), title: m.title, local: false }));

    for (const [id, inst] of local) {
      if (id === owner || id === DEFAULT_ID || remoteMembers.some(m => m.sessionId === id)) continue;
      const v = inst.action ? actionView(inst.action) : inst.status && inst.status.state !== "done" ? statusView(inst.status) : null;

      if (v) others.push({ id, name: inst.name, title: `${v.a}${v.tight ? "" : " "}${v.b}`.trim(), local: true, detail: inst.status?.detail || undefined });
    }

    tab().rest(!voiceHere && !pageControl && !entryOff);
    tab().render(view, others);
  }

  function showCrossPill(view: CrossPageView): void {
    remoteMembers = view.members?.length ? view.members : [{ sessionId: view.sessionId ?? "main", title: view.title?.trim() || "另一个页面", tabId: view.tabId, state: view.state }];

    for (const member of remoteMembers) {
      const inst = instances.get(member.sessionId);

      if (inst && !inst.hold) hide(inst);
    }

    renderAmbient();
  }

  function hideCrossPill(): void {
    remoteMembers = [];
    renderAmbient();
  }

  function clearFeedback(): void {
    if (feedbackTimer !== undefined) clearTimeout(feedbackTimer);
    feedbackTimer = undefined;
    feedback = null;
  }

  function showFeedbackPill(view?: FeedbackPillView): void {
    if (!view?.text) return;
    const id = view.id || `f-${Date.now()}`;
    const repeat = feedback?.id === id;

    if (view.kind === "success" && !repeat && Date.now() - lastDoneAt < SAME_RESULT_MS) return;
    const at = repeat ? feedback!.at : Date.now();
    clearFeedback();
    feedback = { id, text: view.text, kind: view.kind ?? "success", at };

    if (view.detail) feedback.detail = view.detail;

    if (feedback.kind === "success" || feedback.kind === "pending") feedbackTimer = window.setTimeout(hideFeedbackPill, feedbackLifetimeMs(feedback.kind));
    renderAmbient();
  }

  function hideFeedbackPill(): void {
    clearFeedback();
    renderAmbient();
  }

  function askTaskPill(): void {
    try {
      void chrome.runtime.sendMessage({ type: EDGE_PILL_GET }).then((reply: unknown) => {
        const pill = (reply as { pill?: unknown } | undefined)?.pill ?? null;
        taskPill = isEdgePill(pill) ? pill : null;
        const task = (reply as { task?: unknown } | undefined)?.task ?? null;
        tab().setTask(isEdgeTask(task) ? task : null);
        voiceHere = (reply as { voice?: unknown } | undefined)?.voice === true;
        renderAmbient();
      }, () => {  });
    } catch {  }
  }

  try {
    chrome.runtime.onMessage.addListener((message: unknown, sender) => {
      if (sender.id !== chrome.runtime.id || (message as { type?: unknown } | null)?.type !== EDGE_PILL_SHOW) return;
      const pill = (message as { pill?: unknown }).pill ?? null;
      taskPill = isEdgePill(pill) ? pill : null;
      const task = (message as { task?: unknown }).task ?? null;
      tab().setTask(isEdgeTask(task) ? task : null);
      voiceHere = (message as { voice?: unknown }).voice === true;
      renderAmbient();
    });
    askTaskPill();
  } catch {  }

  function teardown(event: PageTransitionEvent): void {
    tornDown = true;
    saveSpots();
    lifetime++;

    tutorGuide.stop();
    clearHandoff();

    if (actionFrame !== undefined) cancelAnimationFrame(actionFrame);
    actionFrame = undefined;

    for (const inst of instances.values()) {
      stopReplayInst(inst);
      cancelFly(inst);
      clearTimeout(inst.parkTimer);
      clearTimeout(inst.pressTimer);
      clearStatusTimers(inst);
      inst.labelAnimation?.cancel();
      inst.labelAnimation = undefined;
    }

    remoteMembers = [];
    instances.clear();
    liveMarks.length = 0;

    clearFeedback();
    pageControl = null;
    taskPill = null;
    voiceHere = false;
    lastAction = null;
    mainRemote = null;
    edgeTab?.destroy();
    edgeTab = null;
    activeMembers.clear();
    watchUser(false);
    guideCanvas?.destroy();
    guideCanvas = null;
    host?.remove();
    marksHost?.remove();
    host = null;
    marksHost = null;
    shadow = null;
    highlightLayer = null;
    rippleLayer = null;
    marksLayer = null;
    if (!event.persisted) {
      ns.cursor = undefined;
      ns.cursorHidden = undefined;
      ns.cursorBodies = undefined;
      ns.cursorState = undefined;
      ns.markLayout = undefined;
      ns.markLayerCount = undefined;
      ns.marksState = undefined;
      ns.handoffState = undefined;
      ns.inspectState = undefined;
      ns.holdState = undefined;
      ns.holdActionLabels = undefined;
      ns.clickHoldAction = undefined;
      ns.cursorStatus = undefined;
      ns.edgeTab = undefined;
      ns.clickEdgeTab = undefined;
      ns.uncoverPageTarget = undefined;
      ns.restorePageTarget = undefined;
      ns.setMarkConfig = undefined;
      ns.getMarkConfig = undefined;
      ns.markDetails = undefined;
    }
  }

  window.addEventListener("pagehide", teardown);
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || !ns.cursor) return;
    tornDown = false;
    if (!host?.isConnected || !instances.has(DEFAULT_ID)) appear();
    askTaskPill();
  });

  let lifetime = 0;

  function saveSpots(): void {
    const spots: CursorSpot[] = [...instances].filter(([, inst]) => inst.visible && !inst.resting)
      .map(([id, inst]) => ({ id, x: Math.round(inst.pos.x), y: Math.round(inst.pos.y) }));

    if (spots.length === 0) return;

    try {
      void chrome.runtime.sendMessage({ type: CURSOR_SPOT_SAVE, spots }).catch(() => {  });
    } catch {  }
  }

  async function takeSpots(): Promise<CursorSpot[]> {
    try {
      const reply: unknown = await chrome.runtime.sendMessage({ type: CURSOR_SPOT_TAKE });
      const spots = (reply as { spots?: unknown } | undefined)?.spots;

      return isCursorSpots(spots) ? spots : [];
    } catch {
      return [];
    }
  }

  let idleCursorReady: Promise<void> = Promise.resolve();

  function applyIdleCursorSetting(off: boolean, live: boolean): void {
    const changed = idleCursorOff !== off;
    idleCursorOff = off;
    host?.classList.toggle("idle-cursor-off", off);

    if (!live || !changed) return;

    if (off) {
      for (const inst of instances.values()) {
        if (inst.resting && !inst.hold) cancelFly(inst);
      }

      return;
    }

    if (tornDown) return;
    const primary = instances.get(DEFAULT_ID);

    if (!primary || !primary.visible) ns.cursor?.park?.();
    else if (primary.resting && !primary.hold) setPos(primary, homeFor(primary.restIndex, true));
  }

  function appear(): void {
    const life = lifetime;

    void Promise.all([takeSpots(), idleCursorReady]).then(([spots]) => {
      if (life !== lifetime) return;

      for (const spot of spots) {
        const inst = getInstance(spot.id);

        if (inst.visible) continue;
        setPos(inst, insideViewport(spot));
        setResting(inst, false);
        inst.el.classList.remove("hidden");
        inst.visible = true;
      }

      if (!idleCursorOff && !instances.get(DEFAULT_ID)?.visible) ns.cursor?.park?.();
    });
  }

  function api(id: string): SideAgentCursor {
    return {
      beginAction(actionId, kind, rect, anchor, label): void {
        const inst = getInstance(id);
        releaseHoldInst(inst);
        clearTimeout(inst.parkTimer);
        stopReplayInst(inst);

        if (inst.action) clearAction(inst);

        if (!inst.visible) showAtRest(inst);
        inst.action = { id: actionId, kind, phase: "active", anchor, rect, name: actionName(anchor, label), at: Date.now() };
        lastAction = { kind, name: inst.action.name, at: inst.action.at };

        if (feedback && feedback.kind !== "success") clearFeedback();
        setResting(inst, false);
        inst.el.classList.add("acting");

        if (rect) gazeConverge(inst, rect);

        if (rect && anchor) {
          inst.highlightEl?.remove();
          inst.highlightEl = document.createElement("div");
          inst.highlightEl.className = "highlight action-target";
          inst.highlightEl.style.setProperty("--c", inst.color);
          highlightLayer!.appendChild(inst.highlightEl);
        }

        renderActionLabel(inst);
        renderAmbient();
        followActions();
      },

      endAction(actionId, outcome, point): void {
        const inst = instances.get(id);

        if (!inst?.action || inst.action.id !== actionId || inst.action.phase !== "active") return;
        cancelFly(inst);
        inst.action.phase = outcome;
        inst.action.at = Date.now();

        if (outcome === "done") lastDoneAt = inst.action.at;

        if (lastAction) lastAction.at = inst.action.at;

        if (outcome === "done" && inst.action.kind === "click" && point) {
          setPos(inst, { x: point[0], y: point[1] });
          api(id).click(point[0], point[1]);
        }

        if (outcome !== "done") {
          inst.highlightEl?.remove();
          inst.highlightEl = undefined;
        } else if (inst.highlightEl) {
          const el = inst.highlightEl;
          inst.highlightEl = undefined;
          el.classList.add("fading");
          el.addEventListener("animationend", () => el.remove(), { once: true });
          window.setTimeout(() => el.remove(), 1200);
        }

        renderActionLabel(inst);
        renderAmbient();
        scheduleSettle(inst, 2000);
      },
      arrive(x, y): void {
        const inst = instances.get(id);

        if (!inst?.visible) return;
        cancelFly(inst);

        if (inst.action) inst.action.arrived = true;
        setPos(inst, { x, y });
      },
      expect(x: number, y: number): void {
        expected.push({ x, y, at: Date.now() });
      },
      move(x: number, y: number): number {
        const inst = getInstance(id);
        releaseHoldInst(inst);
        clearTimeout(inst.parkTimer);

        if (!inst.visible) showAtRest(inst);
        setResting(inst, false);
        inst.el.classList.remove("hidden");
        inst.visible = true;

        const wait = Math.max(0, (inst.gazeConvergeUntil ?? 0) - performance.now());

        if (wait > 0) {
          cancelFly(inst);
          inst.aim = { x, y };
          const ms = flightMs(inst.pos, { x, y });
          inst.flyDelay = setTimeout(() => { inst.flyDelay = undefined; flyTo(inst, { x, y }); }, wait);

          return Math.round(wait + ms);
        }

        return flyTo(inst, { x, y });
      },

      gaze(view): void {
        const inst = view.mode === "off" || view.mode === "rest" ? instances.get(id) : getInstance(id);

        if (!inst) return;

        if (view.mode === "at") gazeAt(inst, view.rects);
        else if (view.mode === "rest") gazeRest(inst);
        else gazeOff(inst);
      },

      click(x: number, y: number): void {
        const inst = getInstance(id);
        releaseHoldInst(inst);
        clearTimeout(inst.pressTimer);
        inst.el.classList.add("pressing");
        inst.pressTimer = setTimeout(() => inst.el.classList.remove("pressing"), 160);
        spawnRipple(x, y, "ripple", inst.color);
        spawnRipple(x, y, "ripple r2", inst.color);
        scheduleSettle(inst);
      },

      releaseHold(): void {
        const inst = instances.get(id);

        if (!inst) return;
        releaseHoldInst(inst);

        if (inst.visible) scheduleSettle(inst);
      },

      park(): void {
        const existing = instances.get(id);

        if (!existing || !existing.visible) {
          if (!idleCursorOff) showAtRest(existing ?? getInstance(id));

          return;
        }

        schedulePark(existing);
      },

      replay(points: Array<{ x: number; y: number; click: boolean }>): void {
        void runReplay(getInstance(id), points);
      },

      stopReplay(): void {
        const inst = instances.get(id);

        if (inst) stopReplayInst(inst);
      },

      hide(): void {
        const inst = instances.get(id);

        if (inst) hide(inst);
      },

      leaveTowardPanel(): Promise<void> {
        const inst = instances.get(id);

        return inst ? leaveTowardPanel(inst) : Promise.resolve();
      },

      returnFromPanel(): Promise<void> {
        return returnFromPanel(getInstance(id));
      },

      inspect(rect: SideAgentRect, caption?: string, point?: boolean): void {
        showInspect(rect, caption ?? "", getInstance(id).color, point === true);
      },

      clearInspect(): Promise<void> {
        return clearInspectOverlay();
      },

      companion(view: CompanionView | null): void {
        const inst = view ? getInstance(id) : instances.get(id);

        if (inst) setCompanion(inst, view);
      },

      companionLevel(level: number): void {
        const inst = instances.get(id);

        if (inst?.companion) drawCompanionLevel(inst, level);
      },

      setStatus(view?: CursorStatusView): void {
        if (!view?.state) return;
        setStatusInst(getInstance(id), view);
      },

      clearStatus(): void {
        const inst = instances.get(id);

        if (inst) { clearStatusInst(inst);

 if (inst.action && inst.action.phase !== "active") clearAction(inst); }
      },

      showCrossPage(view?: CrossPageView): void {
        showCrossPill(view ?? {});
      },

      hideCrossPage(): void {
        hideCrossPill();
      },

      setGlow(on: boolean): void | Promise<void> {
        if (on) {
          activeMembers.add(id);
          watchActivePage();
          renderAmbient();

          return;
        }

        const inst = instances.get(id);

        if (activeMembers.has(id) && inst?.visible && !inst.resting && !inst.hold && inst.status?.state !== "failed") schedulePark(inst);
        activeMembers.delete(id);
        renderAmbient();
        watchActivePage();
      },

      showFeedback(view?: FeedbackPillView): void {
        showFeedbackPill(view);
      },

      hideFeedback(): void {
        hideFeedbackPill();
      },

      showUserControl(view?: ControlView): void {
        showUserControl(view);
      },

      hideUserControl(): void {
        hideUserControl();
      },

      highlight(rect: SideAgentRect): void {
        const inst = getInstance(id);
        spawnHighlight(inst, rect);
      },

      mark(
        rect: SideAgentRect,
        label?: string,
        target?: string,
        actions?: MarkAction[],
        options?: MarkOptions,
        observedNode?: Node | Range,
      ): void {
        const inst = getInstance(id);
        const parsed = resolveImplicitMarkActions(label, actions);
        const mark = spawnMark(inst, rect, label, target, options, observedNode, !parsed);

        if (parsed) {
          holdInst(inst, Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2), parsed, target, mark);
        }
      },

      guide(rect: SideAgentRect, say: string, target: string, portName: string, options?: MarkOptions, observedNode?: Node): { name: string } {
        const node = observedNode ?? resolveAnchor(rect, target);

        if (!node) throw new Error(`未找到目标元素：${target}`);

        return tutorGuide.start(getInstance(id), node, say, target, portName, options);
      },

      handoffMark(rect: SideAgentRect, target: string, options?: MarkOptions, observedNode?: Node): void {
        addHandoffMark(getInstance(id), rect, target, options, observedNode);
      },

      handoffLabels(): void {
        placeHandoffLabels();
      },

      clearMarks(): void {
        clearHandoff();
        guideCanvas?.clearSpotlight();
        liveMarks.length = 0;
        marksLayer?.replaceChildren();
      },

      for(instanceId: string): SideAgentCursor {
        return api(instanceId);
      },
    };
  }

  ns.cursor = api(DEFAULT_ID);
  ns.cursorState = (id = DEFAULT_ID) => {
    const inst = instances.get(id);

    if (!inst) return null;
    const r = inst.el.querySelector(".label")?.getBoundingClientRect();

    return { action: inst.action?.id ?? null, phase: inst.action?.phase ?? null,
      label: inst.el.querySelector(".label")?.textContent ?? "", labelRect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
      targetRect: inst.action?.rect ?? null, hidden: !inst.visible || isHiddenAtRest(inst), resting: inst.resting, x: inst.pos.x, y: inst.pos.y, size: CURSOR_SVG_SIZE };
  };

  ns.cursorBodies = () => [...instances.values()].filter(inst => inst.visible && !inst.el.classList.contains("hidden") && !inst.el.classList.contains("away") && getComputedStyle(inst.el).visibility !== "hidden").length;

  ns.cursorHidden = () => {
    const inst = instances.get(DEFAULT_ID);

    return !inst || !inst.visible || isHiddenAtRest(inst);
  };

  ns.cursorStatus = (id = DEFAULT_ID) => {
    const inst = instances.get(id);

    if (!inst) return null;
    const label = inst.el.querySelector<HTMLDivElement>(".label");
    const rect = label?.getBoundingClientRect();
    const computed = label ? getComputedStyle(label) : null;
    const nameEl = inst.el.querySelector<HTMLDivElement>(".agent-name");

    return {
      state: inst.status?.state ?? null,
      text: inst.el.querySelector<HTMLDivElement>(".action-text")?.textContent ?? "",
      detail: nameEl?.textContent ?? "",
      fontSize: computed?.fontSize ?? "",
      nameFontSize: nameEl ? getComputedStyle(nameEl).fontSize : "",
      borderColor: computed?.borderLeftColor ?? "",
      opacity: computed ? Number(computed.opacity) : 0,
      labelRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
      x: inst.pos.x,
      y: inst.pos.y,
      hidden: !inst.visible || isHiddenAtRest(inst),
      resting: inst.resting,
    };
  };

  ns.edgeTab = () => edgeTab?.state() ?? null;
  ns.clickEdgeTab = (part) => edgeTab?.click(part) ?? false;
  ns.uncoverPageTarget = (target, x, y, token) => (edgeTab?.uncoverTarget(target, x, y, token) ?? false) || (ns.floatCard?.uncover(target, x, y, token) ?? false);
  ns.restorePageTarget = (token) => { edgeTab?.restoreTarget(token); ns.floatCard?.restore(token); };

  ns.holdActionLabels = () =>
    [...instances.values()]
      .filter((inst) => inst.hold)
      .flatMap((inst) =>
        [...inst.el.querySelectorAll<HTMLButtonElement>(".hold-action")].map((b) => ({
          id: b.dataset.action ?? "",
          label: b.textContent ?? "",
        })),
      );
  ns.clickHoldAction = (actionId: string) => {
    if (!isMarkActionId(actionId)) return false;

    const btn = [...instances.values()]
      .filter((inst) => inst.hold)
      .flatMap((inst) => [...inst.el.querySelectorAll<HTMLButtonElement>(".hold-action")])
      .find((b) => b.dataset.action === actionId);

    if (!btn) return false;
    btn.click();

    return true;
  };

  ns.holdState = (instanceId?: string) => {
    const inst = instances.get(instanceId ?? DEFAULT_ID);

    if (!inst) return null;

    const activeGuide = tutorGuide.active();

    return {
      holding: Boolean(inst.hold),
      pressing: inst.el.classList.contains("pressing"),
      hidden: inst.el.classList.contains("hidden") || !inst.visible,
      x: inst.pos.x,
      y: inst.pos.y,
      guide: activeGuide?.inst === inst ? { label: activeGuide.mark?.querySelector(".mark-label")?.textContent ?? "", misses: activeGuide.misses, parkedAtTarget: Boolean(inst.hold?.corner), checking: activeGuide.checking } : null,
    };
  };

  ns.markLayout = () =>
    liveMarks.map((m) => {
      const viewRect = (e: Element | null) => {
        const r = e?.getBoundingClientRect();

        return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
      };

      return {
        x: parseFloat(m.el.style.left) || 0,
        y: parseFloat(m.el.style.top) || 0,
        width: parseFloat(m.el.style.width) || 0,
        height: parseFloat(m.el.style.height) || 0,
        stroke: viewRect(m.el.querySelector(".sketch-frame-path")),
        label: viewRect(m.el.querySelector(".mark-label")),
      };
    });
  ns.markLayerCount = () => marksLayer?.childElementCount ?? 0;
  ns.marksState = () =>
    liveMarks.map((m) => {
      const node = m.observedNode instanceof Range ? m.observedNode.commonAncestorContainer : m.observedNode;
      const anchor = node ? (node instanceof Element ? node : node.parentElement) : liveAnchor(m);

      return {
        label: m.label ?? "",
        element: anchor?.isConnected ? { tag: anchor.tagName.toLowerCase(), name: actionName(anchor) } : null,
        shown: m.el.isConnected && m.el.style.visibility !== "hidden",
      };
    });
  ns.inspectState = () => {
    if (!inspectEl?.isConnected || inspectEl.classList.contains("out")) return null;
    const r = inspectEl.getBoundingClientRect();

    return {
      shown: inspectEl.classList.contains("on"),
      caption: inspectEl.querySelector(".cap")?.textContent ?? "",
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
    };
  };
  ns.handoffState = () =>
    handoffMarks.map((m) => {
      const r = m.el.querySelector(".mark-label")?.getBoundingClientRect();

      return {
        kind: m.kind,
        name: m.name,
        label: m.el.querySelector(".mark-label")?.textContent ?? "",
        labelRect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
        faded: m.el.classList.contains("faded"),
        shown: m.el.isConnected,
      };
    });
  ns.setMarkConfig = (opts: MarkOptions) => {
    defaultMarkOptions = { ...defaultMarkOptions, ...opts };
  };

  ns.getMarkConfig = () => ({ ...defaultMarkOptions });
  ns.markDetails = () =>
    liveMarks.map((m) => {
      const svg = m.el.querySelector("svg.sketch-svg");
      const boilPaths = svg ? [...svg.querySelectorAll(".boil-path")] : [];
      const framePath = svg?.querySelector(".sketch-frame-path");
      const labelEl = m.el.querySelector(".sketch-label") ?? m.el.querySelector(".mark-label");

      return {
        className: m.el.className,
        hasSvg: Boolean(svg),
        isGrow: m.el.classList.contains("grow"),
        isBoil: m.el.classList.contains("boil"),
        isSketch: m.el.classList.contains("sketch"),
        hasFrame: Boolean(framePath),
        boilFrameCount: boilPaths.length,
        labelText: labelEl?.textContent ?? "",
      };
    });

  const applyEntrySetting = (off: boolean) => { entryOff = off; renderAmbient(); };

  try {
    idleCursorReady = chrome.storage.local.get(IDLE_CURSOR_KEY).then(
      stored => {
        if (!idleCursorKnown) {
          idleCursorKnown = true;
          applyIdleCursorSetting(isIdleCursorOff(stored[IDLE_CURSOR_KEY]), false);
        }
      },
      () => {
        if (!idleCursorKnown) {
          idleCursorKnown = true;
          applyIdleCursorSetting(false, false);
        }
      },
    );
    void chrome.storage.local.get(EDGE_ENTRY_KEY).then(stored => applyEntrySetting(isEdgeEntryOff(stored[EDGE_ENTRY_KEY])), () => applyEntrySetting(false));
    void chrome.storage.local.get(EDGE_Y_KEY).then(stored => tab().setOffset(edgeY(stored[EDGE_Y_KEY])), () => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && IDLE_CURSOR_KEY in changes) {
        idleCursorKnown = true;
        applyIdleCursorSetting(isIdleCursorOff(changes[IDLE_CURSOR_KEY]!.newValue), true);
      }
      if (area === "local" && EDGE_ENTRY_KEY in changes) applyEntrySetting(isEdgeEntryOff(changes[EDGE_ENTRY_KEY]!.newValue));
      if (area === "local" && EDGE_Y_KEY in changes) tab().setOffset(edgeY(changes[EDGE_Y_KEY]!.newValue));
    });
  } catch {
    idleCursorKnown = true;
    applyIdleCursorSetting(false, false);
    applyEntrySetting(false);
  }
  appear();
})();
