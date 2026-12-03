import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO, launchRealPath, requireHeadless, until } from './harness.mts';
import { startScriptedModel } from './scripted-model.mts';

requireHeadless();
const out = join(REPO, 'out/acceptance/real-path', `${new Date().toISOString().replace(/[:.]/g, '-')}-settings-polish`);
await mkdir(out, { recursive: true });
const model = await startScriptedModel([{ match: 'Reply with the single word OK.', steps: [{ text: 'OK', delayMs: 4000 }] }]);
const rp = await launchRealPath();
const checked: string[] = [];
const evidence: Record<string, unknown> = {};
let page = '';
let error: string | null = null;

const text = (selector: string) => rp.evaluate(page, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
const click = async (selector: string) => {
  await rp.evaluate(page, `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center'})`);
  assert.ok(await rp.evaluate(page, `document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`), `控件不可见：${selector}`);
  await rp.click(page, selector);
};
const openCustom = async () => {
  await click('[data-settings-page="models"]');
  await click('[data-provider="custom"]');
  await until(async () => await rp.evaluate(page, `document.querySelector('#connection-dialog').open`) || undefined, 3000, '连接弹窗');
  await until(async () => await rp.evaluate(page, `getComputedStyle(document.querySelector('#connection-dialog')).transform === 'none'`) || undefined, 3000, '弹窗入场动效结束');
  await rp.evaluate(page, `(() => { const set = (id, value) => { const el = document.querySelector(id); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); }; set('#base-url', ${JSON.stringify(model.baseUrl)}); set('#model-id', 'qa-slow-model'); set('#api-key', 'sk-qa-busy'); })()`);
};
const dialogBox = () => rp.evaluate(page, `(() => {
  const status = document.querySelector('#model-status');
  return {
    dialogHeight: Math.round(document.querySelector('#connection-dialog').getBoundingClientRect().height),
    saveTop: Math.round(document.querySelector('#model-save').getBoundingClientRect().top),
    statusHeight: Math.round(status.getBoundingClientRect().height),
    statusDisplay: getComputedStyle(status).display,
  };
})()`);

try {
  const { targetId } = await rp.cdp.send('Target.createTarget', { url: `chrome-extension://${rp.extensionId}/settings.html#voice` });
  page = await rp.attach(targetId);
  await until(async () => await rp.evaluate(page, `!!document.querySelector('[data-settings-panel="voice"]') && !document.querySelector('[data-settings-panel="voice"]').hidden`) || undefined, 15000, '设置页就绪');

  await rp.evaluate(page, `scrollTo(0, document.scrollingElement.scrollHeight)`);
  await click('[data-settings-page="models"]');
  evidence.navigation = await rp.evaluate(page, `({ y: scrollY, titleTop: document.querySelector('#settings-page-title').getBoundingClientRect().top })`);
  assert.equal(evidence.navigation.y, 0, '切页回顶部');
  assert.ok(evidence.navigation.titleTop >= 0, '切页后标题可见');
  checked.push('切页回顶部、标题可见');

  await click('[data-settings-page="web"]');
  const translationTop = () => rp.evaluate(page, `document.querySelector('#translation-title').getBoundingClientRect().top + scrollY`);
  const beforeTop = await translationTop();
  await click('#selection-bar');
  await until(async () => await rp.evaluate(page, `!document.querySelector('#selection-bar').disabled`) || undefined, 5000, '第一个开关保存完成');
  const afterOne = await translationTop();
  await click('#reading-aloud');
  await until(async () => await rp.evaluate(page, `!document.querySelector('#reading-aloud').disabled`) || undefined, 5000, '第二个开关保存完成');
  const afterTwo = await translationTop();
  evidence.toggleLayout = { beforeTop, afterOne, afterTwo, sharedStatusExists: await rp.evaluate(page, `!!document.querySelector('#selection-status')`) };
  assert.equal(afterOne, beforeTop, '第一个开关不顶动下一节');
  assert.equal(afterTwo, beforeTop, '连续开关不顶动下一节');
  assert.equal(evidence.toggleLayout.sharedStatusExists, false, '不再共享状态行');
  checked.push('开关反馈不顶动布局、不再共享状态行');

  await click('[data-settings-page="appearance"]');
  await until(async () => await rp.evaluate(page, `document.querySelector('#settings-reading-inline .reading-settings-inline')?.checkVisibility()`) || undefined, 5000, '内嵌外观设置就绪');
  evidence.appearance = await rp.evaluate(page, `({ nav: document.querySelector('[data-settings-page="appearance"]').textContent, tabs: [...document.querySelectorAll('#settings-reading-inline [role="tab"]')].map(x => x.textContent), fonts: document.querySelectorAll('#settings-reading-inline .appearance-font').length, orb: document.querySelectorAll('#orb-list .orb-option').length, toast: !!document.querySelector('.settings-toast') })`);
  assert.equal(evidence.appearance.nav, '外观');
  assert.deepEqual(evidence.appearance.tabs, ['文字', '回答', '颜色']);
  assert.ok(evidence.appearance.fonts >= 3 && evidence.appearance.orb === 3, '字体与光球同页');
  assert.equal(evidence.appearance.toast, false, '切页清除旧提示');
  await rp.screenshot(page, join(out, 'appearance.png'));
  checked.push('外观合并成一页、切页清除旧提示');

  await click('[data-settings-page="data"]');
  await click('#trace-clear');
  await until(async () => await rp.evaluate(page, `!!document.querySelector('.confirm-dialog[open]')`) || undefined, 3000, '清空确认弹窗');
  evidence.confirm = await text('.confirm-dialog');
  assert.match(evidence.confirm, /永久删除/);
  await click('.confirm-dialog .btn');
  await until(async () => await rp.evaluate(page, `!document.querySelector('.confirm-dialog')`) || undefined, 3000, '取消清空');
  checked.push('危险操作二次确认且可取消');

  await openCustom();
  const idleBox = await dialogBox();
  await click('#model-test');
  await until(async () => await rp.evaluate(page, `document.querySelector('#model-save').getAttribute('aria-busy') === 'true'`) || undefined, 3000, '进入测试忙碌态');
  evidence.busy = await rp.evaluate(page, `({ label: document.querySelector('#model-save').textContent, aria: document.querySelector('#model-save').getAttribute('aria-busy'), disabled: document.querySelector('#model-save').disabled, testLabel: document.querySelector('#model-test').textContent, testAria: document.querySelector('#model-test').getAttribute('aria-busy'), closeDisabled: document.querySelector('#connection-close').disabled })`);
  assert.deepEqual(evidence.busy, { label: '正在验证…', aria: 'true', disabled: true, testLabel: '正在测试…', testAria: 'true', closeDisabled: false });
  const busyBox = await dialogBox();
  evidence.dialogLayout = { idle: idleBox, busy: busyBox };
  assert.deepEqual(busyBox, idleBox, '状态出现不改变弹窗高度和按钮位置');
  await click('#connection-close');
  await until(async () => await rp.evaluate(page, `!document.querySelector('#connection-dialog').open`) || undefined, 3000, '测试中可取消');
  checked.push('测试中主按钮忙碌、可取消、状态不顶动弹窗');

  await openCustom();
  await click('#model-save');
  await until(async () => (await text('#model-status')).startsWith('已保存连接') || undefined, 10000, '连接已保存');
  evidence.saved = { label: await text('#model-save'), status: await text('#model-status') };
  assert.equal(evidence.saved.label, '已保存', '保存成功后主按钮显示已保存');
  await rp.evaluate(page, `(() => { const el = document.querySelector('#model-id'); el.value = 'qa-slow-model-2'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  assert.equal(await text('#model-save'), '验证并更新', '改动输入后回到可保存文案');
  checked.push('保存成功后主按钮显示已保存，改动后恢复');

  await rp.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] }, page);
  await click('[data-settings-page="appearance"]');
  evidence.reduced = await rp.evaluate(page, `({ matches: matchMedia('(prefers-reduced-motion: reduce)').matches, switchDuration: getComputedStyle(document.querySelector('.sw'), '::after').transitionDuration, panelAnimation: getComputedStyle(document.querySelector('.reading-settings-inline')).animationName })`);
  assert.equal(evidence.reduced.matches, true);
  assert.equal(evidence.reduced.switchDuration, '0s');
  await rp.screenshot(page, join(out, 'appearance-dark-reduced.png'));
  await rp.cdp.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 900, deviceScaleFactor: 1, mobile: false }, page);
  evidence.narrow = await rp.evaluate(page, `({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth })`);
  assert.ok(evidence.narrow.scrollWidth <= evidence.narrow.width, '窄屏没有横向溢出');
  checked.push('减少动态效果与窄屏');
} catch (e) {
  error = e instanceof Error ? e.stack ?? e.message : String(e);
  if (page) await rp.screenshot(page, join(out, 'failure.png')).catch(() => {});
} finally {
  await writeFile(join(out, 'summary.json'), JSON.stringify({ status: error ? 'FAIL' : 'PASS', error, checked, evidence }, null, 2));
  await rp.close();
  await rp.remove();
  await model.close();
}
console.log(JSON.stringify({ status: error ? 'FAIL' : 'PASS', out, error, checked }));
if (error) process.exitCode = 1;
