import { goalsSatisfied } from '../../shared/task-goals.js';
import { TaskGoalBook } from './task-goals.js';
import type { ServerMessage, PageContext, Attachment } from "../../shared/protocol.js";
import type { TaskProgressSnapshot, UserDelivery, UserDeliveryRemainingItem, UserDeliverySourceRef, VoiceConversationContext } from "../../shared/voice.js";
import { USER_DELIVERY_FACT_DESCRIPTION_MAX, USER_DELIVERY_FACT_ITEM_MAX, USER_DELIVERY_SOURCE_MAX, deliveryTextWithNote } from "../../shared/voice.js";
import { deriveResultDescription, extractResultTarget, isSupersededUnknown, resultLocksWhenUnknown, resultToolHasWriteEffect, RESULT_VERIFY_READ_TOOLS, type TaskResultRegistration } from "../../shared/task-results.js";
import { UserDeliveryLedger } from "./user-delivery-ledger.js";
import { TaskResultBook } from "./task-results.js";
import { sanitizeTrace } from "../../shared/trace-sanitize.js";
import { randomUUID } from "node:crypto";
import { isWriteTool } from '../../shared/effect-policy.js';
import {classifyToolEffect} from '../../shared/effect-policy.js';
import {isResultMetaTool, MAX_TASK_RESULTS} from '../../shared/task-results.js';
import {decideTaskNextStep} from '../../shared/task-next-step.js';
import {toolAction} from '../../shared/user-facing.js';
import {TaskReadback} from './task-readback.js';
import {RECOVERY_INPUT_MAX,type TaskRecoveryInput} from '../../shared/task-recovery.js';
import {pageRecoveryKey,attachmentRecoveryKey,mergeTaskMaterials} from './task-recovery.js';
import type { DeliveryFactInput } from './user-delivery.js';

const OPAQUE_EFFECT_TOOLS: ReadonlySet<string> = new Set(["js", "cdp"]);

const labels: Record<string, string> = { capture_page_material: "保存页面原文", task_goals: "核对用户目标", record_task_results: "整理剩余步骤", snapshot: "读取页面", screenshot: "查看页面截图", read_element: "读取页面内容", browser_run: "执行网页步骤", click: "点击页面", fill: "填写表单", type_text: "输入文字", navigate: "打开页面", open_tab: "打开标签页", list_tabs: "查看标签页", get_active_tab: "确认当前页面", scroll: "滚动页面", mark: "标注页面", spawn: "分配协作任务", wait: "等待协作者", js: "检查页面" };

const label = (name: string) => labels[name] ?? toolAction(name);

function stepLabel(name: string, params: Record<string, unknown>): string {
  if (name === 'browser_run' && typeof params.label === 'string' && params.label.trim()) return params.label.trim().slice(0, 24);
  const host = typeof params.url === 'string' && URL.canParse(params.url) ? new URL(params.url).hostname.replace(/^www\./, '') : null;

  if (host && name === 'navigate') return `打开 ${host}`;

  if (host && name === 'fetch') return `读取 ${host}`;

  return label(name);
}

