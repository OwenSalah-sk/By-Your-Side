export const IDLE_CURSOR_KEY = "sideagent_idle_cursor";

export function isIdleCursorOff(stored: unknown): stored is false {
  return stored === false;
}
