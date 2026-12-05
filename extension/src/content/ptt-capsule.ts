import type { OrbState } from '../shared/voice-orb.js';
import { mountVoiceOrb } from '../shared/orb-style.js';
import { syncColorTone } from '../shared/color-tone.js';
import { PAPER_TOKENS } from './ask-styles.js';
import { EDGE_PILL_OPEN } from '../shared/edge-pill.js';
import { OVERLAY_ATTR, OVERLAY_KIND_PTT_CAPSULE } from '../shared/overlay.js';
import { PTT_CAPSULE, PTT_LEVEL, type PttCapsule, type PttCapsuleAction } from '../shared/ptt.js';

const BARS = 18;

const CLOSE_AFTER_MS: Partial<Record<PttCapsule['phase'], number>> = { done: 10_000, stopped: 4_000, failed: 6_000 };

const WORD: Record<PttCapsule['phase'], string> = { listening: '在听', transcribing: '听写中', doing: '正在做', waiting: '等你', done: '结果', stopped: '已中止', failed: '没做成' };

const ORB_STATE: Record<PttCapsule['phase'], OrbState> = { listening: 'listening', transcribing: 'thinking', doing: 'thinking', waiting: 'idle', done: 'idle', stopped: 'idle', failed: 'error' };

const STYLE = `${PAPER_TOKENS}
.wrap{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;
  max-width:min(560px,calc(100vw - 32px));color:var(--ink-fg);font:13px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;
  z-index:2147483647;animation:in .22s cubic-bezier(.23,1,.32,1)}
@keyframes in{from{opacity:0;transform:translate(-50%,8px) scale(.97)}}
.cap,.card{box-sizing:border-box;background:var(--ink);box-shadow:var(--shadow)}
.cap{display:flex;align-items:center;gap:12px;min-width:300px;padding:9px 12px 9px 9px;border-radius:24px}
/* 卡片不撑宽：宽度跟着胶囊走。 */
.card{width:0;min-width:100%;max-height:220px;overflow:hidden;padding:12px 14px;border-radius:18px;
  display:flex;flex-direction:column;gap:6px;animation:grow .22s cubic-bezier(.23,1,.32,1)}
@keyframes grow{from{opacity:0;transform:translateY(6px)}}
.card .title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rows{display:flex;flex-direction:column;gap:2px;margin:0 -6px}
.row{display:flex;gap:10px;align-items:baseline;min-width:0;padding:3px 6px;border-radius:8px;color:var(--ink-fg-2)}
.row.tagged{background:var(--ink-raised);color:var(--ink-fg)}
.row .label{flex:0 1 auto;max-width:55%;min-width:0;overflow:hidden;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.row.solo .label{flex:1;max-width:none}
.row .tag{flex:none;font-size:11px;font-weight:600;color:#141413;background:#f2c27b;border-radius:99px;padding:0 6px}
.row .value{margin-left:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;text-align:right}
.card .more{font-size:12px;color:var(--ink-mute)}
canvas{width:36px;height:36px;flex:none}
.body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.line{display:flex;gap:8px;align-items:baseline;min-width:0}
.word{font-weight:600;flex:none}
.detail{color:var(--ink-fg-2);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cap[data-phase=done] .detail,.cap[data-phase=waiting] .detail,.cap[data-phase=failed] .detail{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.heard,.left{font-size:12px;overflow-wrap:anywhere;-webkit-user-select:text;user-select:text;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.heard{color:var(--ink-mute)}
.left{color:var(--ink-fg-2)}
.left b{color:var(--pen);font-weight:600}
.bars{display:flex;gap:3px;align-items:center;height:26px}
.bars i{width:3px;height:3px;border-radius:2px;background:var(--ink-fg);transition:height 90ms linear}
.side{display:flex;gap:6px;align-items:center;flex:none;color:var(--ink-mute);font-size:12px;white-space:nowrap}
kbd{border:1px solid var(--ink-rule);border-radius:5px;padding:0 5px;font:inherit;color:var(--ink-fg-2)}
button{all:unset;box-sizing:border-box;padding:5px 11px;border-radius:99px;background:var(--ink-raised);color:var(--ink-fg);font-weight:600;cursor:pointer}
button:hover{background:var(--ink-hover)}
button.primary{background:var(--ink-fg);color:var(--ink)}
button.primary:hover{background:color-mix(in srgb,var(--ink-fg) 86%,var(--ink))}
button.x{padding:4px 7px;background:transparent;color:var(--ink-mute);font-weight:400}
button.x:hover{color:var(--ink-fg);background:var(--ink-hover)}
button:focus-visible{outline:2px solid var(--pen);outline-offset:2px}
[hidden]{display:none!important}
@media (prefers-reduced-motion:reduce){.wrap{animation:fade .2s ease-out}.card{animation:fade .2s ease-out}.bars i{transition:none}}
@keyframes fade{from{opacity:0}}`;

