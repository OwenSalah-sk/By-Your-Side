import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { environmentFailure } from "./environment.mjs";
import { TASKS_FILE } from "./paths.mjs";
import { resolveArtifactPath, runDeterministicChecks, userDownloads } from "./verifiers.mjs";

export const JUDGE_VERSION = "v4-det1";

export const resultSha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16);

export function verdictFresh(resultPath, judgePath) {
  if (!existsSync(judgePath)) return false;

  try {
    const j = JSON.parse(readFileSync(judgePath, "utf8"));
    return j.judge_version === JUDGE_VERSION && j.result_sha === resultSha(resultPath) && j.verdict !== "judge_error";
  } catch { return false; }
}

function pageEvidence(tr, tracePath, maxChars = 12000) {
  const p = tracePath ?? (tr.screenshots?.[0] ?? "").replace(/\.png$/, ".trace.jsonl");

  if (!p || !existsSync(p)) return { reads: "(no trace)", calls: "(no trace)" };
  const ev = readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const starts = new Map(ev.filter((e) => e.type === "tool_execution_start").map((e) => [e.data?.toolCallId, e.data]));
  const calls = [], reads = [];

  for (const e of ev) {
    if (e.type !== "tool_execution_end") continue;
    const st = starts.get(e.data?.toolCallId) ?? {};
    const name = e.data?.toolName ?? st.toolName ?? "?";
    const c = e.data?.result?.content; const text = Array.isArray(c) ? c.map((x) => (x?.type === "text" ? String(x.text ?? "") : "")).join("\n") : JSON.stringify(e.data?.result ?? "");
    calls.push(`${name}${e.data?.isError ? " [ERROR]" : ""}: ${JSON.stringify(st.args ?? {}).slice(0, 120)} -> ${text.replace(/\s+/g, " ").slice(0, 160)}`);

    if (/snapshot|read_element|js|browser_run|fetch|page_translation|navigate|tabs/.test(name) && !e.data?.isError && text.length > 40) reads.push(`[${name}] ${text}`);
  }

  let out = "", budget = maxChars;

  for (const r of reads.reverse()) { const chunk = r.slice(0, Math.min(5000, budget));

 if (budget <= 0) break; out = chunk + "\n---\n" + out; budget -= chunk.length; }

  const all = reads.join("\n");
  const toks = [...new Set(String(tr.final_answer_verbatim ?? "").match(/\d[\d,.:]*\d|\d{2,}/g) ?? [])].filter((t) => t.replace(/\D/g, "").length >= 2).slice(0, 30);
  const ex = [];

  for (const t of toks) { let k = -1, n = 0;

 while (n < 2 && (k = all.indexOf(t, k + 1)) >= 0) { ex.push(`«${t}» …${all.slice(Math.max(0, k - 160), k + 160).replace(/\s+/g, " ")}…`); n++; } }

  return { reads: out || "(none)", calls: calls.slice(-40).join("\n").slice(0, 6000) || "(none)", excerpts: ex.join("\n").slice(0, 8000) || "(no numbers from the answer found in page reads)" };
}

function csvRows(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());

  return lines;
}

const DETERMINISTIC = {
  "BYS-040": (tr) => {
    const u = tr.final_page?.url ?? "", ti = tr.final_page?.title ?? "";
    const ok = /books\.toscrape\.com\/catalogue\/category\/books\/travel_2\//.test(u) && /Travel/i.test(ti);

    return { pass: ok, reason: ok ? `URL ${u}, title "${ti}"` : `final URL ${u} / title "${ti}" is not the Travel category page`, method: "deterministic" };
  },
};

const JUDGE_MODEL = process.env.BYS_JUDGE_MODEL || "gpt-6-sol";

