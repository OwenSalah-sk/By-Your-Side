import { fullerText, rangeAttributes, type InputRangeReadout } from "../../../shared/page-readout.js";

export interface AxNodeLite {
  nodeId: string;
  parentId?: string;
  childIds?: string[];
  ignored?: boolean;
  backendDOMNodeId?: number;
  frameId?: string;
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
  value?: { value?: unknown };
  properties?: { name: string; value?: { value?: unknown } }[];
}

const MAX_OUTPUT_CHARS = 24_000;

const MAX_LINE_TEXT = 200;
const MAX_PARAGRAPH_TEXT = 1000;

const MAX_NAME = 60;

const FULL_NAME_ROLES = new Set(["link", "heading"]);

const ITEM_MAX_CHARS = 40;

const MAX_NOTE_CHARS = 3_000;

export function itemNote(text: string): string {
  return ` — in item ${JSON.stringify(text.length > ITEM_MAX_CHARS ? `${text.slice(0, ITEM_MAX_CHARS - 1)}…` : text)}`;
}

const REF_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "cell",
  "gridcell",
  "row",
  "columnheader",
  "rowheader",
]);

export const RANGE_INPUT_ROLES = new Set(["InputTime", "Date", "DateTime", "spinbutton", "slider"]);

const DROP_SUBTREE_ROLES = new Set(["InlineTextBox", "LineBreak"]);

const COLLAPSE_ROLES = new Set(["generic", "none", "presentation", "Ignored"]);

const CONTENT_SCOPE_ROLES = new Set(["article", "main", "region", "blockquote"]);

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();

  return oneLine.length > max ? `${oneLine.slice(0, max - 3)}...` : oneLine;
}

function propValue(node: AxNodeLite, name: string): unknown {
  const p = node.properties?.find((x) => x.name === name);

  return p?.value?.value;
}

const ICON_GLYPHS = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;

export function withoutIconGlyphs(text: string): string {
  const cleaned = text.replace(ICON_GLYPHS, "");

  return cleaned.trim() || cleaned === text ? cleaned : "[图标]";
}

function staticTextOf(node: AxNodeLite): string | null {
  return (node.role?.value ?? "") === "StaticText" ? withoutIconGlyphs(String(node.name?.value ?? "")) : null;
}

function describe(node: AxNodeLite, parent: AxNodeLite | undefined, inputs: ReadonlyMap<number, InputRangeReadout>, secret: ReadonlySet<number>, nameMax = MAX_NAME, textMax = MAX_LINE_TEXT): string | null {
  const role = node.role?.value ?? "";

  if (DROP_SUBTREE_ROLES.has(role)) return null;
  const name = withoutIconGlyphs(String(node.name?.value ?? ""));
  const full = name ? fullerText(name, [node.description?.value, role === "StaticText" ? parent?.description?.value : undefined]) : undefined;
  const fullPart = full ? ` full=${JSON.stringify(clip(full, MAX_LINE_TEXT))}` : "";

  if (role === "StaticText") {
    return name ? `text: ${clip(name, textMax)}${fullPart}` : null;
  }

  if (COLLAPSE_ROLES.has(role)) return null;

  if (!name && !REF_ROLES.has(role) && !CONTENT_SCOPE_ROLES.has(role) && role !== "img" && role !== "iframe") {
    return null;
  }

  const parts: string[] = [role];

  if (name) parts.push(`"${clip(name, nameMax)}"${fullPart}`);
  const value = node.value?.value;
  const hasValue = value !== undefined && value !== null && value !== "";
  const range = node.backendDOMNodeId === undefined ? undefined : inputs.get(node.backendDOMNodeId);
  const hidden = node.backendDOMNodeId !== undefined && secret.has(node.backendDOMNodeId);

  if (hidden) { if (hasValue || range?.value) parts.push("value=<filled, hidden>"); }
  else if (hasValue) parts.push(`value=${JSON.stringify(clip(String(value), MAX_NAME))}`);

  if (range) {
    if (!hasValue && !hidden && range.value) parts.push(`value=${JSON.stringify(clip(range.value, MAX_NAME))}`);
    parts.push(rangeAttributes(range).trim());

    if (range.problem) parts.push(`invalid=${range.problem}`);
  }

  const level = propValue(node, "level");

  if (typeof level === "number") parts.push(`level=${level}`);

  for (const key of ["checked", "selected", "expanded", "disabled", "focused", "required"] as const) {
    const v = propValue(node, key);

    if (v === true || typeof v === "string") parts.push(v === true ? key : `${key}=${JSON.stringify(String(v))}`);
  }

  if (role === "link" || role === "iframe") {
    const url = propValue(node, "url");

    if (typeof url === "string" && url) parts.push(`url=${clip(url, 120)}`);
  }

  return parts.join(" ");
}

