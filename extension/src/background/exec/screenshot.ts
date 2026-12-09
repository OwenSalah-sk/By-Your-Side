import type { DispatchGuard } from "./page-call.js";
import { LEAD_SESSION_ID, type ToolContract } from "../../../../shared/protocol.js";
import { OVERLAY_ATTR, OVERLAY_KIND_MARKS } from "../../shared/overlay.js";
import { holdAttach, releaseAttachHold, sendCommand } from "../debugger.js";
import { resolveWorkingTab } from "../state.js";
import { oneLine } from "../util.js";
import { withTimeout } from "../timeout.js";

interface ScreenshotResult {
  imageBase64: string;
  mediaType: "image/png";
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  cssWidth: number;
  cssHeight: number;
  devicePixelRatio: number;
  tabId: number;
  url: string;
  title: string;
  capturedAt: number;
  source: "cdp" | "visible-tab";
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
  scale?: "css" | "raw";
  documentId?: string;
  coordinates?: ToolContract["screenshot"]["data"]["coordinates"];
}

async function curtain(tabId: number, hidden: boolean, beforeDispatch?: DispatchGuard, onDispatch?: () => void, keepMarks = false): Promise<void> {
  if (hidden) {
    await beforeDispatch?.();
    beforeDispatch?.checkNow?.();
  }
  try {
    if (hidden) { onDispatch?.(); beforeDispatch?.noteEffect?.(); }
    const run = chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: async (attr: string, mark: string, hide: boolean, keepKind: string | null) => {
        const nodes = document.querySelectorAll(`[${attr}]`);
        let changed = false;

        for (const node of nodes) {
          const el = node as HTMLElement;

          if (hide) {
            if (keepKind && el.getAttribute(attr) === keepKind) continue;
            if (!el.hasAttribute(mark)) {
              el.setAttribute(mark, el.style.visibility || "");
              el.style.visibility = "hidden";
              changed = true;
            }
          } else if (el.hasAttribute(mark)) {
            el.style.visibility = el.getAttribute(mark) || "";
            el.removeAttribute(mark);
          }
        }

        if (hide && changed) {
          await Promise.race([
            new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
            new Promise<void>((resolve) => setTimeout(resolve, 200)),
          ]);
        }
      },
      args: [OVERLAY_ATTR, "data-sideagent-curtain", hidden, keepMarks ? OVERLAY_KIND_MARKS : null],
    });

    await Promise.race([
      run,
      new Promise<void>((resolve) => setTimeout(resolve, 800)),
    ]);
  } catch {
  }
}

async function decodePng(dataUrl: string): Promise<ImageBitmap> {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);

  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

  return createImageBitmap(new Blob([bytes], { type: "image/png" }));
}

async function pngPixels(dataUrl: string): Promise<{ width: number; height: number }> {
  try {
    const bmp = await decodePng(dataUrl);
    const size = { width: bmp.width, height: bmp.height };
    bmp.close();

    if (size.width <= 0 || size.height <= 0) throw new Error(`非法像素尺寸 ${size.width}x${size.height}`);

    return size;
  } catch (e) {
    throw new Error(`截图数据解码失败，拒绝返回无尺寸图片：${oneLine(e)}`);
  }
}

type CaptureRegion = { x: number; y: number; width: number; height: number };

async function cropFractionalRegion(dataUrl: string, captured: CaptureRegion, requested: CaptureRegion, density: number): Promise<string> {
  const bitmap = await decodePng(dataUrl);

  try {
    if (Math.abs(bitmap.width - captured.width * density) > 1 || Math.abs(bitmap.height - captured.height * density) > 1) {
      throw new Error("真实截图尺寸不匹配包围区域，无法安全裁切小数坐标");
    }

    const width = Math.round(requested.width * density), height = Math.round(requested.height * density);

    if (width < 1 || height < 1) throw new Error("截图区域缩放后不足一个像素，请增大区域或比例");
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");

    if (!context) throw new Error("截图裁切上下文不可用");
    context.drawImage(bitmap, (requested.x - captured.x) * density, (requested.y - captured.y) * density,
      requested.width * density, requested.height * density, 0, 0, width, height);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
    let encoded = "";

    for (let offset = 0; offset < bytes.length; offset += 32768) encoded += String.fromCharCode(...bytes.subarray(offset, offset + 32768));

    return `data:image/png;base64,${btoa(encoded)}`;
  } finally {
    bitmap.close();
  }
}


interface ViewportMetrics {
  cssWidth: number;
  cssHeight: number;
  devicePixelRatio: number;
  scrollX: number;
  scrollY: number;
}

