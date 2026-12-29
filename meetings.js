// 每场会单独存一份（chrome.storage.local 里的 meeting:<id>），存好纪要后也不删。
// meetingIndex 是目录：[{ id, title, startedAt, ended, saved, skipped, count }]

const INDEX = 'meetingIndex';
const CURRENT = 'currentMeeting';
const keyOf = (id) => `meeting:${id}`;

export function newMeeting(now = Date.now()) {
  return {
    id: now.toString(36) + Math.random().toString(36).slice(2, 6),
    title: '',
    startedAt: now,
    ended: false,
    saved: false, // 纪要已经存成文件
    skipped: false, // 用户说不用存
    lines: [],
    summary: '',
  };
}

export function createMeetingStore(storage) {
  let queue = Promise.resolve();
  // 目录要先读再写，排队做，免得两次保存互相盖掉
  const serial = (fn) => {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  };
  const readIndex = async () => (await storage.get(INDEX))[INDEX] || [];

  return {
    save: (m) =>
      serial(async () => {
        if (m.deleted || !m.lines.length) return;
        const index = (await readIndex()).filter((x) => x.id !== m.id);
        const { id, title, startedAt, ended, saved, skipped } = m;
        index.push({ id, title, startedAt, ended, saved, skipped, count: m.lines.length });
        index.sort((a, b) => a.startedAt - b.startedAt);
        await storage.set({ [keyOf(id)]: m, [INDEX]: index });
      }),
    setCurrent: (id) => serial(() => storage.set({ [CURRENT]: id })),
    remove: (id) =>
      serial(async () => {
        await storage.set({ [INDEX]: (await readIndex()).filter((x) => x.id !== id) });
        await storage.remove(keyOf(id));
      }),
    // 开完了但纪要没存成的
    unsaved: () =>
      serial(async () => {
        const ids = (await readIndex()).filter((x) => x.ended && !x.saved && !x.skipped).map((x) => x.id);
        const all = await storage.get(ids.map(keyOf));
        return ids.map((id) => all[keyOf(id)]).filter(Boolean);
      }),
    loadCurrent: () =>
      serial(async () => {
        const got = await storage.get([CURRENT, 'transcript']);
        const id = got[CURRENT];
        if (id) {
          const m = (await storage.get(keyOf(id)))[keyOf(id)];
          if (m) return m;
        }
        // 0.5.1 以前只有一份 transcript
        if (Array.isArray(got.transcript) && got.transcript.length) {
          const m = { ...newMeeting(got.transcript[0].ts), lines: got.transcript };
          const index = await readIndex();
          index.push({ id: m.id, title: '', startedAt: m.startedAt, ended: false, saved: false, skipped: false, count: m.lines.length });
          await storage.set({ [keyOf(m.id)]: m, [INDEX]: index, [CURRENT]: m.id });
          await storage.remove('transcript');
          return m;
        }
        return null;
      }),
  };
}
