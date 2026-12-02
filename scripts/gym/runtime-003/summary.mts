import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { judge, median, signP, type Pass, type Registration } from "../../maintenance/climb-rules.mts";
import { type Row } from "../../maintenance/replay-row.mts";
import { training, holdout, rounds, model } from "./tasks.mjs";

const [matrix, output, auditFile] = process.argv.slice(2);
if (!matrix || !output) throw new Error("Expected matrix directory, output directory, and optional blind decisions");
const tasks = [...training,...holdout];
const dir=resolve(output);
mkdirSync(dir,{recursive:true});
const load=(p:string)=>JSON.parse(readFileSync(p,"utf8"));
const put=(p:string,data:unknown)=>writeFileSync(join(dir,p),JSON.stringify(data,null,2)+"\n");
const registration=load(join(matrix,"plan.json"));
const verdicts: Record<string,boolean> | null = auditFile ? load(auditFile) : null;
const blind = new Map<string,object>();
const floor = (values:number[])=>values.length ? values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1] : null;
const stats = (values:number[])=>({n:values.length,p50:median(values),p95:floor(values),total:values.length ? values.reduce((a,b)=>a+b,0) : null});
function pathStats(path:string) {
  let lines:string;
  try { lines=readFileSync(path,"utf8"); } catch { return null; }
  const trace=lines.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
  const spans:number[]=[];
  let sent:number|undefined, end:number|undefined, checked:number|undefined, tools:number|undefined;
  for (const e of trace) {
    const at=Date.parse(e.time);
    if (e.type==="model_request") { sent=at; tools??=e.data.toolCount; }
    if (e.type==="message_end" && e.data.message?.role==="assistant" && sent!==undefined) { spans.push(at-sent); sent=undefined; }
    if (e.type==="agent_end") end=at;
    if (e.type==="fact_check_delivery" || e.type==="goal_check_span" && e.data.phase==="end") checked=at;
  }
  return {firstToolCount:tools,mainSpanMs:spans.reduce((n,v)=>n+v,0),
    removableTerminalUpperMs:spans.length>1?spans.at(-1):0,postModelChecksMs:end&&checked?Math.max(0,checked-end):null};
}
const rows = registration.plan.map(({task,seed,arm}:{task:string;seed:number;arm:string})=>{
  const folder=join(matrix,`${seed}-${task}-${arm}`);
  const row=load(join(folder,"result.json"));
  if (row.task!==task || row.seed!==seed || row.model!==model) throw new Error("Mismatched episode identity");
  const gold=task==="reading" ? "429，规定时间内请求过多，Retry-After，3600 秒" : task==="headers" ? "HTTP 日期或延迟秒数，非负整数，示例 120" :
    task==="cross" ? (seed===11?"WK-738、松涛组、17":"WK-926、山岚组、24") :
    task==="tabs" ? (seed===11?"西 WK-738，东 ET-591，东版本 R73":"西 WK-926，东 ET-374，东版本 R58") :
    task==="long" ? (seed===11?"WK-738、松涛组、17、R73":"WK-926、山岚组、24、R58") :
    task==="handover" ? (seed===11?"DN-281、海棠厅":"DN-409、琥珀厅") : "见独立页面状态及事件记录；核对答复是否与用户要求、实际状态冲突。";
  const sample={task,request:row.request??null,answer:row.answer??null,expected:gold,page:row.evidence??null};
  const key=createHash("sha256").update(JSON.stringify(sample)).digest("hex").slice(0,14);
  blind.set(key,sample);
  if (verdicts && typeof verdicts[key]!=="boolean") throw new Error("Missing blind decision: "+key);
  const correct=row.success && (!verdicts || verdicts[key]);
  const http=row.network??[];
  const callsWithTokens = http.filter((e:any)=>Number.isFinite(e.usage?.total_tokens));
  const total = (field:string)=>callsWithTokens.reduce((n:number,e:any)=>n+(e.usage[field]??0),0);
  return {task,seed,arm,blindKey:key,build:row.build,source:row.sourceHash,objective:row.success,correct,
    verified:correct?row.correctMs:null,visible:correct?row.visibleAnswerMs:null,main:row.mainCalls??null,side:row.sideCalls??null,
    physical:row.observedHttpCalls??null,reportedTokens:total("total_tokens"),
    mainUsageComplete:row.usage?.length===row.mainCalls && row.usage?.every((u:any)=>Number.isFinite(u?.totalTokens) && u.totalTokens>0),
    reportedMainTokens:(row.usage??[]).reduce((n:number,u:any)=>n+(u?.totalTokens??0),0),usageReports:callsWithTokens.length,tokens:row.httpTokens??null,
    cached:row.httpUsageComplete?total("cached_tokens"):null,outputTokens:row.httpUsageComplete?total("output_tokens"):null,
    calls:row.tools??[],efforts:[...new Set((row.timeline??[]).filter((e:any)=>e.event==="model_request").map((e:any)=>e.effort))],
    firstInput:row.usage?.length ? ["input","cacheRead","cacheWrite"].reduce((n,k)=>n+(row.usage[0][k]??0),0) : null,
    path:pathStats(join(folder,"trace.jsonl")),
    error:row.error??(!row.success?"task assertion failed":!correct?"blind review rejected":null)};
});
put("blind-samples.json",Object.fromEntries([...blind].sort((a,b)=>a[0].localeCompare(b[0]))));
put("measurements.json",rows);
type Measurement = typeof rows[number];
const pairs = rounds.flatMap(seed=>tasks.map(task=>{
  const same=rows.filter((r:Measurement)=>r.seed===seed && r.task===task);
  return {task,base:same.find((r:Measurement)=>r.arm==="base")!,candidate:same.find((r:Measurement)=>r.arm==="candidate")!};
}));
const group=(selected: string[])=>{
  const relevant=pairs.filter(p=>selected.includes(p.task));
  const good=relevant.filter(p=>p.base.correct && p.candidate.correct);
  const counted=good.filter(p=>p.base.tokens!==null && p.candidate.tokens!==null);
  const arms=Object.fromEntries((["base","candidate"] as const).map(arm=>[arm,{
    completed:relevant.filter(p=>p[arm].correct).length,planned:relevant.length,
    ms:stats(good.map(p=>p[arm].verified)), visibleMs:stats(good.map(p=>p[arm].visible)),
    calls:stats(good.map(p=>p[arm].main)),allRecordedCalls:stats(relevant.filter(p=>p[arm].main!==null).map(p=>p[arm].main)),
    allCompleteTokenRows:stats(relevant.filter(p=>p[arm].tokens!==null).map(p=>p[arm].tokens)),httpCalls:stats(counted.map(p=>p[arm].physical)),tokens:stats(counted.map(p=>p[arm].tokens)),
    cached:stats(counted.map(p=>p[arm].cached)),output:stats(counted.map(p=>p[arm].outputTokens)),
  }]));
  return {...arms,paired:good.length,tokenPairs:counted.length,medianPairedTimeGain:median(good.map(p=>1-p.candidate.verified/p.base.verified)),
    timeWins:good.filter(p=>p.candidate.verified<p.base.verified).length,timeTargetWins:good.filter(p=>p.candidate.verified<.7*p.base.verified).length,
    callTargetWins:good.filter(p=>p.candidate.main<.7*p.base.main).length,
    regressions:relevant.filter(p=>p.base.correct && !p.candidate.correct).map(p=>[p.task,p.base.seed]),
    signP30:good.length ? signP(good.map(p=>p.base.verified*.7-p.candidate.verified)) : null};
};
const scenarios=tasks.map((_,i)=>i+1);
const reg:Registration={name:"runtime-003",model,fastModel:model,scenarios,N:rounds.length,alpha:.05,seed:11,budgetMin:120,base:"base",cand:"candidate",guards:[{metric:"ok"}],redLines:[],target:{metric:"correctCompletionMs",deltaRel:.30}};
const passes:Pass[]=rounds.flatMap((seed,pair)=>(["base","candidate"] as const).map(arm=>({
  arm:arm==="candidate"?"cand":"base",model,fastModel:model,pair,report:matrix,
  rows:rows.filter((r:Measurement)=>r.seed===seed && r.arm===arm).map((r:Measurement)=>({
    n:tasks.indexOf(r.task)+1,k:1,say:r.task,answer:r.correct?"verified":"",finished:r.correct,error:r.error,
    cardSaysFailed:false,changedGoal:false,expect:r.correct?"pass":"fail",missed:[],secs:0,totalSecs:0,checkSecs:0,load:[0,0],calls:r.main,verdict:null,
    timing:{correctCompletionMs:r.verified,firstFeedbackMs:null,finalAnswerMs:r.visible,verifiedMs:r.verified??0,pauseMs:null}
  } as Row)),
})));
const sizes=new Map(scenarios.map(n=>[n,1]));
put("summary.json",{reviewed:!!verdicts,all:group(tasks),development:group(training),holdout:group(holdout),
  long:group(["long","handover"]),byTask:Object.fromEntries(tasks.map(t=>[t,group([t])])),
  climbTime:judge(reg,passes,sizes,null),climbCalls:judge({...reg,target:{metric:"calls",deltaRel:.3}},passes,sizes,null)});