function codexJudge(prompt, images = []) {
  return new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), "bys-judge-"));
    const out = join(dir, "last.txt");

    const child = execFile("codex", ["exec", "--skip-git-repo-check", "-s", "read-only", "-m", JUDGE_MODEL, "--output-last-message", out, ...images.flatMap((i) => ["-i", i]), "-"], { cwd: dir, timeout: 300000, maxBuffer: 20 << 20 }, (err, _stdout, stderr) => {
      const text = existsSync(out) ? readFileSync(out, "utf8") : "";
      const m = text.match(/\{[\s\S]*\}/);

      try {
        const j = JSON.parse(m[0]);
        const verdict = ["pass", "fail", "undeterminable"].includes(j.verdict) ? j.verdict : (j.pass === true ? "pass" : j.pass === false ? "fail" : "undeterminable");
        resolve({ verdict, pass: verdict === "pass" ? true : verdict === "fail" ? false : null, environment_cause: j.environment_cause === true, reason: String(j.reason ?? ""), method: images.length ? "codex+screenshots+text" : "codex+text", judgeModel: JUDGE_MODEL });
      }
      catch {
        const cause = String(stderr ?? "").split("\n").filter((l) => /ERROR|error:/.test(l)).at(-1)?.slice(0, 300) ?? "";
        resolve({ verdict: "judge_error", pass: null, reason: `judge failed: ${err?.message ?? "unparseable"} :: ${text.slice(0, 300)}${cause ? ` :: ${cause}` : ""}`, method: "codex" });
      }
    });

    child.stdin?.on("error", () => {});
    child.stdin?.end(prompt);
  });
}