interface AxTextResult {
  text: string;
  backendIds: number[];
  truncated: boolean;
}

export interface AxLine {
  text: string;
  interactive: boolean;
  ref?: number;
  body: string;
  expandedBody?: string;
  depth: number;
  inField: boolean;
}

const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox"]);

function renderBudgeted(entries: readonly AxLine[], budget: number): { text: string; truncated: boolean; keptRefs: number[]; kept: AxLine[]; droppedRefs: number; droppedText: number } {
  let spare = budget - entries.reduce((sum, entry) => sum + entry.text.length + 1, 0);
  if (spare > 0) entries = entries.map(entry => {
    if (!entry.expandedBody) return entry;
    const extra = entry.expandedBody.length - entry.body.length;
    if (extra <= 0 || extra > spare) return entry;
    spare -= extra;
    const start = entry.text.indexOf(entry.body);
    return { ...entry, body: entry.expandedBody, text: entry.text.slice(0, start) + entry.expandedBody + entry.text.slice(start + entry.body.length) };
  });
  const interactiveCost = entries.reduce((sum, entry) => sum + (entry.interactive ? entry.text.length + 1 : 0), 0);

  if (interactiveCost > budget) {
    const kept: AxLine[] = [];
    const keptRefs: number[] = [];
    let used = 0;
    let droppedRefs = 0, droppedText = 0;

    for (const entry of entries) {
      const cost = entry.text.length + 1;

      if (used + cost > budget) { if (entry.interactive) droppedRefs++; else droppedText++; continue; }

      used += cost;
      kept.push(entry);

      if (entry.ref !== undefined) keptRefs.push(entry.ref);
    }

    return { text: kept.map(entry => entry.text).join("\n"), truncated: droppedRefs + droppedText > 0, keptRefs, kept, droppedRefs, droppedText };
  }

  let left = budget - interactiveCost;
  const kept: AxLine[] = [];
  const keptRefs: number[] = [];
  let droppedText = 0;

  for (const entry of entries) {
    if (entry.interactive) {
      kept.push(entry);

      if (entry.ref !== undefined) keptRefs.push(entry.ref);
      continue;
    }

    if (entry.text.length + 1 > left) { droppedText++; continue; }

    left -= entry.text.length + 1;
    kept.push(entry);
  }

  return { text: kept.map(entry => entry.text).join("\n"), truncated: droppedText > 0, keptRefs, kept, droppedRefs: 0, droppedText };
}

export function axTreeToText(nodes: AxNodeLite[], budget: number = MAX_OUTPUT_CHARS, inputs: ReadonlyMap<number, InputRangeReadout> = new Map(), secret: ReadonlySet<number> = new Set(), zeroSize: ReadonlyMap<number, boolean> = new Map(), items: ReadonlyMap<number, ItemNote> = new Map()): AxTextResult & { entries: AxLine[]; shown: AxLine[] } {
  const entries = axTreeLines(nodes, inputs, secret, zeroSize, items);
  const { text, truncated, keptRefs, kept, droppedRefs, droppedText } = renderBudgeted(entries, budget);
  const recover = "有效恢复方式：先滚动目标进入视口再 snapshot(scope=viewport)，或用 read_element / js 精确提取";

  const finalText = !truncated ? text
    : droppedRefs > 0
      ? `${text}\n... [truncated：这一页超出 ${budget} 字符预算，按文档顺序截掉了后面的 ${droppedRefs + droppedText} 行（其中 ${droppedRefs} 行带 ref），页面后半部分没有给出。${recover}]`
      : `${text}\n... [truncated，带 ref 的行都在；${droppedText} 行不带 ref 的文本超出 ${budget} 字符预算没有给出。${recover}]`;

  return { text: finalText, backendIds: keptRefs, truncated, entries: truncated ? entries : kept, shown: kept };
}

