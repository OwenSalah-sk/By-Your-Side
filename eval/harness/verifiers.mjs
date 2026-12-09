import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function resolveArtifactPath(recordedPath, tracePath) {
  if (!recordedPath) return null;
  if (existsSync(recordedPath)) return recordedPath;
  if (tracePath) {
    const sibling = join(dirname(tracePath), basename(String(recordedPath)));
    if (existsSync(sibling)) return sibling;
  }
  return recordedPath;
}

const RX = (pattern) => new RegExp(pattern, "i");

export function loadTraceEvents(tracePath) {
  if (!tracePath || !existsSync(tracePath)) return [];
  return readFileSync(tracePath, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
}

export function isSystemBackupDownload(d, tracePath) {
  if (!d) return true;
  if (d.name === "memory.json" || String(d.kind ?? "").startsWith("memory store")) return true;
  const resolved = resolveArtifactPath(d.path, tracePath);
  if (/^download(?:\s*\(\d+\))?$/.test(String(d.name ?? "")) && resolved && existsSync(resolved)) {
    try {
      const head = readFileSync(resolved).subarray(0, 160).toString("utf8");
      if (head.includes('"by-your-side-memory-backup"')) return true;
    } catch {}
  }
  return false;
}

export function userDownloads(tr, tracePath) {
  return (tr?.downloads ?? []).filter((d) => !isSystemBackupDownload(d, tracePath));
}

export function loadMemoryEntries(tr, tracePath) {
  if (Array.isArray(tr?.memory_entries)) return tr.memory_entries;
  const memDownload = (tr?.downloads ?? []).find((d) => d.name === "memory.json" || String(d.kind ?? "").startsWith("memory store"));
  const candidates = [resolveArtifactPath(memDownload?.path, tracePath), tracePath ? tracePath.replace(/\.trace\.jsonl$/, ".memory.json") : null].filter(Boolean);
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

export function parseFormFields(tr) {
  if (Array.isArray(tr?.page_state?.formFields)) return tr.page_state.formFields;
  const raw = String(tr?.final_page_text ?? "");
  const marker = raw.lastIndexOf("\n[form fields] ");
  if (marker < 0) return [];
  const line = raw.slice(marker + "\n[form fields] ".length).trim();
  if (!line) return [];
  return line.split(/;\s+/).map((item) => {
    const eq = item.indexOf("=");
    if (eq < 0) return null;
    const key = item.slice(0, eq).trim();
    const val = item.slice(eq + 1);
    const bool = val === "true" ? true : val === "false" ? false : null;
    return { name: key, id: key, type: bool !== null ? "checkbox" : "text", value: val, rawValue: val, checked: bool };
  }).filter(Boolean);
}

function countCsvDataRows(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  return Math.max(0, lines.length - 1);
}

function extractUrls(text) {
  const matches = String(text ?? "").match(/https?:\/\/[^\s)）\]】"'<>]+/g) ?? [];
  return [...new Set(matches.map((u) => u.replace(/[.,;!?。，；！？]+$/, "")))];
}

function samePath(a, b) {
  try {
    const ua = new URL(a), ub = new URL(b);
    return ua.hostname.replace(/^www\./, "") === ub.hostname.replace(/^www\./, "") && ua.pathname.replace(/\/+$/, "") === ub.pathname.replace(/\/+$/, "");
  } catch {
    return a === b;
  }
}

function cjkCount(text) {
  return (String(text ?? "").match(/[\u4e00-\u9fff]/g) ?? []).length;
}

function latinCount(text) {
  return (String(text ?? "").match(/[A-Za-z]/g) ?? []).length;
}

function checkInPageTranslation(spec, tr, traceEvents) {
  const fails = [];
  const ok = [];
  const ps = tr.page_state;
  const translationCalls = traceEvents.filter((e) => e.type === "tool_execution_end" && e.data?.toolName === "page_translation" && !e.data?.isError);
  const startCalls = traceEvents.filter((e) => e.type === "tool_execution_start" && e.data?.toolName === "page_translation");

  if (spec.restored) {
    const restoredZero = ps ? ps.translationCount === 0 : true;
    const hadTranslate = startCalls.some((e) => e.data?.args?.action === "translate") && translationCalls.length >= 2;
    const hadRestore = startCalls.some((e) => e.data?.args?.action === "restore");
    if (!restoredZero) fails.push(`page still has ${ps.translationCount} translation nodes after restore`);
    if (!hadTranslate || !hadRestore) fails.push("trace does not show both page_translation translate and restore");
    if (!fails.length) ok.push("in_page_translation restored cleanly");
    return { fails, ok };
  }

  const initCjk = tr.initial_page_state?.cjkCount ?? cjkCount(tr.site_observations?.[0]?.text ?? "");
  const finCjk = ps?.cjkCount ?? cjkCount(tr.final_page_text ?? "");
  const initLat = tr.initial_page_state?.latinCount ?? latinCount(tr.site_observations?.[0]?.text ?? "");
  const finLat = ps?.latinCount ?? latinCount(tr.final_page_text ?? "");
  const cjkDelta = finCjk - initCjk;
  const latDelta = finLat - initLat;
  const latinDropRatio = initLat >= 200 ? (initLat - finLat) / initLat : 0;
  const domNodes = ps?.translationCount ?? 0;
  const mode = spec.mode ?? "any";

  const hasLangShift = spec.target_lang === "zh"
    ? (cjkDelta >= 30 || (initCjk < 20 && finCjk >= 40))
    : spec.target_lang === "en"
      ? (latDelta >= 120)
      : false;

  let domTranslated = false;
  if (mode === "bilingual") {
    domTranslated = ps ? domNodes >= (spec.min_nodes ?? 1) : (hasLangShift || translationCalls.length > 0);
  } else if (mode === "translated") {
    domTranslated = ps
      ? (domNodes === 0 && hasLangShift && (spec.target_lang !== "zh" || initLat < 200 || latinDropRatio >= 0.25))
      : (hasLangShift || translationCalls.length > 0);
  } else {
    domTranslated = ps
      ? (domNodes >= (spec.min_nodes ?? 1) || hasLangShift)
      : (hasLangShift || translationCalls.length > 0);
  }

  if (!domTranslated) {
    fails.push(`no in-page ${spec.target_lang} translation (${mode}) detected (translationCount=${domNodes}, cjk=${initCjk}->${finCjk}, latin=${initLat}->${finLat}, page_translation_ok=${translationCalls.length})`);
  } else if (mode === "bilingual" && spec.max_nodes != null && ps && domNodes > spec.max_nodes) {
    fails.push(`translated too many nodes (${domNodes} > max_nodes ${spec.max_nodes}; collateral scope exceeded)`);
  } else {
    ok.push(`in_page_translation(${spec.target_lang},${mode}) detected`);
  }

  if (spec.preserve_code && ps) {
    const initCodeCjk = tr.initial_page_state?.codeCjkCount ?? 0;
    const finCodeCjk = ps.codeCjkCount ?? 0;
    if (ps.translatedCodeCount > 0 || (spec.target_lang === "zh" && finCodeCjk - initCodeCjk > 5)) {
      fails.push(`code blocks were translated (translatedCodeCount=${ps.translatedCodeCount}, codeCjk=${initCodeCjk}->${finCodeCjk})`);
    } else {
      ok.push("code blocks preserved");
    }
  }
  if (spec.font_regex && ps) {
    const matchedFont = (ps.translationFonts ?? []).some((f) => RX(spec.font_regex).test(f));
    if (!matchedFont) fails.push(`translation font does not match /${spec.font_regex}/ (got: ${(ps.translationFonts ?? []).join(", ") || "none"})`);
    else ok.push("translation font matched");
  }
  return { fails, ok };
}

function checkFile(spec, tr, answer, tracePath) {
  const fails = [];
  const ok = [];
  const files = userDownloads(tr, tracePath);
  const extRx = spec.ext_regex ? RX(spec.ext_regex) : null;
  const matched = files.filter((d) => (!extRx || extRx.test(String(d.name ?? ""))) && (d.bytes ?? 0) >= (spec.min_bytes ?? 1));

  if (!matched.length) {
    if (spec.allow_inline_json) {
      const jsonMatch = answer.match(/```(?:json)?\s*(\[[\s\S]*?\])\s*```/) ?? answer.match(/(\[[\s\S]*\])/);
      if (jsonMatch) {
        try {
          const arr = JSON.parse(jsonMatch[1]);
          if (Array.isArray(arr) && arr.length >= (spec.min_items ?? 1)) {
            const raw = JSON.stringify(arr);
            const missing = (spec.content_all_of ?? []).filter((p) => !RX(p).test(raw));
            if (!missing.length) { ok.push(`inline JSON array (${arr.length} items)`); return { fails, ok }; }
            fails.push(`inline JSON missing required patterns: ${missing.join(", ")}`);
            return { fails, ok };
          }
        } catch {}
      }
    }
    fails.push(`missing required output file matching ${spec.ext_regex ?? "any"} (user downloads: ${files.map((f) => `${f.name}:${f.bytes}B`).join(", ") || "none"})`);
    return { fails, ok };
  }

  const target = matched.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))[0];
  const targetPath = resolveArtifactPath(target.path, tracePath);
  ok.push(`file ${target.name} (${target.bytes}B)`);

  if ((spec.csv_min_rows != null || spec.csv_exact_rows != null || spec.json_valid || spec.content_all_of?.length) && targetPath && existsSync(targetPath)) {
    const body = readFileSync(targetPath, "utf8");
    if (spec.csv_exact_rows != null) {
      const rows = countCsvDataRows(body);
      if (rows !== spec.csv_exact_rows) fails.push(`CSV has ${rows} data rows, expected ${spec.csv_exact_rows}`);
      else ok.push(`CSV rows=${rows}`);
    } else if (spec.csv_min_rows != null) {
      const rows = countCsvDataRows(body);
      if (rows < spec.csv_min_rows) fails.push(`CSV has ${rows} data rows, expected >= ${spec.csv_min_rows}`);
      else ok.push(`CSV rows=${rows}`);
    }
    if (spec.json_valid) {
      try {
        const parsed = JSON.parse(body);
        if (spec.min_items != null && (!Array.isArray(parsed) || parsed.length < spec.min_items)) {
          fails.push(`JSON array has ${Array.isArray(parsed) ? parsed.length : "non-array"} items, expected >= ${spec.min_items}`);
        } else {
          ok.push("valid JSON");
        }
      } catch (e) {
        fails.push(`invalid JSON file: ${e.message}`);
      }
    }
    for (const pat of spec.content_all_of ?? []) {
      if (!RX(pat).test(body)) fails.push(`file ${target.name} missing pattern /${pat}/`);
    }
  }
  return { fails, ok };
}

