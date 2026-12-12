import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isTaskActionRequest, isTaskReceipt, type TaskActionRequest, type TaskReceipt } from '../../shared/task-actions.js';
import { parseClientMessage, type PageContext } from '../../shared/protocol.js';
import { attachmentRecoveryKey } from './task-recovery.js';

export interface QueuedTask {
  request: TaskActionRequest;
  title: string;
  state: 'queued' | 'suspended' | 'starting' | 'running' | 'completed' | 'cancelled' | 'failed' | 'unknown';
  receipt: TaskReceipt;
  separatePhase?: 'open' | 'interrupted' | 'merged';
}

const MERGED = '已并回上一件';

export const isMerged = (job: QueuedTask): boolean => job.separatePhase === 'merged';

const STOPPED = '扩展后台重启，这件事停下了，还没做完。';

export interface TaskQueuePersistence {
  load(): readonly unknown[];
  save(jobs: QueuedTask[]): void;
  flush?(): Promise<void>;
}

const QUEUE_STATES: ReadonlyArray<QueuedTask['state']> = ['queued', 'suspended', 'starting', 'running', 'completed', 'cancelled', 'failed', 'unknown'];

function isQueuedTask(value: unknown): value is QueuedTask {
  if (typeof value !== 'object' || value === null) return false;
  const job = value as Partial<QueuedTask>;

  if (job.separatePhase !== undefined && !['open', 'interrupted', 'merged'].includes(job.separatePhase)) return false;
  try { return isTaskActionRequest(job.request) && isTaskReceipt(job.receipt) && typeof job.title === 'string' && QUEUE_STATES.includes(job.state as QueuedTask['state']); }
  catch { return false; }
}

export class TaskQueue {
  async persisted(): Promise<void> { await this.options.persist?.flush?.(); }
  private readonly jobs = new Map<string, QueuedTask>();
  private pumpPhase: 'idle' | 'running' | 'rerun_requested' = 'idle';