export function renderLines(entries: readonly AxLine[], budget: number): { text: string; truncated: boolean; keptRefs: number[] } {
  return renderBudgeted(entries, budget);
}

function axTreeLines(nodes: AxNodeLite[], inputs: ReadonlyMap<number, InputRangeReadout>, secret: ReadonlySet<number>, zeroSize: ReadonlyMap<number, boolean>, items: ReadonlyMap<number, ItemNote>): AxLine[] {
  const byId = new Map<string, AxNodeLite>();

  for (const n of nodes) byId.set(n.nodeId, n);
  const noted = new Set<number>();
  let noteChars = 0;
  const noteFor = (ref: number): string => {
    const found = items.get(ref);

    if (!found || noted.has(found.item)) return "";
    noted.add(found.item);
    const note = itemNote(found.text);

    if (noteChars + note.length > MAX_NOTE_CHARS) return "";
    noteChars += note.length;

    return note;
  };
  const textBelowSaysIt = (node: AxNodeLite, name: string): boolean => {
    const todo = (node.childIds ?? []).flatMap(id => byId.get(id) ?? []);

    for (let seen = 0; todo.length; seen++) {
      if (seen >= 200) return true;
      const n = todo.pop()!;

      if (!n.ignored && (n.role?.value ?? "") === "StaticText" && String(n.name?.value ?? "") && String(n.name?.value ?? "") !== name) return true;

      for (const id of n.childIds ?? []) { const child = byId.get(id); if (child) todo.push(child); }
    }

    return false;
  };
  const roots = nodes.filter((n) => !n.parentId || !byId.has(n.parentId));

  const entries: AxLine[] = [];
  const spoken = new Map<string, number>();
  const say = (text: string): void => { spoken.set(text, (spoken.get(text) ?? 0) + 1); };

  const unsay = (text: string): void => {
    const next = (spoken.get(text) ?? 0) - 1;

    if (next > 0) spoken.set(text, next); else spoken.delete(text);
  };

  const walk = (node: AxNodeLite, depth: number, parentFlat = false, inField = false): void => {
    const role = node.role?.value ?? "";

    if (DROP_SUBTREE_ROLES.has(role)) return;
    const zero = node.backendDOMNodeId === undefined ? undefined : zeroSize.get(node.backendDOMNodeId);
    const flatSelf = zero !== undefined;

    if (node.ignored) {
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);

        if (child) walk(child, depth, flatSelf, inField);
      }

      return;
    }

    const name = withoutIconGlyphs(String(node.name?.value ?? ""));
    const flat = zero === false || (parentFlat && role === "StaticText");
    const nameMax = FULL_NAME_ROLES.has(role) && name.length > MAX_NAME && !textBelowSaysIt(node, name) ? MAX_LINE_TEXT : MAX_NAME;
    const shown = zero === false && (!name || role === "StaticText") ? null : describe(node, node.parentId ? byId.get(node.parentId) : undefined, inputs, secret, nameMax);
    const described = shown !== null && flatSelf ? `${shown} zero-size` : shown;
    const textPayload = staticTextOf(node);
    let childDepth = depth;
    const words: string[] = [];

    if (described !== null) {
      const backendId = node.backendDOMNodeId;
      const hasRef = backendId !== undefined && role !== "RootWebArea" && role !== "WebArea" && !flat;
      const repeatedText = textPayload !== null && textPayload.length > 0 && (spoken.get(textPayload) ?? 0) > 0;

      if (!repeatedText) {
        const prefix = hasRef ? `[ref=${backendId}] ` : "";
        const line: AxLine = { text: `${"  ".repeat(depth)}${prefix}${described}${hasRef ? noteFor(backendId) : ""}`, interactive: hasRef, body: described, depth, inField };

        if (hasRef) line.ref = backendId;
        if (role === "StaticText" && name.length > MAX_LINE_TEXT) {
          const expanded = describe(node, node.parentId ? byId.get(node.parentId) : undefined, inputs, secret, nameMax, MAX_PARAGRAPH_TEXT);
          if (expanded) line.expandedBody = flatSelf ? `${expanded} zero-size` : expanded;
        }
        entries.push(line);

        if (name) { say(name); words.push(name); }

        if (textPayload && textPayload !== name) { say(textPayload); words.push(textPayload); }

        childDepth = depth + 1;
      } else {
        childDepth = depth;
      }
    }

    const children = node.backendDOMNodeId !== undefined && secret.has(node.backendDOMNodeId) ? [] : node.childIds ?? [];

    for (const id of children) {
      const child = byId.get(id);

      if (child) walk(child, childDepth, flatSelf, inField || FIELD_ROLES.has(role));
    }

    for (const word of words) unsay(word);
  };

  for (const root of roots) walk(root, 0);

  return entries;
}

