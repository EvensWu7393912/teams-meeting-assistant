import test from 'node:test';
import assert from 'node:assert/strict';
import { splitSentences, pendingSentences, applyTranslations, createAskQueue } from '../captions.js';
import { completeText, chunkTranscript, meetingMaterial } from '../minutes.js';
import { newMeeting, createMeetingStore } from '../meetings.js';
import { callLLM } from '../llm.js';

const grow = (text) => Array.from({ length: text.length }, (_, i) => text.slice(0, i + 1).trim());

test('字幕变长时，前面切好的句子不变', () => {
  for (const text of [
    'We talked to Mr. Smith about the 3.5 percent change. It was fine, really! Can you confirm the new date? Yes',
    'word '.repeat(150).trim(),
    '我们先看一下进度。第二期要推迟两周，因为供应商那边还没有确认，所以整个计划都要跟着往后挪，大家看看有没有别的办法！好的',
    'a'.repeat(118) + ' b. ' + 'c'.repeat(200),
  ]) {
    let prev = [];
    for (const t of grow(text)) {
      const segs = splitSentences(t);
      assert.deepEqual(segs.slice(0, prev.length), prev);
      prev = segs.slice(0, -1);
    }
    assert.equal(splitSentences(text).join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  }
});

test('连续说 60 秒，每句只翻一次', () => {
  for (const mark of ['', '.']) {
    const line = { text: '' };
    const sent = [];
    for (let i = 0; i < 150; i++) {
      line.text = `${line.text} word${i}${i % 12 === 11 ? mark : ''}`.trim();
      const p = pendingSentences(line, false);
      sent.push(...p);
      applyTranslations(line, Object.fromEntries(p.map((s) => [s, 'x'])));
    }
    const p = pendingSentences(line, true);
    sent.push(...p);
    applyTranslations(line, Object.fromEntries(p.map((s) => [s, 'x'])));
    assert.equal(sent.join(' '), line.text);
    assert.equal(line.trFor, line.text);
  }
});

const who = { isMe: (s) => s === 'Li Wei', mentionsMe: (t) => /li wei/i.test(t) };
const say = (speaker, text, updatedAt) => ({ speaker, text, updatedAt });

test('停顿后在同一条字幕里问我，会接着判断', () => {
  for (const start of ['The schedule looks tight.', 'Let me see, could you']) {
    const q = createAskQueue();
    const l = say('Bob', start, 0);
    q.scan([l], 2000, who);
    q.next(2000);
    l.text += ' Li Wei, when can you deliver?';
    l.updatedAt = 3000;
    q.scan([l], 5000, who);
    assert.match(q.next(5000).text, /when can you deliver/);
    q.scan([l], 9000, who);
    assert.equal(q.next(9000), null);
  }
});

test('忙的时候被点名，后面刷过再多话也不丢', () => {
  const q = createAskQueue();
  const lines = [say('Bob', 'Li Wei, when can you deliver?', 0)];
  for (let i = 0; i < 8; i++) lines.push(say('Ann', `any questions ${i}?`, i * 500));
  lines.push(say('Li Wei', 'Could you repeat?', 4000));
  q.scan(lines, 6000, who);
  assert.match(q.next(60000).text, /deliver/);
  assert.equal(q.next(60000), null); // 没点名的旧提问过期
});

test('输出被截断会接着写，写不完会说明', async () => {
  const replies = [
    { text: '## 摘要\n第一行\n没写', stopReason: 'length' },
    { text: '第二行\n第三行', stopReason: 'stop' },
  ];
  const r = await completeText(async () => replies.shift(), { prompt: 'p' });
  assert.deepEqual(r, { text: '## 摘要\n第一行\n第二行\n第三行', complete: true });
  const never = await completeText(async () => ({ text: 'a\nb', stopReason: 'max_tokens' }), { prompt: 'p' });
  assert.equal(never.complete, false);
});

test('长会分段整理，内容不丢，记过的段不重来', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => `[10:00] Bob: line ${i}`);
  assert.equal(chunkTranscript(rows, 500).join('\n'), rows.join('\n'));
  assert.ok(chunkTranscript(rows, 500).every((c) => c.length <= 500));
  let calls = 0;
  const call = async () => (calls++, { text: '笔记', stopReason: 'stop' });
  const o = { limit: 500, lang: '中文', cache: new Map() };
  await meetingMaterial(call, { ...o, rows });
  const first = calls;
  await meetingMaterial(call, { ...o, rows: [...rows, '[10:01] Ann: new'] });
  assert.equal(calls, first + 1);
});

test('每场会单独存；旧版字幕能接过来', async () => {
  const data = { transcript: [{ id: 'x', ts: 5, text: 'old' }] };
  const store = createMeetingStore({
    get: async (k) => Object.fromEntries([].concat(k).filter((x) => x in data).map((x) => [x, data[x]])),
    set: async (o) => void Object.assign(data, structuredClone(o)),
    remove: async (k) => void delete data[k],
  });
  const old = await store.loadCurrent();
  assert.equal(old.lines[0].text, 'old');
  assert.ok(!('transcript' in data));
  const next = { ...newMeeting(), lines: [{ id: 'y', text: 'new' }] };
  await Promise.all([store.save({ ...old, ended: true }), store.save(next)]);
  assert.deepEqual((await store.unsaved()).map((m) => m.id), [old.id]);
  await store.save({ ...old, ended: true, saved: true });
  assert.equal((await store.unsaved()).length, 0);
  assert.equal(data[`meeting:${old.id}`].lines[0].text, 'old');
});

const sse = (o) => new Response(`data: ${JSON.stringify(o)}\n\n`);

test('Claude：缓存标记只在背景资料上', async (t) => {
  let body;
  t.mock.method(globalThis, 'fetch', async (_u, o) => ((body = JSON.parse(o.body)), sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })));
  await callLLM({ provider: 'anthropic', apiKey: 'k', model: 'm' }, { background: '资料', system: '任务', prompt: '字幕' });
  assert.equal(body.cache_control, undefined);
  assert.deepEqual(body.system.map((b) => [b.text, !!b.cache_control]), [['资料', true], ['任务', false]]);
});

test('模型输出上限小时自动减小再试', async (t) => {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (_u, o) => {
    const n = JSON.parse(o.body).max_tokens;
    asked.push(n);
    return n > 4096 ? new Response('{"error":{"message":"max_tokens must be <= 4096"}}', { status: 400 }) : sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  const s = { provider: 'zhipu', apiKey: 'k', model: 'm' };
  assert.equal((await callLLM(s, { system: '', prompt: '', maxTokens: 16000 })).text, 'ok');
  await callLLM(s, { system: '', prompt: '', maxTokens: 16000 });
  assert.deepEqual(asked, [16000, 8000, 4000, 4000]);
});
