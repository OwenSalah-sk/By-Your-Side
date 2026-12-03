import { plainError } from "../../../shared/user-facing.js";
import { activeTargetTab } from "./target-window.js";
import { isPageInteractionMessage, type PageInteractionMessage } from "../../../shared/protocol.js";
import { MOTION_CSS_VARS } from "../shared/motion-tokens.js";

type CaptureReply = { ok: boolean; dataUrl?: string; title?: string; error?: string };

type CircleRect = Extract<PageInteractionMessage, { type: "CIRCLE_DRAWN" }>["rect"];

const GLOBAL_KEY = "__byYourSideCircle";

type PageCircles = { enter: (start: number, set: number) => void; exit: () => void; remove: (n: number) => void; reveal: (n: number, set: number) => boolean };

function circleInPage(globalKey: string, start: number, set: number, motionVars: string): void {
  const g = globalThis as typeof globalThis & Record<string, PageCircles | undefined>;

  if (g[globalKey]) { g[globalKey].enter(start, set);

    return; }

  const SVG = "http://www.w3.org/2000/svg";
  const host = document.createElement("div");
  host.setAttribute("data-sideagent-overlay", "circle");
  host.style.cssText = "all:initial;position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
:host{all:initial;${motionVars}}
svg{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none}
path{fill:none;stroke:#d2602a;stroke-width:3;stroke-linecap:round;stroke-linejoin:round;opacity:.9}
path.point{stroke:#2d4a86;stroke-width:2.5;opacity:1;transition:opacity var(--d-state) var(--e-exit)}
.num{position:absolute;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:#d2602a;color:#fff;text-align:center;pointer-events:none;
  font:600 12.5px/22px -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;box-shadow:0 0 0 2px #fff,0 2px 6px rgba(20,20,19,.2);animation:pop var(--d-state) var(--e-spring) both}
.mode{display:none}
.on .mode{display:block}
.dim{position:fixed;inset:0;background:rgba(20,20,19,.05);pointer-events:none}
.catch{position:fixed;inset:0;cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none}
.hud{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);gap:10px;align-items:center;padding:6px 14px;border-radius:999px;background:#fff;
  border:1px solid rgba(20,20,19,.08);box-shadow:0 2px 10px rgba(20,20,19,.08);color:#5f5e58;white-space:nowrap;pointer-events:none;
  font:400 12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;animation:rise var(--d-state) var(--e-enter) both}
.on .hud{display:flex}
.hud b{color:#141413;font-weight:600}
kbd{font:11px -apple-system,BlinkMacSystemFont,sans-serif;color:#77756d;border:1px solid rgba(20,20,19,.12);border-radius:5px;padding:0 5px}
.shooting .dim,.shooting .hud{visibility:hidden}
@keyframes pop{from{opacity:0;transform:scale(.9)}}
@keyframes rise{from{opacity:0;transform:translate(-50%,8px)}}
@media (prefers-reduced-motion: reduce){.num,.hud{animation:none}}
</style><div class="wrap"><svg></svg><div class="mode dim"></div><div class="mode catch" role="application" aria-label="圈出来问：按住拖动圈出想问的地方，Esc 退出"></div>
<div class="mode hud"><span><b>按住拖动</b>圈出想问的地方，可以圈好几处</span><kbd>Esc</kbd><span>退出</span></div></div>`;
  const wrap = root.querySelector<HTMLElement>(".wrap")!;
  const ink = root.querySelector<SVGSVGElement>("svg")!;
  const catcher = root.querySelector<HTMLElement>(".catch")!;
  const circles = new Map<number, Element[]>();
  let next = start;
  let currentSet = set;
  let live: { id: number; pts: Array<[number, number]>; path: SVGPathElement } | null = null;
  let busy = false;

  const smooth = (pts: Array<[number, number]>) => {
    let d = `M${pts[0]![0]} ${pts[0]![1]}`;

    for (let i = 1; i < pts.length - 1; i++) d += ` Q${pts[i]![0]} ${pts[i]![1]} ${(pts[i]![0] + pts[i + 1]![0]) / 2} ${(pts[i]![1] + pts[i + 1]![1]) / 2}`;
    const last = pts[pts.length - 1]!;

    return `${d} L${last[0]} ${last[1]}`;
  };

  const point = (e: PointerEvent): [number, number] => [e.clientX + scrollX, e.clientY + scrollY];

  const swallow = (e: Event) => { e.preventDefault(); e.stopPropagation(); };

  const textInside = (box: { left: number; top: number; right: number; bottom: number }) => {
    const parts: string[] = [];
    let length = 0;
    const range = document.createRange();

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        if (node instanceof Element) {
          if (node === host || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|SELECT)$/.test(node.tagName)) return NodeFilter.FILTER_REJECT;
          const r = node.getBoundingClientRect();
          const inView = r.right + scrollX >= box.left && r.left + scrollX <= box.right && r.bottom + scrollY >= box.top && r.top + scrollY <= box.bottom;

          return inView || getComputedStyle(node).display === "contents" ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT;
        }

        return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });

    for (let node = walker.nextNode(); node && length < 600; node = walker.nextNode()) {
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      const cx = r.left + r.width / 2 + scrollX;
      const cy = r.top + r.height / 2 + scrollY;

      if (!r.width || !r.height || cx < box.left || cx > box.right || cy < box.top || cy > box.bottom) continue;
      const text = node.nodeValue!.replace(/\s+/g, " ").trim();
      parts.push(text);
      length += text.length + 1;
    }

    return parts.join(" ").slice(0, 600);
  };

  function exit(): void {
    if (!wrap.classList.contains("on")) return;
    wrap.classList.remove("on");
    removeEventListener("keydown", onKey, true);
    void chrome.runtime.sendMessage({ type: "CIRCLE_EXIT" }).catch(() => undefined);
  }

  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { swallow(e); exit(); } };

  async function finish(pts: Array<[number, number]>, path: SVGPathElement): Promise<void> {
    const xs = pts.map(p => p[0]);
    const ys = pts.map(p => p[1]);
    const box = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };

    if (box.right - box.left < 14 && box.bottom - box.top < 14) { path.remove();

      return; }

    const n = next++;
    const badge = document.createElement("div");
    badge.className = "num";
    badge.textContent = String(n);
    badge.style.left = `${box.left + 6}px`;
    badge.style.top = `${box.top + 6}px`;
    wrap.appendChild(badge);
    path.dataset.n = String(n);
    circles.set(n, [path, badge]);
    busy = true;
    wrap.classList.add("shooting");
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const pad = 12;
    const left = Math.max(0, box.left - scrollX - pad);
    const top = Math.max(0, box.top - scrollY - pad);
    const rect = { x: left, y: top, width: Math.min(innerWidth, box.right - scrollX + pad) - left, height: Math.min(innerHeight, box.bottom - scrollY + pad) - top, viewportWidth: innerWidth, viewportHeight: innerHeight };
    const text = textInside(box);
    await chrome.runtime.sendMessage(text ? { type: "CIRCLE_DRAWN", n, rect, text } : { type: "CIRCLE_DRAWN", n, rect }).catch(() => undefined);
    wrap.classList.remove("shooting");
    busy = false;
  }

  catcher.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || busy) return;
    swallow(e);
    const path = document.createElementNS(SVG, "path");
    ink.appendChild(path);
    live = { id: e.pointerId, pts: [point(e)], path };
    catcher.setPointerCapture(e.pointerId);
  });
  catcher.addEventListener("pointermove", (e) => {
    if (!live || e.pointerId !== live.id) return;
    swallow(e);
    live.pts.push(point(e));
    live.path.setAttribute("d", smooth(live.pts));
  });

  const release = (e: PointerEvent) => {
    if (!live || e.pointerId !== live.id) return;
    swallow(e);
    const done = live;
    live = null;

    if (e.type === "pointercancel" || done.pts.length < 3) { done.path.remove();

      return; }

    void finish(done.pts, done.path);
  };

  catcher.addEventListener("pointerup", release);
  catcher.addEventListener("pointercancel", release);

  for (const type of ["click", "dblclick", "mousedown", "mouseup", "contextmenu", "auxclick"]) catcher.addEventListener(type, swallow);

  const remove = (n: number) => { for (const el of circles.get(n) ?? []) el.remove(); circles.delete(n); };

  const enter = (from: number, group: number) => {
    if (from === 1) for (const n of Array.from(circles.keys())) remove(n);
    next = from;
    currentSet = group;
    wrap.classList.add("on");
    addEventListener("keydown", onKey, true);
  };

  const reveal = (n: number, group: number) => {
    const path = circles.get(n)?.[0];

    if (group !== currentSet || !(path instanceof SVGPathElement)) return false;
    const b = path.getBBox();
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    scrollTo({ left: b.x + b.width / 2 - innerWidth / 2, top: b.y + b.height / 2 - innerHeight / 2, behavior: reduced ? "instant" : "smooth" });
    let seed = n * 97 + 13;

    const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280 - 0.5);
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const pts: Array<[number, number]> = [];

    for (let i = 0; i <= 46; i++) {
      const a = -2.3 + (i / 46) * Math.PI * 2.18;
      const k = 1 + rnd() * 0.015 + (i / 46) * 0.05;
      pts.push([cx + Math.cos(a) * (b.width / 2 + 12) * k, cy + Math.sin(a) * (b.height / 2 + 10) * k]);
    }

    const loop = document.createElementNS(SVG, "path");
    loop.setAttribute("class", "point");
    loop.setAttribute("d", smooth(pts));
    ink.appendChild(loop);

    if (!reduced) {
      const length = loop.getTotalLength();
      loop.style.strokeDasharray = String(length);
      loop.animate([{ strokeDashoffset: length }, { strokeDashoffset: 0 }], { duration: 380, easing: "ease-in-out" });
    }

    setTimeout(() => { loop.style.opacity = "0"; setTimeout(() => loop.remove(), 220); }, 1800);

    return true;
  };

  g[globalKey] = { enter, exit, remove, reveal };
  addEventListener("pagehide", () => { exit(); host.remove(); delete g[globalKey]; });
  document.documentElement.append(host);
  enter(start, set);
}

function exitInPage(globalKey: string): void {
  (globalThis as typeof globalThis & Record<string, PageCircles | undefined>)[globalKey]?.exit();
}

function revealInPage(globalKey: string, n: number, set: number): boolean {
  return (globalThis as typeof globalThis & Record<string, PageCircles | undefined>)[globalKey]?.reveal(n, set) ?? false;
}

function removeInPage(globalKey: string, n: number): void {
  (globalThis as typeof globalThis & Record<string, PageCircles | undefined>)[globalKey]?.remove(n);
}

let active: { tabId: number; stop: () => void } | null = null;

let circleTabId: number | null = null;

let circleSet = 0;

export function currentCircleSet(): { tabId: number; set: number } | null {
  return circleTabId == null ? null : { tabId: circleTabId, set: circleSet };
}

export async function revealCircle(target: { tabId: number; set: number }, n: number): Promise<boolean> {
  try {
    await chrome.tabs.update(target.tabId, { active: true });
    const [result] = await chrome.scripting.executeScript({ target: { tabId: target.tabId }, func: revealInPage, args: [GLOBAL_KEY, n, target.set] });

    return result?.result === true;
  } catch { return false; }
}

export function isCircling(): boolean { return active !== null; }

export function removeCircle(n: number): void {
  if (circleTabId == null) return;
  void chrome.scripting.executeScript({ target: { tabId: circleTabId }, func: removeInPage, args: [GLOBAL_KEY, n] }).catch(() => undefined);
}

export async function startCircling(start: number, onCircle: (dataUrl: string, n: number, text: string | undefined) => Promise<void>): Promise<void> {
  active?.stop();
  const tab = await activeTargetTab();

  if (tab?.id == null) throw new Error("未找到当前激活的标签页");
  const tabId = tab.id;

  const onMessage: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender, respond) => {
    if (sender.tab?.id !== tabId || !isPageInteractionMessage(message)) return;

    if (message.type === "CIRCLE_EXIT") { stop(false);

      return; }

    if (message.type !== "CIRCLE_DRAWN") return;
    void captureCircle(message.rect).then(dataUrl => onCircle(dataUrl, message.n, message.text))
      .then(() => respond({ ok: true }), () => respond({ ok: false }));

    return true;
  };

  const onActivated = (info: { tabId: number }) => { if (info.tabId !== tabId) stop(true); };

  const onUpdated = (id: number, change: { status?: string; url?: string }) => { if (id === tabId && (change.status === "loading" || change.url)) stop(false); };

  const onPanelKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(true); } };

  function stop(inPage: boolean): void {
    if (active?.tabId !== tabId) return;
    active = null;
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    document.removeEventListener("keydown", onPanelKey, true);

    if (inPage) void chrome.scripting.executeScript({ target: { tabId }, func: exitInPage, args: [GLOBAL_KEY] }).catch(() => undefined);
  }

  active = { tabId, stop: () => stop(true) };

  if (start === 1 || circleTabId !== tabId) circleSet++;
  circleTabId = tabId;
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.tabs.onActivated.addListener(onActivated);
  chrome.tabs.onUpdated.addListener(onUpdated);
  document.addEventListener("keydown", onPanelKey, true);

  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: circleInPage, args: [GLOBAL_KEY, start, circleSet, MOTION_CSS_VARS] });
  } catch (err) {
    stop(false);
    throw new Error(plainError(err, "这个页面不能圈"));
  }
}

async function captureCircle(rect: CircleRect): Promise<string> {
  const shot = await new Promise<CaptureReply>((resolve) => {
    chrome.runtime.sendMessage({ type: "sidepanel_capture_tab" }, (response: CaptureReply | undefined) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(response ?? { ok: false, error: "未收到响应" });
    });
  });

  if (!shot.ok || !shot.dataUrl) throw new Error(shot.error || "截取视口失败");

  return cropToRegion(shot.dataUrl, rect);
}

async function cropToRegion(dataUrl: string, region: CircleRect): Promise<string> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("截图解码失败"));
    img.src = dataUrl;
  });
  const sx = img.naturalWidth / region.viewportWidth;
  const sy = img.naturalHeight / region.viewportHeight;
  const left = Math.max(0, Math.round(region.x * sx));
  const top = Math.max(0, Math.round(region.y * sy));
  const width = Math.max(1, Math.min(img.naturalWidth - left, Math.round(region.width * sx)));
  const height = Math.max(1, Math.min(img.naturalHeight - top, Math.round(region.height * sy)));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");

  if (!ctx) throw new Error("无法裁切截图");
  ctx.drawImage(img, left, top, width, height, 0, 0, width, height);

  return canvas.toDataURL("image/png");
}
