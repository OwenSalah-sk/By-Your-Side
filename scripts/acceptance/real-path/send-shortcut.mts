import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO, launchRealPath, requireHeadless, until } from './harness.mts';
import { startScriptedModel } from './scripted-model.mts';

requireHeadless();

const out = join(REPO, 'out/acceptance/real-path', `${new Date().toISOString().replace(/[:.]/g, '-')}-send-shortcut`);
await mkdir(out, { recursive: true });

const model = await startScriptedModel([
  { match: '默认第一行\n默认第二行', steps: [{ text: '收到默认发送' }] },
  { match: '多行第一行\n多行第二行', steps: [{ text: '收到Ctrl组合发送' }] },
  { match: '组合键第一行\n组合键第二行', steps: [{ text: '收到Meta组合发送' }] },
  { match: '重载后第一行\n重载后第二行', steps: [{ text: '收到重载后发送' }] },
  { match: '切回默认发送', steps: [{ text: '收到切回后发送' }] },
]);

const rp = await launchRealPath();
let error: string | null = null;
const checked: string[] = [];
let settings = '';
let panel = '';

const click = async (session: string, selector: string) => {
  await rp.evaluate(session, `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center'})`);
  assert.ok(await rp.evaluate(session, `document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`), `控件不可见：${selector}`);
  await rp.click(session, selector);
};

const pressEnterWith = async (session: string, modifiers: number, text?: string) => {
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers };
  await rp.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...(text ? { text } : {}), ...key }, session);
  await rp.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, session);
};

async function checkComposition(session: string, ctrlKey: boolean) {
  const events = await rp.evaluate(session, `(() => {
    const input = document.querySelector("#input");
    return [{ isComposing: true }, { keyCode: 229 }].map(ime => {
      const event = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: ${ctrlKey}, bubbles: true, cancelable: true, ...ime });
      return input.dispatchEvent(event) && input.value;
    });
  })()`);
  assert.deepEqual(events, ['组词中', '组词中'], '选词时 Enter 不得被拦截或发送草稿');
}

const waitPanelReady = async (session: string) => {
  await until(
    async () => await rp.evaluate(session, 'document.querySelector("#conversation-new")?.disabled === false && document.querySelector("#send-btn")?.disabled === false && !document.querySelector("#status-pill")?.classList.contains("running")') || undefined,
    30_000,
    '侧栏就绪',
  );
};

