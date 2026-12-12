import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, sleep, until, type JsonRecord } from "./harness.mts";
import { configureViaSettings } from "./inproc-config.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();

const out = join(REPO, "out/acceptance/real-path", `${new Date().toISOString().replace(/[:.]/g, "-")}-chat-history-delete`);
await mkdir(out, { recursive: true });

let nextContext = "";
let releaseTask!: () => void;
const blocked = new Promise<void>(resolve => { releaseTask = resolve; });
let taskStarted = false;
const model = await startScriptedModel([
  { match: "再问一句", steps: [{ text: "最新消息仍要保留" }] },
  { match: "核对剩余消息（旧回答）", steps: [{ text: "旧回答检查完成" }] },
  { match: "核对剩余消息（历史记录）", steps: [{ text: "已核对早期内容" }] },
  { match: "核对剩余消息（重启后）", steps: [{ text: "已核对重启后的记录" }] },
  { match: "核对剩余消息", steps: [{ text: "上下文检查完成" }] },
  { match: "第一条测试消息", steps: [{ text: "第一条回复内容" }] },
  { match: "第二条测试消息", steps: [{ text: "第二条回复内容" }] },
  { match: "等待任务结束", steps: [{ text: "任务已经完成" }] },
  { match: "第二会话消息", steps: [{ text: "第二会话回复内容" }] },
], undefined, async payload => {
  const messages = JSON.stringify(payload.messages);
  if (messages?.includes("等待任务结束") && payload.tools?.length) {
    taskStarted = true;
    await blocked;
  }
  if (messages?.includes("核对剩余消息") && payload.tools?.length) {
    nextContext = messages;
  }
});

const rp = await launchRealPath();
let panel = "";
let secondPanel = "";
let secondPanelTargetId = "";
let failure: string | null = null;
const evidence: JsonRecord = {};

const panelState = (session: string) => rp.evaluate(session, `({
  ready: document.querySelector('#send-btn')?.disabled === false && document.querySelector('#conversation-new')?.disabled === false,
  busy: document.querySelector('#send-btn')?.classList.contains('stopping'),
  empty: document.querySelector('#app')?.classList.contains('conversation-empty'),
  text: document.querySelector('#messages')?.innerText ?? '',
  users: [...document.querySelectorAll('#messages .msg.user')].map(el => ({
    text: (el.querySelector('.user-msg-text')?.textContent ?? el.textContent ?? '').trim(),
    seqs: el.dataset.historySeqs ?? '',
    hasDelete: !!el.querySelector('.msg-delete-btn'),
    deleteOpacity: el.querySelector('.msg-hover-actions') ? Number(getComputedStyle(el.querySelector('.msg-hover-actions')).opacity) : null,
  })),
  assistants: [...document.querySelectorAll('#messages .msg.assistant')].map(el => ({
    text: el.innerText.trim(),
    seqs: el.dataset.historySeqs ?? '',
    hasDelete: !!el.querySelector('.msg-delete-btn'),
    deleteOpacity: el.querySelector('.msg-delete-btn') ? Number(getComputedStyle(el.querySelector('.msg-delete-btn')).opacity) : null,
  })),
  conversations: [...document.querySelectorAll('#conversation-menu [data-conversation-id]')].map(el => ({
    id: el.dataset.conversationId,
    checked: el.getAttribute('aria-checked'),
  })),
})`);

async function openMainPanel(): Promise<string> {
  const id = await rp.openSidePanel();
  const session = await rp.attach(id);
  await until(async () => ((await panelState(session))?.ready) || undefined, 20000, "侧栏就绪");
  return session;
}

async function sendTurn(session: string, prompt: string, replyMarker: string): Promise<void> {
  await rp.focusForTyping(session, "#input");
  await rp.typeText(session, prompt);
  await rp.pressEnter(session);
  await until(async () => {
    const s = await panelState(session);
    return !s.busy && s.text.includes(replyMarker) ? s : undefined;
  }, 30000, replyMarker);
  await sleep(300);
}