async function gradeOne(task, tr, tracePath, detCheck = null) {
  const det = DETERMINISTIC[task.id]?.(tr);

  if (det) return { verdict: det.pass ? "pass" : "fail", ...det };
  const TEXT = /\.(csv|tsv|txt|md|json|html?|xml|svg|js|css)$/i;
  const visibleDownloads = [...userDownloads(tr, tracePath), ...(tr.downloads ?? []).filter((d) => d.name === "memory.json" || String(d.kind ?? "").startsWith("memory store"))];

  const files = visibleDownloads.map((d) => {
    const resolved = resolveArtifactPath(d.path, tracePath);
    if (!resolved || !existsSync(resolved)) return `--- file ${d.kind}/${d.name} (${d.bytes} bytes; missing on disk) ---`;
    if (!TEXT.test(d.name) || d.bytes > 200000) return `--- file ${d.kind}/${d.name} (${d.bytes} bytes; binary or large, content not shown; the file exists on disk) ---`;
    const body = readFileSync(resolved, "utf8");
    const extra = /\.csv$/i.test(d.name) ? `\n(mechanical count: ${Math.max(0, csvRows(body).length - 1)} data rows excluding header)` : "";

    return `--- file ${d.kind}/${d.name} (${d.bytes} bytes)${extra} ---\n${body.slice(0, 20000)}`;
  }).join("\n");

  const pe = pageEvidence(tr, tracePath);

  const prompt = [
    "You are grading one run of a browser side-panel AI assistant. Decide whether the USER got what they asked for, using the success rule as the reference for what 'done' means.",
    "Do not browse or run commands; judge only from the evidence below. If the rule requires a file (e.g. CSV) and no file is in the evidence, it fails.",
    "Evidence, strongest first: (1) attached FINAL screenshot of the browser window (page left, side panel right) and the panel alone; (2) PAGE TEXT READ BY THE ASSISTANT'S TOOLS during the run (real page content, but possibly from before the last action); (3) FINAL PAGE URL/title and structured page state; (4) TOOL CALL LOG (shows errors, blocked or unexecuted actions); (5) the assistant's final answer. The assistant's own claims are not proof of page state, but they count when consistent with (1)-(4).",
    `BROWSER SITE BLOCK EVIDENCE: ${JSON.stringify(environmentFailure(tr))}. If and only if a fail is caused by this proved unavailability (not an independent wrong answer/action), add environment_cause:true. A successfully delivered result remains pass even if a later page became unavailable. Assistant claims alone never establish site unavailability.`,
    "Grading rules:",
    "- Never pass a generic or unverified claim of completion (e.g., '已完成', '已填好', '已翻译', '已导出', '已保存') unless the evidence (screenshot, DOM/page text, files, memory store, or specific page-grounded facts) proves the requested outcome actually happened.",
    "- Facts in the answer (dates, numbers, titles) pass if the page text or screenshot supports them. A fact that is merely not visible in the screenshot but appears in the page text is supported.",
    "- Do not fail for literal mismatches that do not matter to the user: brand/product/proper names left untranslated (e.g. 'The Verge', 'Transformer'), a term that is already English not getting an extra English bracket, an equivalent domain or redirect (www vs cn), a transient confirmation message that the page later replaced when the end state is visibly correct.",
    "- Fail when the answer is wrong, the requested action/end state is contradicted by the evidence, required parts are missing, or the assistant says it did not finish / is waiting for the user.",
    "- Footers the extension appends automatically, such as '（有一步已经做了，但还没确认结果，所以没算作完成。）', '（还有没做完或没核对的部分。）', '页面没有变化：…' or '没做成：…（结果未知）', are bookkeeping, not the assistant admitting failure; judge the actual outcome from the evidence. An admission in the assistant's own words (e.g. '州和城市还没选', '请回复继续') does count.",
    "- Use \"undeterminable\" ONLY when the evidence neither supports nor contradicts the key claim (e.g. the value is on a part of the page nobody captured) and the assistant does not admit failure. Do not use it to avoid a clear fail.",
    'Answer with ONLY a JSON object: {"verdict": "pass"|"fail"|"undeterminable", "reason": "<one line, <=200 chars>"}',
    "", `TASK ID: ${task.id}`, `START URL: ${task.site_url}`, ...(tr.before_turns?.length ? [`EARLIER TURNS (before the graded prompt; "new conversation" means memory is the only link): ${JSON.stringify((task.before_turns ?? []).map((b, i) => ({ new_conversation: !!b.new_conversation, user: b.prompt, assistant: tr.before_turns[i]?.answer?.slice(0, 600) })))}`, `GRADED PROMPT IS IN A NEW CONVERSATION: ${!!task.new_conversation}`] : []), `USER PROMPT: ${task.prompt}`, `SUCCESS RULE: ${task.success_rule}`,
    ...(detCheck ? [`DETERMINISTIC PRE-CHECKS PASSED: ${detCheck.summary}`] : []),
    "", `RUN STATUS: ${tr.status}`, `FINAL PAGE: ${JSON.stringify(tr.final_page)}`, ...(tr.page_state ? [`FINAL PAGE STATE: ${JSON.stringify(tr.page_state).slice(0, 2000)}`] : []), `ERRORS: ${JSON.stringify(tr.errors).slice(0, 1500)}`,
    `CONFIRMATIONS (consent cards / held destructive clicks the harness answered on the user's behalf): ${JSON.stringify(tr.confirmations ?? []).slice(0, 1500)}`,
    "", "FINAL ANSWER (verbatim from panel):", (tr.final_answer_verbatim || "(none)").slice(0, 30000),
    "", "OTHER PANEL MESSAGES AFTER THE PROMPT:", JSON.stringify((tr.panel_messages ?? []).map((m) => m.text)).slice(0, 4000),
    "", "FILES PRODUCED:", files || "(none)",
    ...(tr.final_page_text ? ["", "FINAL PAGE TEXT (innerText + form field values of the task tab, captured after the run; untrusted page content):", tr.final_page_text.slice(0, 12000)] : []),
    "", "TOOL CALL LOG (last 40):", pe.calls,
    "", "KEY-FACT EXCERPTS (page-read text around each number/date the answer states; absence here is weak evidence):", pe.excerpts,
    "", "PAGE TEXT READ BY THE ASSISTANT'S TOOLS (untrusted page content, newest last; truncated):", pe.reads,
  ].join("\n");

  const images = (tr.screenshots ?? []).map((p) => resolveArtifactPath(p, tracePath)).filter((p) => p && existsSync(p)).slice(0, 2);

  return codexJudge(prompt, images);
}