try {
  const { targetId } = await rp.cdp.send('Target.createTarget', { url: `chrome-extension://${rp.extensionId}/settings.html#tasks` });
  settings = await rp.attach(targetId);
  await until(async () => await rp.evaluate(settings, 'document.querySelector("[data-settings-panel=\\"tasks\\"]")?.hidden === false') || undefined, 15_000, '对话与通知设置页加载');

  await rp.evaluate(settings, `chrome.storage.local.set({
    inproc_model_config: { provider: 'custom', modelId: 'shortcut-test-model', baseUrl: ${JSON.stringify(model.baseUrl)} },
    'inproc_cred:custom': { type: 'api_key', key: 'acceptance-local-only', env: { SIDEAGENT_CUSTOM_ENDPOINT: ${JSON.stringify(model.baseUrl.replace(/\/+$/, ''))} } }
  })`);

  assert.equal(await rp.evaluate(settings, 'document.querySelector("[data-send-shortcut=\\"enter\\"]")?.getAttribute("aria-checked")'), 'true', '默认选中 Enter 发送');
  assert.equal(await rp.evaluate(settings, 'document.querySelector("[data-send-shortcut=\\"ctrl-enter\\"]")?.getAttribute("aria-checked")'), 'false', '默认未选中 Ctrl+Enter 发送');
  const mac = await rp.evaluate(settings, 'navigator.platform.includes("Mac")');
  const combination = mac ? '⌘+Enter / Ctrl+Enter' : 'Ctrl+Enter';
  assert.equal(await rp.evaluate(settings, `document.querySelector('[data-send-shortcut="ctrl-enter"]')?.innerText.includes('${combination} 发送')`), true, '设置按平台显示发送组合键');
  await rp.screenshot(settings, join(out, '01-tasks-default.png'));

  const secondTarget = await rp.cdp.send('Target.createTarget', { url: `chrome-extension://${rp.extensionId}/settings.html#tasks`, newWindow: true, background: true });
  const secondSettings = await rp.attach(secondTarget.targetId);
  await until(async () => await rp.evaluate(secondSettings, 'document.querySelector("[data-send-shortcut=\\"enter\\"]")?.getAttribute("aria-checked") === "true"') || undefined, 15_000, '第二设置窗口加载');

  panel = await rp.attach(await rp.openSidePanel());
  await waitPanelReady(panel);

  await rp.focusForTyping(panel, '#input');
  await rp.typeText(panel, '组词中');
  await checkComposition(panel, false);
  await rp.evaluate(panel, 'document.querySelector("#input").select()');
  await rp.typeText(panel, '默认第一行');
  await pressEnterWith(panel, 8, '\r');
  await rp.typeText(panel, '默认第二行');
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '默认第一行\n默认第二行', '默认模式下 Shift+Enter 换行不发送');
  await rp.pressEnter(panel);
  await until(async () => await rp.evaluate(panel, 'document.body.textContent.includes("收到默认发送")') || undefined, 20_000, '默认模式下 Enter 发送');
  await waitPanelReady(panel);
  checked.push('默认 Enter 发送与 Shift+Enter 换行');

  await click(settings, '[data-send-shortcut="ctrl-enter"]');
  await until(async () => await rp.evaluate(settings, 'chrome.storage.local.get("sideagent_send_shortcut").then(s => s.sideagent_send_shortcut === "ctrl-enter")') || undefined, 5_000, '设置写入存储');
  await until(async () => await rp.evaluate(secondSettings, 'document.querySelector("[data-send-shortcut=\\"ctrl-enter\\"]")?.getAttribute("aria-checked") === "true"') || undefined, 5_000, '第二设置窗口同步');
  await until(async () => await rp.evaluate(panel, '(() => { const t = document.querySelector("#send-btn")?.title ?? ""; return t.includes("⌘+Enter") || t.includes("Ctrl+Enter"); })()') || undefined, 5_000, '已打开侧栏同步发送按钮提示');
  assert.equal(await rp.evaluate(panel, '(() => { const t = document.querySelector("#steer-send-btn")?.title ?? ""; return t.includes("⌘+Enter") || t.includes("Ctrl+Enter"); })()'), true, '插话发送按钮提示同步更新');
  await rp.screenshot(settings, join(out, '02-tasks-ctrl-enter.png'));

  const requestsBeforeEnter = model.requests.length;
  await rp.focusForTyping(panel, '#input');
  await rp.pressEnter(panel);
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '\n', '上一条回答后，空输入框按 Enter 也应换行');
  await rp.pressEnter(panel);
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '\n\n', '只有空白时可连续换行');
  assert.equal(await rp.evaluate(panel, 'document.querySelector(".answer-latest .answer-enter-hint")?.hidden'), true, '组合键发送时不提示回车复制');
  await rp.screenshot(panel, join(out, 'panel-newline.png'));
  await rp.evaluate(panel, 'document.querySelector("#input").select()');
  await rp.typeText(panel, '组词中');
  await checkComposition(panel, true);
  await rp.evaluate(panel, 'document.querySelector("#input").select()');
  checked.push('空输入框连续换行、两种发送方式下输入法组词不误发');
  await rp.typeText(panel, '多行第一行');
  await rp.pressEnter(panel);
  await rp.typeText(panel, '多行第二行');
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '多行第一行\n多行第二行', '切换后按 Enter 换行不发送');
  assert.equal(model.requests.length, requestsBeforeEnter, '按 Enter 时不能发出模型请求');
  await pressEnterWith(panel, 2);
  await until(async () => await rp.evaluate(panel, 'document.body.textContent.includes("收到Ctrl组合发送")') || undefined, 20_000, '按 Ctrl+Enter 发送多行消息');
  await waitPanelReady(panel);
  assert.equal(model.requests.at(-1)?.rule, '多行第一行\n多行第二行', '模型收到完整多行内容');
  checked.push('切换 Ctrl+Enter 后 Enter 换行、Ctrl+Enter 发送多行内容');

  await rp.focusForTyping(panel, '#input');
  await rp.typeText(panel, '组合键第一行');
  await rp.pressEnter(panel);
  await rp.typeText(panel, '组合键第二行');
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '组合键第一行\n组合键第二行', 'Enter 再次换行');
  await pressEnterWith(panel, 4);
  await until(async () => await rp.evaluate(panel, 'document.body.textContent.includes("收到Meta组合发送")') || undefined, 20_000, '按 Cmd/Meta+Enter 同样发送');
  await waitPanelReady(panel);
  checked.push('Cmd/Meta+Enter 同样触发发送');

  const panelOriginBeforeReload = await rp.evaluate(panel, 'Math.round(performance.timeOrigin)');
  await rp.cdp.send('Page.reload', {}, panel);
  await until(async () => {
    const now = await rp.evaluate(panel, '({ origin: Math.round(performance.timeOrigin), ready: document.readyState, usable: document.querySelector("#conversation-new")?.disabled === false && document.querySelector("#send-btn")?.disabled === false })').catch(() => null);
    return (now && now.origin !== panelOriginBeforeReload && now.ready === 'complete' && now.usable) || undefined;
  }, 30_000, '侧栏重载后就绪');

  await rp.focusForTyping(panel, '#input');
  await rp.typeText(panel, '重载后第一行');
  await rp.pressEnter(panel);
  await rp.typeText(panel, '重载后第二行');
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '重载后第一行\n重载后第二行', '重载侧栏后保持 Enter 换行');
  await pressEnterWith(panel, 2);
  await until(async () => await rp.evaluate(panel, 'document.body.textContent.includes("收到重载后发送")') || undefined, 20_000, '重载侧栏后 Ctrl+Enter 仍可发送');
  await waitPanelReady(panel);
  checked.push('重载侧栏后持久化生效');

  await click(settings, '[data-send-shortcut="enter"]');
  await until(async () => await rp.evaluate(panel, 'document.querySelector("#send-btn")?.title === "发送（Enter）"') || undefined, 5_000, '切回 Enter 后侧栏同步');
  await rp.focusForTyping(panel, '#input');
  await rp.pressEnter(panel);
  assert.equal(await rp.evaluate(panel, 'document.querySelector("#input").value'), '', '切回默认后空输入框保留回车快捷操作');
  await rp.typeText(panel, '切回默认发送');
  await rp.pressEnter(panel);
  await until(async () => await rp.evaluate(panel, 'document.body.textContent.includes("收到切回后发送")') || undefined, 20_000, '切回默认后按 Enter 立即发送');
  checked.push('切回 Enter 后立即生效');

  await rp.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] }, settings);
  await rp.screenshot(settings, join(out, '03-tasks-dark.png'));
  checked.push('深色模式与减少动态效果截图');
} catch (e) {
  error = e instanceof Error ? e.stack ?? e.message : String(e);
  if (settings) await rp.screenshot(settings, join(out, 'failure-settings.png')).catch(() => {});
  if (panel) await rp.screenshot(panel, join(out, 'failure-panel.png')).catch(() => {});
} finally {
  await writeFile(join(out, 'summary.json'), JSON.stringify({ status: error ? 'FAIL' : 'PASS', error, checked }, null, 2));
  await rp.close();
  await rp.remove();
  await model.close();
}

console.log(JSON.stringify({ status: error ? 'FAIL' : 'PASS', out, error, checked }));
if (error) process.exitCode = 1;
