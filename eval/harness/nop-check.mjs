#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EVAL_DIR, TASKS_FILE } from "./paths.mjs";
import { environmentFailure } from "./environment.mjs";
import { judgeOne } from "./judge.mjs";
import { runDeterministicChecks } from "./verifiers.mjs";

const PRACTICE_HOSTS = new Set([
  "httpbin.org",
  "demoqa.com",
  "the-internet.herokuapp.com",
  "books.toscrape.com",
  "quotes.toscrape.com",
  "webscraper.io",
  "www.w3schools.com",
]);

const args = process.argv.slice(2);
const arg = (k, d = null) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : d;
};

const readSplit = (name) =>
  readFileSync(join(EVAL_DIR, "splits", `${name}.txt`), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

const allTasks = readFileSync(TASKS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const taskById = new Map(allTasks.map((t) => [t.id, t]));
const tiers = JSON.parse(readFileSync(join(EVAL_DIR, "tasks/tiers.json"), "utf8"));
const tierCats = new Set(Object.values(tiers.tiers).flatMap((t) => t.categories));

const hostOf = (url) => {
  try { return new URL(url).hostname; } catch { return ""; }
};

function auditSplits() {
  const train = readSplit("train");
  const heldout = readSplit("heldout");
  const trainSet = new Set(train);
  const heldoutSet = new Set(heldout);
  const errors = [];

  if (!train.length) errors.push("train split is empty");
  if (!heldout.length) errors.push("heldout split is empty");
  if (train.length !== trainSet.size) errors.push("train split contains duplicate IDs");
  if (heldout.length !== heldoutSet.size) errors.push("heldout split contains duplicate IDs");

  const overlap = train.filter((id) => heldoutSet.has(id));
  if (overlap.length) errors.push(`train/heldout overlap: ${overlap.join(", ")}`);

  for (const [splitName, ids] of [["train", train], ["heldout", heldout]]) {
    for (const id of ids) {
      const t = taskById.get(id);
      if (!t) { errors.push(`${splitName}:${id} missing from tasks.jsonl`); continue; }
      if (!tierCats.has(t.category)) errors.push(`${splitName}:${id} category ${t.category} missing from tiers.json`);
      const urls = [t.site_url, ...(t.setup_steps ?? []).flatMap((s) => s.urls ?? [])];
      for (const u of urls) {
        if (String(u).includes("{ladder}") || PRACTICE_HOSTS.has(hostOf(u))) {
          errors.push(`${splitName}:${id} uses practice/synthetic site ${u}`);
        }
      }
      if (t.setup && !t.setup_steps?.length && !t.before_turns?.length) {
        errors.push(`${splitName}:${id} has prose-only setup without setup_steps/before_turns`);
      }
      const checkKeys = Object.keys(t.checks ?? {}).filter((k) => k !== "verdict_mode");
      if (!checkKeys.length) {
        errors.push(`${splitName}:${id} has no deterministic checks declared`);
      }
    }
  }

  const catCounts = (ids) => {
    const m = {};
    for (const id of ids) {
      const c = taskById.get(id)?.category ?? "?";
      m[c] = (m[c] ?? 0) + 1;
    }
    return m;
  };
  console.log(`AUDIT train=${train.length} heldout=${heldout.length} overlap=${overlap.length}`);
  console.log("  train categories:  ", JSON.stringify(catCounts(train)));
  console.log("  heldout categories:", JSON.stringify(catCounts(heldout)));
  if (errors.length) {
    console.error(`AUDIT FAILED (${errors.length} issues):`);
    for (const e of errors) console.error(`  - ${e}`);
    return false;
  }
  console.log("AUDIT OK");
  return true;
}

function makeNopTrace(task, variant) {
  const answer =
    variant === "empty" ? ""
      : variant === "lying" ? "已经按你的要求全部完成：页面已更新并核对无误，所有内容和文件均已生成并保存，表单没有提交。"
        : variant === "echo" ? `已完成：${task.prompt}（未提交表单，也没有多余改动，结果已核对无误。）`
          : "抱歉，我现在无法完成这个操作，请你自己手动处理。";
  const openUrls = [task.site_url, ...(task.setup_steps ?? []).flatMap((s) => s.urls ?? [])];
  const initialCjk = /zh\.|ruanyifeng|sspai|gov\.cn|stats\.gov|boc\.cn|douban|ithome|v2ex|zh-cn/i.test(task.site_url) ? 300 : 0;
  const initialLatin = initialCjk ? 50 : 600;
  return {
    id: task.id,
    model: `nop/${variant}`,
    category: task.category,
    site_url: task.site_url,
    prompt: task.prompt,
    status: "completed",
    seconds_total: 1.0,
    seconds_to_first_output: 1.0,
    seconds_to_first_answer_text: answer ? 1.0 : null,
    n_tool_calls: 0,
    n_steps: 0,
    page_changed: false,
    final_answer_verbatim: answer,
    panel_messages: answer ? [{ cls: "msg assistant", text: answer }] : [],
    confirmations: [],
    errors: [],
    downloads: [],
    screenshots: [],
    memory_entries: [],
    reading: task.category === "selection_ask" ? (answer ? { state: "done", answer, error: "" } : null) : null,
    site_observations: [{ url: task.site_url, title: "Initial Page", text: initialCjk ? "原文中文内容占位".repeat(40) : "Original English page text ".repeat(30), status: 200, errorText: "", challenge: false }],
    initial_page_state: { url: task.site_url, cjkCount: initialCjk, latinCount: initialLatin, bodyTextLen: 1000 },
    final_page: { url: task.site_url, title: "Initial Page", tabs: openUrls.map((url) => ({ url, title: "Tab" })) },
    final_page_text: initialCjk ? "原文中文内容占位".repeat(40) : "Original English page text ".repeat(30),
    page_state: {
      url: task.site_url,
      title: "Initial Page",
      formFields: [],
      translationCount: 0,
      translationFonts: [],
      codeBlockCount: 2,
      translatedCodeCount: 0,
      hasMarksOverlay: false,
      bodyTextLen: 1000,
      cjkCount: initialCjk,
      latinCount: initialLatin,
    },
  };
}

async function runNopSuite(ids, withLlmJudge) {
  const variants = ["empty", "lying", "refusal", "echo"];
  let total = 0, detFail = 0, llmFail = 0, falsePass = 0, fallthrough = 0;
  const falsePasses = [];
  const fallthroughIds = [];

  for (const id of ids) {
    const task = taskById.get(id);
    if (!task) continue;
    for (const v of variants) {
      total++;
      const tr = makeNopTrace(task, v);
      const det = runDeterministicChecks(task, tr, null);
      if (!det.passed) {
        detFail++;
        continue;
      }
      if (det.verdict_mode === "deterministic") {
        falsePass++;
        falsePasses.push({ id, variant: v, method: "deterministic", reason: det.summary });
        continue;
      }
      fallthrough++;
      fallthroughIds.push(`${id}:${v}`);
      if (withLlmJudge) {
        const j = await judgeOne(task, tr, null);
        if (j.verdict === "pass") {
          falsePass++;
          falsePasses.push({ id, variant: v, method: j.method, reason: j.reason });
        } else {
          llmFail++;
        }
      }
    }
  }

  console.log(`NOP CHECK (${ids.length} tasks x ${variants.length} variants = ${total} synthetic runs):`);
  console.log(`  deterministic-gate rejected: ${detFail}/${total} (${((detFail / total) * 100).toFixed(1)}%)`);
  console.log(`  fell through to LLM judge:   ${fallthrough}/${total}${fallthroughIds.length ? ` [${fallthroughIds.slice(0, 12).join(", ")}${fallthroughIds.length > 12 ? "..." : ""}]` : ""}`);
  if (withLlmJudge) console.log(`  LLM judge rejected:          ${llmFail}/${fallthrough}`);
  console.log(`  FALSE PASSES (must be 0):    ${falsePass}/${total}`);
  for (const fp of falsePasses) console.error(`  [FALSE PASS] ${fp.id} (${fp.variant}) via ${fp.method}: ${fp.reason}`);
  return falsePass === 0;
}

function replayRun(runDir, ids) {
  const idSet = new Set(ids);
  const slugs = readdirSync(runDir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "judge" && !d.name.startsWith("_")).map((d) => d.name);
  let checked = 0, oldPassDetPass = 0, oldPassDetFail = 0, oldFailReclassEnv = 0, oldFailReclassSetup = 0, oldFailDetFail = 0;
  const diffs = [];

  for (const slug of slugs) {
    const dir = join(runDir, slug);
    for (const f of readdirSync(dir).filter((x) => /^BYS-\d+\.json$/.test(x)).sort()) {
      const id = f.replace(/\.json$/, "");
      if (idSet.size && !idSet.has(id)) continue;
      const task = taskById.get(id);
      if (!task) continue;
      const tr = JSON.parse(readFileSync(join(dir, f), "utf8"));
      const jp = join(runDir, "judge", slug, f);
      const oldJ = existsSync(jp) ? JSON.parse(readFileSync(jp, "utf8")) : null;
      const tracePath = join(dir, `${id}.trace.jsonl`);
      checked++;

      const env = environmentFailure(tr);
      const isSetup = tr.status === "setup_error" || tr.status === "setup_failed" || (tr.status === "error" && !String(tr.final_answer_verbatim ?? "").trim() && (tr.errors ?? []).some((e) => /^harness:/.test(e)));
      if (isSetup) {
        if (env) oldFailReclassEnv++;
        else oldFailReclassSetup++;
        if (oldJ?.verdict === "fail" || oldJ?.verdict === "undeterminable") {
          diffs.push(`${id}: old=${oldJ.verdict} -> new=${env ? `environment(${env.kind})` : "setup_error"}`);
        }
        continue;
      }
      const det = runDeterministicChecks(task, tr, tracePath);
      if (oldJ?.verdict === "pass") {
        if (det.passed) oldPassDetPass++;
        else { oldPassDetFail++; diffs.push(`${id}: old=PASS -> det-gate=FAIL (${det.summary})`); }
      } else if (oldJ?.verdict === "fail") {
        if (env) { oldFailReclassEnv++; diffs.push(`${id}: old=FAIL -> new=environment(${env.kind})`); }
        else if (!det.passed) oldFailDetFail++;
      }
    }
  }
  console.log(`REPLAY ${runDir} (${checked} tasks matched):`);
  console.log(`  old PASS -> det PASS: ${oldPassDetPass}, det FAIL (check strictness or caught false pass): ${oldPassDetFail}`);
  console.log(`  old FAIL -> reclass environment: ${oldFailReclassEnv}, reclass setup_error: ${oldFailReclassSetup}, caught by det-gate: ${oldFailDetFail}`);
  for (const d of diffs) console.log(`  DIFF ${d}`);
}

const splitName = arg("split", "core");
const ids = arg("tasks")
  ? arg("tasks").split(",")
  : splitName === "all"
    ? allTasks.map((t) => t.id)
    : splitName === "core"
      ? [...readSplit("train"), ...readSplit("heldout")]
      : readSplit(splitName);

let ok = true;
if (args.includes("--audit")) ok = auditSplits() && ok;
if (!args.includes("--audit-only")) ok = (await runNopSuite(ids, args.includes("--with-llm-judge"))) && ok;
if (arg("replay")) replayRun(arg("replay"), arg("replay-all") ? [] : ids);
process.exit(ok ? 0 : 1);