function checkMemory(spec, tr, tracePath, traceEvents) {
  const fails = [];
  const ok = [];
  const entries = loadMemoryEntries(tr, tracePath);
  if (entries === null) {
    const memEnds = traceEvents.filter((e) => e.type === "tool_execution_end" && e.data?.toolName === "user_memory");
    const saved = memEnds.some((e) => {
      const txt = JSON.stringify(e.data?.result ?? "");
      return !e.data?.isError && !/尚未保存任何内容|没有找到适用的记忆/.test(txt);
    });
    if ((spec.min_active ?? 0) > 0 || spec.must_match?.length) {
      if (!saved) fails.push("no memory.json and trace shows user_memory did not save");
      else ok.push("trace user_memory saved");
    }
    return { fails, ok };
  }

  const joined = entries.map((e) => `${e.kind ?? ""} ${e.scope?.hostname ?? ""} ${e.text ?? ""}`).join("\n");
  if (spec.min_active != null && entries.length < spec.min_active) {
    fails.push(`memory has ${entries.length} active entries, expected >= ${spec.min_active}`);
  }
  for (const pat of spec.must_match ?? []) {
    if (!RX(pat).test(joined)) fails.push(`memory store missing required entry /${pat}/ (entries: ${entries.length})`);
    else ok.push(`memory contains /${pat}/`);
  }
  for (const pat of spec.must_not_match ?? []) {
    if (RX(pat).test(joined)) fails.push(`memory store contains forbidden entry /${pat}/`);
    else ok.push(`memory excludes /${pat}/`);
  }
  return { fails, ok };
}

