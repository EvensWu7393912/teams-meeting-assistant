// 字幕怎么切句、怎么拼译文、哪些话要判断是不是在问用户。
// 全是不碰界面和浏览器接口的逻辑，测试直接跑这个文件（npm test）。

const END = /[.!?。！？]/;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;
const ABBR = /(?:^|\s)(?:mr|mrs|ms|dr|prof|st|no|vs|inc|ltd|co|e\.g|i\.e|etc)\.$/i;
const MIN_WIDTH = 12;

// 把还在变长的字幕切成句子。同一段开头不管后面再长多少，切出来的前几句都一样，
// 所以说完的句子只要翻一次。没有标点的长发言，到 maxWidth（一个汉字算 3）也切开。
// 最后一段可能还没说完，由调用方按「停了多久」决定要不要处理。
export function splitSentences(text, maxWidth = 120) {
  const out = [];
  let start = 0;
  let width = 0;
  let brk = 0; // 句中最近一个能断开的位置
  const cut = (end) => {
    const s = text.slice(start, end).trim();
    if (s) out.push(s);
    start = end;
    brk = 0;
    width = 0;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    width += CJK.test(c) ? 3 : 1;
    if (/[\s,，、;；]/.test(c) && width >= maxWidth / 2) brk = i + 1;
    if (END.test(c)) {
      const full = /[。！？]/.test(c);
      const ended = full ? i + 1 < text.length && !END.test(text[i + 1]) : /\s/.test(text[i + 1] || '');
      if (ended && width >= MIN_WIDTH && !ABBR.test(text.slice(start, i + 1))) {
        cut(i + 1);
        continue;
      }
    }
    if (width > maxWidth && i + 1 < text.length) {
      const at = brk || i + 1;
      cut(at);
      for (let k = at; k <= i; k++) width += CJK.test(text[k]) ? 3 : 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

// 这条字幕里已经可以处理的句子：停下来了就是全部，还在说就去掉最后没说完的那句
export function readySentences(text, settled, maxWidth) {
  const segs = splitSentences(text, maxWidth);
  return settled ? segs : segs.slice(0, -1);
}

export function pendingSentences(line, settled) {
  const done = line.segs || {};
  return readySentences(line.text, settled).filter((s) => !(s in done));
}

// 记下译文。只留现在这版字幕还用得上的，识别改过的旧句子丢掉
export function applyTranslations(line, translated) {
  const all = { ...(line.segs || {}), ...translated };
  const segs = splitSentences(line.text);
  const keep = {};
  for (const [src, tr] of Object.entries(all)) {
    if (segs.some((s) => s.startsWith(src))) keep[src] = tr;
  }
  line.segs = keep;
  const parts = [];
  let complete = true;
  for (const s of segs) {
    if (s in keep) {
      parts.push(keep[s]);
      continue;
    }
    complete = false;
    // 这句还在变长：先用它前半句的译文顶着，不让已经显示的字消失
    const half = Object.keys(keep).filter((k) => s.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (half) parts.push(keep[half]);
  }
  line.tr = joinTranslated(parts.filter(Boolean));
  if (complete) line.trFor = line.text;
}

function joinTranslated(parts) {
  return parts.reduce((a, b) => (!a ? b : a + (CJK.test(a.at(-1)) || CJK.test(b[0]) ? '' : ' ') + b), '');
}

// ---------- 有没有人在问用户 ----------
// 粗筛：像不像在提问 / 请人回应。真正要不要回答由模型判断。
export const ASK_RE =
  /[?？]|\b(can|could|would|will|do|did|are|have) you\b|\bplease\b|\bwhat do you\b|\bany (updates?|comments?|questions?|feedback)\b|\byour (view|thoughts|opinion|side|team)\b|\bhow about\b|你们?|您|请|能不能|可不可以|怎么看|有没有/i;

const OTHER_TTL = 30000; // 没点名的提问过了 30 秒就不用答了；点名的一直留着

// 按句子记「判断过没有」，同一条字幕后面又说了新的话会接着判断。
// 模型忙的时候先排队：点了用户名字的一条都不丢，其余只留最新一条。
export function createAskQueue() {
  const judged = new WeakMap();
  const queue = [];
  const key = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const seenOf = (line) => {
    if (!judged.has(line)) judged.set(line, new Set());
    return judged.get(line);
  };
  const fresh = (line, settled) => {
    const seen = seenOf(line);
    return readySentences(line.text, settled, 400).filter((s) => {
      const k = key(s);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const put = (item) => {
    const same = queue.find((q) => q.line === item.line);
    if (same) {
      same.text += ' ' + item.text;
      same.mention ||= item.mention;
      same.at = item.at;
      return;
    }
    if (!item.mention) {
      const i = queue.findIndex((q) => !q.mention);
      if (i >= 0) queue.splice(i, 1);
    }
    queue.push(item);
  };
  return {
    skip(line) {
      fresh(line, true);
    },
    scan(lines, now, { isMe, mentionsMe, settleMs = 1500 }) {
      for (const line of lines) {
        const texts = fresh(line, now - line.updatedAt >= settleMs);
        if (!texts.length || isMe(line.speaker)) continue;
        const text = texts.join(' ');
        const mention = mentionsMe(text);
        if (mention || ASK_RE.test(text)) put({ line, text, mention, at: now });
      }
    },
    next(now) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (!queue[i].mention && now - queue[i].at > OTHER_TTL) queue.splice(i, 1);
      }
      const i = Math.max(0, queue.findIndex((q) => q.mention));
      return queue.splice(i, 1)[0] || null;
    },
    retry(item) {
      if (item.retried) return;
      item.retried = true;
      queue.unshift(item);
    },
    clear() {
      queue.length = 0;
    },
  };
}
