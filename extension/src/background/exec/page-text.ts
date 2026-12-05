import { LEAD_SESSION_ID } from "../../../../shared/protocol.js";
import { assertNoPendingDialog } from "../page-events.js";
import { resolveReadableTab } from "../state.js";
import { pdfText, tabShowsPdf } from "./pdf-text.js";

export async function pageText(params: { tabId?: number; max?: number }, sessionId: string = LEAD_SESSION_ID): Promise<{ text: string; totalChars: number; tabId: number; url?: string; title?: string; links?: Array<{ text: string; href: string }> }> {
  const tab = await resolveReadableTab(params.tabId, sessionId);

  if (tab.id == null) throw new Error("工作标签页无效");
  assertNoPendingDialog(tab.id);

  if (await tabShowsPdf(tab.id)) {
    const text = await pdfText(tab.id, tab.url ?? "");
    const max = params.max ?? 12_000;

    return { text: text.slice(0, max), totalChars: text.length, tabId: tab.id, url: tab.url, title: tab.title };
  }

  const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, injectImmediately: true, world: "ISOLATED", func: readMainText, args: [params.max ?? 12_000] });
  const value = result?.result;

  if (!value) throw new Error("读不到这个页面的正文");

  return { ...value, tabId: tab.id };
}

function readMainText(max: number): { text: string; totalChars: number; url: string; title: string; links?: Array<{ text: string; href: string }> } {
  const SKIP = new Set(["NAV", "HEADER", "FOOTER", "ASIDE", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME", "BUTTON", "SELECT", "FORM"]);
  // WHY: CSS display:contents elements generate no layout box so checkVisibility() returns false even when their descendants are visible (e.g. Substack article wrappers).
  const isDisplayContents = (el: Element, cs: CSSStyleDeclaration = getComputedStyle(el)): boolean => {
    if (cs.display !== "contents" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) if (getComputedStyle(parent).display === "none") return false;
    return true;
  };
  const visible = (el: Element) => el.checkVisibility() || isDisplayContents(el);
  const visibleDescendant = (el: Element): boolean => {
    if (el.checkVisibility()) return true;
    const cs = getComputedStyle(el);

    return cs.display === "contents" && cs.visibility !== "hidden" && cs.visibility !== "collapse";
  };
  const visibleLabel = (el: Element): string => {
    let text = "";
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
      else if (node.nodeType === Node.ELEMENT_NODE) {
        const child = node as Element;
        if (!SKIP.has(child.tagName) && child.getAttribute("aria-hidden") !== "true" && visibleDescendant(child)) text += visibleLabel(child);
      }
    }
    return text;
  };
  const candidates = [...document.querySelectorAll<HTMLElement>("main, article, [role=main]")].filter(visible);
  let root: HTMLElement | null = document.body;
  if (candidates.length === 1) root = candidates[0]!;
  else if (candidates.length > 1) {
    let bestLen = -1;
    for (const candidate of candidates) {
      const len = candidate.innerText.length;
      if (len > bestLen) { bestLen = len; root = candidate; }
    }
  }
  const out: string[] = [];
  const externalLinks: Array<{ text: string; href: string }> = [];
  const internalLinks: Array<{ text: string; href: string }> = [];
  const seenHref = new Set<string>();
  const pageKey = `${location.origin}${location.pathname}${location.search}`;
  const collectLink = (el: Element): void => {
    const raw = el.getAttribute("href")?.trim();
    if (!raw || raw.startsWith("#")) return;
    let parsed: URL;
    try { parsed = new URL(raw, location.href); } catch { return; }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || `${parsed.origin}${parsed.pathname}${parsed.search}` === pageKey) return;
    if (parsed.href.length > 240) return;
    const href = parsed.href;
    const label = visibleLabel(el).replace(/\s+/g, " ").trim().slice(0, 80);
    if (label.length < 2 || seenHref.has(href)) return;
    seenHref.add(href);
    const bucket = parsed.hostname === location.hostname ? internalLinks : externalLinks;
    if (bucket.length < 20) bucket.push({ text: label, href });
  };

  const walk = (el: Element, inCell: boolean): void => {
    if (SKIP.has(el.tagName) || el.getAttribute("aria-hidden") === "true" || el.getAttribute("role") === "navigation") return;
    const cs = getComputedStyle(el);
    const contents = cs.display === "contents";
    if (contents ? cs.visibility === "hidden" || cs.visibility === "collapse" : !el.checkVisibility()) return;
    if (el.tagName === "A") collectLink(el);
    if (el.tagName === "BR") { out.push("\n"); return; }
    const cell = cs.display === "table-cell";
    const block = !contents && !cell && !inCell && !cs.display.startsWith("inline");
    const level = /^H([1-6])$/.exec(el.tagName)?.[1];

    out.push(cell ? " " : block ? "\n" : "");

    if (level) out.push(`${"#".repeat(Number(level))} `);

    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) out.push(node.textContent ?? "");
      else if (node.nodeType === Node.ELEMENT_NODE) walk(node as Element, inCell || cell);
    }

    out.push(cell ? " " : block ? "\n" : "");
  };

  if (root) {
    walk(root, false);
    if (!out.join("").trim()) {
      SKIP.delete("FORM");
      walk(root, false);
    }
  }
  const text = out.join("").replace(/[ \t\u00A0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const links = [...externalLinks, ...internalLinks].slice(0, 20);

  return { text: text.slice(0, max), totalChars: text.length, url: location.href, title: document.title, ...(links.length ? { links } : {}) };
}