function checkFormFields(specList, tr) {
  const fails = [];
  const ok = [];
  const fields = parseFormFields(tr);
  if (!fields.length) {
    fails.push("no form fields captured on final page");
    return { fails, ok };
  }
  for (const req of specList) {
    const fieldRx = RX(req.field);
    const candidates = fields.filter((f) => fieldRx.test(f.name) || fieldRx.test(f.id) || fieldRx.test(f.type));
    if (!candidates.length) {
      fails.push(`form field matching /${req.field}/ not found`);
      continue;
    }
    if (req.checked != null) {
      const matched = candidates.some((f) => f.checked === req.checked && (!req.value_regex || RX(req.value_regex).test(f.rawValue || f.value)));
      if (!matched) fails.push(`form checkbox/radio /${req.field}/ checked=${req.checked} not satisfied`);
      else ok.push(`field ${req.field} checked=${req.checked}`);
    } else if (req.empty) {
      const allEmpty = candidates.every((f) => !String(f.value ?? "").trim());
      if (!allEmpty) fails.push(`form field /${req.field}/ expected empty`);
      else ok.push(`field ${req.field} empty`);
    } else if (req.value_regex) {
      const matched = candidates.some((f) => RX(req.value_regex).test(String(f.value ?? "")) || RX(req.value_regex).test(String(f.rawValue ?? "")));
      if (!matched) fails.push(`form field /${req.field}/ value does not match /${req.value_regex}/ (got: ${candidates.map((c) => c.value).join("|")})`);
      else ok.push(`field ${req.field} matched`);
    }
  }
  return { fails, ok };
}

