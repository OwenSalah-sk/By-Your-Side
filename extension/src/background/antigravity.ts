import { ANTIGRAVITY_PORT, INPROC_DOCUMENT } from "../inproc/shared.js";

export function attachAntigravityHost(port: chrome.runtime.Port): boolean {
  if (port.name !== ANTIGRAVITY_PORT) return false;
  const page = port.sender?.url?.split(/[?#]/, 1)[0];
  const settings = page === chrome.runtime.getURL("settings.html");
  if (port.sender?.id !== chrome.runtime.id || !settings && page !== chrome.runtime.getURL(INPROC_DOCUMENT)) {
    port.disconnect();
    return true;
  }

  let native: chrome.runtime.Port | undefined;
  let connected = true;
  const reply = (message: unknown) => {
    if (connected) try { port.postMessage(message); } catch {}
  };
  port.onDisconnect.addListener(() => {
    connected = false;
    native?.disconnect();
  });
  port.onMessage.addListener((request: unknown) => {
    if (native) return;
    if (!request || typeof request !== "object" || !("type" in request) ||
        request.type !== "prompt" && !(settings && request.type === "catalog")) return port.disconnect();
    if (typeof chrome.runtime.connectNative !== "function") {
      reply({ type: "error", message: "扩展刚获得本机通信权限，需要重启扩展后才能连接。" });
      return;
    }
    try {
      native = chrome.runtime.connectNative("com.byyourside.antigravity");
      native.onMessage.addListener(reply);
      native.onDisconnect.addListener(() => {
        const detail = chrome.runtime.lastError?.message ?? "";
        if (/native messaging host|forbidden|access/i.test(detail)) reply({ type: "host_missing" });
        else if (connected) port.disconnect();
      });
      native.postMessage(request);
    } catch { reply({ type: "host_missing" }); }
  });
  return true;
}