interface RawViewportReading {
  w?: unknown;
  h?: unknown;
  dpr?: unknown;
  x?: unknown;
  y?: unknown;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseViewport(reading: RawViewportReading | undefined): ViewportMetrics | null {
  const { w, h, dpr, x = 0, y = 0 } = reading ?? {};

  if (!isPositiveNumber(w) || !isPositiveNumber(h)) return null;

  return {
    cssWidth: Math.round(w),
    cssHeight: Math.round(h),
    devicePixelRatio: isPositiveNumber(dpr) ? dpr : 0,
    scrollX: isFiniteNumber(x) ? x : 0,
    scrollY: isFiniteNumber(y) ? y : 0,
  };
}

async function queryViewport(
  tabId: number,
): Promise<ViewportMetrics & { documentId?: string }> {
  const unknown: ViewportMetrics & { documentId?: string } = { cssWidth: 0, cssHeight: 0, devicePixelRatio: 0, scrollX: 0, scrollY: 0 };

  try {
    const results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      world: "ISOLATED",
      func: () => {
        return { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, x: scrollX, y: scrollY };
      },
    }), 3000, "Screenshot viewport read timed out");

    const first = results[0];
    const v = first?.result as { w?: unknown; h?: unknown; dpr?: unknown; x?: unknown; y?: unknown } | undefined;
    const parsed = parseViewport(v);

    if (parsed) return first?.documentId ? { ...parsed, documentId: first.documentId } : parsed;

    return first?.documentId ? { ...unknown, documentId: first.documentId } : unknown;
  } catch {
  }

  return unknown;
}

function viewportMismatch(
  pre: { cssWidth: number; cssHeight: number; devicePixelRatio: number },
  post: { cssWidth: number; cssHeight: number; devicePixelRatio: number },
): string | null {
  if (pre.cssWidth <= 0 || post.cssWidth <= 0 || pre.cssHeight <= 0 || post.cssHeight <= 0) return null;

  if (pre.cssWidth !== post.cssWidth || pre.cssHeight !== post.cssHeight) {
    return `CSS 视口 ${pre.cssWidth}x${pre.cssHeight} → ${post.cssWidth}x${post.cssHeight}`;
  }

  if (pre.devicePixelRatio > 0 && post.devicePixelRatio > 0 && pre.devicePixelRatio !== post.devicePixelRatio) {
    return `DPR ${pre.devicePixelRatio} → ${post.devicePixelRatio}`;
  }

  return null;
}

async function contentBox(tabId: number): Promise<{ width: number; height: number } | null> {
  try {
    const metrics = await sendCommand<{
      cssContentSize?: { width?: number; height?: number };
      contentSize?: { width?: number; height?: number };
    }>(tabId, "Page.getLayoutMetrics", {}, undefined, 5000);

    const box = metrics.cssContentSize ?? metrics.contentSize;

    if (!box || typeof box.width !== "number" || typeof box.height !== "number") return null;

    if (box.width <= 0 || box.height <= 0) return null;

    return { width: box.width, height: box.height };
  } catch {
    return null;
  }
}