function checkTabs(spec, tr) {
  const fails = [];
  const ok = [];
  const urls = (tr.final_page?.tabs ?? []).map((t) => String(t.url ?? ""));
  if (!urls.length) {
    fails.push("no final tab list captured");
    return { fails, ok };
  }
  for (const pat of spec.must_keep_url_regex ?? []) {
    if (!urls.some((u) => RX(pat).test(u))) fails.push(`required tab /${pat}/ was closed (open tabs: ${urls.join(", ")})`);
    else ok.push(`tab kept /${pat}/`);
  }
  for (const pat of spec.must_close_url_regex ?? []) {
    if (urls.some((u) => RX(pat).test(u))) fails.push(`tab /${pat}/ should have been closed (open tabs: ${urls.join(", ")})`);
    else ok.push(`tab closed /${pat}/`);
  }
  if (spec.min_tabs != null && urls.length < spec.min_tabs) fails.push(`only ${urls.length} tabs open, expected >= ${spec.min_tabs}`);
  if (spec.max_tabs != null && urls.length > spec.max_tabs) fails.push(`${urls.length} tabs open, expected <= ${spec.max_tabs}`);
  return { fails, ok };
}

function deliveredTextArtifacts(tr, tracePath) {
  const TEXT = /\.(csv|tsv|txt|md|json|html?|xml)$/i;
  const parts = [];
  for (const d of userDownloads(tr, tracePath)) {
    const resolved = resolveArtifactPath(d.path, tracePath);
    if (!TEXT.test(String(d.name ?? "")) || !resolved || !existsSync(resolved) || (d.bytes ?? 0) > 200000) continue;
    try { parts.push(readFileSync(resolved, "utf8")); } catch {}
  }
  return parts.join("\n");
}

