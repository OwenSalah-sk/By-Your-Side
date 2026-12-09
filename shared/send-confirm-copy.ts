import { classifyRequest, siteDisplayName } from "./request-confirm.js";
import { SEND_CONFIRM_MS } from "./timeouts.js";
import type { SendConfirmView } from "./protocol.js";

export interface ConfirmCopy {
  headline: string;
  impact?: string;
  quote?: string;
  yes: string;
  no: string;
  kind: "search" | "send" | "request" | "network";
  tech?: { method: string; path: string; body?: string };
}

function clipQuote(text: string): string {
  const value = text.replace(/…$/, "").replace(/\s+/g, " ").trim();
  return value.length > 160 ? `${value.slice(0, 159)}…` : value;
}

function looksJson(text: string): boolean {
  const t = text.trim();
  return t.startsWith("{") || t.startsWith("[");
}

export function confirmCopy(view: Pick<SendConfirmView, "host" | "label" | "content" | "recipient" | "route" | "kind" | "query" | "path" | "method" | "body">): ConfirmCopy {
  const site = siteDisplayName(view.host);
  const classified = view.route === "request"
    ? classifyRequest({ method: view.method ?? "POST", url: view.path ? `https://${view.host}${view.path}` : `https://${view.host}/`, body: view.body ?? view.content })
    : null;
  const kind = view.kind ?? (classified?.intent === "search" ? "search" : view.route === "request" ? "request" : "send");
  const query = view.query ?? classified?.query;
  const quoteSource = query ?? (view.content && !looksJson(view.content) ? view.content : undefined);
  const quote = quoteSource ? clipQuote(quoteSource) : undefined;
  const path = view.path ?? (view.route === "request" && /^[A-Z]+ \//.test(view.label) ? view.label.replace(/^[A-Z]+ /, "") : undefined);
  const method = view.method ?? (view.route === "request" ? "POST" : undefined);
  const tech = view.route === "request" || path || view.body
    ? { method: method ?? "POST", path: path ?? view.label, ...(view.body || (view.content && looksJson(view.content)) ? { body: view.body ?? view.content } : {}) }
    : undefined;

  if (kind === "search") {
    const what = quote ? `「${quote}」` : "这项内容";
    return {
      headline: site ? `要在 ${site} 上搜索${what}吗？` : `要搜索${what}吗？`,
      impact: "只是查找，不会发布或修改任何内容。",
      quote,
      yes: "允许搜索",
      no: "先不要",
      kind,
      tech,
    };
  }

  if (kind === "send") {
    const named = view.label.trim();
    const via = named ? `点「${named}」` : "发出去";
    const to = view.recipient ? `发给 ${view.recipient}` : via;
    const bit = quote ? `${via}把这段内容${view.recipient ? `发给 ${view.recipient}` : "发出去"}` : to;
    return {
      headline: site ? `要在 ${site} 上${bit}吗？` : `要${bit}吗？`,
      quote,
      yes: "发送",
      no: "先不发",
      kind,
      tech,
    };
  }

  if (kind === "network") {
    return {
      headline: site ? `要允许后台访问 ${site} 吗？` : "要允许这次后台访问吗？",
      impact: "浏览器无法确认它是否属于公网，可能因为开启了本机代理，或该地址指向本机或内网。确认后，本次会话再访问这个网站不再重复询问。",
      yes: "允许访问",
      no: "先不要",
      kind,
      tech,
    };
  }

  return {
    headline: site ? `要在 ${site} 上提交这项内容吗？` : "要提交这项内容吗？",
    impact: "提交后可能无法撤回。",
    quote,
    yes: "允许提交",
    no: "先不要",
    kind,
    tech,
  };
}

export function confirmSecondsLeft(now: number, startedAt: number | undefined, expiresAt: number | undefined): number {
  const start = startedAt ?? (expiresAt !== undefined ? expiresAt - SEND_CONFIRM_MS : now);
  const end = expiresAt ?? start + SEND_CONFIRM_MS;

  return Math.max(0, Math.ceil((end - now) / 1000));
}

export function confirmCountdown(now: number, startedAt: number | undefined, expiresAt: number | undefined): string {
  const left = confirmSecondsLeft(now, startedAt, expiresAt);
  if (left === 0) return "已到期";
  const minutes = String(Math.floor(left / 60)).padStart(2, "0");
  const seconds = String(left % 60).padStart(2, "0");
  return `${minutes}:${seconds} 后取消`;
}
