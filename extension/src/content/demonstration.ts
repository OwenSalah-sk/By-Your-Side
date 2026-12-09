import { DEMONSTRATION_GUARDS, demonstrationPath, isDemonstratedStep, type DemonstratedStep, type DemonstratedTarget, type DemonstrationAction } from "../../../shared/demonstrated-skill.js";
import { redactCredentialText } from "../../../shared/untrusted.js";
import type { DemonstrationCapture, DemonstrationPageControl } from "../shared/demonstration-messages.js";
import { OVERLAY_ATTR } from "../shared/overlay.js";
import { resolveTargetSelector } from "../shared/target.js";

const CLICKABLE = "a[href],button,summary,[role=button],[role=tab],input[type=button],input[type=submit]";
const READABLE = "table,[role=table],[role=grid],ol,ul,dl,[role=status],[role=list],[role=region],article,section,p,h1,h2,h3";
const normalize = (text: string | null | undefined) => (text ?? "").replace(/\s+/gu, " ").trim();

function labelOf(el: Element): string {
  const ids = normalize(el.getAttribute("aria-labelledby")).split(" ").filter(Boolean);
  const labelled = ids.map(id => document.getElementById(id)?.textContent ?? "").join(" ");
  const labels = el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? Array.from(el.labels ?? [], label => {
    if (!label.contains(el)) return label.textContent;
    const copy = label.cloneNode(true) as HTMLLabelElement;
    for (const control of copy.querySelectorAll("input, select, textarea, button")) control.remove();

    return copy.textContent;
  }).join(" ") : "";
  const buttonValue = el instanceof HTMLInputElement && ["button", "submit"].includes(el.type) ? el.value : "";
  const text = el instanceof HTMLSelectElement ? "" : el.textContent;

  return [el.getAttribute("aria-label"), labelled, labels, buttonValue, el.getAttribute("title"), text, el.getAttribute("placeholder"), el.getAttribute("name")]
    .map(normalize).find(Boolean) ?? "";
}

function attributeOf(el: Element, keys: readonly NonNullable<DemonstratedTarget["attribute"]>["key"][]): DemonstratedTarget["attribute"] {
  for (const key of keys) {
    const value = el.getAttribute(key);

    if (value && /^[a-zA-Z_][\w:-]{0,63}$/.test(value) && redactCredentialText(value) === value) return { key, value };
  }
}

function captureStep(el: Element, action: DemonstrationAction, repair: boolean): { step: DemonstratedStep } | { reason?: "unsafe" } {
  const path = demonstrationPath(new URL(location.href));
  if (!path) return {};
  const area = el.parentElement?.closest("main[id],section[id],form[id],nav[id],[role=region][id]");
  const areaId = area && attributeOf(area, ["id"])?.value;
  const attribute = attributeOf(el, action === "read" || repair ? ["id", "data-testid", "name"] : ["data-testid", "name"]);
  const label = action === "read" ? normalize(el.getAttribute("aria-label") || el.getAttribute("title") || (el instanceof HTMLTableElement ? el.caption?.textContent : "") || "结果区域") : labelOf(el);
  const step = { action, path, target: { tag: el.localName, label, ...(attribute ? { attribute } : {}), ...(areaId ? { area: areaId } : {}) } };
  if (!isDemonstratedStep(step)) return {};

  try {
    return resolveTargetSelector("demonstration", JSON.stringify({ site: location.origin, step }), DEMONSTRATION_GUARDS) === el ? { step } : {};
  } catch (error) {
    return error instanceof Error && error.message.startsWith("DEMONSTRATION_UNSAFE:") ? { reason: "unsafe" } : {};
  }
}

export function installDemonstrationCapture(): () => boolean {
  if (window !== window.top) return () => false;
  let id: string | null = null;
  let picking = false;
  let repairing: DemonstrationAction | undefined;

  const send = (message: DemonstrationCapture): void => { void chrome.runtime.sendMessage(message).catch(() => {}); };
  const record = (el: Element, action: DemonstrationAction): void => {
    if (!id) return;
    const result = captureStep(el, action, repairing !== undefined);
    if ("step" in result) send({ type: "web-demonstration-step", id, step: result.step });
    else send({ type: "web-demonstration-blocked", id, ...(result.reason ? { reason: result.reason } : {}) });
  };

  const click = (event: MouseEvent): void => {
    const target = event.target;

    if (!event.isTrusted || event.button !== 0 || !(target instanceof Element) || target.closest(`[${OVERLAY_ATTR}]`)) return;
    if (picking) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const action = repairing ?? "read";
      const result = action === "read" ? target.closest(READABLE) ?? target.closest("[data-testid],[id]")
        : target.closest(action === "click" ? CLICKABLE : action === "fill" ? "input" : "select");
      picking = false;
      if (result) record(result, action);
      else if (id) send({ type: "web-demonstration-blocked", id });

      return;
    }

    const el = target.closest(CLICKABLE);
    if (el) record(el, "click");
  };

  const change = (event: Event): void => {
    if (!event.isTrusted || !(event.target instanceof Element) || event.target.closest(`[${OVERLAY_ATTR}]`)) return;
    if (event.target instanceof HTMLSelectElement) record(event.target, "select");
    if (!(event.target instanceof HTMLInputElement)) return;
    if (event.target.type === "checkbox" || event.target.type === "radio") {
      if (id) send({ type: "web-demonstration-blocked", id, reason: "toggle" });

      return;
    }
    if (["search", "text", "date", "number", "month", "week"].includes(event.target.type)) record(event.target, "fill");
  };

  chrome.runtime.onMessage.addListener((message: DemonstrationPageControl, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.type !== "web-demonstration-page") return;
    document.removeEventListener("click", click, true);
    document.removeEventListener("change", change, true);
    id = message.id;
    picking = message.pick === true;
    repairing = message.repair;
    if (id) {
      document.addEventListener("click", click, true);
      if (!repairing) document.addEventListener("change", change, true);
    }
    respond(true);
  });
  window.addEventListener("pageshow", event => { if (event.persisted) send({ type: "web-demonstration-ready" }); });
  send({ type: "web-demonstration-ready" });

  return () => id !== null;
}
