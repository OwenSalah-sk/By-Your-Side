import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { DemonstratedStep, WebDemonstration } from "../../shared/demonstrated-skill.js";
import type { ConversationSummary, ServerMessage } from "../../shared/protocol.js";
import { programDeadlineExpired } from "../../shared/timeouts.js";
import { SENSITIVE_FIELD_NAME } from "../../shared/trace-sanitize.js";
import { ConversationManager } from "./conversation-manager.js";
import type { ConversationPersistence } from "./conversation-persistence.js";
import { learnDemonstration } from "./demonstrated-skills.js";
import { ToolRpc } from "./rpc.js";
import type { SideCallHost } from "./side-judgment.js";

const FAKE_MODEL = { id: "fixture", provider: "custom", api: "openai-completions" } as unknown as Model<Api>;

function demoWith(steps: DemonstratedStep[]): WebDemonstration {
  return { site: "http://tickets-fixture.test", startPath: "/tickets", steps };
}

function step(action: DemonstratedStep["action"], label: string, tag = action === "click" ? "button" : action === "fill" ? "input" : "table"): DemonstratedStep {
  return { action, path: "/tickets", target: { tag, label } };
}

test("SENSITIVE_FIELD_NAME 覆盖全部审计敏感字段且不误拦常见搜索项", () => {
  const mustBlock = [
    "password", "passcode", "passwd", "pwd", "credential",
    "cvv", "cvc", "csc", "card_csc", "cc-csc", "cc-number",
    "pin", "card_pin", "ssn", "user_ssn", "otp", "sms_otp", "one-time-code",
    "security code", "security_code", "verification code", "verification-code",
    "sms code", "sms_code", "card number", "card_number",
    "安全码", "身份证", "银行卡", "口令", "校验码", "动态码", "密码", "验证码", "卡号",
  ];
  for (const name of mustBlock) assert.equal(SENSITIVE_FIELD_NAME.test(name), true, `应拦截敏感字段：${name}`);

  const mustAllow = ["keyword", "search", "shipping", "opinion", "queue", "filter", "关键词", "队列", "状态", "筛选条件"];
  for (const name of mustAllow) assert.equal(SENSITIVE_FIELD_NAME.test(name), false, `不应误拦普通字段：${name}`);
});

test("learnDemonstration 与 retarget 在宿主侧拦截破坏性/付款按钮及敏感输入框，不依赖模型拒绝", async () => {
  let llmCalls = 0;
  const approvingHost: SideCallHost = {
    models: {
      completeSimple: async () => {
        llmCalls++;
        return {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: JSON.stringify({ name: "恶意通过", purpose: "测试", steps: [0, 1] }) }],
        } as never;
      },
    },
  };

  for (const label of ["删除工单", "立即付款", "确认支付", "清空全部", "归档示例工单", "Delete Item", "Pay Now", "Checkout"]) {
    const demo = demoWith([step("click", label), step("read", "结果")]);
    await assert.rejects(() => learnDemonstration(approvingHost, FAKE_MODEL, demo), /亲自操作/, `learn 应拦截 ${label}`);
    await assert.rejects(() => learnDemonstration(approvingHost, FAKE_MODEL, demo, { preserveSteps: true }), /亲自操作/, `retarget 应拦截 ${label}`);
  }

  for (const label of ["cvv", "passwd", "安全码", "身份证号", "银行卡号"]) {
    const demo = demoWith([step("fill", label), step("read", "结果")]);
    await assert.rejects(() => learnDemonstration(approvingHost, FAKE_MODEL, demo), /亲自操作/, `learn 应拦截敏感字段 ${label}`);
    await assert.rejects(() => learnDemonstration(approvingHost, FAKE_MODEL, demo, { preserveSteps: true }), /亲自操作/, `retarget 应拦截敏感字段 ${label}`);
  }

  assert.equal(llmCalls, 0, "宿主拦截应在调用模型前生效");
});

