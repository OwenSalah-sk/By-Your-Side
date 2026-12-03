export type SettingsNoticeTone = "ok" | "err";

let activeNotice: HTMLElement | null = null;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let removeTimer: ReturnType<typeof setTimeout> | undefined;

export function clearSettingsNotice(): void {
  clearTimeout(leaveTimer);
  clearTimeout(removeTimer);
  activeNotice?.remove();
  activeNotice = null;
}

export function notifySettings(text: string, tone: SettingsNoticeTone = "ok", liveRegion?: HTMLElement): void {
  clearTimeout(leaveTimer);
  clearTimeout(removeTimer);
  activeNotice?.remove();
  if (liveRegion) {
    liveRegion.textContent = text;
    liveRegion.dataset.tone = tone;
  }
  const note = document.createElement("div");
  note.className = "settings-toast";
  note.dataset.tone = tone;
  if (liveRegion) note.setAttribute("aria-hidden", "true");
  else note.setAttribute("role", tone === "err" ? "alert" : "status");
  note.textContent = text;
  document.body.append(note);
  activeNotice = note;
  leaveTimer = setTimeout(() => {
    if (activeNotice !== note) return;
    note.classList.add("is-leaving");
    removeTimer = setTimeout(() => {
      note.remove();
      if (activeNotice === note) activeNotice = null;
    }, 140);
  }, tone === "err" ? 5200 : 2400);
}