const CONTROL_ROLES = new Set(["button", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider", "spinbutton", "tab", "menuitem", "menuitemcheckbox", "menuitemradio"]);

const MAX_TWINS = 300;
const MAX_ITEM_NODES = 500;

export interface RepeatedItems {
  byRef: Map<number, { item: number; from: number }>;
  items: Set<number>;
}

function isControlOrEditable(node: AxNodeLite, role: string): boolean {
  return CONTROL_ROLES.has(role) || node.properties?.some(p => p.name === "editable") === true;
}

function ownStaticText(node: AxNodeLite, zeroSize: ReadonlyMap<number, boolean>): string {
  if ((node.role?.value ?? "") !== "StaticText" || node.ignored) return "";
  if (node.backendDOMNodeId !== undefined && zeroSize.get(node.backendDOMNodeId) === false) return "";

  return String(node.name?.value ?? "").replace(/\s+/g, " ").trim();
}

function scanItem(byId: ReadonlyMap<string, AxNodeLite>, item: AxNodeLite, skip: AxNodeLite | undefined, zeroSize: ReadonlyMap<number, boolean>): string | null {
  let best = "";
  const todo = [item];

  for (let seen = 0; todo.length; seen++) {
    if (seen >= MAX_ITEM_NODES) return null;
    const node = todo.pop()!;
    const role = node.role?.value ?? "";

    if (node === skip || (node !== item && isControlOrEditable(node, role))) continue;
    const words = ownStaticText(node, zeroSize);

    if (words.length > best.length) best = words;

    for (const id of node.childIds ?? []) { const child = byId.get(id); if (child) todo.push(child); }
  }

  return best;
}

interface TreeIndex {
  nodes: readonly AxNodeLite[];
  byId: Map<string, number>;
  parentIdx: Int32Array;
  tin: Int32Array;
  tout: Int32Array;
  depth: Int32Array;
  tinToIdx: Int32Array;
  tinCount: number;
  hasCycleOrDag: boolean;
}

function buildTreeIndex(nodes: readonly AxNodeLite[]): TreeIndex {
  const n = nodes.length;
  const byId = new Map<string, number>();

  for (let i = 0; i < n; i++) byId.set(nodes[i]!.nodeId, i);
  const parentIdx = new Int32Array(n).fill(-1);
  const tin = new Int32Array(n).fill(-1);
  const tout = new Int32Array(n);
  const depth = new Int32Array(n);
  const tinToIdx = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const pid = nodes[i]!.parentId;

    if (pid !== undefined) {
      const p = byId.get(pid);

      if (p !== undefined) parentIdx[i] = p;
    }
  }

  let hasCycleOrDag = false;
  let timer = 0;
  const stackNode: number[] = [];
  const stackDepth: number[] = [];

  for (let i = n - 1; i >= 0; i--) {
    if (parentIdx[i] === -1) { stackNode.push(i); stackDepth.push(0); }
  }

  while (stackNode.length) {
    const raw = stackNode.pop()!;

    if (raw < 0) { tout[~raw] = timer; continue; }
    const d = stackDepth.pop()!;

    if (tin[raw] !== -1) { hasCycleOrDag = true; continue; }
    tin[raw] = timer;
    tinToIdx[timer++] = raw;
    depth[raw] = d;
    stackNode.push(~raw);
    const kids = nodes[raw]!.childIds;

    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) {
        const c = byId.get(kids[i]!);

        if (c !== undefined) { stackNode.push(c); stackDepth.push(d + 1); }
      }
    }
  }

  return { nodes, byId, parentIdx, tin, tout, depth, tinToIdx, tinCount: timer, hasCycleOrDag };
}

