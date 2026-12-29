// 长会纪要：输出被截断就接着写；字幕太长就先分段记笔记，再合成一份。

const MAX_ROUNDS = 5;
const cutOff = (r) => r.stopReason === 'max_tokens' || r.stopReason === 'length';

// 调一次模型；因为长度上限停下来的，去掉最后没写完的那行，从那里接着写。
// 返回 { text, complete }，complete=false 表示续了几次仍没写完。
export async function completeText(call, opts) {
  let text = '';
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const prefix = text;
    const r = await call({
      ...opts,
      prompt: prefix
        ? `${opts.prompt}\n\n你已经写好了下面这些，因为长度限制停在这里：\n<已写好>\n${prefix}\n</已写好>\n` +
          '紧接着最后一行往下写剩下的内容，不要重复已写好的，不要解释。'
        : opts.prompt,
      onText: opts.onText && ((t) => opts.onText(join(prefix, t))),
    });
    text = join(prefix, r.text);
    if (!cutOff(r)) return { text: text.trim(), complete: true };
    if (round < MAX_ROUNDS - 1) {
      const nl = text.trimEnd().lastIndexOf('\n');
      if (nl > prefix.length) text = text.slice(0, nl);
    }
  }
  return { text: text.trim(), complete: false };
}

const join = (a, b) => (a ? a.trimEnd() + '\n' + b.replace(/^\n+/, '') : b);

// 按行切段，每段不超过 limit 字。前面的段不会因为后面多了字幕而变，笔记可以重复用。
export function chunkTranscript(rows, limit) {
  const chunks = [];
  let cur = '';
  for (let row of rows) {
    while (row.length > limit) {
      if (cur) chunks.push(cur);
      cur = '';
      chunks.push(row.slice(0, limit));
      row = row.slice(limit);
    }
    if (cur && cur.length + row.length + 1 > limit) {
      chunks.push(cur);
      cur = '';
    }
    cur += (cur ? '\n' : '') + row;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// 给总结 / 纪要用的会议内容：不长就是字幕原文，太长就换成逐段笔记。
// cache 存已经记过的段，会中反复更新总结时不用重来。
export async function meetingMaterial(call, { rows, limit, lang, cache, onProgress }) {
  const chunks = chunkTranscript(rows, limit);
  if (chunks.length <= 1) return { label: '会议字幕', text: chunks[0] || '', complete: true };
  const notes = [];
  let complete = true;
  for (const [i, chunk] of chunks.entries()) {
    let note = cache?.get(chunk);
    if (!note) {
      onProgress?.(i + 1, chunks.length);
      const r = await completeText(call, {
        system:
          `你是会议记录员。下面是一场长会字幕的其中一段（语音识别生成，可能有错词）。用${lang}记详细笔记，供之后合成整场纪要。` +
          '保留时间、谁说的、具体数字和日期、决定、待办（谁 / 做什么 / 何时）、没定的问题。只写有依据的，不要编，不要开场白。',
        prompt: `第 ${i + 1} 段，共 ${chunks.length} 段：\n${chunk}`,
        maxTokens: 4000,
        effort: 'low',
      });
      if (!r.text) throw new Error(`第 ${i + 1} 段没有整理出内容`);
      note = r.text;
      if (r.complete) cache?.set(chunk, note);
      else complete = false;
    }
    notes.push(`### 第 ${i + 1} 段\n${note}`);
  }
  return { label: '会议逐段笔记（按时间顺序，已覆盖整场）', text: notes.join('\n\n'), complete };
}