export class TaskProgress {
  private continuation: import('../../shared/task-continuation.js').TaskContinuation | undefined;
  private modelCallsThisRun = 0;
  modelCalls(): number { return this.continuation?.modelCalls ?? this.modelCallsThisRun; }
  setContinuation(value: import('../../shared/task-continuation.js').TaskContinuation): void { this.continuation = structuredClone(value); }
  private goal: string | null = null;
  private startedAt: number | null = null;
  private runId: string | null = null;
  private runDisposition: "normal" | "interrupted" | "aborted" = "normal";
  private get aborted(): boolean { return this.runDisposition === "aborted"; }
  private get interrupted(): boolean { return this.runDisposition === "interrupted"; }
  private clearInterruption(): void {
    if (this.interrupted) this.runDisposition = "normal";
  }
  private restartRecovery = false;
  private interruptionReason:TaskProgressSnapshot['interruptionReason'];
  private lifecycleFrozen=false;
  private recoveryInput:TaskRecoveryInput|undefined;
  private unresolvedEffect=false;
  private executionAuditComplete=false;
  private opaqueEffectRan=false;
  private lastAction: TaskProgressSnapshot["lastAction"] = null;
  private lastReadAt: number | null = null;
  private readonly turns: VoiceConversationContext["recentTurns"] = [];
  private readonly voicedRequests = new Set<string>();
  private turnText = "";
  private latestResult: NonNullable<VoiceConversationContext["latestResult"]> | null = null;
  private readonly ledger: UserDeliveryLedger;
  private readonly members = new Map<string, "running" | "paused" | "idle" | "error">();
  private readonly tools = new Map<string, { member: string; name: string; action: string; since: number; target: string | null; tabId:number|null; readVersion:number; write:boolean; durableEffect:boolean; tabAction?:string }>();
  private readonly readback=new TaskReadback();
  private readonly completedReads=new Map<string,{name:string;readVersion:number}>();
  private failureLimit=false;
  private restrictedPage=false;
  private lastBrowserFailed=false;
  private readonly results: TaskResultBook;
  readonly goals = new TaskGoalBook();
  private runSources: UserDeliverySourceRef[] = [];
  private turnSources: UserDeliverySourceRef[] = [];
  private readonly pendingNavUrls = new Map<string, string>();
  constructor(private readonly conversationId: string, private readonly clock = Date.now) {
    this.ledger = new UserDeliveryLedger(conversationId);
    this.results = new TaskResultBook(clock);
  }

  private foldCompletedResultsIfFull(): void {
    if (this.results.list().length < MAX_TASK_RESULTS) return;
    const folded = this.results.fold();
    if (folded.length) this.foldedResults = { count: this.foldedResults.count + folded.length, recent: [...this.foldedResults.recent, ...folded].slice(-8) };
  }