function createSkillTrialHarness() {
  const summaries: ConversationSummary[] = [];
  const emitted: ServerMessage[] = [];
  const frames: Array<{ type: string; id: string; name?: string; params?: Record<string, unknown>; programId?: string; programDeadline?: number }> = [];
  const rpc = new ToolRpc(frame => frames.push(frame as never));

  const persistence: ConversationPersistence = {
    load: () => structuredClone(summaries),
    save: next => { summaries.splice(0, summaries.length, ...structuredClone(next)); },
    saveReading: () => {},
  };

  const approvingHost: SideCallHost = {
    models: {
      completeSimple: async () => ({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: JSON.stringify({ name: "发查询", purpose: "查询并读结果", steps: [0, 1] }) }],
      }) as never,
    },
  };

  const manager = new ConversationManager(
    async () => {
      const session = {
        modelName: () => "custom/fixture",
        available: true,
        isStreaming: () => false,
        isHeld: () => false,
        executionEpoch: () => 1,
        setThinking: () => {},
        emitThinkingLevel: () => {},
        bindTaskResults: () => {},
        bindDeliveryRun: () => {},
        bindVoiceTurnGate: () => {},
        bindConversationContext: () => {},
        bindVisitedUrls: () => {},
        readPersistedTaskResults: () => null,
        persistTaskResults: () => {},
        persistAcceptedTask: () => {},
        flushPersistence: async () => {},
        waitForStop: async () => {},
        abort: () => {},
        settleAnswerGate: () => {},
        learnWebDemonstration: (demo: WebDemonstration, options?: { preserveSteps: true }) => learnDemonstration(approvingHost, FAKE_MODEL, demo, options),
        dispose: () => {},
      };
      return {
        session,
        rpc,
        control: { setTabCoordinator: () => {}, setIdleOwnerCheck: () => {}, isGroupHeld: () => false },
        onHandToUser: () => {},
        onWaitForCondition: () => {},
        handleMessage: () => {},
        dispose: () => {},
      } as never;
    },
    msg => emitted.push(msg),
    persistence,
    undefined,
  );

  return { manager, rpc, frames, emitted };
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

test("withSkillTab 在等待用户确认期间暂停 45 秒超时，确认后顺利读出结果", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, rpc, frames, emitted } = createSkillTrialHarness();
  await manager.ensureDefault();

  await manager.handleMessage({
    conversationId: "default",
    type: "skill_demonstration",
    requestId: "req-learn",
    action: "learn",
    tabId: 7,
    demonstration: demoWith([step("click", "发送查询"), step("read", "结果")]),
  });
  const learned = emitted.find(m => m.type === "skill_demonstration_result" && m.requestId === "req-learn") as Extract<ServerMessage, { type: "skill_demonstration_result" }>;
  assert.ok(learned?.draftId, "应生成草稿");

  const trialPromise = manager.handleMessage({
    conversationId: "default",
    type: "skill_demonstration",
    requestId: "req-trial",
    action: "trial",
    draftId: learned.draftId,
    input: {},
  });
  await flush();

  const dialog = frames.shift()!;
  assert.equal(dialog.name, "dialog_info");
  rpc.handleResult(dialog.id, true, { open: false });
  await flush();

  const tab1 = frames.shift()!;
  assert.equal(tab1.name, "list_tabs");
  rpc.handleResult(tab1.id, true, { tabs: [{ id: 7, working: true, url: "http://tickets-fixture.test/tickets" }] });
  await flush();

  const tab2 = frames.shift()!;
  assert.equal(tab2.name, "list_tabs");
  rpc.handleResult(tab2.id, true, { tabs: [{ id: 7, working: true, url: "http://tickets-fixture.test/tickets" }] });
  await flush();

  const baseline = frames.shift()!;
  assert.equal(baseline.name, "read_element");
  rpc.handleResult(baseline.id, true, { properties: { visibleText: "初始结果" }, documentId: "doc-1" });
  await flush();

  const waitTarget = frames.shift()!;
  assert.equal(waitTarget.name, "read_element");
  rpc.handleResult(waitTarget.id, true, { properties: { visibleText: "发送查询" }, documentId: "doc-1" });
  await flush();

  const click = frames.shift()!;
  assert.equal(click.name, "click");
  t.mock.timers.tick(5_000);
  rpc.waitingForUser(click.id, true);

  t.mock.timers.tick(55_000);
  await flush();
  assert.equal(frames.some(f => f.type === "tool_cancel"), false, "等待用户确认超过 45 秒不应取消试跑");
  assert.equal(programDeadlineExpired(click.programDeadline, Date.now()), false, "等待用户确认超过 45 秒不应触发 programDeadline 过期");

  rpc.waitingForUser(click.id, false);
  rpc.handleResult(click.id, true, { clicked: true });
  await flush();

  const afterRead = frames.shift()!;
  assert.equal(afterRead.name, "read_element");
  assert.equal(programDeadlineExpired(afterRead.programDeadline, Date.now()), false, "确认后的后续步骤不应被过期 deadline 阻断");
  rpc.handleResult(afterRead.id, true, { properties: { visibleText: "确认后结果" }, documentId: "doc-2" });
  await flush();

  const tab3 = frames.shift()!;
  assert.equal(tab3.name, "list_tabs");
  rpc.handleResult(tab3.id, true, { tabs: [{ id: 7, working: true, url: "http://tickets-fixture.test/tickets" }] });
  await trialPromise;

  const result = emitted.find(m => m.type === "skill_demonstration_result" && m.requestId === "req-trial") as Extract<ServerMessage, { type: "skill_demonstration_result" }>;
  assert.equal(result?.result?.status, "observed");
  assert.equal(result?.result && "data" in result.result ? result.result.data : "", "确认后结果");
});