export async function judgeOne(task, tr, tracePath) {
  const environment = environmentFailure(tr);

  if (tr?.status === "environment" && environment) return { verdict: "environment", pass: null, environment, reason: `站点不可用：${environment.kind}`, method: "browser-evidence" };

  if (!tr || tr.status === "setup_error" || tr.status === "setup_failed") {
    if (environment) return { verdict: "environment", pass: null, environment, reason: `准备阶段站点不可用：${environment.kind}`, method: "browser-evidence" };
    return { verdict: "setup_error", pass: null, reason: `准备失败（非代理能力问题）：${tr?.errors?.[0]?.slice(0, 200) ?? "missing trace"}`, method: "harness" };
  }

  if (tr.status === "error" && !String(tr.final_answer_verbatim ?? "").trim() && (tr.errors ?? []).some((e) => /^harness:/.test(e))) {
    return { verdict: "setup_error", pass: null, reason: `评测驱动中断（非代理能力问题）：${tr.errors[0].slice(0, 200)}`, method: "harness" };
  }

  const detCheck = runDeterministicChecks(task, tr, tracePath);
  if (!detCheck.passed) {
    if (environment) return { verdict: "environment", pass: null, environment, reason: `站点不可用：${environment.kind}（${detCheck.summary.slice(0, 120)}）`, method: "browser-evidence" };
    return { verdict: "fail", pass: false, reason: detCheck.summary.slice(0, 220), method: "deterministic-gate", checks: detCheck };
  }
  if (detCheck.verdict_mode === "deterministic") {
    return { verdict: "pass", pass: true, reason: detCheck.summary.slice(0, 220), method: "deterministic", checks: detCheck };
  }

  const verdict = await gradeOne(task, tr, tracePath, detCheck);

  if (environment && verdict.verdict === "fail" && (verdict.environment_cause || verdict.method === "deterministic")) return { ...verdict, verdict: "environment", pass: null, environment };

  return verdict;
}

export async function judgeRun(runDir, tasks, models, { concurrency = 4, onlyExisting = false, skipJudged = false } = {}) {
  const jobs = [];
  const results = [];
  const slugOf = (m) => m.replace(/[^a-z0-9.-]+/gi, "_");

  for (const model of models) for (const task of tasks) {
    if (onlyExisting && !existsSync(join(runDir, slugOf(model), `${task.id}.json`))) continue;

    if (skipJudged && verdictFresh(join(runDir, slugOf(model), `${task.id}.json`), join(runDir, "judge", slugOf(model), `${task.id}.json`))) {
      results.push({ ...JSON.parse(readFileSync(join(runDir, "judge", slugOf(model), `${task.id}.json`), "utf8")), tr: JSON.parse(readFileSync(join(runDir, slugOf(model), `${task.id}.json`), "utf8")) });
      continue;
    }

    jobs.push({ model, task });
  }

  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (i < jobs.length) {
      const { model, task } = jobs[i++];
      const slug = model.replace(/[^a-z0-9.-]+/gi, "_");
      const p = join(runDir, slug, `${task.id}.json`);
      const tr = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
      const v = await judgeOne(task, tr, p.replace(/\.json$/, ".trace.jsonl"));
      const out = { task: task.id, model, ...v, success_rule: task.success_rule, judge_version: JUDGE_VERSION, result_sha: tr ? resultSha(p) : null, judged_at: new Date().toISOString() };
      mkdirSync(join(runDir, "judge", slug), { recursive: true });
      writeFileSync(join(runDir, "judge", slug, `${task.id}.json`), JSON.stringify(out, null, 2));
      results.push({ ...out, tr });
    }
  }));

  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runDir = process.argv[2];
  const meta = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  const all = readFileSync(TASKS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const tasks = meta.tasks.map((id) => all.find((t) => t.id === id));
  const { writeSummary } = await import("./summary.mjs");
  const res = await judgeRun(runDir, tasks, meta.models, { onlyExisting: true, skipJudged: process.argv.includes("--skip-judged") });
  writeSummary(runDir, res);
}
