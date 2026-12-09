import { linkOwnsPoint, wrappedLinkPoint } from "../shared/wrapped-link.js";
import {replaceEditableText} from "../shared/editable-text.js";
import { readInputRange } from "../shared/range-input.js";
import { DEMONSTRATION_GUARDS } from "../../../shared/demonstrated-skill.js";
import type { InputRangeReadout } from "../../../shared/page-readout.js";
import { parseTarget, resolveArgs, resolveTargetSelector } from "../shared/target.js";
import { FILL_UNDO_SUBMIT } from "../relay.js";

(function () {
  const ns = (window.__sideagent ??= {});

  if (ns.dom) return;
  ns.refs ??= new Map<number, Element>();

  document.addEventListener("submit", (event) => {
    const form = event.target;

    if (!event.isTrusted || !(form instanceof HTMLFormElement)) return;
    const tokens = [...form.elements].flatMap((el) => el.getAttribute("data-sideagent-undo") ?? []);

    if (!tokens.length) return;
    const report = (navigated?: true) => void chrome.runtime.sendMessage({ type: FILL_UNDO_SUBMIT, tokens, ...(navigated ? { navigated } : {}) }).catch(() => {  });
    const method = (event as SubmitEvent).submitter?.getAttribute("formmethod")?.toLowerCase() || form.method;

    if (method !== "get") { report(); return; }
    setTimeout(() => report(event.defaultPrevented ? undefined : true), 0);
  }, true);

  function mustResolve(target: string): Element {
    if (target.startsWith("@")) {
      const n = Number(target.slice(1));
      const el = Number.isInteger(n) ? ns.refs?.get(n) : undefined;

      if (!el || !el.isConnected) throw new Error(`ref ${target} 已失效，操作未执行。请重新 snapshot，在当前页面确认目标并使用新的 ref；不要继续重试旧 ref。`);

      return el;
    }

    const parsed = parseTarget(target);

    if (!parsed || parsed.kind === "ref") {
      throw new Error(`无效的 target: ${target}。操作未执行。请重新 snapshot，从当前结果选择 @ref、loc=css:、loc=role:、loc=href:、原生 CSS、xpath= 或 text=。`);
    }

    const args = resolveArgs(parsed);

    return resolveTargetSelector(args.kind, args.selector, DEMONSTRATION_GUARDS);
  }


  function topViewportRect(el: Element): { x: number; y: number; width: number; height: number } {
    const r = el.getBoundingClientRect();
    let x = r.x;
    let y = r.y;
    let win: Window | null = el.ownerDocument.defaultView;

    while (win && win !== win.top) {
      const frame = win.frameElement as Element | null;

      if (!frame) break;
      const fr = frame.getBoundingClientRect();
      x += fr.x;
      y += fr.y;
      win = win.parent;
    }

    return { x, y, width: r.width, height: r.height };
  }

  type SelectSpec = string | { value?: string; label?: string; index?: number } | null;

  function applySelectOption(select: HTMLSelectElement, values: SelectSpec | SelectSpec[]): {
    selected: string[];
    labels: string[];
  } {
    const requested: SelectSpec[] =
      values === null ? [] : Array.isArray(values) ? values : [values];

    const clear = requested.length === 0;

    if (!select.multiple && requested.length > 1) {
      throw new Error("非 multiple 的 select 不能一次选多项。操作未执行。");
    }

    const matches: HTMLOptionElement[] = [];

    if (!clear) {
      for (const item of requested) {
        let match: HTMLOptionElement | undefined;

        if (item === null) continue;

        if (typeof item === "string") {
          const wanted = item.trim();
          match =
            [...select.options].find((o) => o.value === wanted || o.text.trim() === wanted) ??
            [...select.options].find((o) => o.text.includes(wanted) || (wanted && wanted.includes(o.text.trim())));
        } else if (typeof item.index === "number") {
          match = select.options[item.index];

          if (!match) throw new Error(`select 没有 index=${item.index} 的选项。操作未执行。`);
        } else if (typeof item.value === "string") {
          match = [...select.options].find((o) => o.value === item.value);
        } else if (typeof item.label === "string") {
          const wanted = item.label.trim();
          match =
            [...select.options].find((o) => o.text.trim() === wanted) ??
            [...select.options].find((o) => o.label === wanted || o.text.includes(wanted));
        }

        if (!match) throw new Error(`下拉框没有匹配选项: ${JSON.stringify(item)}。可选：${[...select.options].map((o) => o.text.trim()).join(" / ")}。操作未执行；不要往网页里加选项，告诉用户这里没有这一项。`);
        matches.push(match);
      }
    }

    for (let i = 0; i < select.options.length; i++) select.options[i]!.selected = false;

    for (const match of matches) match.selected = true;

    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const selected = [...select.selectedOptions].map((o) => o.value);
    const labels = [...select.selectedOptions].map((o) => o.text.trim());

    return { selected, labels };
  }

  function scrollIntoView(el: Element): void {
    const anyEl = el as unknown as { scrollIntoViewIfNeeded?: (o?: Record<string, unknown>) => void };

    if (typeof anyEl.scrollIntoViewIfNeeded === "function") {
      anyEl.scrollIntoViewIfNeeded({ block: "center", inline: "center" });
    } else {
      el.scrollIntoView({ block: "center", inline: "center" });
    }
  }

  function atBottom(): boolean {
    const doc = document.documentElement;
    const total = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0);

    return window.innerHeight + window.scrollY >= total - 2;
  }

  function ownsUpward(el: Element, hit: Element | null): boolean {
    if (!el || !hit) return false;

    if (el === hit) return true;

    if (typeof el.contains === "function" && el.contains(hit)) return true;
    let node: Node | null = hit;
    const seen = new Set<Node>();

    while (node) {
      if (node === el) return true;

      if (seen.has(node)) break;
      seen.add(node);

      const root: Node | null =
        typeof (node as Element).getRootNode === "function" ? (node as Element).getRootNode() : null;

      const host: Element | null = root !== null && "host" in root ? ((root as ShadowRoot).host ?? null) : null;

      if (host && host !== node) {
        node = host;
        continue;
      }

      node = (node as Element).parentElement;
    }

    return false;
  }

  function targetOwnsHit(el: Element, top: Element, x: number, y: number): boolean {
    if (ownsUpward(el, top)) return true;
    let node: Node | null = el;
    const seen = new Set<Node>();

    while (node) {
      if (seen.has(node)) break;
      seen.add(node);

      const root: Node | null =
        typeof (node as Element).getRootNode === "function" ? (node as Element).getRootNode() : null;

      const host: Element | null = root !== null && "host" in root ? ((root as ShadowRoot).host ?? null) : null;

      if (host && root && typeof (root as ShadowRoot).elementFromPoint === "function") {
        if (top === host) {
          const inner = (root as ShadowRoot).elementFromPoint(x, y);

          if (!inner || inner === top) return false;

          if (ownsUpward(el, inner)) return true;

          return targetOwnsHit(el, inner, x, y);
        }

        node = host;
        continue;
      }

      node = (node as Element).parentElement;
    }

    return false;
  }

  function assertHits(el: Element, x: number, y: number): void {
    if (el.ownerDocument !== document) {
      let localX = x;
      let localY = y;
      let win: Window | null = el.ownerDocument.defaultView;

      while (win && win !== win.top) {
        const frame = win.frameElement as Element | null;

        if (!frame) break;
        const fr = frame.getBoundingClientRect();
        localX -= fr.x;
        localY -= fr.y;
        win = win.parent;
      }

      const inner = el.ownerDocument.elementFromPoint(localX, localY);

      if (!inner || !ownsUpward(el, inner)) {
        throw new Error("目标被其他元素覆盖，操作未执行。请重新 snapshot 确认当前可点击目标，不要点击原坐标处的其他对象。");
      }

      return;
    }

    const top = document.elementFromPoint(x, y);

    if (!top) {
      throw new Error("目标处没有可命中的元素，操作未执行。请重新 snapshot 确认当前目标。");
    }

    if (!targetOwnsHit(el, top, x, y)) {
      throw new Error("目标被其他元素覆盖，操作未执行。请重新 snapshot 确认当前可点击目标，不要点击原坐标处的其他对象。");
    }
  }

  function assertViewportPoint(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("坐标无效，操作未执行。");
    }

    const width = window.innerWidth;
    const height = window.innerHeight;

    if (x < 0 || y < 0 || x >= width || y >= height) {
      throw new Error("坐标不在当前视口内，操作未执行。");
    }
  }

  const fragmentKeys = new WeakMap<Element, string>();
  function checkFragmentKey(el: Element, key?: string | null): void {
    if (key && fragmentKeys.get(el) !== key) throw new Error("TARGET_GONE: 链接已替换，操作未执行。");
  }

  let pointLock: Element | null = null;

  let nameLock: { target: string; el: Element } | null = null;

  function namedTargetLabel(target: string): string | null {
    const parsed = parseTarget(target);

    if (parsed?.kind === "text") return parsed.sel;

    if (parsed?.kind === "role") return parsed.name;

    return null;
  }

  function mustResolveNamed(target: string, verb: string): Element {
    const label = namedTargetLabel(target);

    if (label === null) return mustResolve(target);
    let el: Element;

    try {
      el = mustResolve(target);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      if (/未找到元素/.test(message)) throw new Error(`TARGET_GONE: 目标文字「${label}」已不在页面上，没有${verb}`);
      throw err;
    }

    if (nameLock && nameLock.target === target && nameLock.el !== el) {
      throw new Error(`TARGET_GONE: 目标文字「${label}」已换到别的元素上，没有${verb}`);
    }

    return el;
  }

  ns.dom = {
    resolve(target: string): Element | null {
      try {
        return mustResolve(target);
      } catch {
        return null;
      }
    },

    rectOf(target: string): SideAgentRect {
      const el = mustResolve(target);
      nameLock = namedTargetLabel(target) === null ? null : { target, el };
      scrollIntoView(el);
      const r = topViewportRect(el);

      if (r.width === 0 && r.height === 0) throw new Error("元素不可见（零尺寸）");

      if (el.localName === "a" && el.ownerDocument === document && el.getClientRects().length > 1) {
        const key = fragmentKeys.get(el) ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
        fragmentKeys.set(el, key);
        return { ...r, fragmentKey: key };
      }
      return r;
    },

    confirmForClick(target: string, fragmentKey?: string | null) {
      const el = mustResolveNamed(target, "点击");
      scrollIntoView(el);
      const r = topViewportRect(el);

      if (r.width === 0 && r.height === 0) throw new Error("元素不可见（零尺寸）");
      checkFragmentKey(el, fragmentKey);
      const point = fragmentKey ? wrappedLinkPoint(el) : undefined;
      const href = el instanceof HTMLAnchorElement ? el.href : "";
      if (point && !linkOwnsPoint(el, point[0], point[1], href)) throw new Error("链接片段被遮挡，操作未执行。");
      assertHits(el, point?.[0] ?? r.x + r.width / 2, point?.[1] ?? r.y + r.height / 2);

      return point ? { ...r, hitPoint: point, fragmentHref: href } : r;
    },

    hitTestAt(target: string, x: number, y: number, fragmentKey?: string | null, href?: string | null): { hit: true } {
      const el = mustResolveNamed(target, "点击");

      if (!el.isConnected) {
        throw new Error(`ref ${target} 已失效，操作未执行。请重新 snapshot，在当前页面确认目标并使用新的 ref；不要继续重试旧 ref。`);
      }

      checkFragmentKey(el, fragmentKey);
      if (href && !linkOwnsPoint(el, x, y, href)) throw new Error("链接命中目标已变化，操作未执行。");
      assertHits(el, x, y);
      nameLock = null;

      return { hit: true };
    },

    rememberPoint(x: number, y: number): { remembered: true; tag: string } {
      assertViewportPoint(x, y);
      const el = document.elementFromPoint(x, y);

      if (!el) {
        throw new Error("坐标处没有可命中的元素，操作未执行。无法确认该坐标操作。");
      }

      pointLock = el;

      return { remembered: true, tag: el.tagName };
    },

    confirmPoint(x: number, y: number): { same: true } {
      assertViewportPoint(x, y);
      const el = document.elementFromPoint(x, y);

      if (!el) {
        throw new Error("坐标处没有可命中的元素，操作未执行。无法确认该坐标操作。");
      }

      if (!pointLock || pointLock !== el || !el.isConnected) {
        throw new Error("坐标处对象已替换，操作未执行。不要点击原坐标处的其他对象。");
      }

      return { same: true };
    },

    click(target: string): { clicked: true } {
      const el = mustResolve(target);
      scrollIntoView(el);
      const r = el.getBoundingClientRect();

      const common = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: r.x + r.width / 2,
        clientY: r.y + r.height / 2,
      };

      el.dispatchEvent(new PointerEvent("pointerdown", { ...common, pointerType: "mouse" }));
      el.dispatchEvent(new MouseEvent("mousedown", common));
      el.dispatchEvent(new PointerEvent("pointerup", { ...common, pointerType: "mouse" }));
      el.dispatchEvent(new MouseEvent("mouseup", common));
      const html = el as HTMLElement;

      if (typeof html.click === "function") html.click();
      else el.dispatchEvent(new MouseEvent("click", common));

      return { clicked: true };
    },

    fill(target: string, value: string): { filled: true; range?: InputRangeReadout | null } | { refused: string } {
      let el: HTMLElement;

      try {
        el = mustResolveNamed(target, "填写") as HTMLElement;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);

        if (message.startsWith("TARGET_GONE:")) return { refused: message };
        throw err;
      } finally {
        nameLock = null;
      }

      const tag = el.tagName.toLowerCase();

      if (tag !== "select" && tag !== "input" && tag !== "textarea" && !el.isContentEditable) {
        return { refused: "元素不可填充（非 input/textarea/select/contenteditable），操作未执行" };
      }

      el.focus();

      if (tag === "select") {
        applySelectOption(el as HTMLSelectElement, value);

        return { filled: true };
      }

      if (tag === "input" || tag === "textarea") {
        const proto = tag === "input" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");

        if (desc?.set) desc.set.call(el, value);
        else (el as HTMLInputElement | HTMLTextAreaElement).value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));

        return { filled: true, range: readInputRange(el) };
      }

      replaceEditableText(el,value);

      return { filled: true };
    },

    selectOption(
      target: string,
      values: SelectSpec | SelectSpec[],
    ): { selected: string[]; labels: string[] } {
      const el = mustResolve(target) as HTMLElement;

      if (el.tagName.toLowerCase() !== "select") {
        throw new Error("selectOption 仅用于原生 <select>。操作未执行。");
      }

      el.focus();

      return applySelectOption(el as HTMLSelectElement, values);
    },

    scrollBy(dy: number | null): { atBottom: boolean } {
      const delta = typeof dy === "number" && Number.isFinite(dy) ? dy : Math.round(window.innerHeight * 0.8);
      window.scrollBy(0, delta);

      return { atBottom: atBottom() };
    },

    async scrollToBottom(maxSteps = 20): Promise<{ atBottom: boolean }> {
      let steps = 0;

      while (!atBottom() && steps < maxSteps) {
        window.scrollBy(0, window.innerHeight);
        steps += 1;
        await new Promise((r) => setTimeout(r, 120));
      }

      return { atBottom: atBottom() };
    },
  };

  for (const [name, fn] of Object.entries(ns.dom)) {
    (ns.dom as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      ns.lastDomError = undefined;
      const fail = (error: unknown): never => { ns.lastDomError = error instanceof Error ? error.message : String(error); throw error; };

      try {
        const value = (fn as (...a: unknown[]) => unknown)(...args);

        return value instanceof Promise ? value.catch(fail) : value;
      } catch (error) { return fail(error); }
    };
  }
})();
