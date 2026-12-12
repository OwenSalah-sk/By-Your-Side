import { controlOrMetaKey } from "./pointer-input.js";

export const SEND_SHORTCUT_KEY = "sideagent_send_shortcut";

export const SEND_SHORTCUTS = ["enter", "ctrl-enter"] as const;

export type SendShortcut = (typeof SEND_SHORTCUTS)[number];

export const DEFAULT_SEND_SHORTCUT: SendShortcut = "enter";

export interface SendKeyEventLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface SendShortcutOption {
  id: SendShortcut;
  label: string;
  summary: string;
}

export function parseSendShortcut(value: unknown): SendShortcut {
  return value === "ctrl-enter" ? "ctrl-enter" : DEFAULT_SEND_SHORTCUT;
}

export function shouldSendOnKeydown(event: SendKeyEventLike, shortcut: SendShortcut): boolean {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.altKey) return false;
  if (shortcut === "ctrl-enter") return (event.ctrlKey || event.metaKey) && !event.shiftKey;

  return !event.shiftKey;
}

export function sendShortcutLabel(shortcut: SendShortcut, platform = ""): string {
  if (shortcut === "enter") return "Enter";

  return controlOrMetaKey(platform) === "Meta" ? "⌘+Enter" : "Ctrl+Enter";
}

export function sendShortcutOptions(platform = ""): readonly SendShortcutOption[] {
  const isMac = controlOrMetaKey(platform) === "Meta";

  return [
    { id: "enter", label: "Enter 发送", summary: "Shift+Enter 换行" },
    { id: "ctrl-enter", label: isMac ? "⌘+Enter / Ctrl+Enter 发送" : "Ctrl+Enter 发送", summary: "Enter 换行" },
  ];
}