function createFastScanner(index: TreeIndex, zeroSize: ReadonlyMap<number, boolean>): (itemIdx: number, skipIdx: number) => string | null {
  const { nodes, byId, tin, tout, hasCycleOrDag } = index;

  if (hasCycleOrDag) {
    const byIdNode = new Map<string, AxNodeLite>();

    for (let i = 0; i < nodes.length; i++) byIdNode.set(nodes[i]!.nodeId, nodes[i]!);

    return (itemIdx, skipIdx) => scanItem(byIdNode, nodes[itemIdx]!, skipIdx >= 0 ? nodes[skipIdx] : undefined, zeroSize);
  }

  const n = nodes.length;
  const subCount = new Int32Array(n);
  const subBest = new Array<string>(n);
  const frame: number[] = [];

  const subScan = (startIdx: number): void => {
    if (subCount[startIdx] !== 0) return;
    frame.push(startIdx);

    while (frame.length) {
      const raw = frame.pop()!;

      if (raw < 0) {
        const idx = ~raw;
        const node = nodes[idx]!;
        let count = 1;
        let best = ownStaticText(node, zeroSize);
        const kids = node.childIds;

        if (kids) {
          for (let i = kids.length - 1; i >= 0; i--) {
            const c = byId.get(kids[i]!);

            if (c === undefined) continue;
            count += subCount[c]!;

            if (count > MAX_ITEM_NODES) { count = MAX_ITEM_NODES + 1; best = ""; break; }
            const cb = subBest[c]!;

            if (cb.length > best.length) best = cb;
          }
        }

        subCount[idx] = count;
        subBest[idx] = best;
        continue;
      }

      if (subCount[raw] !== 0) continue;
      const node = nodes[raw]!;

      if (isControlOrEditable(node, node.role?.value ?? "")) { subCount[raw] = 1; subBest[raw] = ""; continue; }
      const kids = node.childIds;

      if (!kids || kids.length === 0) { subCount[raw] = 1; subBest[raw] = ownStaticText(node, zeroSize); continue; }
      frame.push(~raw);

      for (let i = 0; i < kids.length; i++) {
        const c = byId.get(kids[i]!);

        if (c !== undefined && subCount[c] === 0) frame.push(c);
      }
    }
  };

  const todo: number[] = [];

  return (itemIdx: number, skipIdx: number): string | null => {
    const rt = tin[itemIdx]!;

    if (rt === -1) return "";
    const re = tout[itemIdx]!;
    const st = skipIdx >= 0 ? tin[skipIdx]! : -1;
    const skipInside = st >= rt && st < re;

    if (!skipInside) {
      const item = nodes[itemIdx]!;
      let count = 1;
      let best = ownStaticText(item, zeroSize);
      const kids = item.childIds;

      if (kids) {
        for (let i = kids.length - 1; i >= 0; i--) {
          const c = byId.get(kids[i]!);

          if (c === undefined) continue;

          if (subCount[c] === 0) subScan(c);
          count += subCount[c]!;

          if (count > MAX_ITEM_NODES) return null;
          const cb = subBest[c]!;

          if (cb.length > best.length) best = cb;
        }
      }

      return best;
    }

    let count = 0;
    let best = "";
    todo.length = 0;
    todo.push(itemIdx);

    while (todo.length) {
      const idx = todo.pop()!;

      if (idx === skipIdx) {
        count += 1;

        if (count > MAX_ITEM_NODES) return null;
        continue;
      }

      if (idx !== itemIdx) {
        const nt = tin[idx]!, ne = tout[idx]!;

        if (!(st >= nt && st < ne)) {
          if (subCount[idx] === 0) subScan(idx);
          count += subCount[idx]!;

          if (count > MAX_ITEM_NODES) return null;
          const cb = subBest[idx]!;

          if (cb.length > best.length) best = cb;
          continue;
        }
      }

      const node = nodes[idx]!;
      count += 1;

      if (count > MAX_ITEM_NODES) return null;

      if (idx !== itemIdx && isControlOrEditable(node, node.role?.value ?? "")) continue;
      const words = ownStaticText(node, zeroSize);

      if (words.length > best.length) best = words;
      const kids = node.childIds;

      if (kids) {
        for (let i = 0; i < kids.length; i++) {
          const c = byId.get(kids[i]!);

          if (c !== undefined) todo.push(c);
        }
      }
    }

    return best;
  };
}

function hasOtherInRange(sorted: readonly number[], lo: number, hi: number, exclude: number): boolean {
  let l = 0, r = sorted.length;

  while (l < r) {
    const mid = (l + r) >>> 1;

    if (sorted[mid]! < lo) l = mid + 1; else r = mid;
  }

  for (let i = l; i < sorted.length && sorted[i]! < hi; i++) {
    if (sorted[i] !== exclude) return true;
  }

  return false;
}

