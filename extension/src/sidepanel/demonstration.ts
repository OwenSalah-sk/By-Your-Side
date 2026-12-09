import { demonstrationInputs, type DemonstrationPlan } from "../../../shared/demonstrated-skill.js";
import { DEMONSTRATION_PORT, type DemonstrationControl, type DemonstrationUpdate } from "../shared/demonstration-messages.js";
import { requestDemonstration } from "./skill-operations.js";
import { activeTargetTab } from "./target-window.js";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label: string, click: () => void, primary = false): HTMLButtonElement {
  const node = el("button", label, primary ? "pskill-btn primary" : "pskill-btn");
  node.type = "button";
  node.addEventListener("click", click);

  return node;
}

export function openDemonstration(sheet: HTMLElement, header: HTMLElement, saved: () => void, repair?: { id: string; index: number }): () => void {
  let active = true;
  let port: chrome.runtime.Port | null = null;
  const content = el("div", undefined, "pskill-form");
  const status = el("p", "正在打开示范…", "pskill-note");
  status.setAttribute("role", "status");
  sheet.replaceChildren(header, content);
  content.append(status);

  const send = (message: DemonstrationControl): void => { port?.postMessage(message); };
  const closePort = (): void => {
    const closing = port;
    port = null;
    closing?.disconnect();
  };

  const pick = button("点选结果区域", () => send({ type: "pick" }));
  const finish = button("结束示范", () => send({ type: "finish" }), true);
  finish.disabled = true;

  const connect = (
    tabId: number,
    target: Extract<DemonstrationControl, { type: "start" }>["repair"],
    receive: (update: DemonstrationUpdate) => void,
    disconnected: () => void = () => {},
  ): void => {
    closePort();
    const connection = chrome.runtime.connect({ name: DEMONSTRATION_PORT });
    port = connection;
    connection.onMessage.addListener(update => { if (active && port === connection) receive(update); });
    connection.onDisconnect.addListener(() => {
      if (port !== connection) return;
      port = null;
      disconnected();
      status.textContent = "示范连接已断开，请重新开始。";
    });
    send({ type: "start", tabId, ...(target ? { repair: target } : {}) });
  };

  const review = (plan: DemonstrationPlan, draftId: string, tabId: number): void => {
    const verbs = { click: "点击", fill: "填写", select: "选择", read: "读取" };
    const stepText = (step: DemonstrationPlan["steps"][number]) => `${verbs[step.action]}「${step.target.label}」`;
    const steps = el("ol");
    for (const step of plan.steps) steps.append(el("li", stepText(step)));

    const name = el("input");
    name.value = plan.name;
    name.maxLength = 80;
    name.readOnly = !!repair;
    const nameLabel = el("label", "技能名称", "pskill-field");
    nameLabel.append(name);
    const fields = demonstrationInputs(plan.steps).map(({ key, label }) => {
      const field = el("input");
      field.maxLength = 500;
      field.autocomplete = "off";
      const wrap = el("label", label, "pskill-field");
      wrap.append(field);

      return { key, field, wrap };
    });

    const summary = el("pre", undefined, "skill-operation-result");
    summary.hidden = true;
    const actions = el("div", undefined, "pskill-actions");
    let repairIndex = repair?.index;
    const trial = button("试跑", () => {
      const input = Object.fromEntries(fields.map(({ key, field }) => [key, field.value.trim()]));
      if (Object.values(input).some(value => !value)) { status.textContent = "请填写试跑用的查询条件。"; return; }
      trial.disabled = true;
      commit.disabled = true;
      correct.hidden = true;
      summary.hidden = true;
      status.textContent = "正在试跑…";
      requestDemonstration({ action: "trial", draftId, input }, result => {
        if (!active) return;
        trial.disabled = false;
        const run = result.result;
        commit.disabled = run?.status !== "observed";
        repairIndex = run && "repairStep" in run ? run.repairStep : undefined;
        correct.hidden = repairIndex === undefined;
        status.textContent = result.error ?? (run?.status === "observed" ? "已读到结果，请核对后保存。"
          : run && "reason" in run ? run.reason : "本次没有读到结果。");
        if (run?.status === "observed") {
          summary.textContent = String(run.data).slice(0, 1200);
          summary.hidden = false;
        }
      });
    });
    const correct = button("指出正确位置", () => {
      const index = repairIndex;
      if (index === undefined) return;
      const step = plan.steps[index];
      if (!step) return;
      correct.disabled = true;
      trial.disabled = true;
      const reset = () => { correct.disabled = false; trial.disabled = false; };
      connect(tabId, { site: plan.site, step }, update => {
        if (update.type === "picking") { status.textContent = "请在网页上点一下正确的控件。"; return; }
        if (update.type === "error") { reset(); closePort(); status.textContent = update.message; return; }
        if (update.type !== "replacement") return;
        closePort();
        status.textContent = "正在核对新控件…";
        requestDemonstration({ action: "retarget", draftId, index, step: update.step }, reply => {
          if (!active) return;
          reset();
          if (!reply.plan) { status.textContent = reply.error ?? "没能更新这一步。"; return; }
          plan = reply.plan;
          steps.children[index]!.textContent = stepText(update.step);
          const field = fields.find(item => item.key === `p${index + 1}`);
          if (field) field.wrap.firstChild!.textContent = update.step.target.label;
          repairIndex = undefined;
          correct.hidden = true;
          status.textContent = "已更新这一步，请重新试跑。";
        });
      }, reset);
    });
    correct.hidden = repairIndex === undefined;
    const commit = button(repair ? "更新技能" : "保存技能", () => {
      if (!name.value.trim()) { status.textContent = "请输入技能名称。"; name.focus(); return; }
      commit.disabled = true;
      trial.disabled = true;
      requestDemonstration({ action: "save", draftId, name: name.value.trim() }, result => {
        if (!active) return;
        if (result.saved) { saved(); return; }
        trial.disabled = false;
        commit.disabled = false;
        status.textContent = result.error ?? "没能保存技能。";
      });
    }, true);
    commit.disabled = true;
    actions.append(correct, trial, commit);
    status.textContent = "核对这次学到的操作。";
    content.replaceChildren(status, steps, nameLabel, ...fields.map(field => field.wrap), summary, actions);
    if (repair) correct.click();
    else name.focus();
  };

  const showDraft = (request: Parameters<typeof requestDemonstration>[0], tabId: number): void => {
    requestDemonstration(request, reply => {
      if (!active) return;
      if (!reply.plan || !reply.draftId) { status.textContent = reply.error ?? "没能整理这次示范。"; return; }
      review(reply.plan, reply.draftId, tabId);
    });
  };

  const receive = (update: DemonstrationUpdate, tabId: number): void => {
    if (update.type === "error") { status.textContent = update.message; return; }
    if (update.type === "started") {
      status.textContent = "正在示范。请在当前网页操作一遍。";
      content.append(pick, finish);
      pick.focus();
    }
    if (update.type === "picking") status.textContent = "请在网页上点一下要读取的结果区域。";
    if (update.type === "picked") {
      status.textContent = "已点选结果区域。";
      pick.disabled = true;
      finish.disabled = false;
      finish.focus();
    }
    if (update.type === "finished") {
      closePort();
      content.replaceChildren(status);
      status.textContent = "正在整理步骤…";
      showDraft({ action: "learn", demonstration: update.demonstration, tabId }, tabId);
    }
  };

  void activeTargetTab().then(tab => {
    if (!active) return;
    if (tab?.id === undefined) { status.textContent = "请打开要示范的网页。"; return; }
    const tabId = tab.id;
    if (repair) showDraft({ action: "edit", id: repair.id, tabId }, tabId);
    else connect(tabId, undefined, update => receive(update, tabId));
  }).catch(() => { status.textContent = "没有找到要示范的网页。"; });

  return () => { active = false; closePort(); };
}