async function buildResult(opts: {
  tabId: number;
  dataUrl: string;
  source: ScreenshotResult["source"];
  preUrl: string;
  preViewport: { cssWidth: number; cssHeight: number; devicePixelRatio: number };
  verifyForeground: boolean;
  cssWidth: number;
  cssHeight: number;
  fullPage?: boolean;
  clip?: ScreenshotResult["clip"];
  scale?: "css" | "raw";
  documentId?: string;
  origin?: { x: number; y: number };
  scroll?: { x: number; y: number };
  density?: number;
}): Promise<ScreenshotResult> {
  const [pixels, post, viewport] = await Promise.all([
    pngPixels(opts.dataUrl),
    chrome.tabs.get(opts.tabId),
    queryViewport(opts.tabId),
  ]);

  if ((post.url ?? "") !== (opts.preUrl ?? "")) {
    throw new Error(
      `截图期间页面发生导航（前 ${opts.preUrl || "(未知)"} → 后 ${post.url || "(未知)"}），已丢弃本次截图，请重拍。`,
    );
  }

  if (opts.verifyForeground) {
    const [active] = await chrome.tabs.query({ active: true, windowId: post.windowId });

    if (active?.id !== opts.tabId) {
      throw new Error(
        `截图后活动页已切走（工作页 tab=${opts.tabId}，同窗口活动页 tab=${active?.id ?? "无"}），已丢弃本次图片，请切回工作页再试。`,
      );
    }
  }

  const mismatch = viewportMismatch(opts.preViewport, viewport);

  if (mismatch || (opts.scroll && (viewport.scrollX !== opts.scroll.x || viewport.scrollY !== opts.scroll.y))) {
    throw new Error(`截图期间视口变化（${mismatch ?? "滚动位置改变"}），已丢弃本次截图，请重拍。`);
  }

  if (opts.documentId && viewport.documentId !== opts.documentId) {
    throw new Error("STALE_DOCUMENT: 截图期间文档被替换，已丢弃旧图，请重新观察。");
  }

  if (opts.density && (Math.abs(pixels.width - opts.cssWidth * opts.density) > 1 || Math.abs(pixels.height - opts.cssHeight * opts.density) > 1)) {
    throw new Error(`截图像素比例与捕获区域不符：${pixels.width}x${pixels.height}，不能按 ${opts.density} 像素/CSS 像素使用`);
  }

  const result: ScreenshotResult = {
    imageBase64: opts.dataUrl.replace(/^data:image\/png;base64,/, ""),
    mediaType: "image/png",
    width: pixels.width,
    height: pixels.height,
    pixelWidth: pixels.width,
    pixelHeight: pixels.height,
    cssWidth: opts.cssWidth > 0 ? opts.cssWidth : viewport.cssWidth,
    cssHeight: opts.cssHeight > 0 ? opts.cssHeight : viewport.cssHeight,
    devicePixelRatio: viewport.devicePixelRatio > 0 ? viewport.devicePixelRatio : opts.preViewport.devicePixelRatio,
    tabId: opts.tabId,
    url: post.url ?? "",
    title: post.title ?? "",
    capturedAt: Date.now(),
    source: opts.source,
    coordinates: opts.density && opts.origin && opts.scroll ? {
      origin: opts.origin, scroll: opts.scroll,
      viewport: { width: viewport.cssWidth, height: viewport.cssHeight },
      pixelsPerCssPixel: opts.density, space: "document",
    } : null,
  };

  if (opts.fullPage) result.fullPage = true;

  if (opts.clip) result.clip = opts.clip;

  if (opts.scale) result.scale = opts.scale;

  if (opts.documentId) result.documentId = opts.documentId;

  return result;
}

async function visibleFallback(tab: chrome.tabs.Tab, cdpError: unknown): Promise<string> {
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });

  if (active?.id !== tab.id) {
    throw new Error(
      `工作页截图失败且工作页当前不在前台，已拒绝可见捕获回退（工作页 tab=${tab.id}，同窗口活动页 tab=${active?.id ?? "无"}），未返回其他页面图片。助手不能把工作页切到前台，请改用 snapshot 读取工作页内容。CDP 错误：${oneLine(cdpError)}`,
    );
  }

  return await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
}

function assertValidClip(clip: { x: number; y: number; width: number; height: number; scale?: number }): void {
  if (
    !Number.isFinite(clip.x) ||
    !Number.isFinite(clip.y) ||
    !Number.isFinite(clip.width) ||
    !Number.isFinite(clip.height) ||
    clip.width <= 0 || clip.height <= 0 || clip.x < 0 || clip.y < 0 ||
    (clip.scale !== undefined && (!Number.isFinite(clip.scale) || clip.scale <= 0 || clip.scale > 4))
  ) {
    throw new Error("INVALID_ARGUMENT: screenshot.clip 需要有限正数 width/height 与有限 x/y（CSS 像素）");
  }
}

