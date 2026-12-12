import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_SEND_SHORTCUT,
  parseSendShortcut,
  sendShortcutLabel,
  sendShortcutOptions,
  shouldSendOnKeydown,
  type SendKeyEventLike,
} from "./send-shortcut.js";

function keyEvent(overrides: Partial<SendKeyEventLike> = {}): SendKeyEventLike {
  return {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 13,
    ...overrides,
  };
}

describe("send-shortcut", () => {
  it("parses stored values safely and falls back to enter", () => {
    assert.equal(parseSendShortcut("ctrl-enter"), "ctrl-enter");
    assert.equal(parseSendShortcut("enter"), "enter");
    for (const bad of [undefined, null, "", "cmd-enter", 123, {}, []]) {
      assert.equal(parseSendShortcut(bad), DEFAULT_SEND_SHORTCUT);
    }
  });

  it("handles enter mode: Enter sends, Shift+Enter inserts newline, Alt+Enter ignored", () => {
    assert.equal(shouldSendOnKeydown(keyEvent(), "enter"), true);
    assert.equal(shouldSendOnKeydown(keyEvent({ ctrlKey: true }), "enter"), true);
    assert.equal(shouldSendOnKeydown(keyEvent({ metaKey: true }), "enter"), true);
    assert.equal(shouldSendOnKeydown(keyEvent({ shiftKey: true }), "enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ altKey: true }), "enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ key: "a" }), "enter"), false);
  });

  it("handles ctrl-enter mode: plain Enter inserts newline, Ctrl+Enter and Meta+Enter send", () => {
    assert.equal(shouldSendOnKeydown(keyEvent(), "ctrl-enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ shiftKey: true }), "ctrl-enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ ctrlKey: true }), "ctrl-enter"), true);
    assert.equal(shouldSendOnKeydown(keyEvent({ metaKey: true }), "ctrl-enter"), true);
    assert.equal(shouldSendOnKeydown(keyEvent({ ctrlKey: true, shiftKey: true }), "ctrl-enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ metaKey: true, altKey: true }), "ctrl-enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ altKey: true }), "ctrl-enter"), false);
    assert.equal(shouldSendOnKeydown(keyEvent({ key: "a", ctrlKey: true }), "ctrl-enter"), false);
  });

  it("never sends during IME composition in either mode", () => {
    for (const mode of ["enter", "ctrl-enter"] as const) {
      assert.equal(shouldSendOnKeydown(keyEvent({ isComposing: true, ctrlKey: true }), mode), false);
      assert.equal(shouldSendOnKeydown(keyEvent({ keyCode: 229, metaKey: true }), mode), false);
      assert.equal(shouldSendOnKeydown(keyEvent({ isComposing: true }), mode), false);
      assert.equal(shouldSendOnKeydown(keyEvent({ keyCode: 229 }), mode), false);
    }
  });

  it("formats platform-aware labels and options", () => {
    assert.equal(sendShortcutLabel("enter", "MacIntel"), "Enter");
    assert.equal(sendShortcutLabel("ctrl-enter", "MacIntel"), "⌘+Enter");
    assert.equal(sendShortcutLabel("ctrl-enter", "Win32"), "Ctrl+Enter");

    assert.deepEqual(
      sendShortcutOptions("MacIntel").map((option) => [option.id, option.label, option.summary]),
      [
        ["enter", "Enter 发送", "Shift+Enter 换行"],
        ["ctrl-enter", "⌘+Enter / Ctrl+Enter 发送", "Enter 换行"],
      ],
    );
    assert.deepEqual(
      sendShortcutOptions("Win32").map((option) => [option.id, option.label, option.summary]),
      [
        ["enter", "Enter 发送", "Shift+Enter 换行"],
        ["ctrl-enter", "Ctrl+Enter 发送", "Enter 换行"],
      ],
    );
  });
});
