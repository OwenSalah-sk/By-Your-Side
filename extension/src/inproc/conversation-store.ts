import type { ConversationPersistence, QueuedTask } from "@sideagent/agent/browser-core";
import { isConversationSummary, validConversationId, type ConversationSummary } from "../../../shared/protocol.js";
import { isReadingTranscript, type ReadingTranscript } from "../../../shared/reading.js";
import { clearAllSessionData } from "../shared/durable-store.js";
import { clearDurableStorage } from "./durable-storage.js";

const DB_NAME = "sideagent-conversations";

const STORE = "kv";

const INDEX_KEY = "index";

const READINGS_KEY = "readings";

const QUEUE_KEY = "queue";

const QUEUE_LIMIT = 200;

const ENDED: ReadonlyArray<QueuedTask["state"]> = ["completed", "cancelled", "failed"];

function trimQueue(jobs: QueuedTask[]): QueuedTask[] {
  const ended = jobs.filter((job) => ENDED.includes(job.state));
  const keep = new Set(ended.slice(-QUEUE_LIMIT));

  return jobs.filter((job) => !ENDED.includes(job.state) || keep.has(job));
}

type StoredValue = ConversationSummary[] | Record<string, ReadingTranscript> | QueuedTask[];

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("会话列表没能保存"));
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);

    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };

    req.onsuccess = () => resolve(req.result);

    req.onerror = () => reject(req.error ?? new Error("会话列表没能打开"));
  });
}

function validSummaries(value: ConversationSummary[] | undefined): ConversationSummary[] {
  if (!Array.isArray(value)) return [];

  return value.filter(isConversationSummary).map((entry) => ({ ...entry, mode: "act", state: "idle" }));
}

export async function openConversationStore(log: (message: string) => void): Promise<ConversationPersistence> {
  let db: IDBDatabase | null = null;
  let summaries: ConversationSummary[] = [];
  let queue: readonly unknown[] = [];
  const readings = new Map<string, ReadingTranscript>();
  let queueWrite: Promise<void> = Promise.resolve();

  try {
    db = await openDb();
    const store = db.transaction(STORE).objectStore(STORE);
    const [index, stored, queued] = await Promise.all([request(store.get(INDEX_KEY)) as Promise<ConversationSummary[] | undefined>, request(store.get(READINGS_KEY)) as Promise<Record<string, ReadingTranscript> | undefined>, request(store.get(QUEUE_KEY)) as Promise<unknown>]);
    summaries = validSummaries(index);
    if (Array.isArray(queued)) queue = queued;

    for (const [id, transcript] of Object.entries(stored ?? {})) {
      if (validConversationId(id) && isReadingTranscript(transcript)) readings.set(id, transcript);
    }
  } catch (error) {
    log(`会话目录读取失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const write = (key: string, value: StoredValue) => {
    if (!db) return;

    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(value, key);
      tx.onerror = () => log(`会话目录写入失败：${tx.error?.message ?? "未知原因"}`);
    } catch (error) {
      log(`会话目录写入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    load: () => summaries,
    save(next) {
      summaries = next;
      write(INDEX_KEY, next);
    },
    saveReading(id, transcript) {
      if (!validConversationId(id) || !isReadingTranscript(transcript)) throw new Error("Invalid reading handoff");
      readings.set(id, transcript);
      write(READINGS_KEY, Object.fromEntries(readings));
    },
    readingFor: (id) => readings.get(id),
    async forgetReading(id) {
      const prior = readings.get(id);
      if (!prior) return;
      if (!db) throw new Error("无法更新已导入的阅读记录。");
      readings.delete(id);
      try {
        const tx = db.transaction(STORE, "readwrite", { durability: "strict" });
        tx.objectStore(STORE).put(Object.fromEntries(readings), READINGS_KEY);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("阅读记录更新失败。"));
        });
      } catch (error) {
        readings.set(id, prior);
        throw error;
      }
    },
    async clear() {
      summaries = [];
      readings.clear();
      queue = [];
      await queueWrite.catch(() => {});

      if (db) {
        const tx = db.transaction(STORE, "readwrite", { durability: "strict" });
        const committed = new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("会话目录未能清空"));
        });
        await request(tx.objectStore(STORE).clear());
        await committed;
      }

      await clearAllSessionData();
      await clearDurableStorage();
    },
    taskQueue: {
      load: () => queue,
      save: jobs => {
        const next = structuredClone(trimQueue(jobs));
        queueWrite = queueWrite.then(async () => {
          if (!db) throw new Error('任务存储不可用，尚未接收。');
          const tx = db.transaction(STORE,'readwrite',{durability:'strict'});
          tx.objectStore(STORE).put(next,QUEUE_KEY);
          await new Promise<void>((resolve,reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('任务未能保存。'));
          });
          queue = next;
        });
        void queueWrite.catch(() => {});
      },
      flush: () => queueWrite,
    },
  };
}
