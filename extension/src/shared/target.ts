import type { DemonstratedStep, DemonstrationGuards } from "../../../shared/demonstrated-skill.js";

type ParsedTarget =
  | { kind: "ref"; n: number }
  | { kind: "css"; sel: string }
  | { kind: "loc"; sel: string }
  | { kind: "demonstration"; sel: string }
  | { kind: "xpath"; sel: string }
  | { kind: "text"; sel: string }
  | { kind: "role"; role: string; name: string; nameMatch: "exact" | "substring" }
  | { kind: "href"; href: string };

const LOC_CSS = "loc=css:";

const LOC_ROLE = "loc=role:";

const LOC_HREF = "loc=href:";

function parseRoleLocator(body: string): ParsedTarget | null {
  const m = /^([A-Za-z0-9_-]+)\[name(\*=|=)(["'])([\s\S]*)\3\]$/.exec(body.trim());

  if (!m) return null;
  const role = m[1]!.toLowerCase();
  const nameMatch = m[2] === "*=" ? "substring" : "exact";
  const name = m[4]!;

  if (!role || !name) return null;

  return { kind: "role", role, name, nameMatch };
}

export function parseTarget(raw: unknown): ParsedTarget | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();

  if (!s) return null;

  if (s.startsWith("@")) {
    const rest = s.slice(1);

    if (!/^\d+$/.test(rest)) return null;
    const n = Number(rest);

    if (!Number.isSafeInteger(n) || n < 1) return null;

    return { kind: "ref", n };
  }

  if (s.startsWith("loc=demonstration:")) return { kind: "demonstration", sel: s.slice("loc=demonstration:".length) };

  if (s.startsWith(LOC_ROLE)) {
    return parseRoleLocator(s.slice(LOC_ROLE.length));
  }

  if (s.startsWith(LOC_HREF)) {
    const href = s.slice(LOC_HREF.length).trim();

    return href ? { kind: "href", href } : null;
  }

  if (s.startsWith(LOC_CSS)) {
    const sel = s.slice(LOC_CSS.length).trim();

    return sel ? { kind: "loc", sel } : null;
  }

  if (s.startsWith("xpath=")) {
    const sel = s.slice("xpath=".length).trim();

    return sel ? { kind: "xpath", sel } : null;
  }

  if (s.startsWith("text=")) {
    const sel = s.slice("text=".length).trim();

    return sel ? { kind: "text", sel } : null;
  }

  return { kind: "css", sel: s };
}

export function resolveArgs(parsed: Exclude<ParsedTarget, { kind: "ref" }>): { kind: string; selector: string } {
  if (parsed.kind === "role") {
    return {
      kind: "role",
      selector: JSON.stringify({ role: parsed.role, name: parsed.name, nameMatch: parsed.nameMatch }),
    };
  }

  if (parsed.kind === "href") {
    return { kind: "href", selector: parsed.href };
  }

  if (parsed.kind === "loc") {
    return { kind: "css", selector: parsed.sel };
  }

  return { kind: parsed.kind, selector: parsed.sel };
}

export function resolveTargetSelector(kind: string, selector: string, guards?: DemonstrationGuards): Element {
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  const lower = (value: string) => normalize(value).toLowerCase();

  function queryAllOpenShadow(root: Document | ShadowRoot, css: string): Element[] {
    const matches: Element[] = [];
    const queue: Array<Document | ShadowRoot> = [root];

    while (queue.length) {
      const scope = queue.pop()!;
      let found: NodeListOf<Element>;

      try {
        found = scope.querySelectorAll(css);
      } catch {
        throw new Error(
          "无效的选择器: " +
            css +
            "。操作未执行。target 支持 @N、loc=css:原生CSS、原生 CSS、loc=role:…[name=…]、loc=href:、xpath=、text=；不支持 loc=h3...、:has-text() 等 Playwright 定位语法。请先 snapshot，从当前结果选择目标后重试。",
        );
      }

      for (let i = 0; i < found.length; i++) matches.push(found[i]!);
      const all = scope.querySelectorAll("*");

      for (let i = 0; i < all.length; i++) {
        const shadow = (all[i] as Element).shadowRoot;

        if (shadow) queue.push(shadow);
      }
    }

    return matches;
  }

  function sameOriginDocuments(): Document[] {
    const docs: Document[] = [document];
    const queue: Document[] = [document];

    while (queue.length) {
      const doc = queue.shift()!;
      const frames = doc.querySelectorAll("iframe");

      for (let i = 0; i < frames.length; i++) {
        try {
          const child = (frames[i] as HTMLIFrameElement).contentDocument;

          if (child && docs.indexOf(child) < 0) {
            docs.push(child);
            queue.push(child);
          }
        } catch {
        }
      }
    }

    return docs;
  }

  function choices(pool: Element[]): string {
    const lines = pool.slice(0, 5).map((el, i) => {
      let path = "";

      try {
        const doc = el.ownerDocument;
        const parts: string[] = [];

        for (let node: Element | null = el; node && node !== doc.documentElement && !path; node = node.parentElement) {
          const id = node.getAttribute("id");
          const parent = node.parentElement;

          if (id && doc.querySelectorAll("#" + CSS.escape(id)).length === 1) parts.unshift("#" + CSS.escape(id));
          else parts.unshift(parent ? node.tagName.toLowerCase() + ":nth-child(" + (Array.prototype.indexOf.call(parent.children, node) + 1) + ")" : node.tagName.toLowerCase());

          const css = parts.join(" > ");

          if (doc.querySelectorAll(css).length === 1 && doc.querySelector(css) === el) path = css;
        }
      } catch {
        path = "";
      }

      const text = normalize(accessibleName(el) || el.textContent || "").slice(0, 60);
      const href = el.getAttribute("href");

      return (i + 1) + ") " + (path && el.ownerDocument === document ? "loc=css:" + path : "（同源 frame 内，没有顶层路径）") + " <" + el.tagName.toLowerCase() + "> \"" + text + "\"" + (href ? " href=" + href.slice(0, 80) : "") + (isVisible(el) ? "" : "（隐藏）");
    });

    return "候选：" + lines.join("；") + (pool.length > 5 ? "；另有 " + (pool.length - 5) + " 个" : "") + "。";
  }

  function pickUnique(pool: Element[], label: string): Element {
    if (pool.length === 0) {
      throw new Error(
        "未找到元素: " +
          label +
          "。操作未执行。请重新 snapshot 确认当前页面中的目标" +
          (label.indexOf("role:") >= 0 ? "；ARIA 可访问名不等于显示文本" : "") +
          "。",
      );
    }

    if (pool.length > 1) {
      throw new Error(
        "选择器匹配 " +
          pool.length +
          " 个元素: " +
          label +
          "。操作未执行；跨 frame/区域同名不会自动选择第一个匹配。" + choices(pool) + "选定一个，用它的 loc=css 直接操作。",
      );
    }

    return pool[0]!;
  }

  function resolveAcrossDocuments(findIn: (doc: Document) => Element[], label: string): Element {
    const docs = sameOriginDocuments();
    const top = findIn(docs[0]!);

    if (top.length === 1) return top[0]!;

    if (top.length > 1) {
      throw new Error(
        "选择器匹配 " +
          top.length +
          " 个元素: " +
          label +
          "。操作未执行；不会自动选择第一个匹配。" + choices(top) + "选定一个，用它的 loc=css 直接操作。",
      );
    }

    const frameHits: Element[] = [];

    for (let i = 1; i < docs.length; i++) {
      const hits = findIn(docs[i]!);

      for (let j = 0; j < hits.length; j++) frameHits.push(hits[j]!);
    }

    return pickUnique(frameHits, label);
  }

  function accessibleName(el: Element, excludeControl = false): string {
    const aria = el.getAttribute("aria-label");

    if (aria && normalize(aria)) return normalize(aria);
    const labelledBy = el.getAttribute("aria-labelledby");

    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
        .join(" ");

      if (normalize(text)) return normalize(text);
    }

    const html = el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> };

    if (html.labels && html.labels.length) {
      const text = Array.from(html.labels, lab => {
        if (!excludeControl || !lab.contains(el)) return lab.textContent ?? "";
        const copy = lab.cloneNode(true) as HTMLLabelElement;
        for (const control of copy.querySelectorAll("input, select, textarea, button")) control.remove();

        return copy.textContent ?? "";
      }).join(" ");

      if (normalize(text as string)) return normalize(text as string);
    }

    if (el.tagName === "IMG") {
      const alt = el.getAttribute("alt");

      if (alt && normalize(alt)) return normalize(alt);
    }

    if (el.tagName === "INPUT") {
      const input = el as HTMLInputElement;

      if (["button", "submit", "reset"].indexOf(input.type) >= 0 && input.value) return normalize(input.value);
    }

    const title = el.getAttribute("title");

    if (title && normalize(title)) return normalize(title);

    if (excludeControl && el instanceof HTMLSelectElement) return "";

    return normalize(el.textContent ?? "");
  }

  function implicitRole(el: Element): string {
    const explicit = (el.getAttribute("role") || "").trim().toLowerCase().split(/\s+/)[0];

    if (explicit) return explicit;
    const tag = el.tagName.toUpperCase();

    if (tag === "BUTTON" || tag === "SUMMARY") return "button";

    if (tag === "A" || tag === "AREA") return el.hasAttribute("href") ? "link" : "";

    if (tag === "INPUT") {
      const type = ((el as HTMLInputElement).type || "text").toLowerCase();

      if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button";

      if (type === "checkbox") return "checkbox";

      if (type === "radio") return "radio";

      if (type === "range") return "slider";

      if (type === "number") return "spinbutton";

      if (type === "search") return "searchbox";

      return "textbox";
    }

    if (tag === "SELECT") return "combobox";

    if (tag === "TEXTAREA") return "textbox";

    if (tag === "OPTION") return "option";

    if (tag === "IMG") return "img";

    if ((el as HTMLElement).isContentEditable) return "textbox";

    return "";
  }

  function isVisible(el: Element): boolean {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);

    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden" && s.visibility !== "collapse";
  }

  if (kind === "xpath") {
    return resolveAcrossDocuments((doc) => {
      let list: Element[] = [];

      try {
        const evaluated = doc.evaluate(selector, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        list = [];

        for (let i = 0; i < evaluated.snapshotLength; i++) {
          const node = evaluated.snapshotItem(i);

          if (node && node.nodeType === 1) list.push(node as Element);
        }
      } catch (error) {
        throw new Error(
          "无效的 XPath: " + selector + "（" + String(error instanceof Error ? error.message : error) + "）。操作未执行。请检查 xpath= 表达式后重试。",
        );
      }

      return list;
    }, "xpath=" + selector);
  }

  if (kind === "text") {
    const wanted = lower(selector);

    if (!wanted) throw new Error("text= 定位不能为空。操作未执行。");

    return resolveAcrossDocuments((doc) => {
      const all = queryAllOpenShadow(doc, "*");
      const matches: Element[] = [];

      for (let i = 0; i < all.length; i++) {
        const el = all[i]!;
        const own = lower(el.textContent ?? "");

        if (own === wanted) matches.push(el);
      }

      const innermost = matches.filter((el) => !matches.some((other) => other !== el && el.contains(other)));
      const visible = innermost.filter(isVisible);

      return visible.length ? visible : innermost;
    }, "text=" + selector);
  }

  if (kind === "href") {
    const wanted = selector;

    if (!wanted) throw new Error("loc=href: 不能为空。操作未执行。");

    return resolveAcrossDocuments(
      (doc) =>
        queryAllOpenShadow(doc, "a[href], area[href]").filter((el) => {
          const href = el.getAttribute("href") ?? "";

          return href.indexOf(wanted) >= 0;
        }),
      "loc=href:" + wanted,
    );
  }

  function resolveDemonstration(): Element {
    const { site, step } = JSON.parse(selector) as { site: string; step: DemonstratedStep };
    const { action, path, target } = step;
    if (location.origin !== site || location.pathname !== path) throw new Error("网页已离开这一步的起始位置。");
    const areas = target.area ? document.querySelectorAll("#" + CSS.escape(target.area)) : null;
    const scope = areas ? (areas.length === 1 ? areas[0] : undefined) : document;
    const labelOf = (el: Element) => accessibleName(el, true) || normalize(el.getAttribute("placeholder") || el.getAttribute("name") || "");
    const matches = Array.from(scope?.getElementsByTagName(target.tag) ?? [])
      .filter(el => isVisible(el) && (action === "read" || labelOf(el) === target.label))
      .filter(el => !target.attribute || el.getAttribute(target.attribute.key) === target.attribute.value);
    if (matches.length !== 1) throw new Error(matches.length
      ? `DEMONSTRATION_TARGET: 找到 ${matches.length} 个元素，无法确定「${target.label}」。`
      : `DEMONSTRATION_TARGET: 未找到「${target.label}」。`);
    const el = matches[0]!;
    if (action === "read") return el;

    // WHY: 表单内的同名控件（如 <input name="action|method|target|getAttribute">）会覆盖 DOM 属性，必须经原型读取原始属性防止跨站提交绕过。
    const attr = (node: Element, name: string) => Element.prototype.getAttribute.call(node, name);
    const form = el instanceof HTMLInputElement || el instanceof HTMLButtonElement || el instanceof HTMLSelectElement ? el.form : null;
    const formMethod = (form ? attr(form, "method") || "get" : "get").trim().toLowerCase();
    const formAction = form ? attr(form, "action") ?? "" : "";
    const formTarget = (form ? attr(form, "target") || "" : "").trim().toLowerCase();
    const field = [attr(el, "autocomplete"), attr(el, "id"), attr(el, "name"), attr(el, "placeholder"), attr(el, "aria-label"), target.label].join(" ");
    const privateField = !guards?.sensitiveField || new RegExp(guards.sensitiveField, "i").test(field);
    if (action === "fill" || action === "select") {
      const searchInput = el instanceof HTMLInputElement && ["search", "text", "date", "number", "month", "week"].includes(el.type);
      const choice = action === "select" ? el instanceof HTMLSelectElement && !el.multiple : searchInput;
      const formUnsafe = !!form && (formMethod !== "get" || new URL(formAction, document.baseURI).origin !== site);
      if (!choice || privateField || formUnsafe) throw new Error("这一步需要你在网页上亲自填写或选择。");

      return el;
    }

    if (!guards?.unsafeClick || new RegExp(guards.unsafeClick, "i").test(target.label)) {
      throw new Error("DEMONSTRATION_UNSAFE: 这一步需要你亲自操作，不能加入技能。");
    }
    const defaultWindow = (document.querySelector("base[target]")?.getAttribute("target") || "_self").trim().toLowerCase();
    if (el instanceof HTMLAnchorElement) {
      const next = new URL(el.href);
      if (el.hasAttribute("download") || next.origin !== site || ((attr(el, "target") || defaultWindow).trim().toLowerCase()) !== "_self") throw new Error("这一步会离开示范网页或下载文件，请手动打开。");
    }
    const submitter = (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.type === "submit";
    if (submitter && form) {
      const rawFormAction = attr(el, "formaction")?.trim();
      const effectiveMethod = (attr(el, "formmethod") || formMethod).trim().toLowerCase();
      const effectiveAction = rawFormAction || formAction;
      const effectiveTarget = (attr(el, "formtarget") || formTarget || defaultWindow).trim().toLowerCase();
      if (effectiveMethod !== "get" || new URL(effectiveAction, document.baseURI).origin !== site || effectiveTarget !== "_self") throw new Error("这一步会提交页面修改，请由你亲自操作。");
    }

    return el;
  }

  if (kind === "demonstration") return resolveDemonstration();

  if (kind === "role") {
    let spec: { role: string; name: string; nameMatch: "exact" | "substring" };

    try {
      spec = JSON.parse(selector) as { role: string; name: string; nameMatch: "exact" | "substring" };
    } catch {
      throw new Error("无效的 role 定位。操作未执行。期望 loc=role:<role>[name=\"…\"] 或 name*=\"…\"。");
    }

    const role = String(spec.role || "").toLowerCase();
    const nameWanted = normalize(String(spec.name || ""));
    const substring = spec.nameMatch === "substring";

    if (!role || !nameWanted) throw new Error("loc=role: 需要 role 与 name。操作未执行。");
    const label = "loc=role:" + role + "[name" + (substring ? "*=" : "=") + JSON.stringify(nameWanted) + "]";

    return resolveAcrossDocuments((doc) => {
      const candidates = queryAllOpenShadow(doc, "*").filter((el) => implicitRole(el) === role);

      const named = candidates.filter((el) => {
        const an = accessibleName(el);

        if (!an) return false;

        if (substring) return lower(an).indexOf(lower(nameWanted)) >= 0;

        return an === nameWanted;
      });

      const visible = named.filter(isVisible);
      const pool = visible.length ? visible : named;

      if (pool.length > 1) {
        throw new Error(
          "选择器匹配 " +
            pool.length +
            " 个元素: " +
            label +
            "。操作未执行；重复名字不会自动选择第一个匹配。" + choices(pool) + "选定一个，用它的 loc=css 直接操作。",
        );
      }

      return pool;
    }, label);
  }

  return resolveAcrossDocuments((doc) => queryAllOpenShadow(doc, selector), selector);
}