export function repeatedItems(nodes: readonly AxNodeLite[], zeroSize: ReadonlyMap<number, boolean> = new Map()): RepeatedItems {
  const index = buildTreeIndex(nodes);

  return computeRepeatedItems(index, createFastScanner(index, zeroSize));
}

export function repeatedItemsAndTexts(nodes: readonly AxNodeLite[], zeroSize: ReadonlyMap<number, boolean> = new Map()): { found: RepeatedItems; items: Map<number, ItemNote> } {
  const index = buildTreeIndex(nodes);
  const scan = createFastScanner(index, zeroSize);
  const found = computeRepeatedItems(index, scan);

  return { found, items: computeItemTexts(index, scan, found) };
}

function computeRepeatedItems(index: TreeIndex, scan: (itemIdx: number, skipIdx: number) => string | null): RepeatedItems {
  const { nodes, byId, parentIdx, tin: order, depth } = index;
  const groups = new Map<string, number[]>();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const role = n.role?.value ?? "";
    const name = String(n.name?.value ?? "").trim();

    if (n.ignored || n.backendDOMNodeId === undefined || !name || !REF_ROLES.has(role) || order[i] === -1) continue;
    const key = `${role}\u0000${name}`;
    const group = groups.get(key);

    if (group) group.push(i); else groups.set(key, [i]);
  }

  const up = (idx: number, steps: number): number => {
    let at = idx;

    for (let i = 0; i < steps && at >= 0; i++) at = parentIdx[at]!;

    return at;
  };
  const meet = (a: number, b: number): number => {
    const da = depth[a]!, db = depth[b]!;
    let x = da > db ? up(a, da - db) : a;
    let y = db > da ? up(b, db - da) : b;

    while (x >= 0 && y >= 0 && x !== y) { x = parentIdx[x]!; y = parentIdx[y]!; }

    return x >= 0 && x === y ? depth[x]! : -1;
  };
  const verdict = new Int8Array(nodes.length);
  const found: RepeatedItems = { byRef: new Map(), items: new Set() };

  for (const group of groups.values()) {
    if (group.length < 2 || group.length > MAX_TWINS) continue;
    group.sort((a, b) => order[a]! - order[b]!);

    const reach = new Int32Array(group.length);
    let start = 0x7fffffff;

    for (let i = 0; i < group.length; i++) {
      const idx = group[i]!;
      const shared = Math.max(i > 0 ? meet(idx, group[i - 1]!) : -1, i + 1 < group.length ? meet(idx, group[i + 1]!) : -1);
      const r = shared < 0 ? 0 : depth[idx]! - shared - 1;
      reach[i] = r;

      if (r > 0 && r < start) start = r;
    }

    if (start === 0x7fffffff) continue;
    const members: Array<{ idx: number; itemIdx: number; steps: number; chain: number[] }> = [];

    for (let i = 0; i < group.length; i++) {
      const maxSteps = reach[i]!;

      if (maxSteps < start) continue;
      const idx = group[i]!;
      const chain: number[] = [idx];

      for (let step = 1; step <= maxSteps; step++) {
        const next = parentIdx[chain[step - 1]!]!;

        if (next < 0) break;
        chain.push(next);
      }

      for (let steps = start; steps <= maxSteps; steps++) {
        const itemIdx = chain[steps];

        if (itemIdx === undefined || nodes[itemIdx]!.backendDOMNodeId === undefined) break;

        if (verdict[itemIdx] === 0) verdict[itemIdx] = scan(itemIdx, -1) ? 1 : -1;

        if (verdict[itemIdx] !== 1) continue;
        members.push({ idx, itemIdx, steps, chain });
        break;
      }
    }

    const othersHaveText = (m: { chain: number[] }, k: number) => {
      const atIdx = m.chain[k], viaIdx = m.chain[k - 1];

      if (atIdx === undefined) return false;
      const kids = nodes[atIdx]!.childIds;

      if (!kids) return false;

      for (let i = 0; i < kids.length; i++) {
        const c = byId.get(kids[i]!);

        if (c === undefined || c === viaIdx) continue;

        if (scan(c, -1)) return true;
      }

      return false;
    };
    const textByLevel: string[][] = new Array(members.length);
    const levelCounts: Array<Map<string, number>> = [];

    for (let j = 0; j < members.length; j++) {
      const m = members[j]!;
      const texts = new Array<string>(m.steps);

      for (let i = 0; i < m.steps; i++) {
        const atIdx = m.chain[i + 1];
        const text = (atIdx !== undefined ? scan(atIdx, m.idx) : null) ?? "";
        texts[i] = text;

        if (!text) continue;
        let counts = levelCounts[i];

        if (!counts) { counts = new Map(); levelCounts[i] = counts; }
        counts.set(text, (counts.get(text) ?? 0) + 1);
      }

      textByLevel[j] = texts;
    }

    for (let j = 0; j < members.length; j++) {
      const m = members[j]!;
      let lowest = 0;
      let chosen = 1;

      for (let k = 1; k <= m.steps; k++) {
        const text = textByLevel[j]![k - 1]!;

        if (!text) continue;
        lowest ||= k;

        if ((levelCounts[k - 1]?.get(text) ?? 0) <= 1) { chosen = k; break; }

        if (k === m.steps) { chosen = lowest; break; }

        if (othersHaveText(m, k + 1)) { chosen = -1; break; }
      }

      const itemBackend = nodes[m.itemIdx]!.backendDOMNodeId!;
      found.byRef.set(nodes[m.idx]!.backendDOMNodeId!, { item: itemBackend, from: chosen });
      found.items.add(itemBackend);
    }
  }

  return found;
}

