import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rounds, training, holdout, model } from "./tasks.mjs";

const [base, candidate, dir] = process.argv.slice(2);
if (!base || !candidate || !dir) throw new Error("Expected frozen base, candidate, and output paths");
const out = resolve(dir);
const tasks = training.concat(holdout);
const builds = {base:resolve(base), candidate:resolve(candidate)};
const plan = rounds.flatMap((seed,j) => tasks.flatMap((task,i) => ((i+j)%2 ? ["candidate","base"] : ["base","candidate"]).map(arm=>({task,seed,arm}))));
mkdirSync(out,{recursive:true});
const file = join(out,"plan.json");
const manifest = JSON.stringify({model,builds,plan},null,2);
if (existsSync(file) && readFileSync(file,"utf8") !== manifest) throw new Error("Different registration in output directory");
writeFileSync(file,manifest);
const runner = fileURLToPath(new URL("episode.mts",import.meta.url));
for (const {task,seed,arm} of plan) {
  const episode=join(out,`${seed}-${task}-${arm}`);
  if (existsSync(join(episode,"result.json"))) continue;
  if (existsSync(episode)) throw new Error("Unfinished attempt retained at " + episode);
  console.log(new Date().toISOString(),seed,task,arm);
  const result=spawnSync(process.execPath,["--import","tsx",runner,task,String(seed),builds[arm],episode],{stdio:"inherit",env:{...process.env,SIDEAGENT_RECORD:"0"}});
  if (result.status !== 0 || !existsSync(join(episode,"result.json"))) throw new Error("Episode did not record an outcome: "+episode);
}
