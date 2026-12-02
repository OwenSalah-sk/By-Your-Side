import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { runBrowserProgram as Run } from "../../../agent/src/browser-program.ts";

type Method = "snapshot" | "read_element" | "read_elements" | "fill" | "list_tabs";
type Call = { name: Method; args: Record<string, unknown> };
type Fault = "fail" | "abort";
type Entry = { key: string; phase: "start" | "end" | "fail" };
type Replay = { value: unknown; error: string | null; events: Entry[]; waves: string[][]; peak: number; ms: number; drained: boolean };

const source = process.argv[2] ? pathToFileURL(resolve(process.argv[2], "agent/src/browser-program.ts")) : new URL("../../../agent/src/browser-program.ts", import.meta.url);
const { runBrowserProgram }: { runBrowserProgram: typeof Run } = await import(source.href);
const sourceHash = createHash("sha256").update(await readFile(source)).digest("hex");
const queueFile = new URL("./program-read-queue.ts", source);
const queueText = await readFile(queueFile).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
const queueHash = queueText ? createHash("sha256").update(queueText).digest("hex") : null;
const windowMs = 45;

const snap = (tabId?: number): Call => ({name:"snapshot", args:tabId === undefined ? {} : {tabId}});
const read = (tabId: number, target = "main"): Call => ({name:"read_element", args:{tabId, target}});
const all = (tabId: number): Call => ({name:"read_elements", args:{tabId, selector:"p"}});
const write: Call = {name:"fill", args:{tabId:90, target:"#draft", value:"checked"}};
const keyOf = (name: string, args: Record<string, unknown>) => name + JSON.stringify(args);
const key = (call: Call) => keyOf(call.name, call.args);

async function replay(calls: Call[], fault?: Fault, mode: "enabled" | "disabled" | "default" = "enabled"): Promise<Replay> {
  const events: Entry[] = [], waves: string[][] = [];
  const controller = new AbortController();
  const pending: Array<{key: string; finish(): void}> = [];
  let timer: ReturnType<typeof setTimeout> | undefined, active = 0, peak = 0;
  const flush = () => {
    timer = undefined;
    const batch = pending.splice(0);
    waves.push(batch.map(item => item.key));
    if (fault === "abort" && !controller.signal.aborted) controller.abort();
    for (const item of batch.reverse()) item.finish();
  };
  const code = "const results=await Promise.all([" + calls.map(call => "browser." + call.name + "(" + JSON.stringify(call.args) + ")").join(",") + "]); return results.map(r=>r.marker);";
  const started = performance.now();
  let value: unknown = null, error: string | null = null;
  try {
    const options = mode === "default" ? {} : { parallelTabReads: mode === "enabled" };
    const result = await runBrowserProgram({...options, code, signal:controller.signal, call: (name, args) => new Promise((resolve, reject) => {
      const marker = keyOf(name, args);
      events.push({key:marker,phase:"start"});
      peak = Math.max(peak, ++active);
      pending.push({key:marker, finish() {
        active--;
        const failed = fault === "fail" && name === "read_element" && args.tabId === 2;
        events.push({key:marker, phase:failed ? "fail" : "end"});
        if (failed) reject(new Error("fixture observation unavailable"));
        else resolve({ marker });
      }});
      timer ??= setTimeout(flush, windowMs);
    })});
    value = result.value;
  } catch (e) { error = e instanceof Error ? e.message : String(e); }
  return {value,error,events,waves,peak,ms:Math.round(performance.now()-started),drained:active===0 && !timer};
}

const checks: Array<{name:string;pass:boolean}> = [];
function check(name: string, pass: boolean) {
  checks.push({name,pass});
}
function before(result: Replay, left: Call, right: Call) {
  const end = result.events.findIndex(event => event.key === key(left) && event.phase === "end");
  const start = result.events.findIndex(event => event.key === key(right) && event.phase === "start");
  return end >= 0 && start > end;
}
function correct(result: Replay, calls: Call[]) {
  return !result.error && result.drained && JSON.stringify(result.value) === JSON.stringify(calls.map(key));
}
function middleIsBarrier(result: Replay, calls: Call[]) {
  return correct(result,calls) && calls.slice(0,2).every(c=>before(result,c,calls[2]!)) &&
    calls.slice(3).every(c=>before(result,calls[2]!,c));
}

await runBrowserProgram({code:"return 1;",call:async()=>{throw new Error("Warm-up must not dispatch");}});
const independent = [snap(1),read(2),all(3),snap(4),read(5),all(6),snap(7),read(8)];
const timings: Replay[] = [];
for (let pair = 0; pair < 3; pair++) timings.push(await replay(independent));
check("eight observations return their own values in submission order", timings.every(r=>correct(r,independent)));
check("at least two distinct-tab observations actually overlap; no more than four are active", timings.every(r=>r.peak>=2 && r.peak<=4 && r.waves.length<independent.length));

for (const mode of ["default","disabled"] as const) {
  const pair = [snap(1),read(2)];
  const result = await replay(pair, undefined, mode);
  check(mode + " scheduling keeps different-tab observations serial", correct(result,pair) && result.peak === 1 && before(result,pair[0]!,pair[1]!));
}

const sameTab = [snap(10),read(11),read(10,"h1"),all(12),all(10)];
const same = await replay(sameTab);
check("same-tab observations keep issue order and never overlap", correct(same,sameTab) && before(same,sameTab[0]!,sameTab[2]!) && before(same,sameTab[2]!,sameTab[4]!));
for (const [label, barrier] of [
  ["write", write], ["working-tab read",snap()], ["non-whitelisted method",{name:"list_tabs",args:{}}],
  ["read with unknown argument",{name:"snapshot",args:{tabId:7,opaqueOption:true}}],
  ["decision snapshot",{name:"snapshot",args:{tabId:7,decision:true}}],
  ["read with string tab id",{name:"snapshot",args:{tabId:"7"}}],
] satisfies Array<[string,Call]>) {
  const calls = [snap(1),read(2),barrier,all(3),read(4)];
  const result = await replay(calls);
  check(label + " is a barrier on both sides", middleIsBarrier(result,calls));
}
const faultCalls = [snap(1),read(2),all(3),write,snap(8)];
for (const fault of ["fail","abort"] as const) {
  const result = await replay(faultCalls,fault);
  const reason = fault === "fail" ? /fixture observation unavailable/ : /abort/i;
  check(fault + " drains already-started calls and blocks pending write and subsequent observation",
    reason.test(result.error ?? "") && result.drained && result.events.some(e=>e.phase==="start" && e.key===key(snap(1))) &&
    !result.events.some(e=>e.key===key(write) || e.key===key(snap(8))));
}

const medianMs = timings.map(r=>r.ms).sort((a,b)=>a-b)[1];
console.log(JSON.stringify({engineSourceSha256:sourceHash,queueSourceSha256:queueHash,adapterWindowMs:windowMs,reads:independent.length,
  timingMs:timings.map(r=>r.ms),medianMs,peaks:timings.map(r=>r.peak),responseWindows:timings.map(r=>r.waves.length),
  firstTimingTrace:timings[0]?.events,checks},null,2));
if (checks.some(c=>!c.pass)) process.exitCode=1;
