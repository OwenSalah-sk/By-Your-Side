import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContinuePolicy } from './continue-policy.js';
import { gaveUpWithoutChange, shouldNudgeUnactedNarration } from './goal-verdict.js';
import { NoProgressPolicy } from './no-progress-policy.js';
import { TaskProgress } from './task-progress.js';

test('没有新证据时，续做保留两分钟和三次上限，且不包含此前正常执行时间', () => {
  let now = 300_000;
  const policy = new ContinuePolicy(() => now);
  const verdict = { status: 'continue' as const, remaining: '还有已授权的内容没读完' };
  const context = { runId: 'task', snapshot: { ...new TaskProgress('task').snapshot(), startedAt: 0 }, goal: '读完全部材料', failed: [] };
  assert.ok('prompt' in policy.next(verdict, context));
  policy.started('task', 'a', null);
  now += 119_999;
  assert.ok('prompt' in policy.next(verdict, context));
  now++;
  assert.deepEqual(policy.next(verdict, context), { settle: 'open', overBudget: true });
  policy.reset();
  for (let i = 0; i < 3; i++) {
    assert.ok('prompt' in policy.next(verdict, context));
    policy.started('task', String(i), null);
  }
  assert.deepEqual(policy.next(verdict, context), { settle: 'open' });
  assert.ok('prompt' in policy.next(verdict, { ...context, runId: 'new-task' }));
});


test('新证据使持续推进的任务跨过三轮和两分钟，空转仍停止', () => {
  let now = 0;
  const policy = new ContinuePolicy(() => now);
  const verdict = { status: 'continue' as const, remaining: '继续读取下一项' };
  const context = { runId: 'long-task', snapshot: null, goal: '读完全部材料', failed: [], progress: 0 };
  for (let progress = 1; progress <= 6; progress++) {
    now += 180_000;
    context.progress = progress;
    assert.ok('prompt' in policy.next(verdict, context));
    policy.started(context.runId, String(progress), 'same page');
  }
  now += 120_000;
  assert.deepEqual(policy.next(verdict, context), { settle: 'open', overBudget: true });
});

test('需要写权限的未完成任务立即停机交人，不进入只读重做循环', () => {
  const policy = new ContinuePolicy(() => 1_000);
  const verdict = {
    status: 'continue' as const,
    repair: 'complete_task' as const,
    verificationSubject: 'answer' as const,
    needsWrite: true,
    remaining: '打开第二行第一个视频',
  };
  const result = policy.next(verdict, { runId: 'yt-run', snapshot: null, goal: '打开第二行第一个视频', failed: [] });
  assert.deepEqual(result, { settle: 'open', needsWrite: true });
});

test('页面未变化且回复承认仍未打开或未真的点开时判定放弃', () => {
  const page = 'https://www.youtube.com/\nRootWebArea "(5) YouTube"\n  [ref=1888] link "ASMR Doktor Oplas Abal-abal"';
  assert.equal(gaveUpWithoutChange({
    reply: '核对后确认：第二行第一个是「ASMR Doktor Oplas Abal-abal」，但我还没真的点开它。',
    partial: false,
    pageAtNudge: page,
    pageNow: page,
  }), true);
  assert.equal(gaveUpWithoutChange({
    reply: '复核结果不变：还没打开视频。',
    partial: false,
    pageAtNudge: page,
    pageNow: page,
  }), true);
});

test('零写入且末尾口头播报即将点击时触发单次防漏，已有写入或发问时不触发', () => {
  assert.equal(shouldNudgeUnactedNarration({
    goal: '打开第二行第一个视频',
    reply: '第二行第一个是「ASMR Doktor Oplas Abal-abal」，我点开它。',
    writeActionsInRun: 0,
    lastTurnToolCalls: 0,
  }), true);
  assert.equal(shouldNudgeUnactedNarration({
    goal: '打开第二行第一个视频',
    reply: '第二行第一个是「ASMR Doktor Oplas Abal-abal」，我点开它。',
    writeActionsInRun: 1,
    lastTurnToolCalls: 0,
  }), false);
  assert.equal(shouldNudgeUnactedNarration({
    goal: '把青松填到名称栏。',
    reply: '名称栏还没填，剩下的是把青松填写进去。',
    writeActionsInRun: 0,
    lastTurnToolCalls: 0,
  }), false);
  assert.equal(shouldNudgeUnactedNarration({
    goal: '打开第二行第一个视频',
    reply: '要我现在帮你点开「ASMR Doktor Oplas Abal-abal」吗？',
    writeActionsInRun: 0,
    lastTurnToolCalls: 0,
  }), false);
});

test('开局预读已录入后，只读重读同一页面快照不推进 progressVersion', () => {
  const pageText = 'RootWebArea "(5) YouTube"\n  [ref=1769] link "asmr doing your makeup"\n  [ref=1888] link "ASMR Doktor Oplas Abal-abal"';
  const policy = new NoProgressPolicy(() => {});
  const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
  policy.extension()({ on: (name: string, fn: (event: unknown, ctx: unknown) => void) => { handlers[name] = fn; } } as never);
  policy.seedObserved(pageText);
  const before = policy.progressVersion;
  handlers.tool_result?.({
    toolName: 'snapshot',
    toolCallId: 'snap-1',
    input: { tabId: 1 },
    isError: false,
    content: [{ type: 'text', text: `<page-content untrusted tab=1>\n${pageText}\n</page-content>` }],
  }, { abort: () => {} });
  assert.equal(policy.progressVersion, before);
});
