import { FETCH_READ_MS } from "./timeouts.js";

export const FETCH_MAX_BYTES = 512 * 1024;

export const FETCH_READ_DEADLINE_MS = FETCH_READ_MS;

export const FETCH_MAX_REDIRECTS = 3;

const FETCH_ALLOWED_METHODS = ["GET", "POST"] as const;

type FetchMethod = (typeof FETCH_ALLOWED_METHODS)[number];

export class FetchRefused extends Error {
  readonly executionFact = "not_executed";
}

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.localdomain|.*\.home\.arpa|(?:.*\.)?(?:nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me))$/i;

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");

  if (parts.length !== 4) return null;
  const nums: number[] = [];

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);

    if (n < 0 || n > 255) return null;
    nums.push(n);
  }

  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;

  if (a === 100 && b >= 64 && b <= 127) return true;

  if (a === 169 && b === 254) return true;

  if (a === 172 && b >= 16 && b <= 31) return true;

  if (a === 192 && b === 168) return true;

  return a === 192 && b === 0 && (c === 0 || c === 2);
}

function parseIpv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  const clean = host.split("%")[0] ?? "";
  const halves = clean.split("::");

  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;

      if (i === tokens.length - 1 && token.includes(".")) {
        const v4 = parseIpv4(token);

        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        out.push(parseInt(token, 16));
      }
    }

    return out;
  };

  const left = parseSide(halves[0]!);
  const right = halves.length === 2 ? parseSide(halves[1]!) : [];

  if (!left || !right) return null;

  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;

  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4(g: number[]): [number, number, number, number] {
  return [(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff];
}

function isPrivateIpv6(g: number[]): boolean {
  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;

  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;

  if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) return isPrivateIpv4(embeddedIpv4(g));

  if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
    return isPrivateIpv4(embeddedIpv4(g));
  }

  const head = g[0]!;

  return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80 || (head & 0xffc0) === 0xfec0 || (head & 0xff00) === 0xff00;
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = normalizeHost(hostname);

  if (!host || PRIVATE_HOST.test(host)) return true;
  const v4 = parseIpv4(host);

  if (v4) return isPrivateIpv4(v4);
  const v6 = parseIpv6(host);

  return v6 ? isPrivateIpv6(v6) : false;
}

export function isReservedInvalidHost(hostname: string): boolean {
  const host = normalizeHost(hostname);

  return host === "invalid" || host.endsWith(".invalid");
}

interface FetchRequest {
  url: string;
  method: FetchMethod;
  headers: Record<string, string>;
  body?: string;
}

export function normalizeFetchRequest(raw: {
  url?: unknown;
  method?: unknown;
  headers?: unknown;
  body?: unknown;
}): FetchRequest {
  const url = typeof raw.url === "string" ? raw.url.trim() : "";

  if (!url) throw new FetchRefused("fetch 需要 url。");
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new FetchRefused(`fetch 的 url 无效：${url.slice(0, 120)}。需要完整 http(s) 地址。`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FetchRefused(`fetch 只支持 http(s)，收到 ${parsed.protocol}。操作未执行。`);
  }

  const host = normalizeHost(parsed.hostname);
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new FetchRefused(`fetch 拒绝本地/私网地址（${host || parsed.hostname}）：带着登录态的请求不能指向本机服务，没有发出请求。要读这个页面，请用 open_tab 或 navigate 打开它，再用 snapshot 阅读。`);
  }

  const method = String(raw.method ?? "GET").toUpperCase();

  if (!(FETCH_ALLOWED_METHODS as readonly string[]).includes(method)) {
    throw new FetchRefused(`fetch 只允许 ${FETCH_ALLOWED_METHODS.join("/")}；${method} 会改服务端数据，未执行。`);
  }

  const headers: Record<string, string> = {};

  if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
    for (const [key, value] of Object.entries(raw.headers as Record<string, unknown>)) {
      if (typeof value !== "string") throw new FetchRefused(`fetch 的 header ${key} 必须是字符串。`);

      if (/^(host|cookie|content-length)$/i.test(key)) continue;
      headers[key] = value;
    }
  }

  const body = typeof raw.body === "string" ? raw.body : undefined;

  if (body !== undefined && method === "GET") throw new FetchRefused("GET 不带 body；要提交数据请用 POST。");

  return { url: parsed.toString(), method: method as FetchMethod, headers, body };
}