export function itemTextOf(nodes: readonly AxNodeLite[], item: number, ref: number, from = 0): string | undefined {
  const byId = new Map<string, AxNodeLite>();
  let top: AxNodeLite | undefined;
  let control: AxNodeLite | undefined;

  for (const n of nodes) {
    byId.set(n.nodeId, n);

    if (n.backendDOMNodeId === item) top = n;

    if (n.backendDOMNodeId === ref) control = n;
  }

  if (!top) return undefined;

  return control ? itemTextIn(byId, top, control, from, new Map()) : "";
}

interface ItemNote {
  item: number;
  text: string;
}

export function itemTexts(nodes: readonly AxNodeLite[], found: RepeatedItems, zeroSize: ReadonlyMap<number, boolean> = new Map()): Map<number, ItemNote> {
  if (!found.byRef.size) return new Map();
  const index = buildTreeIndex(nodes);

  return computeItemTexts(index, createFastScanner(index, zeroSize), found);
}

function computeItemTexts(index: TreeIndex, scan: (itemIdx: number, skipIdx: number) => string | null, found: RepeatedItems): Map<number, ItemNote> {
  if (!found.byRef.size) return new Map();
  const { nodes, byId, parentIdx, tin, tout, tinToIdx, tinCount, hasCycleOrDag } = index;
  const byBackend = new Map<number, number>();

  for (let i = 0; i < nodes.length; i++) {
    const bid = nodes[i]!.backendDOMNodeId;

    if (bid !== undefined) byBackend.set(bid, i);
  }

  const wantedKeys = new Set<string>();
  const targets: Array<{ ref: number; item: number; from: number; topIdx: number; controlIdx: number; key: string }> = [];

  for (const [ref, { item, from }] of found.byRef) {
    if (from < 0) continue;
    const topIdx = byBackend.get(item), controlIdx = byBackend.get(ref);

    if (topIdx === undefined || controlIdx === undefined) continue;
    const control = nodes[controlIdx]!;
    const role = control.role?.value ?? "";

    if (!CONTROL_ROLES.has(role)) continue;
    const key = `${role}\u0000${String(control.name?.value ?? "").trim()}`;
    wantedKeys.add(key);
    targets.push({ ref, item, from, topIdx, controlIdx, key });
  }

  if (!targets.length) return new Map();
  const keyTins = new Map<string, number[]>();

  if (!hasCycleOrDag) {
    for (let t = 0; t < tinCount; t++) {
      const n = nodes[tinToIdx[t]!]!;

      if (n.ignored) continue;
      const role = n.role?.value ?? "";

      if (!CONTROL_ROLES.has(role)) continue;
      const key = `${role}\u0000${String(n.name?.value ?? "").trim()}`;

      if (!wantedKeys.has(key)) continue;
      let list = keyTins.get(key);

      if (!list) { list = []; keyTins.set(key, list); }
      list.push(t);
    }
  }

  const out = new Map<number, ItemNote>();
  const path: number[] = [];
  const todo: number[] = [];

  for (const { ref, item, from, topIdx, controlIdx, key } of targets) {
    path.length = 0;

    for (let at = parentIdx[controlIdx]!; at >= 0 && path.length < 64; at = parentIdx[at]!) {
      path.push(at);

      if (at === topIdx) break;
    }

    if (path.at(-1) !== topIdx) continue;
    const controlTin = tin[controlIdx]!;
    const sortedKeyTins = keyTins.get(key);
    let below = "";
    let chosen = "";
    let stopped = false;

    for (let i = 0; i < path.length; i++) {
      const atIdx = path[i]!;
      let hasTwin = false;

      if (!hasCycleOrDag && controlTin >= 0 && sortedKeyTins && tout[atIdx]! - tin[atIdx]! <= MAX_ITEM_NODES * 4) {
        hasTwin = hasOtherInRange(sortedKeyTins, tin[atIdx]!, tout[atIdx]!, controlTin);
      } else {
        todo.length = 0;
        todo.push(atIdx);

        for (let seen = 0; todo.length && seen < MAX_ITEM_NODES * 4; seen++) {
          const curIdx = todo.pop()!;
          const cur = nodes[curIdx]!;

          if (curIdx !== controlIdx && !cur.ignored && `${cur.role?.value ?? ""}\u0000${String(cur.name?.value ?? "").trim()}` === key) { hasTwin = true; break; }
          const kids = cur.childIds;

          if (kids) for (let k = 0; k < kids.length; k++) { const c = byId.get(kids[k]!); if (c !== undefined) todo.push(c); }
        }
      }

      if (hasTwin) { chosen = below; stopped = true; break; }
      const text = scan(atIdx, controlIdx);

      if (text === null) { chosen = below; stopped = true; break; }

      if (text && i + 1 >= Math.max(from, 1)) { chosen = text; stopped = true; break; }
      if (text) below = text;
    }

    const finalText = stopped ? chosen : below;

    if (finalText) out.set(ref, { item, text: finalText });
  }

  return out;
}