const send = (action: PttCapsuleAction['action'], text?: string) => {
  const message: PttCapsuleAction = text ? { type: 'ptt_capsule_action', action, text } : { type: 'ptt_capsule_action', action };
  void chrome.runtime.sendMessage(message).catch(() => {});
};

export function createPttCapsule() {
  const host = document.createElement('div');
  host.setAttribute(OVERLAY_ATTR, OVERLAY_KIND_PTT_CAPSULE);
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647';
  syncColorTone(host);
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>${STYLE}</style><div class="wrap"><div class="card" hidden><div class="title"></div><div class="rows"></div><div class="more"></div></div><div class="cap" role="status" aria-live="polite"><canvas aria-hidden="true"></canvas>
<div class="bars" aria-hidden="true">${'<i></i>'.repeat(BARS)}</div>
<div class="body"><div class="line"><span class="word"></span><span class="detail"></span></div><div class="left"><b>留给你的：</b><span></span></div><div class="heard"></div></div>
<div class="side"></div></div></div>`;
  const $ = <T extends Element>(selector: string) => root.querySelector<T>(selector)!;
  const wrap = $<HTMLElement>('.wrap');
  const cap = $<HTMLElement>('.cap');
  const card = $<HTMLElement>('.card');
  const canvas = $<HTMLCanvasElement>('canvas');
  const bars = [...root.querySelectorAll<HTMLElement>('.bars i')];
  const word = $<HTMLElement>('.word');
  const detail = $<HTMLElement>('.detail');
  const heard = $<HTMLElement>('.heard');
  const left = $<HTMLElement>('.left');
  const side = $<HTMLElement>('.side');

  let shown: PttCapsule | null = null;
  let level = 0;
  let peak = 0;
  let disposeOrb: (() => void) | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const levels: number[] = Array(BARS).fill(0);

  const drawLevel = (next: number) => {
    level = next;
    levels.push(next); levels.shift();
    bars.forEach((bar, i) => {
      const fromCenter = Math.abs(i - (BARS - 1) / 2) / (BARS / 2);
      const height = 3 + 21 * levels[BARS - 1 - Math.floor(fromCenter * (BARS - 1))]! * (1 - fromCenter * 0.45);
      bar.style.height = `${height.toFixed(1)}px`;
      peak = Math.max(peak, height);
    });
    host.dataset.peak = peak.toFixed(1);
  };

  const button = (label: string, onClick: () => void, kind = '') => {
    const element = Object.assign(document.createElement('button'), { type: 'button', textContent: label, className: kind });
    element.addEventListener('click', onClick);

    return element;
  };

  const hide = (tell = true) => {
    if (!shown) return;
    shown = null;
    hovering = false;
    clearTimeout(closeTimer);
    disposeOrb?.(); disposeOrb = null;
    host.remove();
    delete host.dataset.phase;
    delete host.dataset.speaking;

    if (tell) send('closed');
  };

  const speaking = () => !!shown && 'speaking' in shown && !!shown.speaking;

  let hovering = false;

  const scheduleClose = () => {
    clearTimeout(closeTimer);

    if (hovering) return;
    const after = shown && !speaking() && CLOSE_AFTER_MS[shown.phase];

    if (after && !(shown?.phase === 'failed' && shown.heard)) closeTimer = setTimeout(() => hide(), after);
  };

  wrap.addEventListener('pointerenter', () => { hovering = true; clearTimeout(closeTimer); });
  wrap.addEventListener('pointerleave', () => { hovering = false; scheduleClose(); });

  const drawCard = (preview: Extract<PttCapsule, { phase: 'done' }>['card']) => {
    card.hidden = !preview;

    if (!preview) return;
    card.querySelector('.title')!.textContent = preview.title;
    (card.querySelector('.title') as HTMLElement).hidden = !preview.title;
    card.querySelector('.rows')!.replaceChildren(...preview.rows.map(row => {
      const line = Object.assign(document.createElement('div'), { className: ['row', row.tag && 'tagged', !row.value && 'solo'].filter(Boolean).join(' ') });
      line.append(Object.assign(document.createElement('span'), { className: 'label', textContent: row.label }));

      if (row.tag) line.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: row.tag }));

      if (row.value) line.append(Object.assign(document.createElement('span'), { className: 'value', textContent: row.value }));

      return line;
    }));
    const more = card.querySelector<HTMLElement>('.more')!;
    more.textContent = preview.more ? `还有 ${preview.more} 项` : '';
    more.hidden = !preview.more;
  };

  const show = (capsule: PttCapsule | null) => {
    if (!capsule) return hide(false);

    const fresh = !shown;
    shown = capsule;
    host.dataset.phase = cap.dataset.phase = capsule.phase;
    host.dataset.speaking = String(speaking());
    word.textContent = WORD[capsule.phase];
    $<HTMLElement>('.bars').hidden = capsule.phase !== 'listening';

    if (capsule.phase === 'listening' && fresh) { peak = 0; levels.fill(0); drawLevel(0); }
    const said = 'heard' in capsule ? capsule.heard ?? '' : '';
    heard.textContent = said ? `“${said}”` : '';
    heard.hidden = !said;
    detail.textContent = capsule.phase === 'doing' ? (capsule.speaking && capsule.ack ? capsule.ack : capsule.step ?? capsule.ack ?? '交给助手了') : capsule.phase === 'waiting' ? capsule.reason
      : capsule.phase === 'done' ? capsule.result : capsule.phase === 'failed' ? capsule.reason : capsule.phase === 'transcribing' ? '…' : '';
    detail.hidden = !detail.textContent;
    left.hidden = !(capsule.phase === 'done' && capsule.left);
    left.querySelector('span')!.textContent = capsule.phase === 'done' ? capsule.left ?? '' : '';
    drawCard(capsule.phase === 'done' ? capsule.card : undefined);

    side.replaceChildren();

    if (capsule.phase === 'listening') side.innerHTML = '松开发送 · <kbd>Esc</kbd> 取消';

    if (capsule.phase === 'doing') side.append(button('中止', () => send('stop')), Object.assign(document.createElement('kbd'), { textContent: 'Esc' }));

    if (capsule.phase === 'failed' && capsule.heard) { const text = capsule.heard; side.append(button('重发', () => send('resend', text), 'primary')); }

    if (capsule.phase === 'waiting' || capsule.phase === 'done') side.append(button('在侧栏看', () => { void chrome.runtime.sendMessage({ type: EDGE_PILL_OPEN }); }, capsule.phase === 'waiting' ? 'primary' : ''));

    if (capsule.phase !== 'listening' && capsule.phase !== 'transcribing') side.append(button('✕', () => hide(), 'x'));

    if (!host.isConnected) document.documentElement.append(host);

    if (!disposeOrb) disposeOrb = mountVoiceOrb(canvas, 36, () => speaking() ? 'speaking' : shown ? ORB_STATE[shown.phase] : 'idle', () => shown?.phase === 'listening' ? level : 0);
    scheduleClose();
  };

  addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'Escape' || !shown) return;

    if (shown.phase === 'doing') { send('stop'); if (speaking()) send('hush'); }
    else if (speaking()) send('hush');
    else if (shown.phase !== 'listening' && shown.phase !== 'transcribing') hide();
  }, true);

  new MutationObserver(() => { if (shown && !host.isConnected) document.documentElement.append(host); }).observe(document.documentElement, { childList: true });

  chrome.runtime.onMessage.addListener((message: { type?: string; capsule?: PttCapsule | null; level?: number } | undefined, sender) => {
    if (sender.id !== chrome.runtime.id) return;

    if (message?.type === PTT_CAPSULE) show(message.capsule ?? null);

    if (message?.type === PTT_LEVEL && shown?.phase === 'listening' && typeof message.level === 'number') drawLevel(message.level);
  });

  return { show, hide: () => hide(false) };
}