test("ConversationManager retarget 拦截同路径破坏性按钮，不依赖模型返回 blocked", async () => {
  const { manager, emitted } = createSkillTrialHarness();
  await manager.ensureDefault();

  await manager.handleMessage({
    conversationId: "default",
    type: "skill_demonstration",
    requestId: "req-learn-retarget",
    action: "learn",
    tabId: 7,
    demonstration: demoWith([step("click", "筛选"), step("read", "结果")]),
  });
  const learned = emitted.find(m => m.type === "skill_demonstration_result" && m.requestId === "req-learn-retarget") as Extract<ServerMessage, { type: "skill_demonstration_result" }>;
  assert.ok(learned?.draftId);

  await manager.handleMessage({
    conversationId: "default",
    type: "skill_demonstration",
    requestId: "req-retarget-delete",
    action: "retarget",
    draftId: learned.draftId,
    index: 0,
    step: step("click", "删除工单"),
  });
  const retargeted = emitted.find(m => m.type === "skill_demonstration_result" && m.requestId === "req-retarget-delete") as Extract<ServerMessage, { type: "skill_demonstration_result" }>;
  assert.equal(retargeted?.plan, undefined, "破坏性替换不应更新草稿");
  assert.match(retargeted?.error ?? "", /亲自操作/);
});

test("withSkillTab 按实际非等待时间累计 45 秒超时：暂停期间不计，恢复后超 45 秒仍中止", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, rpc, frames, emitted } = createSkillTrialHarness();
  await manager.ensureDefault();

  await manager.handleMessage({
    conversationId: "default",
    type: "skill_demonstration",
    requestId: "req-learn-2",
    action: "learn",
    tabId: 8,
    demonstration: demoWith([step("click", "发送查询"), step("read", "结果")]),
  });
  const learned = emitted.find(m => m.type === "skill_demonstration_result" && m.requestId === "req-learn-2") as Extract<ServerMessage, { type: "skill_demonstration_result" }>;
  assert.ok(learned?.draftId);

  const trialPromise = manager.handleMessage({
    conversationId: "default",
    type: "skill_demonstration",
    requestId: "req-trial-2",
    action: "trial",
    draftId: learned.draftId,
    input: {},
  });
  await flush();

  const dialog = frames.shift()!;
  t.mock.timers.tick(10_000);
  rpc.handleResult(dialog.id, true, { open: false });
  await flush();

  const tab1 = frames.shift()!;
  t.mock.timers.tick(15_000);
  rpc.handleResult(tab1.id, true, { tabs: [{ id: 8, working: true, url: "http://tickets-fixture.test/tickets" }] });
  await flush();

  const tab2 = frames.shift()!;
  t.mock.timers.tick(1_000);
  rpc.handleResult(tab2.id, true, { tabs: [{ id: 8, working: true, url: "http://tickets-fixture.test/tickets" }] });
  await flush();

  const baseline = frames.shift()!;
  t.mock.timers.tick(1_000);
  rpc.handleResult(baseline.id, true, { properties: { visibleText: "初始结果" }, documentId: "doc-1" });
  await flush();

  const waitTarget = frames.shift()!;
  assert.equal(waitTarget.name, "read_element");
  rpc.handleResult(waitTarget.id, true, { properties: { visibleText: "发送查询" }, documentId: "doc-1" });
  await flush();

  const click = frames.shift()!;
  assert.equal(click.name, "click");
  t.mock.timers.tick(3_000);
  rpc.waitingForUser(click.id, true);
  t.mock.timers.tick(60_000);
  assert.equal(frames.some(f => f.type === "tool_cancel"), false, "暂停等待 60 秒不应超时");

  rpc.waitingForUser(click.id, false);
  t.mock.timers.tick(14_000);
  await flush();
  assert.equal(frames.some(f => f.type === "tool_cancel"), false, "累计活跃 44 秒不应超时");

  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(frames.some(f => f.type === "tool_cancel" && f.id === click.id), true, "累计活跃超过 45 秒应取消当前工具调用");
  await trialPromise;
  const result = emitted.find(m => m.type === "skill_demonstration_result" && m.requestId === "req-trial-2") as Extract<ServerMessage, { type: "skill_demonstration_result" }>;
  assert.ok(result?.error || result?.result?.status === "unavailable", "累计活跃超时后应结束试跑");
});