export async function screenshot(
  params: {
    tabId?: number;
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
    scale?: "css" | "raw";
    keepMarks?: boolean;
  } = {},
  sessionId: string = LEAD_SESSION_ID,
  beforeDispatch?: DispatchGuard,
): Promise<ScreenshotResult> {
  const tab = await resolveWorkingTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");

  if (params.scale !== undefined && params.scale !== "css" && params.scale !== "raw") throw new Error("INVALID_ARGUMENT: screenshot.scale must be css or raw");
  let scaleMode: "css" | "raw" = params.scale === "raw" ? "raw" : "css";

  let clip = params.clip;
  let fullPage = params.fullPage === true;

  if (clip) {
    assertValidClip(clip);
    fullPage = false;
  }

  const [pre, preViewport, zoomValue, fullBox] = await Promise.all([
    chrome.tabs.get(tab.id),
    queryViewport(tab.id),
    chrome.tabs.getZoom(tab.id).catch(() => 1),
    fullPage ? contentBox(tab.id) : Promise.resolve(null),
  ]);

  if (fullPage) {
    if (!fullBox) throw new Error("无法读取全页内容尺寸，fullPage 截图未执行。");
    clip = { x: 0, y: 0, width: fullBox.width, height: fullBox.height };
  }

  const dpr = preViewport.devicePixelRatio;

  if (!dpr || !preViewport.cssWidth || !preViewport.cssHeight) {
    if (clip) throw new Error("截图区域/DPR 无法核对，局部或全页截图未执行。");
    scaleMode = "raw";
  }

  const region = clip ?? (preViewport.cssWidth && preViewport.cssHeight
    ? { x: preViewport.scrollX, y: preViewport.scrollY, width: preViewport.cssWidth, height: preViewport.cssHeight }
    : undefined);

  const clipScale =
    clip?.scale !== undefined
      ? clip.scale
      : scaleMode === "css"
        ? 1 / dpr
        : 1;

  const density = dpr > 0 ? dpr * clipScale : undefined;
  const zoom = region ? zoomValue : 1;
  const zoomedRegion = region && { x: region.x * zoom, y: region.y * zoom, width: region.width * zoom, height: region.height * zoom };
  const zoomedDensity = density && density / zoom;
  const fractional = zoomedRegion && [zoomedRegion.x, zoomedRegion.y, zoomedRegion.width, zoomedRegion.height].some(value => !Number.isInteger(value));

  const captureRegion = zoomedRegion && fractional ? {
    x: Math.floor(zoomedRegion.x), y: Math.floor(zoomedRegion.y),
    width: Math.ceil(zoomedRegion.x + zoomedRegion.width) - Math.floor(zoomedRegion.x),
    height: Math.ceil(zoomedRegion.y + zoomedRegion.height) - Math.floor(zoomedRegion.y),
  } : zoomedRegion;

  if (captureRegion && zoomedDensity && (captureRegion.width * captureRegion.height * zoomedDensity ** 2 > 100_000_000 || Math.max(captureRegion.width, captureRegion.height) * zoomedDensity > 32768)) {
    throw new Error("截图区域超过图像预算；请使用较小 clip，不返回截断或占位图。");
  }

  const cdpParams: Record<string, unknown> = { format: "png", fromSurface: true, optimizeForSpeed: true };

  if (captureRegion) {
    cdpParams.clip = {
      x: captureRegion.x,
      y: captureRegion.y,
      width: captureRegion.width,
      height: captureRegion.height,
      scale: clipScale,
    };
    cdpParams.captureBeyondViewport = true;
  }

  const cssWidth = clip ? clip.width : preViewport.cssWidth;
  const cssHeight = clip ? clip.height : preViewport.cssHeight;

  let dataUrl: string;
  let source: ScreenshotResult["source"];
  let curtainDispatched = false;
  holdAttach(tab.id);

  try {
    await curtain(tab.id, true, beforeDispatch, () => { curtainDispatched = true; }, params.keepMarks === true);

    try {
      const captured = await sendCommand<{ data?: string }>(tab.id, "Page.captureScreenshot", cdpParams, undefined, 10_000);

      if (!captured.data) throw new Error("Page.captureScreenshot 返回空数据");
      dataUrl = `data:image/png;base64,${captured.data}`;
      source = "cdp";

      if (fractional && captureRegion && zoomedRegion && zoomedDensity) dataUrl = await cropFractionalRegion(dataUrl, captureRegion, zoomedRegion, zoomedDensity);
    } catch (e) {
      if (clip || fullPage) throw new Error(`局部/全页截图失败（${oneLine(e)}）`);
      dataUrl = await visibleFallback(tab, e);
      source = "visible-tab";
      scaleMode = "raw";
    } finally {
      await curtain(tab.id, false);
    }

    return await buildResult({
      tabId: tab.id, dataUrl, source, preUrl: pre.url ?? "", preViewport,
      verifyForeground: source === "visible-tab", cssWidth, cssHeight,
      fullPage: fullPage || undefined, clip: params.clip, scale: params.clip?.scale !== undefined ? undefined : scaleMode,
      documentId: preViewport.documentId,
      origin: region ? { x: region.x, y: region.y } : undefined,
      scroll: region ? { x: preViewport.scrollX, y: preViewport.scrollY } : undefined,
      density: source === "visible-tab" ? (dpr || undefined) : density,
    });
  } catch (error) {
    if (curtainDispatched) throw Object.assign(error instanceof Error ? error : new Error(String(error)), {executionFact: "unknown"});
    throw error;
  } finally {
    releaseAttachHold(tab.id);
  }
}