  registerResults(intents: readonly TaskResultRegistration[]): void { this.results.register(intents); }
  reviseResults(): void { this.results.revise();this.failureLimit=false;this.restrictedPage=false; }
  stopAfterFailures():void { this.failureLimit=true; }
  stopForRestrictedPage():void { this.restrictedPage=true; }
  releaseAfterHandback(): Array<{ id: string; description: string }> { this.failureLimit=false;

    return this.results.releaseAfterHandback(); }
  deliveryFacts(): DeliveryFactInput {
    const shorten = (description: string): string => description.length > USER_DELIVERY_FACT_DESCRIPTION_MAX
      ? `${description.slice(0, USER_DELIVERY_FACT_DESCRIPTION_MAX - 1)}…`
      : description;

    const executionItems = this.results.list();
    const plan = this.goals.snapshot();
    const items = plan ? [...plan.goals, ...executionItems.filter(item => item.status === 'unknown' && !isSupersededUnknown(item, executionItems))] : executionItems;
    const allDelivered = items.filter((item) => item.status === "satisfied").map((item) => shorten(item.description));
    const delivered: string[] = [];

    for (const description of allDelivered) {
      if (!delivered.includes(description)) delivered.push(description);

      if (delivered.length >= USER_DELIVERY_FACT_ITEM_MAX) break;
    }

    const allRemaining = items.filter((item) => ["pending", "blocked", "unknown"].includes(item.status) && !('tool' in item && isSupersededUnknown(item, executionItems)));
    const remaining: UserDeliveryRemainingItem[] = [];

    for (const item of allRemaining) {
      remaining.push({ id: item.id, description: shorten(item.description), status: item.status as UserDeliveryRemainingItem["status"] });

      if (remaining.length >= USER_DELIVERY_FACT_ITEM_MAX) break;
    }

    const omittedDelivered = allDelivered.length - delivered.length;
    const omittedRemaining = allRemaining.length - remaining.length;
    const pendingAnswers=plan?.goals.filter(g=>g.kind==='answer'&&g.status==='pending').map(g=>({id:g.id,description:shorten(g.description)}));

    const facts: DeliveryFactInput = { delivered, remaining, sources: this.runSources.map((source) => ({ ...source })) };

    if (pendingAnswers?.length) facts.pendingAnswers = pendingAnswers;

    if (omittedDelivered) facts.omittedDelivered = omittedDelivered;

    if (omittedRemaining) facts.omittedRemaining = omittedRemaining;

    return facts;
  }
  private startUrl: string | null = null;
  private goalPage: { title: string; url: string } | null = null;
  private interjections = 0;
  private foldedResults: { count: number; recent: string[] } = { count: 0, recent: [] };
  private goalCheck: NonNullable<TaskProgressSnapshot["goalCheck"]> | null = null;
  private hostContinuation = false;
  private checking: false | "answered" | "held" = false;
  answerSources(): UserDeliverySourceRef[] { return this.turnSources.map((source) => ({ ...source })); }
  private noteRunSource(url: string, title?: string): void {
    const inTurn = this.turnSources.find((source) => source.url === url);

    if (inTurn) { if (title && !inTurn.title) inTurn.title = title; }
    else if (/^https?:\/\//.test(url) && this.turnSources.length < USER_DELIVERY_SOURCE_MAX) this.turnSources.push(title ? { url, title } : { url });

    const known = this.runSources.find((source) => source.url === url);

    if (known) { if (title && !known.title) known.title = title;

 return; }

    if (!/^https?:\/\//.test(url) || this.runSources.length >= USER_DELIVERY_SOURCE_MAX) return;
    this.runSources.push(title ? { url, title } : { url });
  }
  interrupt(reason:NonNullable<TaskProgressSnapshot['interruptionReason']>):boolean {
    if(!this.runId||!this.goal||this.aborted)return false;
    const snapshot=this.snapshot();
    this.restoreResults({...snapshot,state:'running',interruptionReason:reason});
    this.lifecycleFrozen=true;

    return true;
  }
  prepareResume():void {
    this.lifecycleFrozen=false;this.failureLimit=false;this.restrictedPage=false;

    if(!this.goals.snapshot()&&this.recoveryInput?.requirements.length)this.goals.require(this.recoveryInput.requirements);
  }
  recordRequirement(text:string,context?:PageContext,attachments?:Attachment[]):()=>void {
    this.restrictedPage=false;
    this.hostContinuation=false;
    const prior=this.recoveryInput??{requirements:this.goal?[this.goal]:[],attachmentKeys:[]};
    const clean=String(sanitizeTrace(text)).trim();
    const requirements=clean&&prior.requirements.at(-1)!==clean?[...prior.requirements,clean]:[...prior.requirements];
    const state=this.snapshot().state;
    const interjected=requirements.length>prior.requirements.length&&(state==='running'||state==='paused');
    const attachmentKeys=[...new Set([...prior.attachmentKeys,...(attachments??[]).map(attachmentRecoveryKey)])];

    if(requirements.length>64||requirements.some(t=>t.length>12000)||requirements.reduce((n,t)=>n+t.length,0)>RECOVERY_INPUT_MAX||attachmentKeys.length>16)throw new Error('原任务补充内容已达到保留上限，这条修改未接收；请先交付已有结果或另开任务。');
    const page=context?pageRecoveryKey(context.tabId,context.url):prior.page;
    const materials=mergeTaskMaterials(prior.materials??[],context,attachments);
    const recorded:TaskRecoveryInput={requirements,attachmentKeys,materials};

    if(page)recorded.page=page;
    const runId=this.runId;
    const priorGoals = this.goals.snapshot();
    this.recoveryInput=recorded;
    this.goals.require(requirements);

    if(interjected){
      this.interjections+=1;
      this.foldCompletedResultsIfFull();
    }

    return ()=>{
      if(this.runId!==runId||this.recoveryInput!==recorded)return;

      if(interjected)this.interjections-=1;
      this.recoveryInput={...recorded,requirements:prior.requirements,attachmentKeys:prior.attachmentKeys,materials:prior.materials};
      this.goals.restore(priorGoals, false);
    };
  }
  invalidatePage(tabId?:number,url?:string):void {
    this.goals.invalidatePage(tabId ?? null);
    this.readback.restore(this.snapshot());this.completedReads.clear();this.lastReadAt=null;
    const page=tabId!==undefined&&url?pageRecoveryKey(tabId,url):undefined;

    if(page&&this.recoveryInput)this.recoveryInput.page=page;
  }
  restoreResults(snapshot: TaskProgressSnapshot): void {
    if (snapshot.conversationId !== this.conversationId) return;
    this.goal = snapshot.goal;
    this.startedAt = snapshot.startedAt;
    this.runId = snapshot.runId ?? null;
    this.continuation = snapshot.continuation ? structuredClone(snapshot.continuation) : undefined;
    this.modelCallsThisRun = snapshot.continuation?.modelCalls ?? 0;
    this.goalCheck = snapshot.goalCheck ? { ...snapshot.goalCheck } : null;
    this.goalPage = snapshot.goalPage ? { ...snapshot.goalPage } : null;
    this.interjections = snapshot.interjections ?? 0;
    const folded = snapshot.foldedResults;
    this.foldedResults = folded && Number.isSafeInteger(folded.count) && Array.isArray(folded.recent)
      ? { count: folded.count, recent: folded.recent.filter((text): text is string => typeof text === "string").slice(-8) } : { count: 0, recent: [] };
    const checkingEnded = snapshot.checking === true;
    this.checking = false;
    const interrupted = !checkingEnded && !!this.runId && !!this.goal && snapshot.continuation?.state !== 'WAITING_CONDITION' && ["none", "running", "paused", "interrupted"].includes(snapshot.state);
    this.runDisposition = snapshot.state === "aborted" ? "aborted" : interrupted ? "interrupted" : "normal";
    this.restartRecovery = snapshot.restartRecovery === true || this.interrupted;
    this.interruptionReason=this.interrupted?(snapshot.interruptionReason??'host_restart'):undefined;
    this.lifecycleFrozen=false;
    this.recoveryInput=snapshot.recoveryInput?structuredClone(snapshot.recoveryInput):undefined;
    this.unresolvedEffect=snapshot.unresolvedEffect===true||snapshot.untrackedWritePending===true;
    this.executionAuditComplete=snapshot.executionAuditComplete===true&&!snapshot.untrackedWritePending;
    this.opaqueEffectRan=snapshot.opaqueEffectRan===true;
    this.members.clear();
    this.tools.clear();
    this.lastAction = snapshot.lastAction ? { ...snapshot.lastAction } : null;
    this.turnText = "";
    this.lastReadAt = this.restartRecovery ? null : snapshot.lastReadAt ?? null;
    this.results.restore(snapshot);
    this.goals.restore(snapshot.goalPlan,this.interrupted);

    if(snapshot.state==='idle'&&snapshot.goalPlan&&goalsSatisfied(snapshot.goalPlan)&&snapshot.nextStep?.delivery==='report')this.readback.reset();
    else this.readback.restore(snapshot);
    this.completedReads.clear();
    this.failureLimit=snapshot.nextStep?.reason==='failure_limit';
    this.restrictedPage=snapshot.nextStep?.reason==='restricted_page';
    this.lastBrowserFailed=snapshot.nextStep?.reason==='tool_failed';
    this.turns.length = 0;

    for (const turn of snapshot.conversationContext?.recentTurns ?? []) this.pushTurn(turn.role, turn.text);
    this.latestResult = snapshot.conversationContext?.latestResult?.runId === this.runId ? { ...snapshot.conversationContext.latestResult } : null;
    this.ledger.beginRun(this.runId);
    const delivery = snapshot.conversationContext?.latestDelivery;

    if (delivery) this.ledger.record(delivery);
  }

  private pushTurn(role: "user" | "assistant", text: string): void {
    const clean = String(sanitizeTrace(text)).trim();

    if (!clean) return;
    const last = this.turns.at(-1);

    if (last && last.role === role && last.text === clean.slice(0, 2000)) return;
    this.turns.push({ role, text: clean.slice(0, 2000) });

    if (this.turns.length > 12) this.turns.splice(0, this.turns.length - 12);
  }

  replaceTurns(turns: VoiceConversationContext["recentTurns"]): void {
    this.turns.length = 0;
    this.turnText = "";
    this.latestResult = null;
    this.ledger.beginRun(this.runId);
    this.inheritTurns(turns);
  }

  inheritTurns(turns: VoiceConversationContext["recentTurns"]): void {
    if (this.turns.length) return;

    for (const turn of turns) this.pushTurn(turn.role, turn.text);
  }

  recordRoutingQuestion(text: string, question: string): void {
    this.pushTurn('user',text);
    this.pushTurn('assistant',question);
  }

  recordUserTurn(text: string, requestId?: string): void {
    if (requestId) {
      if (this.voicedRequests.has(requestId)) return;

      if (this.voicedRequests.size >= 50) this.voicedRequests.delete(this.voicedRequests.values().next().value!);
      this.voicedRequests.add(requestId);
    }

    this.pushTurn("user", text);
  }

  request(text: string,context?:PageContext,attachments?:Attachment[]): void {
    this.pushTurn("user", text);
    const state = this.snapshot().state;

    if (state === "running" || state === "paused") {this.recordRequirement(text,context,attachments);

return;}

    this.goal = String(sanitizeTrace(text.slice(0, 600)));
    this.startedAt = null;
    this.runId = randomUUID();
    this.continuation = undefined;
    this.modelCallsThisRun = 0;
    this.runDisposition = "normal";
    this.restartRecovery = false;
    this.interruptionReason=undefined;
    this.lifecycleFrozen=false;
    this.recoveryInput={requirements:[],attachmentKeys:[]};
    this.interjections=0;
    this.foldedResults={count:0,recent:[]};
    this.goals.clear();
    this.unresolvedEffect=false;
    this.executionAuditComplete=true;
    this.opaqueEffectRan=false;
    this.recordRequirement(text,context,attachments);
    this.members.clear();
    this.tools.clear();
    this.lastAction = null;
    this.lastReadAt = null;
    this.turnText = "";
    this.latestResult = null;
    this.results.clear();
    this.readback.reset();
    this.completedReads.clear();
    this.failureLimit=false;
    this.restrictedPage=false;
    this.lastBrowserFailed=false;
    this.runSources = [];
    this.turnSources = [];
    this.startUrl = context?.url ?? null;
    this.goalPage = context?.url ? { title: String(context.title ?? "").slice(0, 200), url: context.url.slice(0, 500) } : null;
    this.goalCheck = null;
    this.ledger.beginRun(this.runId);
  }
  visitedUrls(): string[] { return [...(this.startUrl ? [this.startUrl] : []), ...this.runSources.map(source => source.url)]; }
  visitedPages(): Array<{ url: string; title?: string }> { return [...(this.goalPage ? [this.goalPage] : []), ...this.runSources].map(({ url, title }) => (title ? { url, title } : { url })); }
  abort(): void { this.runDisposition = "aborted"; this.checking = false; this.restartRecovery = false;
    if (this.continuation && !['COMPLETED','STOPPED','FAILED'].includes(this.continuation.state)) this.continuation = {
      ...this.continuation, state: 'STOPPED', stopReason: '用户停止', controlVersion: this.continuation.controlVersion + 1,
      activeMs: this.continuation.activeMs + (this.continuation.segmentStartedAt === null ? 0 : this.clock() - this.continuation.segmentStartedAt),
      segmentStartedAt: null, pendingVersion: null, requestId: null,
    };

 for (const member of new Set([...this.tools.values()].map(t=>t.member))) this.results.abandonMember(member); this.tools.clear(); this.members.clear(); this.turnText = ""; }
  hasFinding(): boolean { return this.ledger.hasFinding(); }
  markPlayback(id: string, status: "speaking" | "played"): UserDelivery | null { return this.ledger.markPlayback(id, status); }
  observe(message: ServerMessage): void {
    const member = "sessionId" in message ? message.sessionId ?? "main" : "main";
    const staleRun = "runId" in message && typeof message.runId === "string" && this.runId !== null && message.runId !== this.runId;

    if (staleRun) return;

    if(this.lifecycleFrozen&&(message.type==='status'||message.type==='agent_event'&&message.event.kind!=='tool_late_result'))return;
    const lead = member === "main";

    const end = (state: "idle" | "paused" | "error") => {
      this.members.set(member, state);
      this.results.abandonMember(member);

      for (const [id, tool] of this.tools) if (tool.member === member) this.tools.delete(id);
    };

    if (message.type === "status") {
      if (message.state === "running") {
        if (this.runId) this.startedAt ??= this.clock();

        if(this.interrupted&&lead){this.ledger.beginRun(this.runId);this.latestResult=null;}

        this.clearInterruption();
        this.members.set(member, "running");
      }
      else if (message.state === "user") end("paused");
      else if (this.members.get(member) !== "error") end("idle");
    }

    if (message.type !== "agent_event") return;
    const e = message.event;
    if (lead && this.continuation?.state === 'RUNNING' && this.continuation.segmentStartedAt !== null && (e.kind === 'turn_start' || e.kind === 'tool_start')) {
      const now = this.clock();
      this.continuation.activeMs += Math.max(0, now - this.continuation.segmentStartedAt);
      this.continuation.segmentStartedAt = now;
    }
    if (lead && (e.kind === 'turn_start' || e.kind === 'goal_check' && e.status === 'checking')) {
      this.modelCallsThisRun++;
      if (this.continuation) this.continuation.modelCalls++;
    }

    if (e.kind === "agent_start") {
      if(this.interrupted&&lead){this.ledger.beginRun(this.runId);this.failureLimit=false;}

      this.checking = false;
      this.clearInterruption();
      this.startedAt ??= this.clock();
      this.runId ??= randomUUID();
      this.members.set(member, "running");

      if (lead) {
        this.turnText = "";
        this.latestResult = null;

        if (!this.hostContinuation) { this.goalCheck = null; this.turnSources = []; }

        this.hostContinuation = false;
      }
    } else if (e.kind === "goal_check") {
      if (lead) {
        if (e.status === "checking") {
          this.checking = e.held ? "held" : "answered";
          if (!e.held && !this.latestResult && this.turnText.trim() && this.runId) {
            this.latestResult = { runId: this.runId, text: this.turnText.trim().slice(0, 6000), observedAt: this.clock(), source: "assistant_output" };
          }
        } else {
          this.checking = false;
          if (e.status !== "unavailable") { this.goalCheck = { status: e.status, remaining: e.remaining ?? null, at: this.clock() }; this.hostContinuation = e.status === "continue"; }
        }
      }
    } else if (e.kind === "artifact") {
      if (lead && e.action === "saved" && this.goalCheck && this.goalCheck.status !== "done") this.goalCheck = null;
    } else if (e.kind === "user_delivery") {
      if (lead && this.checking === "held" && e.delivery.runId === this.runId) this.checking = "answered";
      if (lead && this.ledger.record(e.delivery)) {
        this.pushTurn("assistant", deliveryTextWithNote(e.delivery));

        if(!this.aborted&&e.delivery.runId===this.runId&&e.delivery.kind==='finding'&&e.delivery.facts?.outcome==='complete')this.goals.recordAnswerDelivery(e.delivery.id,e.delivery.composedAt);
      }
    } else if (e.kind === "agent_end") {
      if (lead) { this.hostContinuation = false; this.checking = false; }

      if (this.members.get(member) !== "paused" && this.members.get(member) !== "error") end("idle");

      if (lead) {
        const text = this.turnText.trim();

        if (!this.aborted && this.startedAt !== null && this.members.get("main") === "idle" && text && this.runId) {
          this.latestResult = { runId: this.runId, text: text.slice(0, 6000), observedAt: this.clock(), source: "assistant_output" };
        }

        this.turnText = "";
      }
    } else if (e.kind === "error") {
      if (lead) this.checking = false;
      if (this.interrupted) { this.turnText = "";

 if (lead) this.latestResult = null;

 return; }

      end("error");

      if (lead) { this.turnText = "";

 if (this.latestResult?.runId === this.runId) this.latestResult = null; }
    } else if (e.kind === "turn_start") {
      if (lead) this.turnText = "";
    } else if (e.kind === "text_delta") {
      if (lead && this.turnText.length < 20000) this.turnText += e.delta;
    } else if (e.kind === "tool_start") {
      const target = extractResultTarget(e.params, e.name);

      if ((e.name === "navigate" || e.name === "open_tab" || e.name === "tabs" && e.params?.action === "open") && typeof e.params?.url === "string") this.pendingNavUrls.set(`${member}:${e.toolCallId}`, e.params.url);
      let tabAction: string | undefined;

      if (e.name === 'tabs') {
        tabAction = String(e.params.action);
      } else if (e.name === 'open_tab') {
        tabAction = 'open';
      } else if (e.name === 'close_tab') {
        tabAction = 'close';
      } else if (e.name === 'switch_tab') {
        tabAction = 'switch';
      }

      const browserControl=e.name==='tabs'&&['open','switch','close'].includes(tabAction??'');
      const write=isWriteTool(e.name)||(e.name==='fetch'&&classifyToolEffect(e.name,e.params).class==='write')||browserControl;
      const durableEffect=resultToolHasWriteEffect(e.name)||(browserControl&&tabAction!=='switch')||(e.name==='fetch'&&classifyToolEffect(e.name,e.params).class==='write');

      if(!this.aborted&&this.tools.size>=100&&(durableEffect||e.name==='fetch'))this.executionAuditComplete=false;

      if(!this.aborted&&write)this.readback.beginWrite();

      if (!this.aborted && this.tools.size < 100) {
        const entry: Parameters<typeof this.tools.set>[1] = { member, name: e.name, action: stepLabel(e.name, e.params), since: this.clock(), target,
        tabId:this.readback.pageFor(member,typeof e.params.tabId==='number'?e.params.tabId:undefined),readVersion:this.readback.version(),write,durableEffect,tabAction };

        this.tools.set(`${member}:${e.toolCallId}`, entry);
      }

      if (!this.aborted) {
        this.results.noteStart({ toolCallId: e.toolCallId, name: e.name, target, member, runId: this.runId, description: deriveResultDescription(e.name, e.params, target),effectful:durableEffect,recordResult:browserControl });
      }
    } else if (e.kind === "tool_observation") {
      if (!this.aborted && this.runId) {
        if (typeof e.url === "string") this.noteRunSource(e.url, e.title);
        const key=`${member}:${e.toolCallId}`,read=this.completedReads.get(key);

        if(read?.name===e.name){
          if(lead&&e.workingTab&&typeof e.url==='string'&&e.tabId!==null&&this.recoveryInput){
            const page=pageRecoveryKey(e.tabId,e.url);

if(page)this.recoveryInput.page=page;
          }

          if(e.tabIds&&!e.truncated)this.readback.observedTabs(member,e.tabIds,read.readVersion);
          else this.readback.observed(member,e,read.readVersion);
          this.completedReads.delete(key);
        }
      }
    } else if (e.kind === "tool_end") {
      const key = `${member}:${e.toolCallId}`;
      const started = this.tools.get(key);

      if (!started || started.name !== e.name) return;
      this.tools.delete(key);
      const pendingNav = this.pendingNavUrls.get(key);

      if (pendingNav) {
        this.pendingNavUrls.delete(key);

        if (!e.isError && e.executionFact === "executed") this.noteRunSource(pendingNav);
      }

      const fact = e.executionFact;

      if (!this.aborted) {
        this.lastAction = { action: started.action, failed: e.isError, at: this.clock() };

        if(!isResultMetaTool(e.name))this.lastBrowserFailed=e.isError;

        if (started.durableEffect && fact !== 'not_executed') this.goals.invalidatePage(started.tabId);

        if(started.write&&fact!=='not_executed'){
          if(started.tabAction==='close')this.readback.closedTab(member,started.tabId);
          else {
            if(started.tabAction==='open')this.readback.forgetPage(member);
            this.readback.written(member,started.tabAction==='open'?null:started.tabId);
          }
        }

        if(!e.isError&&((RESULT_VERIFY_READ_TOOLS as readonly string[]).includes(e.name)||e.name==='list_tabs'||started.tabAction==='list')&&fact!=='not_executed'){
          if(this.completedReads.size>=100)this.completedReads.delete(this.completedReads.keys().next().value!);
          this.completedReads.set(key,{name:e.name,readVersion:started.readVersion});
        }

        if (!e.isError && (RESULT_VERIFY_READ_TOOLS as readonly string[]).includes(e.name)) this.lastReadAt = this.lastAction.at;
        this.results.noteEnd({ toolCallId: e.toolCallId, name: e.name, target: started.target, member, runId: this.runId, failed: e.isError, executionFact: fact,
          effectful:started.durableEffect, reason:e.reason });

        if((started.durableEffect||e.name==='fetch')&&fact!=='not_executed'&&!this.results.list().some(item=>item.evidence?.toolCallId===e.toolCallId&&item.evidence.member===member))this.executionAuditComplete=false;

        if(started.durableEffect&&OPAQUE_EFFECT_TOOLS.has(e.name)&&fact!=='not_executed')this.opaqueEffectRan=true;

        if(resultLocksWhenUnknown({tool:e.name,evidence:{effectful:started.durableEffect}})&&e.isError&&fact!=='not_executed'&&!this.results.list().some(item=>item.evidence?.toolCallId===e.toolCallId&&item.evidence.member===member))this.unresolvedEffect=true;
        this.foldCompletedResultsIfFull();
      }
    } else if (e.kind === "tool_late_result") {
      if (!this.aborted) this.results.resolveLateResult({ toolCallId: e.toolCallId, runId: this.runId ?? "", ok: e.ok, executionFact:e.executionFact });
    }
  }
  handleLateResult(toolCallId: string, ok: boolean, data?: unknown): boolean {
    if (this.aborted || this.lifecycleFrozen) return false;

    return this.results.resolveLateResult({ toolCallId, runId: this.runId ?? "", ok, data });
  }
  snapshot(): TaskProgressSnapshot {
    const phases = [...this.members.values()];
    let state: TaskProgressSnapshot['state'];

    if (this.aborted) {
      state = "aborted";
    } else if (phases.includes("running")) {
      state = "running";
    } else if (phases.includes("paused")) {
      state = "paused";
    } else if (phases.includes("error")) {
      state = "error";
    } else if (this.interrupted) {
      state = "interrupted";
    } else if (this.startedAt !== null) {
      state = "idle";
    } else {
      state = "none";
    }

    const conversationContext: VoiceConversationContext = {
      recentTurns: this.turns.map(t => ({ ...t })),
      latestResult: this.latestResult && this.latestResult.runId === this.runId ? { ...this.latestResult } : null,
      latestDelivery: this.ledger.latest(),
    };

    const snapshot:TaskProgressSnapshot = { goalPlan: this.goals.snapshot(), conversationId: this.conversationId, observedAt: this.clock(), state, goal: this.goal, startedAt: this.startedAt, runId: this.runId,
      active: [...this.tools.values()].slice(-12).map(({ member, action, since }) => ({ member, action, since })), lastAction: this.lastAction ? { ...this.lastAction } : null, lastReadAt: this.lastReadAt ?? undefined, successVerified: false, conversationContext,
      results: this.results.list(), executionState: this.results.state(), resultState: this.results.state() };

    if (this.continuation) snapshot.continuation = structuredClone(this.continuation);
    if (this.checking === "answered") snapshot.checking = true;
    if (this.restartRecovery) snapshot.restartRecovery = true;

    if (this.interrupted) snapshot.interruptionReason = this.interruptionReason;

    if (this.recoveryInput) snapshot.recoveryInput = structuredClone(this.recoveryInput);

    if (this.goalCheck) snapshot.goalCheck = { ...this.goalCheck };

    if (this.goalPage) snapshot.goalPage = { ...this.goalPage };

    if (this.interjections) snapshot.interjections = this.interjections;

    if (this.foldedResults.count) snapshot.foldedResults = { count: this.foldedResults.count, recent: [...this.foldedResults.recent] };

    if (snapshot.goalPlan) {
      snapshot.resultState = snapshot.results?.some(item => item.status === 'unknown' && !isSupersededUnknown(item, snapshot.results!)) ? 'unknown' : goalsSatisfied(snapshot.goalPlan) ? 'satisfied' : 'pending';
    }

    snapshot.executionAuditComplete=this.executionAuditComplete;

    if(this.opaqueEffectRan)snapshot.opaqueEffectRan=true;

    if(this.unresolvedEffect)snapshot.unresolvedEffect=true;

    if([...this.tools].some(([key,tool])=>tool.durableEffect&&!snapshot.results!.some(item=>`${item.evidence?.member}:${item.evidence?.toolCallId}`===key)))snapshot.untrackedWritePending=true;
    snapshot.nextStep=decideTaskNextStep(snapshot,{inFlight:[...this.tools.values()].some(tool=>!isResultMetaTool(tool.name)),
      readbackRequired:this.readback.needsReadback(),failureLimit:this.failureLimit,restrictedPage:this.restrictedPage,toolFailed:this.lastBrowserFailed});

    return snapshot;
  }
}
