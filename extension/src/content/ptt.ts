import { plainError } from "../../../shared/user-facing.js";
import { PTT_KEY, pttKeyOf, type PttPageMessage } from "../shared/ptt.js";
import { PTT_LAB_KEY, isLabOn } from "../shared/voice-labs.js";
import { extensionAlive } from "./alive.js";
import { createPttCapsule } from "./ptt-capsule.js";
import { createPttKeys } from "./ptt-keys.js";

export interface PttCompanion { start: () => boolean; stop: () => boolean; cancel: () => void }

export function installPushToTalkKeys(companion?: PttCompanion): void {
  let interaction = 0;
  let started: Promise<boolean> = Promise.resolve(false);
  const report = (phase: PttPageMessage["phase"], turn = interaction): Promise<boolean> => {
    const message: PttPageMessage = { type: "ptt", phase };
    console.debug('[ptt] page_send', phase);
    return chrome.runtime.sendMessage(message).then(reply => {
      if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') throw new Error('后台没有返回语音状态');
      console.debug('[ptt] page_reply', phase, reply.ok, reply.reason);
      if (phase === 'start' && !reply.ok && turn === interaction) {
        companion?.cancel();
        capsule.show({ phase: 'failed', reason: plainError(reply.message, '语音没有接上，请重新按住说话。') });
      }
      return reply.ok;
    }).catch(error => {
      console.error('[ptt] page_send_failed', phase, error instanceof Error ? error.message : String(error));
      if (turn === interaction && phase !== 'cancel') {
        companion?.cancel();
        capsule.show({ phase: 'failed', reason: '语音没有接上，请重新按住说话。' });
      }
      return false;
    });
  };

  const capsule = createPttCapsule();

  let key = pttKeyOf(undefined);
  let enabled = false;
  void chrome.storage.local.get([PTT_KEY, PTT_LAB_KEY]).then(got => { key = pttKeyOf(got[PTT_KEY]); enabled = isLabOn(got[PTT_LAB_KEY]); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(PTT_KEY in changes || PTT_LAB_KEY in changes)) return;
    keys.reset();
    if (PTT_KEY in changes) key = pttKeyOf(changes[PTT_KEY].newValue);
    if (PTT_LAB_KEY in changes) enabled = isLabOn(changes[PTT_LAB_KEY].newValue);
  });

  const keys = createPttKeys({
    onStart: () => { interaction++; if (companion?.start()) capsule.hide(); else capsule.show({ phase: "listening" }); started = report("start"); },
    onStop: () => {
      const turn = interaction;
      void started.then(ok => {
        if (!ok || turn !== interaction) return;
        if (!companion?.stop()) capsule.show({ phase: "transcribing" });
        void report("stop", turn);
      });
    },
    onCancel: () => { interaction++; companion?.cancel(); capsule.hide(); void report("cancel"); },
  }, () => key);

  for (const type of ["keydown", "keyup"] as const) {
    addEventListener(type, event => { if (enabled && event.isTrusted && extensionAlive()) keys.handle({ type, code: event.code, repeat: event.repeat }); }, true);
  }

  addEventListener("blur", event => { if (event.isTrusted) keys.reset(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) keys.reset(); });
}
