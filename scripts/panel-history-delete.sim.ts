import test from "node:test";
import assert from "node:assert/strict";
import { PanelHistory } from "../extension/src/background/panel-history.js";

test("PanelHistory suppresses late voice delivery status updates after single-message delete", () => {
  const history = new PanelHistory();
  const delivery = {
    id: "del-voice-1",
    conversationId: "default",
    runId: "run-1",
    kind: "reply" as const,
    text: "已完成的语音回复",
    status: "composed" as const,
    createdAt: 1,
  };

  const entry = history.record({
    kind: "server",
    msg: {
      type: "agent_event",
      conversationId: "default",
      event: { kind: "user_delivery", delivery },
    },
  });

  const removed = history.deleteEntries([entry.seq]);
  assert.deepEqual(removed, [entry.seq]);
  assert.equal(history.since().length, 0);

  const speakingItem = {
    kind: "server" as const,
    msg: {
      type: "agent_event" as const,
      conversationId: "default",
      event: { kind: "user_delivery" as const, delivery: { ...delivery, status: "speaking" as const } },
    },
  };
  assert.equal(history.isSuppressed(speakingItem), true, "删除后同一 deliveryId 的 speaking 更新应被抑制");

  const restored = new PanelHistory();
  restored.restore({
    updatedAt: Date.now(),
    entries: history.persistWindow(64 * 1024),
    seqFloor: history.seqFloor(),
    deletedDeliveryIds: history.deletedDeliveries(),
  });
  assert.equal(restored.isSuppressed(speakingItem), true, "重启恢复后 tombstone 仍应抑制旧 deliveryId");

  restored.clear();
  assert.equal(restored.isSuppressed(speakingItem), false, "clear() 后应清空 tombstone");
});
