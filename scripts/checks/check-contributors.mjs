import { execFileSync } from "node:child_process";

const ALLOWED_AUTOMATED_EMAILS = new Set([
  "noreply@anthropic.com",
]);

const BLOCKED_AUTOMATED_EMAIL = /\[bot\]@|@capy\.ai$|@devin\.ai$|cursoragent@|noreply@openai\.com$/i;

function extractEmail(raw) {
  const match = raw.match(/<([^<>]+)>/);
  return match ? match[1].trim().toLowerCase() : "";
}

function isDisallowed(email) {
  if (!email) return true;
  if (ALLOWED_AUTOMATED_EMAILS.has(email)) return false;
  return BLOCKED_AUTOMATED_EMAIL.test(email);
}

function collectProblems(target) {
  const output = execFileSync(
    "git",
    ["log", target, "--format=%h%x09%an <%ae>%x09%(trailers:key=Co-authored-by,valueonly=true,separator=%x1f)"],
    { encoding: "utf8", maxBuffer: 1 << 26 },
  );
  const problems = [];
  for (const row of output.split("\n")) {
    if (!row) continue;
    const [sha, author, coauthors = ""] = row.split("\t");
    const authorEmail = extractEmail(author);
    if (isDisallowed(authorEmail)) {
      problems.push(`${sha} Author 不在允许范围：${author}`);
    }
    for (const item of coauthors.split("\x1f")) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const email = extractEmail(trimmed);
      if (isDisallowed(email)) {
        problems.push(`${sha} Co-authored-by 不在允许范围：${trimmed}`);
      }
    }
  }
  return problems;
}

const target = process.argv[2] || "HEAD";
const problems = collectProblems(target);
if (problems.length > 0) {
  console.error("发现未允许的提交署名（仅放行人类贡献者与 Claude）：");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`check:contributors 通过（范围：${target}）。`);
