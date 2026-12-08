import { redactCredentialText } from "./untrusted.js";

export const MAX_DEMONSTRATED_STEPS = 24;

export type DemonstrationAction = "click" | "fill" | "select" | "read";

export interface DemonstratedTarget {
  tag: string;
  label: string;
  attribute?: { key: "id" | "name" | "data-testid"; value: string };
  area?: string;
}

export interface DemonstratedStep {
  action: DemonstrationAction;
  path: string;
  target: DemonstratedTarget;
}

export interface WebDemonstration {
  site: string;
  startPath: string;
  steps: DemonstratedStep[];
}

export interface DemonstrationPlan extends WebDemonstration {
  name: string;
  purpose: string;
}

export interface DemonstrationInput {
  key: string;
  label: string;
}

export function demonstrationInputs(steps: readonly DemonstratedStep[]): DemonstrationInput[] {
  return steps.flatMap((step, index) => step.action === "fill" || step.action === "select"
    ? [{ key: `p${index + 1}`, label: step.target.label }] : []);
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));

export function isDemonstrationLabel(value: unknown, max = 100): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max
    && !/[\r\n]/.test(value) && redactCredentialText(value) === value;
}

const isIdentifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z_][\w:-]{0,63}$/.test(value) && redactCredentialText(value) === value;

export function isDemonstratedTarget(value: unknown): value is DemonstratedTarget {
  return record(value) && onlyKeys(value, ["tag", "label", "attribute", "area"]) && typeof value.tag === "string" && /^[a-z][a-z0-9-]{0,28}$/.test(value.tag)
    && isDemonstrationLabel(value.label) && (value.area === undefined || isIdentifier(value.area))
    && (value.attribute === undefined || (record(value.attribute) && onlyKeys(value.attribute, ["key", "value"]) && ["id", "name", "data-testid"].includes(String(value.attribute.key)) && isIdentifier(value.attribute.value)));
}

function pagePath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 350 && /^\/(?!\/)[^\\?#\r\n]*$/.test(value) && redactCredentialText(value) === value;
}

export function demonstrationPath(url: URL): string | null {
  return pagePath(url.pathname) ? url.pathname : null;
}

export function isDemonstratedStep(value: unknown): value is DemonstratedStep {
  return record(value) && onlyKeys(value, ["action", "path", "target"]) && ["click", "fill", "select", "read"].includes(String(value.action))
    && pagePath(value.path) && isDemonstratedTarget(value.target);
}

export function isWebDemonstration(value: unknown): value is WebDemonstration {
  if (!record(value) || typeof value.site !== "string" || !pagePath(value.startPath)) return false;
  try {
    const url = new URL(value.site);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== value.site) return false;
  } catch { return false; }

  return Array.isArray(value.steps) && value.steps.length > 1 && value.steps.length <= MAX_DEMONSTRATED_STEPS
    && value.steps.every(isDemonstratedStep)
    && value.steps.at(-1)?.action === "read" && value.steps.slice(0, -1).every(step => step.action !== "read");
}

export function isDemonstrationPlan(value: unknown): value is DemonstrationPlan {
  return record(value) && isDemonstrationLabel(value.name, 80) && isDemonstrationLabel(value.purpose, 240) && isWebDemonstration(value);
}