async function hoverElement(session: string, selector: string, index = 0): Promise<{ x: number; y: number }> {
  const point = await rp.evaluate(session, `(() => {
    const els = document.querySelectorAll(${JSON.stringify(selector)});
    const el = els[${index}];
    if (!el) throw new Error('missing element ' + ${JSON.stringify(selector)} + '[' + ${index} + ']');
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`) as { x: number; y: number };
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, session);
  await sleep(250);
  return point;
}

async function clickMessageDelete(session: string, selector: string, index = 0): Promise<void> {
  const point = await rp.evaluate(session, `(() => {
    const els = document.querySelectorAll(${JSON.stringify(selector)});
    const el = els[${index}];
    const btn = el?.querySelector('.msg-delete-btn');
    if (!btn) throw new Error('missing delete btn on ' + ${JSON.stringify(selector)} + '[' + ${index} + ']');
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`) as { x: number; y: number };
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, session);
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, session);
  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, session);
}

try {
  panel = await openMainPanel();
  await configureViaSettings(
    rp,
    panel,
    { providerId: "custom", modelId: "demo-model", credential: { type: "api_key", key: "test-key" } },
    { asCustom: true, baseUrl: model.baseUrl },
  );

  await sendTurn(panel, "第一条测试消息", "第一条回复内容");
  const file = join(out, "keep.txt");
  await writeFile(file, "存档编号 BYS-78214");
  await rp.cdp.send("DOM.enable", {}, panel);
  const { root } = await rp.cdp.send("DOM.getDocument", { depth: 0 }, panel);
  const fileInput = await rp.cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#file-input" }, panel);
  await rp.cdp.send("DOM.setFileInputFiles", { nodeId: fileInput.nodeId, files: [file] }, panel);
  await until(async () => await rp.evaluate(panel, '!!document.querySelector("#attachments-strip .tile-file.complete")') || undefined, 10_000, "解析保留消息的附件");
  await sendTurn(panel, "第二条测试消息", "第二条回复内容");
  await rp.evaluate(panel, `new Promise((resolve, reject) => {
    const request = indexedDB.open("sideagent-conversations");
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put({ default: {
        threadId:"read-123",source:{ title:"样本",url:"https://example.invalid/",text:"摘录",surrounding:"",truncated:false,tabId:1 },
        turns:[{question:"第一条测试消息",answer:"第一条回复内容",state:"done"}]
      }}, "readings");
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onabort = () => reject(tx.error);
    };
  })`);
  await rp.restart();
  panel = await openMainPanel();
  await until(async () => (await panelState(panel)).text.includes("第二条回复内容") || undefined, 15000, "打开已保存的阅读交接会话");

  const second = await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/sidepanel.html`, newWindow: true, background: true });
  secondPanelTargetId = second.targetId;
  secondPanel = await rp.attach(secondPanelTargetId);
  await until(async () => {
    const s = await panelState(secondPanel);
    return s.ready && s.text.includes("第二条回复内容") ? s : undefined;
  }, 20000, "第二个侧栏同步消息");

  await rp.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }, panel);
  await sleep(200);
  const atRest = await panelState(panel);
  assert.equal(atRest.users.length, 2, "初始应有 2 条用户消息");
  assert.equal(atRest.assistants.length, 2, "初始应有 2 条助手回复");
  assert.equal(atRest.users[0].hasDelete, true, "用户消息应挂载删除按钮");
  assert.equal(atRest.users[0].deleteOpacity, 0, "未悬停时用户消息删除按钮应隐藏");
  assert.equal(atRest.assistants[1].hasDelete, true, "助手消息应挂载删除按钮");
  assert.equal(atRest.assistants[1].deleteOpacity, 0, "未悬停时助手消息删除按钮应隐藏");

  await hoverElement(panel, "#messages .msg.user", 0);
  const hoveredUser = await panelState(panel);
  assert.ok((hoveredUser.users[0].deleteOpacity ?? 0) > 0.9, "悬停用户消息时删除按钮应可见");
  await rp.screenshot(panel, join(out, "01-hover-user-delete.png"));

  await clickMessageDelete(panel, "#messages .msg.user", 0);
  await until(async () => await rp.evaluate(panel, 'document.querySelector(".confirm-dialog")?.open') || undefined, 5000, "删除前确认");
  await rp.screenshot(panel, join(out, "single-confirm.png"));
  await rp.click(panel, ".confirm-dialog .btn:not(.btn-danger)");
  assert.equal((await panelState(panel)).users.length, 2, "取消删除时保留原消息");
  await hoverElement(panel, "#messages .msg.user", 0);
  await clickMessageDelete(panel, "#messages .msg.user", 0);
  await rp.click(panel, ".confirm-dialog .btn-danger");
  await until(async () => {
    const s1 = await panelState(panel);
    const s2 = await panelState(secondPanel);
    return s1.users.length === 1 && s2.users.length === 1 ? { s1, s2 } : undefined;
  }, 10000, "删除第一条用户消息并同步两个窗口");

  const afterUserDelete = await panelState(panel);
  assert.equal(afterUserDelete.users[0].text, "第二条测试消息", "只删掉第一条用户消息");
  assert.equal(afterUserDelete.assistants.length, 2, "删用户消息不能误删助手回复");

  await hoverElement(panel, "#messages .msg.assistant", 0);
  const hoveredAssistant = await panelState(panel);
  assert.ok((hoveredAssistant.assistants[0].deleteOpacity ?? 0) > 0.9, "悬停助手消息时删除按钮应可见");
  await rp.screenshot(panel, join(out, "02-hover-assistant-delete.png"));

  await clickMessageDelete(panel, "#messages .msg.assistant", 0);
  await rp.click(panel, ".confirm-dialog .btn-danger");
  await until(async () => {
    const s1 = await panelState(panel);
    const s2 = await panelState(secondPanel);
    return s1.assistants.length === 1 && s2.assistants.length === 1 ? { s1, s2 } : undefined;
  }, 10000, "删除第一条助手回复并同步两个窗口");

  const afterAssistantDelete = await panelState(panel);
  assert.ok(afterAssistantDelete.assistants[0].text.includes("第二条回复内容"), "只删掉第一条助手回复");

  await rp.cdp.send("Target.closeTarget", { targetId: secondPanelTargetId }).catch(() => {});
  secondPanelTargetId = "";
  const reopen = await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/sidepanel.html` });
  const reopenedPanel = await rp.attach(reopen.targetId);
  await until(async () => {
    const s = await panelState(reopenedPanel);
    return s.ready && s.text.includes("第二条回复内容") ? s : undefined;
  }, 15000, "重开侧栏重放历史");
  const replayed = await panelState(reopenedPanel);
  assert.equal(replayed.users.length, 1, "重开侧栏后已删用户消息不能复活");
  assert.equal(replayed.assistants.length, 1, "重开侧栏后已删助手回复不能复活");
  assert.ok(!replayed.text.includes("第一条测试消息"), "第一条用户消息保持删除");
  assert.ok(!replayed.text.includes("第一条回复内容"), "第一条助手回复保持删除");

  await rp.cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  }, reopenedPanel);
  await hoverElement(reopenedPanel, "#messages .msg.user", 0);
  const darkHovered = await panelState(reopenedPanel);
  assert.ok((darkHovered.users[0].deleteOpacity ?? 0) > 0.9, "深色与减少动态模式下悬停删除按钮可见");
  await rp.screenshot(reopenedPanel, join(out, "03-hover-dark-reduced.png"));
  await rp.cdp.send("Target.closeTarget", { targetId: reopen.targetId }).catch(() => {});

  await sendTurn(panel, "核对剩余消息", "上下文检查完成");
  assert.ok(nextContext.includes("第二条测试消息") && nextContext.includes("第二条回复内容"), "未删除的消息仍应提供给模型");
  assert.ok(nextContext.includes("BYS-78214"), "删除其他消息后，模型仍能读到保留的文件内容");
  assert.ok(!nextContext.includes("第一条测试消息"), "已删除的用户消息不得再发送给模型");
  assert.ok(!nextContext.includes("第一条回复内容"), "已删除的回答不得再发送给模型");

  await rp.restart();
  panel = await openMainPanel();
  nextContext = "";
  await sendTurn(panel, "核对剩余消息（重启后）", "已核对重启后的记录");
  assert.ok(nextContext.includes("第二条测试消息") && nextContext.includes("第二条回复内容"), "重启后保留其他消息");
  assert.ok(nextContext.includes("BYS-78214"), "重启后仍能读到保留的附件");
  const importedReturned = nextContext.includes("第一条测试消息") || nextContext.includes("第一条回复内容");

  const beforeNewId = String(await rp.evaluate(panel, 'chrome.storage.local.get("selectedConversationId").then(v => v.selectedConversationId ?? "default")'));
  await rp.click(panel, "#conversation-new");
  await until(async () => String(await rp.evaluate(panel, 'chrome.storage.local.get("selectedConversationId").then(v => v.selectedConversationId ?? "default")')) !== beforeNewId || undefined, 10000, "创建第二个会话");
  await sendTurn(panel, "第二会话消息", "第二会话回复内容");

  await rp.focusForTyping(panel, "#input");
  await rp.typeText(panel, "等待任务结束");
  await rp.pressEnter(panel);
  await until(async () => taskStarted || undefined, 15000, "启动任务后再尝试清空");
  const settingsTarget = await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/settings.html#data` });
  const settings = await rp.attach(settingsTarget.targetId);
  await until(async () => await rp.evaluate(settings, `document.querySelector('#chat-history-clear')?.checkVisibility()`) || undefined, 15000, "设置页清空聊天记录按钮可见");

  await rp.click(settings, "#chat-history-clear");
  await until(async () => await rp.evaluate(settings, `document.querySelector('.confirm-dialog')?.open === true`) || undefined, 5000, "清空前弹窗确认");
  const confirmCopy = await rp.evaluate(settings, `document.querySelector('.confirm-dialog')?.innerText ?? ''`) as string;
  for (const text of ["草稿", "文件", "记忆", "工具", "模型连接"]) assert.ok(confirmCopy.includes(text), `确认前交代清空对${text}的影响`);
  assert.ok(confirmCopy.includes("无法恢复") || confirmCopy.includes("不可恢复"), "确认弹窗应提示无法恢复");
  await rp.evaluate(settings, 'Promise.allSettled(document.querySelector(".confirm-dialog").getAnimations().map(a => a.finished)).then(() => true)');
  await rp.screenshot(settings, join(out, "04-settings-clear-confirm.png"));

  await rp.click(settings, ".confirm-dialog .btn:not(.btn-danger)");
  await until(async () => await rp.evaluate(settings, `!document.querySelector('.confirm-dialog')`) || undefined, 5000, "取消后关闭弹窗");
  const afterCancel = await panelState(panel);
  assert.ok(afterCancel.text.includes("第二会话回复内容"), "点击取消不能清空聊天记录");

  await rp.click(settings, "#chat-history-clear");
  await until(async () => await rp.evaluate(settings, `document.querySelector('.confirm-dialog')?.open === true`) || undefined, 5000, "再次打开确认弹窗");
  await rp.click(settings, ".confirm-dialog .btn-danger");
  await until(async () => await rp.evaluate(settings, `document.querySelector('#chat-history-status')?.textContent.includes('先停止任务')`) || undefined, 5000, "运行中拒绝清空");
  assert.ok((await panelState(panel)).text.includes("第二会话消息"), "有任务进行时保留记录");
  releaseTask();
  await until(async () => {
    const state = await panelState(panel);
    return !state.busy && state.text.includes("任务已经完成") || undefined;
  }, 15000, "任务结束后允许清空");
  await rp.evaluate(panel, `chrome.storage.session.set({ pendingAsk: { conversationId: 'default', tabId: 1, url: 'https://example.invalid/', title: '引用', text: '未发送的引用', draft: '尚未发送的提问' } })`);
  await rp.focusForTyping(panel, "#input");
  await rp.typeText(panel, "尚未发送的草稿");
  await rp.evaluate(panel, `(() => {
    const NativeImage = window.Image;
    window.Image = class extends NativeImage {
      set src(url) {
        if (!url.startsWith('data:image/')) { super.src = url; return; }
        window.finishDecoding = () => new Promise(resolve => {
          window.Image = NativeImage;
          this.onload();
          requestAnimationFrame(() => resolve(true));
        });
      }
    };
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([1, 2, 3])], "old.png", {type:"image/png"}));
    const input = document.querySelector("#file-input");
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", {bubbles:true}));
    return true;
  })()`);
  await until(async () => await rp.evaluate(panel, "!!window.finishDecoding") || undefined, 5000, "挂起旧草稿的图片解码");
  const other = await rp.cdp.send("Target.createTarget", { url: "about:blank", background: true });
  const pendingPanel = await rp.attach(other.targetId);
  await rp.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `{
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      const send = port.postMessage.bind(port);
      port.postMessage = message => {
        if (window.holdCreation && message.msg?.type === 'conversation_create') return;
        send(message);
      };
      return port;
    };
  }` }, pendingPanel);
  await rp.cdp.send("Page.navigate", { url: `chrome-extension://${rp.extensionId}/sidepanel.html` }, pendingPanel);
  await until(async () => (await panelState(pendingPanel)).ready || undefined, 15000, "另一侧栏已就绪");
  await rp.evaluate(pendingPanel, "window.holdCreation = true");
  await rp.click(pendingPanel, "#conversation-new");
  assert.equal(await rp.evaluate(pendingPanel, 'document.querySelector("#conversation-new").disabled'), true, "模拟新会话仍在创建");

  await rp.click(settings, "#chat-history-clear");
  await until(async () => await rp.evaluate(settings, `document.querySelector('.confirm-dialog')?.open`) || undefined, 5000, "空闲后重新确认");
  await rp.click(settings, ".confirm-dialog .btn-danger");
  await until(async () => await rp.evaluate(settings, `(document.querySelector('#chat-history-status')?.textContent ?? '').includes('已清空')`) || undefined, 15000, "设置页提示已清空");

  await until(async () => {
    const s = await panelState(panel);
    return s.empty && s.users.length === 0 && s.assistants.length === 0 ? s : undefined;
  }, 15000, "侧栏立即清空");
  await rp.screenshot(panel, join(out, "05-after-clear.png"));

  await rp.evaluate(panel, "window.finishDecoding()");
  const imageReturned = await rp.evaluate(panel, `(async () => {
    await navigator.locks.request("sideagent_draft_generation", () => true);
    const drafts = await chrome.storage.local.get(null);
    return !!document.querySelector("#attachments-strip img") ||
      Object.entries(drafts).some(([key, value]) => key.startsWith('sideagent_conversation_draft') && JSON.stringify(value).includes('old.png'));
  })()`);
  const canCreate = await rp.evaluate(pendingPanel, 'document.querySelector("#conversation-new").disabled === false');
  await rp.cdp.send("Target.closeTarget", { targetId: other.targetId });
  const storageAfterClear = await rp.evaluate(panel, `chrome.storage.local.get(null).then(all => ({
    historyKeys: Object.keys(all).filter(k => k.startsWith('history:')),
    hasModelConfig: !!all.inproc_model_config,
  }))`) as { historyKeys: string[]; hasModelConfig: boolean };
  assert.equal(storageAfterClear.historyKeys.length, 0, "chrome.storage.local 中所有 history:* 均应清空");
  assert.equal(storageAfterClear.hasModelConfig, true, "清空聊天记录不能影响模型配置");
  assert.equal(await rp.evaluate(panel, 'chrome.storage.session.get("pendingAsk").then(s => !!s.pendingAsk)'), false, "清空后不得重放未发送的引用");
  assert.equal(await rp.evaluate(panel, 'chrome.storage.local.get(null).then(s => Object.keys(s).some(k => k.startsWith("sideagent_conversation_draft") && JSON.stringify(s[k]).includes("尚未发送")))'), false, "清空后不得写回旧草稿");
  evidence.storageAfterClear = storageAfterClear;

  await rp.cdp.send("Target.closeTarget", { targetId: settingsTarget.targetId }).catch(() => {});

  await rp.restart();
  panel = await openMainPanel();
  await sleep(1000);
  const afterRestart = await panelState(panel);
  assert.equal(afterRestart.empty, true, "重启浏览器后聊天记录保持为空");
  assert.equal(afterRestart.users.length, 0, "重启后用户消息不能复活");
  assert.equal(afterRestart.assistants.length, 0, "重启后助手回复不能复活");
  assert.ok(!afterRestart.text.includes("第二条测试消息") && !afterRestart.text.includes("第二会话消息"), "重启后旧消息不能复活");
  evidence.afterRestart = afterRestart;
  nextContext = "";
  await sendTurn(panel, "核对剩余消息（清空后）", "上下文检查完成");
  assert.ok(nextContext && !/第一条测试消息|第二条测试消息|第一条回复内容|第二条回复内容|第二会话消息|等待任务结束/.test(nextContext), "清空后首条请求不能带旧会话");
  evidence.contextChecked = true;
  await sendTurn(panel, "第二条测试消息", "第二条回复内容");
  const cropped = await rp.evaluate(panel, `(async () => {
    const all = await chrome.storage.local.get(null);
    for (const [key, history] of Object.entries(all)) {
      if (!key.startsWith('history:')) continue;
      const first = history.entries.findIndex(e => e.item.kind === 'user' && e.item.text === '第二条测试消息');
      if (first <= 0) continue;
      await chrome.storage.local.set({ [key]: { ...history, entries: history.entries.slice(first) } });
      return true;
    }
    return false;
  })()`);
  assert.equal(cropped, true, "构造只保留末尾的侧栏回放窗口");
  await rp.restart();
  panel = await openMainPanel();
  await until(async () => (await panelState(panel)).text.includes("第二条回复内容") || undefined, 15000, "重启加载回放窗口");
  assert.ok(!(await panelState(panel)).text.includes("核对剩余消息（清空后）"), "早期内容不在侧栏回放中");
  await hoverElement(panel, "#messages .msg.user", 0);
  await clickMessageDelete(panel, "#messages .msg.user", 0);
  await rp.click(panel, ".confirm-dialog .btn-danger");
  await until(async () => !(await panelState(panel)).users.length || undefined, 10000, "删除窗口中的提问");
  nextContext = "";
  await sendTurn(panel, "核对剩余消息（历史记录）", "已核对早期内容");
  const earlier = nextContext.includes("核对剩余消息（清空后）") && nextContext.includes("上下文检查完成");
  assert.ok(!nextContext.includes("第二条测试消息") && nextContext.includes("第二条回复内容"), "保留回答且删掉提问");

  const answerOnly = await rp.evaluate(panel, `(async () => {
    const all = await chrome.storage.local.get(null);
    for (const [key, history] of Object.entries(all)) {
      if (!key.startsWith('history:')) continue;
      const first = history.entries.findIndex(e => e.item.msg?.event?.delivery?.text === '已核对早期内容');
      if (first <= 0) continue;
      const entries = history.entries.slice(first);
      entries.push({ seq: history.seqFloor, occurredAt: Date.now(), item: {kind:'server',msg:{type:'agent_event',sessionId:'worker-1',event:{kind:'text_delta',delta:'后台助手独有的文本'}}} });
      await chrome.storage.local.set({ [key]: { ...history, entries } });
      return true;
    }
    return false;
  })()`);
  assert.equal(answerOnly, true, "将侧栏回放截到首条可见消息是助手回答");
  await rp.restart();
  panel = await openMainPanel();
  await until(async () => (await panelState(panel)).text.includes("已核对早期内容") || undefined, 15000, "只重放末尾回答");
  await sendTurn(panel, "再问一句", "最新消息仍要保留");

  await hoverElement(panel, "#messages .msg.assistant", 0);
  await clickMessageDelete(panel, "#messages .msg.assistant", 0);
  await rp.click(panel, ".confirm-dialog .btn-danger");
  await until(async () => await rp.evaluate(panel, '!document.querySelector(".confirm-dialog")') || undefined, 5000, "完成删除确认");
  await until(async () => !(await panelState(panel)).text.includes("已核对早期内容") || undefined, 5000, "删除窗口开头的回答");
  nextContext = "";
  await sendTurn(panel, "核对剩余消息（旧回答）", "旧回答检查完成");
  const deletedReplyReturned = nextContext.includes("已核对早期内容");
  const workerIncluded = nextContext.includes("后台助手独有的文本");
  assert.ok(nextContext.includes("核对剩余消息（历史记录）"), "保留被删除回答之前的用户提问");
  await rp.evaluate(panel, 'chrome.storage.local.remove(["inproc_model_config","inproc_cred:custom"])');
  await rp.restart();
  const offlineTarget = await rp.cdp.send("Target.createTarget", { url: `chrome-extension://${rp.extensionId}/settings.html#data` });
  const offline = await rp.attach(offlineTarget.targetId);
  await until(async () => await rp.evaluate(offline, 'document.querySelector("#chat-history-clear")?.checkVisibility()') || undefined, 15000, "未连接模型时打开设置");
  const tasks = () => rp.evaluate(offline, `new Promise((resolve, reject) => {
    const req = indexedDB.open("sideagent-memory");
    req.onsuccess = () => {
      const db = req.result;
      const q = db.transaction("kv").objectStore("kv").get("task-records");
      q.onsuccess = () => { db.close(); resolve(JSON.parse(q.result || "{}").tasks?.length ?? 0); };
      q.onerror = () => reject(q.error);
    };
    req.onerror = () => reject(req.error);
  })`);
  assert.ok(Number(await tasks()) > 0, "未连接模型前已有任务记录");
  await rp.click(offline, "#chat-history-clear");
  await rp.click(offline, ".confirm-dialog .btn-danger");
  await until(async () => await rp.evaluate(offline, 'document.querySelector("#chat-history-status")?.textContent.includes("已清空")') || undefined, 15000, "未连接模型时清空记录");
  const remainingTasks = await tasks();
  assert.deepEqual({ importedReturned, imageReturned, deletedReplyReturned, workerIncluded }, { importedReturned: false, imageReturned: false, deletedReplyReturned: false, workerIncluded: false }, "重启后不再导入已删除的阅读问答，旧图片、被删回答和后台助手的消息都不可重新出现");
  assert.deepEqual({ canCreate, earlier, remainingTasks }, { canCreate: true, earlier: true, remainingTasks: 0 }, "清空后允许新建、保留单删窗口前的对话、断开模型后清空任务记录");
} catch (error) {
  failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
} finally {
  releaseTask();
  await writeFile(join(out, "summary.json"), JSON.stringify({ ok: !failure, failure, evidence }, null, 2));
  await rp.close();
  await model.close();
}

if (failure) {
  console.error(failure);
  process.exit(1);
}
console.log(`chat-history-delete passed. Evidence: ${out}`);