function itemTextIn(
  byId: ReadonlyMap<string, AxNodeLite>,
  top: AxNodeLite,
  control: AxNodeLite,
  from: number,
  zeroSize: ReadonlyMap<number, boolean>,
): string {
  const key = `${control.role?.value ?? ""}\u0000${String(control.name?.value ?? "").trim()}`;
  const twinInside = (root: AxNodeLite) => {
    const todo = [root];

    for (let seen = 0; todo.length && seen < MAX_ITEM_NODES * 4; seen++) {
      const node = todo.pop()!;

      if (node !== control && !node.ignored && `${node.role?.value ?? ""}\u0000${String(node.name?.value ?? "").trim()}` === key) return true;

      for (const id of node.childIds ?? []) { const child = byId.get(id); if (child) todo.push(child); }
    }

    return false;
  };
  const path: AxNodeLite[] = [];

  for (let at = control.parentId ? byId.get(control.parentId) : undefined; at && path.length < 64; at = at.parentId ? byId.get(at.parentId) : undefined) {
    path.push(at);

    if (at === top) break;
  }

  if (path.at(-1) !== top || from < 0) return "";
  let below = "";

  for (const [i, at] of path.entries()) {
    if (twinInside(at)) return below;
    const text = scanItem(byId, at, control, zeroSize);

    if (text === null) return below;

    if (text && i + 1 >= Math.max(from, 1)) return text;
    below = text || below;
  }

  return below;
}

export function enclosingItem(nodes: readonly AxNodeLite[], ref: number, isItem: (id: number) => boolean): number | undefined {
  const byId = new Map<string, AxNodeLite>();
  let at: AxNodeLite | undefined;

  for (const n of nodes) { byId.set(n.nodeId, n); if (n.backendDOMNodeId === ref) at = n; }

  for (let hops = 0; at && hops < 64; hops++, at = at.parentId ? byId.get(at.parentId) : undefined) {
    if (at.backendDOMNodeId !== undefined && at.backendDOMNodeId !== ref && isItem(at.backendDOMNodeId)) return at.backendDOMNodeId;
  }

  return undefined;
}
