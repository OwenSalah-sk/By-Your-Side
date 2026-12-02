import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [base,candidate,dir] = process.argv.slice(2);
if (!base || !candidate || !dir) throw new Error("Expected original, pointer-candidate, fresh output directory");
const out=resolve(dir);
mkdirSync(out);
const pairs=[
  ["public-path",11,"620","base"],["public-location",11,"620","candidate"],
  ["form",11,"","base"],["tabs",11,"","candidate"],
  ["reading",11,"","base"],["long",11,"","candidate"],
  ["public-path",11,"1280","base"],["public-location",29,"620","base"],["public-path",29,"620","candidate"],
];
const plan=pairs.flatMap(([task,seed,width,first])=>[first,first==="base"?"candidate":"base"].map(arm=>({task,seed,width,arm})));
writeFileSync(join(out,"plan.json"),JSON.stringify(plan,null,2));
for(const {task,seed,width,arm} of plan) {
  const folder=join(out,`${task}-${width||"normal"}-${seed}-${arm}`);
  const runner=fileURLToPath(new URL("episode.mts",import.meta.url));
  console.log(new Date().toISOString(),task,width,seed,arm);
  const proc=spawnSync(process.execPath,["--import","tsx",runner,task,String(seed),arm==="base"?base:candidate,folder],
    {stdio:"inherit",env:{...process.env,SIDEAGENT_RECORD:"0",BYS_RESEARCH_VIEWPORT_WIDTH:String(width)}});
  if (proc.status!==0 || !existsSync(join(folder,"result.json"))) throw new Error("Missing result at "+folder);
}