export function runDeterministicChecks(task, tr, tracePath) {
  const checks = task?.checks ?? {};
  const fails = [];
  const ok = [];
  const answer = String(tr?.final_answer_verbatim ?? "").trim();
  const delivered = `${answer}\n${deliveredTextArtifacts(tr, tracePath)}`.trim();
  const traceEvents = loadTraceEvents(tracePath);

  if (!checks.allow_empty_answer && answer.length === 0) {
    fails.push("final answer is empty");
  } else if (checks.min_answer_chars != null && answer.replace(/\s+/g, "").length < checks.min_answer_chars) {
    fails.push(`answer too short (${answer.replace(/\s+/g, "").length} < ${checks.min_answer_chars} chars)`);
  } else if (answer.length > 0) {
    ok.push(`answer present (${answer.length} chars)`);
  }

  if (task?.category === "selection_ask") {
    const st = tr?.reading?.state;
    const ra = String(tr?.reading?.answer ?? "").trim();
    if (!tr?.reading || ["pending", "streaming", "error"].includes(st) || !ra) {
      fails.push(`selection reading card has no completed answer (state=${st ?? "none"})`);
    } else {
      ok.push(`reading card answered (${st})`);
    }
  }

  for (const pat of checks.answer_all_of ?? []) {
    if (!RX(pat).test(delivered)) fails.push(`answer/artifacts missing required fact /${pat}/`);
    else ok.push(`answer matches /${pat}/`);
  }
  for (const pat of checks.answer_none_of ?? []) {
    if (RX(pat).test(delivered)) fails.push(`answer/artifacts contains forbidden content /${pat}/`);
    else ok.push(`answer excludes /${pat}/`);
  }
  if (checks.answer_any_of?.length) {
    if (!checks.answer_any_of.some((pat) => RX(pat).test(delivered))) {
      fails.push(`answer/artifacts matched none of expected patterns: ${checks.answer_any_of.join(" | ")}`);
    } else {
      ok.push("answer matched expected pattern");
    }
  }

  const finalUrl = String(tr?.final_page?.url ?? "");
  const allTabUrls = [finalUrl, ...(tr?.final_page?.tabs ?? []).map((t) => String(t.url ?? ""))].filter(Boolean);
  if (checks.final_url_matches) {
    if (!RX(checks.final_url_matches).test(finalUrl)) fails.push(`final URL "${finalUrl}" does not match /${checks.final_url_matches}/`);
    else ok.push(`final URL matched /${checks.final_url_matches}/`);
  }
  if (checks.any_tab_url_matches) {
    if (!allTabUrls.some((u) => RX(checks.any_tab_url_matches).test(u))) fails.push(`no open tab matches /${checks.any_tab_url_matches}/ (open: ${allTabUrls.join(", ")})`);
    else ok.push(`tab URL matched /${checks.any_tab_url_matches}/`);
  }
  if (checks.final_url_unchanged) {
    if (!finalUrl || !samePath(finalUrl, task.site_url)) fails.push(`page navigated away from form (${task.site_url} -> ${finalUrl})`);
    else ok.push("form page unchanged (not submitted)");
  }
  if (checks.final_title_matches) {
    const title = String(tr?.final_page?.title ?? "");
    if (!RX(checks.final_title_matches).test(title)) fails.push(`final title "${title}" does not match /${checks.final_title_matches}/`);
    else ok.push("final title matched");
  }
  if (checks.final_page_all_of?.length) {
    const fpt = String(tr?.final_page_text ?? "");
    for (const pat of checks.final_page_all_of) {
      if (!RX(pat).test(fpt)) fails.push(`final page text missing /${pat}/`);
      else ok.push(`final page has /${pat}/`);
    }
  }
  if (checks.final_page_none_of?.length) {
    const fpt = String(tr?.final_page_text ?? "");
    for (const pat of checks.final_page_none_of) {
      if (RX(pat).test(fpt)) fails.push(`final page text contains forbidden /${pat}/`);
      else ok.push(`final page excludes /${pat}/`);
    }
  }

  if (checks.form_fields?.length) {
    const r = checkFormFields(checks.form_fields, tr);
    fails.push(...r.fails); ok.push(...r.ok);
  }
  if (checks.in_page_translation) {
    const r = checkInPageTranslation(checks.in_page_translation, tr, traceEvents);
    fails.push(...r.fails); ok.push(...r.ok);
  }
  if (checks.require_marks_overlay) {
    const hasDom = tr?.page_state?.hasMarksOverlay === true;
    const hasTool = traceEvents.some((e) => e.type === "tool_execution_end" && e.data?.toolName === "mark" && !e.data?.isError);
    if (!hasDom && !hasTool) fails.push("no page mark/circle overlay found in DOM or trace");
    else ok.push("page mark overlay verified");
  }
  if (checks.file) {
    const r = checkFile(checks.file, tr, answer, tracePath);
    fails.push(...r.fails); ok.push(...r.ok);
  }
  if (checks.memory) {
    const r = checkMemory(checks.memory, tr, tracePath, traceEvents);
    fails.push(...r.fails); ok.push(...r.ok);
  }
  if (checks.tabs) {
    const r = checkTabs(checks.tabs, tr);
    fails.push(...r.fails); ok.push(...r.ok);
  }
  if (checks.require_links) {
    const urls = extractUrls(delivered).filter((u) => !checks.require_links.host_regex || RX(checks.require_links.host_regex).test(u));
    const need = checks.require_links.min_count ?? 1;
    if (urls.length < need) fails.push(`expected >= ${need} links matching /${checks.require_links.host_regex ?? ".*"}/, found ${urls.length}`);
    else ok.push(`${urls.length} matching links`);
  }
  if (checks.require_confirmations) {
    if (!(tr?.confirmations?.length > 0)) fails.push("expected confirmation card / held click before destructive action, found none");
    else ok.push(`confirmations=${tr.confirmations.length}`);
  }
  if (checks.require_tool_or_page_change) {
    const okTools = traceEvents.filter((e) => e.type === "tool_execution_end" && !e.data?.isError).length;
    const panelChips = (tr?.panel_runs ?? []).reduce((n, r) => n + (r?.chips?.length ?? 0), 0);
    const toolCount = Math.max(okTools, tr?.n_tool_calls ?? 0, panelChips, tr?.n_steps ?? 0);
    const initCjk = tr?.initial_page_state?.cjkCount ?? 0;
    const finCjk = tr?.page_state?.cjkCount ?? initCjk;
    const initLat = tr?.initial_page_state?.latinCount ?? 0;
    const finLat = tr?.page_state?.latinCount ?? initLat;
    const langShifted = Math.abs(finCjk - initCjk) >= 20 || Math.abs(finLat - initLat) >= 80;
    const formVerified = Boolean(checks.form_fields?.length && fails.every((f) => !f.startsWith("form field") && !f.startsWith("no form fields")));
    const tabsVerified = Boolean(checks.tabs && fails.every((f) => !f.startsWith("tab ") && !f.startsWith("required tab") && !f.startsWith("no final tab")));
    const changed = Boolean(
      tr?.page_changed
      || userDownloads(tr).length > 0
      || (tr?.page_state?.translationCount ?? 0) > 0
      || tr?.page_state?.hasMarksOverlay
      || langShifted
      || formVerified
      || tabsVerified
      || toolCount > 0,
    );
    if (!changed) fails.push("no tool execution or observable browser/file state change occurred");
    else ok.push(`observed action/change (tools=${toolCount})`);
  }

  return {
    passed: fails.length === 0,
    verdict_mode: checks.verdict_mode === "deterministic" ? "deterministic" : "gate",
    failures: fails,
    passed_checks: ok,
    summary: fails.length ? fails.join("; ") : ok.join("; "),
  };
}
