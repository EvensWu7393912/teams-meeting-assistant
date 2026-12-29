// 录音边录边存：每 5 秒一小段写进 IndexedDB，浏览器崩了也只丢最后几秒。
// 从开始录到存成文件，录音方一直拿着 lockName(id) 这把锁；锁没人拿的就是中断的录音，可以补存。

const DB = 'teams-recordings';
export const lockName = (id) => `recording:${id}`;

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('meta', { keyPath: 'id' });
      req.result.createObjectStore('chunks', { keyPath: ['id', 'seq'] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['meta', 'chunks'], mode, { durability: 'strict' });
      const req = fn(tx.objectStore('meta'), tx.objectStore('chunks'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('录音写入失败'));
    });
  } finally {
    db.close();
  }
}

const range = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);

// id 就是开始录音的时间戳
export const createRecording = (id) => run('readwrite', (meta) => meta.put({ id }));
export const addChunk = (id, seq, blob) => run('readwrite', (_m, chunks) => chunks.put({ id, seq, blob }));
export const readChunks = (id) => run('readonly', (_m, chunks) => chunks.getAll(range(id)));
export const listRecordings = async () => (await run('readonly', (meta) => meta.getAll())).map((x) => x.id);
export const removeRecording = (id) =>
  run('readwrite', (meta, chunks) => {
    meta.delete(id);
    return chunks.delete(range(id));
  });