  private takeRerunRequest(): boolean {
    const rerun = this.pumpPhase === 'rerun_requested';
    this.pumpPhase = 'idle';
    return rerun;
  }
  constructor(private readonly options: {
    directory?: string;
    persist?: TaskQueuePersistence;
    maxRunning: number;
    maxWaiting: number;
    enabled?: () => boolean;
    running: () => number;
    blocked: (request: TaskActionRequest) => boolean;
    execute: (request: TaskActionRequest) => Promise<TaskReceipt>;
    changed: (job: QueuedTask) => void;
  }) {
    if (options.persist) {
      for (const job of options.persist.load()) if (isQueuedTask(job)) this.restore(job);

      return;
    }

    if (!options.directory) {
      return;
    }

    mkdirSync(options.directory, { recursive: true, mode: 0o700 });

    try {
      const records = readdirSync(options.directory).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(options.directory!, f), 'utf8')) as unknown);

      for (const job of records) {
        if (!isQueuedTask(job)) {
          throw Error('Invalid task queue entry');
        }

        this.restore(job);
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  private restore(job: QueuedTask) {
    const updatedAt = Date.now();
    job.separatePhase ??= job.receipt.message === MERGED ? 'merged' : job.receipt.message === STOPPED ? 'interrupted' : 'open';

    if (job.state === 'queued') {
      job.separatePhase = 'open';
      job.state = 'suspended';
      job.receipt.taskState = 'interrupted';
      job.receipt = { ...job.receipt, status: 'queued', message: '连接已重启，这项待办尚未启动；原要求已保留，明确继续后才重新安排。', updatedAt };
    }
    else if (['starting', 'running'].includes(job.state)) {
      job.state = 'unknown';
      job.receipt.taskState = 'interrupted';
      job.separatePhase = job.request.originConversationId && job.request.source === 'text' ? 'interrupted' : 'open';
      job.receipt = job.separatePhase === 'interrupted'
        ? { ...job.receipt, status: 'unknown', message: STOPPED, updatedAt }
        : { ...job.receipt, status: 'unknown', message: '连接已重启，这项要求已保留；请核对后重新安排，不会自动重做。', updatedAt };
    }

    this.jobs.set(job.request.conversationId, job);
  }
  get(id: string) {
    return this.jobs.get(id);
  }
  list(origin?: string) {
    return [...this.jobs.values()].filter(j => !origin || j.request.originConversationId === origin);
  }
  clear(): void {
    this.jobs.clear();
    this.options.persist?.save([]);
  }
  private save(job: QueuedTask, claim = false) {
    if (this.options.persist) {
      this.options.persist.save([...this.jobs.values()].map(j => j.request.conversationId === job.request.conversationId ? job : j));

      return;
    }

    if (!this.options.directory) {
      return;
    }

    const file = join(this.options.directory, job.request.conversationId + '.json');
    const temp = `${file}.${randomUUID()}.tmp`;

    if (claim) {
      writeFileSync(file, JSON.stringify(job), { flag: 'wx', mode: 0o600 });

      return;
    }

    try {
      writeFileSync(temp, JSON.stringify(job), { mode: 0o600 });
      renameSync(temp, file);
    }
    finally {
      rmSync(temp, { force: true });
    }
  }
  private update(job: QueuedTask, change: Partial<QueuedTask>) {
    const next = { ...job, ...change };
    this.save(next);
    Object.assign(job, next);
  }
  add(request: TaskActionRequest, title: string): TaskReceipt {
    if (!isTaskActionRequest(request) || request.action !== 'start') {
      throw Error('Invalid queued request');
    }

    const existing = this.get(request.conversationId);

    if (existing) {
      return existing.receipt;
    }

    const base: TaskReceipt = { requestId: request.requestId, conversationId: request.conversationId, originConversationId: request.originConversationId, source: request.source, action: 'start', runId: null, text: request.text ?? '', targetTitle: title, status: 'queued', message: `已排队：${title}`, updatedAt: Date.now() };

    base.taskState = 'queued';
    if (request.taskId) base.taskId = request.taskId;

    if (this.list().filter(j => j.state === 'queued' || j.state === 'suspended').length >= this.options.maxWaiting) {
      return { ...base, status: 'rejected', message: '待办已满，这项要求尚未接收；可以先取消一项待办。' };
    }

    const job: QueuedTask = { request: structuredClone(request), title, state: 'queued', receipt: base, separatePhase: 'open' };
    this.jobs.set(request.conversationId, job);

    try {
      this.save(job, true);
    }
    catch (error) {
      this.jobs.delete(request.conversationId);
      throw error;
    }

    this.options.changed(job);

    return base;
  }
  cancel(id: string): TaskReceipt | undefined {
    const job = this.get(id);

    if (!job || !(['queued', 'suspended'].includes(job.state) || job.state === 'starting' && !job.receipt.runId)) {
      return;
    }

    this.update(job, { state: 'cancelled', receipt: { ...job.receipt, taskState:'cancelled', action: 'abort', status: 'applied', message: `已取消待办：${job.title}`, updatedAt: Date.now() } });
    this.options.changed(job);

    return job.receipt;
  }
  revise(id: string, text: string, input?: Pick<TaskActionRequest,'attachments'|'pages'|'context'>): TaskReceipt | undefined {
    const job = this.get(id);

    if (!job || !['queued', 'suspended'].includes(job.state)) {
      return;
    }

    const updated = `${job.request.text}\n用户补充要求：${text}`;

    if (updated.length > 12000) {
      throw Error('待办要求过长，修改未保存。');
    }

    const attachments = [...new Map([...(job.request.attachments??[]),...(input?.attachments??[])].map(attachment=>[attachmentRecoveryKey(attachment),attachment])).values()];
    const pages = [...new Map([...(job.request.pages??[]),...(input?.pages??[]),...(input?.context?[input.context]:[])].map(page=>[`${page.tabId}:${page.url}`,page])).values()];
    if (attachments.length > 16 || pages.length > 8) throw new Error('待办材料已达到保留上限，修改未保存。');
    const request = {...job.request,text:updated,...(attachments.length?{attachments}:{}),...(pages.length?{pages}:{})};
    if (!parseClientMessage(JSON.stringify({type:'task_action',conversationId:request.conversationId,request}))) throw new Error('补充材料无效，修改未保存。');
    this.update(job, { request, receipt: { ...job.receipt, text: updated, message: `待办已更新：${job.title}`, updatedAt: Date.now() } });
    this.options.changed(job);

    return job.receipt;
  }
  bindRun(id: string, runId: string | null) {
    const job = this.get(id);

    if (job?.state === 'starting') {
      this.update(job, { receipt: { ...job.receipt, runId } });
    }
  }
  private suspendedChange(job: QueuedTask): Partial<QueuedTask> {
    return { state: 'suspended', receipt: { ...job.receipt, taskState:'interrupted', message: '连接断开，这项待办尚未启动；明确继续后才重新安排。', updatedAt: Date.now() } };
  }
  suspendPending(): void {
    let failed = false;

    for (const job of this.jobs.values()) {
      if (job.state === 'queued') {
        const change = this.suspendedChange(job);

        try {
          this.update(job, change);
        }
        catch {
          Object.assign(job, change);
          failed = true;
        }

        this.options.changed(job);
      }
    }

    if (failed) {
      throw new Error('Suspended pending jobs in memory, but could not persist all of them');
    }
  }
  resumePending(id: string, context?: PageContext): TaskReceipt | undefined {
    const job = this.get(id);

    if (!job || job.state !== 'suspended') {
      return;
    }

    const nextRequest = { ...job.request };

    if (job.request.context && context) nextRequest.context = context;
    this.update(job, { state: 'queued', request: nextRequest, receipt: { ...job.receipt, taskState:'queued', status: 'queued', message: `已重新排队：${job.title}`, updatedAt: Date.now() } });
    this.options.changed(job);

    return job.receipt;
  }
  settleSeparate(id: string, outcome: { text: string } | { failed: string } | { merged: true }): void {
    const job = this.get(id);

    if (!job?.request.originConversationId || isMerged(job)) return;
    const receipt: TaskReceipt = 'text' in outcome
      ? { ...job.receipt, status: 'accepted', result: { text: outcome.text.slice(0, 14000), at: Date.now() }, updatedAt: Date.now() }
      : 'merged' in outcome ? { ...job.receipt, action: 'start', status: 'applied', message: MERGED, updatedAt: Date.now() }
        : { ...job.receipt, status: 'failed', message: outcome.failed, updatedAt: Date.now() };
    if (receipt.status === job.receipt.status && receipt.message === job.receipt.message && receipt.result?.text === job.receipt.result?.text) return;
    this.update(job, { receipt, separatePhase: 'merged' in outcome ? 'merged' : 'failed' in outcome ? 'open' : job.separatePhase });
    this.options.changed(job);
  }

  applyControl(id: string, receipt: TaskReceipt): void {
    const job = this.get(id);
    if (!job || !['accepted','applied','queued'].includes(receipt.status)) return;
    const next = {...job.receipt,taskId:receipt.taskId ?? job.receipt.taskId,runId:receipt.runId,updatedAt:receipt.updatedAt};
    if (receipt.action === 'abort') {
      delete next.result;
      next.taskState = 'cancelled'; next.action = 'abort'; next.status = 'applied'; next.message = '已取消';
      this.update(job,{state:'cancelled',receipt:next,separatePhase:'open'});
    } else if (receipt.action === 'steer') {
      delete next.result;
      next.action = job.receipt.action === 'pause' ? 'pause' : 'start'; next.status = next.action === 'pause' ? 'applied' : job.state === 'queued' ? 'queued' : 'accepted'; next.message = receipt.message;
      this.update(job,{receipt:next,separatePhase:'open'});
    } else if (receipt.action === 'pause' || receipt.action === 'resume') {
      next.taskState = receipt.action === 'pause' ? 'paused' : 'running';
      next.action = receipt.action === 'pause' ? 'pause' : 'start';
      next.status = receipt.action === 'pause' ? 'applied' : 'accepted'; next.message = receipt.message;
      this.update(job,{receipt:next,separatePhase:'open'});
    } else return;
    this.options.changed(job);
  }

  resumeSeparate(id: string): void {
    const job = this.get(id);

    if (!job?.request.originConversationId || job.state !== 'unknown' || job.separatePhase !== 'interrupted') return;
    this.update(job, { state: 'running', separatePhase: 'open', receipt: { ...job.receipt, status: 'accepted', message: `正在做：${job.title}`, updatedAt: Date.now() } });
    this.options.changed(job);
  }

  finish(id: string, state: 'completed' | 'cancelled' | 'failed') {
    const job = this.get(id);

    if (!job || !['starting', 'running'].includes(job.state)) {
      return;
    }

    this.update(job, { state });
  }
  async pump(): Promise<void> {
    if (this.options.enabled?.() === false) {
      return;
    }

    if (this.pumpPhase !== 'idle') {
      this.pumpPhase = 'rerun_requested';

      return;
    }

    this.pumpPhase = 'running';

    try {
      for (const job of this.jobs.values()) {
        if (this.options.enabled?.() === false) {
          break;
        }

        if (job.state !== 'queued' || this.options.blocked(job.request)) {
          continue;
        }

        if (this.options.running() >= this.options.maxRunning) {
          break;
        }

        try { await this.persisted(); }
        catch {
          this.update(job,{state:'unknown',receipt:{...job.receipt,status:'unknown',message:'任务未能保存，没有启动；请核对后继续。',updatedAt:Date.now()}});
          this.options.changed(job);
          break;
        }
        if (job.state !== 'queued' || this.options.enabled?.() === false) continue;
        this.update(job, { state: 'starting' });

        try {
          await this.persisted();
          if (this.get(job.request.conversationId)?.state !== 'starting') continue;
          if (this.options.enabled?.() === false) {
            this.update(job, this.suspendedChange(job));
            this.options.changed(job);
            continue;
          }
          const receipt = await this.options.execute(job.request);
          if (this.get(job.request.conversationId)?.state === 'cancelled') continue;
          job.receipt = receipt;

          if (this.get(job.request.conversationId)?.state === 'starting') {
            if (job.receipt.status === 'accepted') {
              job.state = 'running';
            } else if (job.receipt.status === 'unknown') {
              job.state = 'unknown';
            } else {
              job.state = 'failed';
            }
          }
        }
        catch {
          if (this.get(job.request.conversationId)?.state !== 'cancelled') {
            job.state = 'unknown';
            job.receipt = { ...job.receipt, status: 'unknown', message: '任务启动结果尚无法确认，不会自动重做。', updatedAt: Date.now() };
          }
          this.save(job);
          this.options.changed(job);
          break;
        }

        this.save(job);
        this.options.changed(job);
      }
    }
    finally {
      if (this.takeRerunRequest()) await this.pump();
    }
  }
}
