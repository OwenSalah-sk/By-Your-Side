const DURABLE_DB = 'sideagent-session-data';

const STORE = 'items';

let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DURABLE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(error => { database = undefined; throw error; });

  return database;
}

export function readRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}

export async function durableTransaction<T>(write: boolean, fn: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await open();
  const tx = db.transaction(STORE, write ? 'readwrite' : 'readonly', { durability: 'strict' });

  const committed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('会话保存失败'));
  });

  void committed.catch(() => {});

  try {
    const value = await fn(tx.objectStore(STORE));
    await committed;

    return value;
  } catch (error) {
    try { tx.abort(); } catch {  }

    throw error;
  }
}

type StoredArtifact = { filename: string; content: string; encoding?: 'base64' };

const artifactKey = (conversationId: string, filename: string) => `artifact:${JSON.stringify([conversationId, filename])}`;

export async function readArtifact(conversationId: string, filename: string): Promise<StoredArtifact | undefined> {
  return durableTransaction(false, store => readRequest<StoredArtifact | undefined>(store.get(artifactKey(conversationId, filename))));
}

export function writeArtifact(conversationId: string, item: StoredArtifact): Promise<void> {
  return durableTransaction(true, async store => { await readRequest(store.put(item, artifactKey(conversationId, item.filename))); });
}

export function deleteArtifact(conversationId: string, filename: string): Promise<void> {
  return durableTransaction(true, async store => { await readRequest(store.delete(artifactKey(conversationId, filename))); });
}

export async function listArtifacts(conversationId: string): Promise<StoredArtifact[]> {
  const prefix = `artifact:${JSON.stringify([conversationId]).slice(0,-1)},`;

  return durableTransaction(false, store => readRequest<StoredArtifact[]>(store.getAll(IDBKeyRange.bound(prefix, prefix+'\uffff'))));
}

export async function clearAllSessionData(): Promise<void> {
  await durableTransaction(true, async store => { await readRequest(store.clear()); });
}

export async function clearConversationsDb(): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('sideagent-conversations', 1);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('会话列表没能打开'));
  });

  try {
    const tx = db.transaction('kv', 'readwrite', { durability: 'strict' });
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('会话列表未能清空'));
    });
    await readRequest(tx.objectStore('kv').clear());
    await committed;
  } finally {
    db.close();
  }
}

export async function clearDurableStorage(): Promise<void> {
  if (!navigator.storage?.getDirectory) return;

  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('pi-durable', { recursive: true });
  } catch (error) {
    if ((error as { name?: string })?.name !== 'NotFoundError') throw error;
  }
}
