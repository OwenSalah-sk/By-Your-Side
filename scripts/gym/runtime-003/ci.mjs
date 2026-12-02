import { spawnSync, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root=process.cwd();
const temp=mkdtempSync(join(tmpdir(),"bys-runtime-003-"));
const evidence=join(process.env.RUNNER_TEMP??temp,"runtime-003-evidence");
mkdirSync(evidence,{recursive:true});
const refs={base:"9f6c0356526372631293cc47359cd1e382563c7b",catalog:"c9b063c520c003af0e3d86edee9706589726d1e1",pointer:"c6025a58cef9679da04a4552b2850adc741eb66b"};
const active=process.argv[2];
if (!Object.hasOwn(refs,active)) throw new Error("Specify base, catalog or pointer");
execFileSync("git",["fetch","--no-tags","origin","refs/heads/codex/runtime003-fragment-hit:refs/remotes/origin/runtime-003-test-source","refs/heads/codex/research-runtime-003:refs/remotes/origin/runtime-003-engine"],{stdio:"inherit"});
function checkout(label,ref) {
  const dir=join(temp,label);
  execFileSync("git",["worktree","add","--detach",dir,ref],{stdio:"inherit"});
  if (!readFileSync(join(dir,"package-lock.json")).equals(readFileSync(join(root,"package-lock.json")))) throw new Error("Dependency locks differ");
  const deps=join(dir,"node_modules");mkdirSync(deps);
  for (const dep of readdirSync(join(root,"node_modules"))) if(dep!=="node_modules"&&dep!=="@sideagent") symlinkSync(join(root,"node_modules",dep),join(deps,dep));
  mkdirSync(join(deps,"@sideagent"));
  for(const pkg of ["agent","extension"])symlinkSync("../../"+pkg,join(deps,"@sideagent",pkg));
  return dir;
}
const control=checkout("control",refs.pointer);
const product=active==="pointer"?control:checkout("product",refs[active]);
const dist=join(temp,"dist");
const env={...process.env,SIDEAGENT_ACCEPTANCE_DIST:dist,SIDEAGENT_RECORD:"0"};
execFileSync(process.execPath,["extension/build.mjs"],{cwd:product,env:{...env,SIDEAGENT_BUILD_DIST:dist},stdio:"inherit"});
if(process.argv[3]==="replay") {
  if(active!=="catalog")execFileSync("timeout",["-k","5s","380s",process.execPath,"--import","tsx","scripts/gym/runtime-003/public-link-replay.mts",evidence],{cwd:root,env,stdio:"inherit"});
  if(active!=="pointer"){
    const run=spawnSync(process.execPath,["--import","tsx","scripts/gym/runtime-003/read-schedule.mts",product],{cwd:root,encoding:"utf8"});
    if(!run.stdout)throw new Error("No read-scheduler result: "+run.stderr);
    writeFileSync(join(evidence,"read-schedule.json"),run.stdout);
    const data=JSON.parse(run.stdout);
    const failed=data.checks.filter(c=>!c.pass);
    if(active==="base" ? run.status!==1 || failed.length!==1 || !failed[0].name.includes("overlap") : run.status!==0 || failed.length) throw new Error("Unexpected scheduler assertions");
  }
  process.exit(0);
}
const cases={
  base:["fragmented-link","steer-restores-superseded-answer","context-fit"],
  catalog:["steer-restores-superseded-answer","context-fit"],
  pointer:["fragmented-link","click-blocked-reason","stop-during-click","takeover-during-slow-step","send-confirm-binding"],
};
const results=[];
const out=join(control,"out/acceptance/real-path");
mkdirSync(out,{recursive:true});
for(const name of cases[active]){
  const before=new Set(readdirSync(out));
  const run=spawnSync("timeout",["-k","5s",name==="send-confirm-binding"?"280s":"120s",process.execPath,"--import","tsx",`scripts/acceptance/real-path/${name}.mts`,"--headless"],{cwd:control,env,encoding:"utf8",maxBuffer:4*1024*1024});
  let ok=run.status===0,detail;
  const folder=readdirSync(out).find(dir=>!before.has(dir)&&dir.includes(name));
  if(folder && existsSync(join(out,folder,"result.json"))){
    const source=join(out,folder,"result.json");
    copyFileSync(source,join(evidence,name+".json"));
    if(name==="fragmented-link"){
      const raw=JSON.parse(readFileSync(source,"utf8"));
      const failed=raw.results.filter(r=>!r.pass).map(r=>r.id);
      const expected=active==="base"?["ax","css"]:[];
      ok=raw.results.length===8 && JSON.stringify(failed)===JSON.stringify(expected) && run.status===(expected.length?1:0);
      detail={failed,hits:raw.hits};
    }
  }else if(name==="fragmented-link") ok=false;
  results.push({name,exit:run.status,ok,detail});
  console.log(active,name,JSON.stringify(results.at(-1)));
  if(!ok)console.log(((run.stdout??"")+(run.stderr??"")).slice(-1200));
}
writeFileSync(join(evidence,"cases.json"),JSON.stringify({active,revision:execFileSync("git",["rev-parse","HEAD"],{cwd:product,encoding:"utf8"}).trim(),results},null,2));
if(results.some(r=>!r.ok))process.exitCode=1;