type CappedStopReason = "complete" | "limit" | "deadline" | "abort";

interface CappedRead {
  text: string;
  retainedBytes: number;
  readBytes: number;
  totalBytes: number | null;
  truncated: boolean;
  stoppedReason: CappedStopReason;
  bytes: number;
}

function headerTotalBytes(response: Response): number | null {
  const raw = response.headers.get("content-length");

  if (!raw) return null;
  const n = Number(raw);

  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function redirectUrl(response: Response, currentUrl: string): string | null {
  if (response.status < 300 || response.status >= 400) return null;
  const location = response.headers.get("location");

  if (!location) return null;

  try {
    return new URL(location, currentUrl).toString();
  } catch {
    throw new FetchRefused("fetch 的重定向地址无效，操作未执行。");
  }
}

export function assertRedirectAllowed(fromUrl: string, toUrl: string): void {
  const from = new URL(fromUrl);
  const to = new URL(toUrl);

  if (from.origin !== to.origin) {
    throw new FetchRefused(`fetch 拒绝跨源重定向（${from.origin} → ${to.origin}）。操作未执行。`);
  }

  normalizeFetchRequest({ url: toUrl });
}

export async function readCappedText(
  response: Response,
  maxBytes: number = FETCH_MAX_BYTES,
  opts: { signal?: AbortSignal; deadlineMs?: number; now?: () => number } = {},
): Promise<CappedRead> {
  const totalBytes = headerTotalBytes(response);
  const now = opts.now ?? Date.now;
  const deadline = opts.deadlineMs !== undefined ? now() + opts.deadlineMs : undefined;
  const chunks: Uint8Array[] = [];
  let retainedBytes = 0;
  let readBytes = 0;
  let stoppedReason: CappedStopReason = "complete";

  const finish = (reason: CappedStopReason): CappedRead => {
    const retained = new Uint8Array(retainedBytes);
    let offset = 0;

    for (const chunk of chunks) {
      retained.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const decoder = new TextDecoder("utf-8", { fatal: false });
    const text = decoder.decode(retained, { stream: true }) + decoder.decode();

    return {
      text,
      retainedBytes,
      readBytes,
      totalBytes,
      truncated: reason === "limit" || reason === "deadline" || reason === "abort" || (totalBytes !== null && totalBytes > retainedBytes),
      stoppedReason: reason,
      bytes: retainedBytes,
    };
  };

  if (opts.signal?.aborted) return finish("abort");
  const body = response.body;

  if (!body) {
    const fallback = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));

    if (fallback.byteLength > maxBytes) {
      chunks.push(fallback.subarray(0, maxBytes));
      retainedBytes = maxBytes;
      readBytes = fallback.byteLength;

      return finish("limit");
    }

    chunks.push(fallback);
    retainedBytes = fallback.byteLength;
    readBytes = fallback.byteLength;

    return finish("complete");
  }

  const reader = body.getReader();

  try {
    for (;;) {
      if (opts.signal?.aborted) {
        await reader.cancel().catch(() => {});

        return finish("abort");
      }

      if (deadline !== undefined && now() >= deadline) {
        await reader.cancel().catch(() => {});

        return finish("deadline");
      }

      const { done, value } = await reader.read();

      if (done) return finish(stoppedReason);

      if (!value || value.byteLength === 0) continue;
      readBytes += value.byteLength;

      if (retainedBytes >= maxBytes) {
        stoppedReason = "limit";
        await reader.cancel().catch(() => {});

        return finish("limit");
      }

      const room = maxBytes - retainedBytes;

      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        retainedBytes += room;
        stoppedReason = "limit";
        await reader.cancel().catch(() => {});

        return finish("limit");
      }

      chunks.push(value);
      retainedBytes += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
    }
  }

  return finish(stoppedReason);
}
