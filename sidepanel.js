import { callLLM, PROVIDERS, providerOf, needsKey, listModels, transcriptLimit } from './llm.js';
import { pendingSentences, applyTranslations, createAskQueue } from './captions.js';
import { completeText, meetingMaterial } from './minutes.js';
import { newMeeting, createMeetingStore } from './meetings.js';
import { listRecordings, readChunks, removeRecording, lockName } from './recstore.js';
import {
  getFolder,
  pickFolder,
  ensureFolderPermission,
  foldersNeedingPermission,
  saveText,
  safeName,
  readBackgroundFile,
  getBgFolder,
  pickBgFolder,
  clearBgFolder,
  BG_FILE,
} from './saver.js';

const $ = (id) => document.getElementById(id);

// ---------- 设置 ----------
const DEFAULTS = {
  provider: 'anthropic',
  // 当前服务商的地址 / Key / 模型
  baseUrl: PROVIDERS.anthropic.baseUrl,
  apiKey: '',
  model: 'claude-opus-5-5',
  // 每个服务商各记一份，切来切去不用重填
  perProvider: {},
  targetLang: '简体中文',
  profile: '',
  translateOn: true,
  micOn: false,
  autoExport: true,
  saveMode: 'downloads', // 'downloads' | 'folder'
  downloadsSubdir: 'Teams会议纪要',
};
let settings = { ...DEFAULTS };

async function loadSettings() {
  const s = await chrome.storage.local.get('settings');
  settings = { ...DEFAULTS, ...(s.settings || {}) };
  if (!PROVIDERS[settings.provider]) settings.provider = 'anthropic';
}

// ---------- 服务商设置 ----------
for (const [id, p] of Object.entries(PROVIDERS)) {
  const o = document.createElement('option');
  o.value = id;
  o.textContent = p.name;
  $('provider').appendChild(o);
}

// 对话框里临时的各服务商配置（点保存才写回 settings）
let draft = {};

function fillProviderFields(id) {
  const p = PROVIDERS[id];
  const saved = draft[id] || {};
  $('baseUrl').value = saved.baseUrl ?? p.baseUrl;
  $('apiKey').value = saved.apiKey ?? '';
  $('model').value = saved.model ?? p.model;
  $('apiKey').placeholder = p.noKey ? '可留空' : '';
  $('keyHint').textContent = p.keyHint || '';
  $('baseUrl').readOnly = false;
  $('apiTestOut').textContent = '';
  const dl = $('modelList');
  dl.innerHTML = '';
  for (const m of saved.modelList || p.models || []) {
    const o = document.createElement('option');
    o.value = m;
    dl.appendChild(o);
  }
}

function stashProviderFields() {
  const id = $('provider').dataset.current;
  if (!id) return;
  draft[id] = {
    ...(draft[id] || {}),
    baseUrl: $('baseUrl').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
  };
}

$('provider').addEventListener('change', () => {
  stashProviderFields();
  $('provider').dataset.current = $('provider').value;
  fillProviderFields($('provider').value);
});

function draftSettings() {
  stashProviderFields();
  const id = $('provider').value;
  return { ...settings, provider: id, ...draft[id] };
}

$('fetchModels').addEventListener('click', async () => {
  const out = $('apiTestOut');
  out.textContent = '获取中…';
  try {
    const s = draftSettings();
    await ensureHostPermission(s);
    const models = await listModels(s);
    draft[s.provider].modelList = models;
    fillProviderFields(s.provider);
    out.textContent = models.length ? `拿到 ${models.length} 个模型，点模型框可以选` : '服务商没有返回模型列表，请手动填';
  } catch (e) {
    out.textContent = '获取失败：' + e.message;
  }
});

$('testApi').addEventListener('click', async () => {
  const out = $('apiTestOut');
  out.textContent = '测试中…';
  try {
    const s = draftSettings();
    await ensureHostPermission(s);
    const t0 = Date.now();
    const { text } = await callLLM(s, {
      system: '你是连接测试。',
      prompt: '只回复两个字：成功',
      maxTokens: 50,
      effort: 'low',
    });
    out.textContent = `连接正常（${((Date.now() - t0) / 1000).toFixed(1)} 秒）：${text.trim().slice(0, 20)}`;
  } catch (e) {
    out.textContent = '连接失败：' + e.message;
  }
});

// 预设服务商的域名已经在 manifest 里授权；自定义地址要用户点一下同意访问那个域名
async function ensureHostPermission(s) {
  const url = s.baseUrl || providerOf(s).baseUrl;
  if (!url) return;
  let origin;
  try {
    origin = new URL(url).origin + '/*';
  } catch {
    throw new Error('接口地址格式不对');
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return;
  const ok = await chrome.permissions.request({ origins: [origin] });
  if (!ok) throw new Error(`没有允许访问 ${new URL(url).host}`);
}

function openSettings() {
  draft = JSON.parse(JSON.stringify(settings.perProvider || {}));
  draft[settings.provider] = {
    ...(draft[settings.provider] || {}),
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
  };
  $('provider').value = settings.provider;
  $('provider').dataset.current = settings.provider;
  fillProviderFields(settings.provider);
  $('targetLang').value = settings.targetLang;
  $('profile').value = settings.profile;
  $('translateOn').checked = settings.translateOn;
  $('micOn').checked = settings.micOn;
  $('autoExport').checked = settings.autoExport;
  $('downloadsSubdir').value = settings.downloadsSubdir;
  document.querySelector(`input[name=saveMode][value=${settings.saveMode}]`).checked = true;
  showFolderName();
  $('settings').showModal();
}

async function showFolderName() {
  const h = await getFolder();
  $('folderName').textContent = h ? h.name : '还没选';
}

$('pickFolder').addEventListener('click', async () => {
  try {
    await pickFolder();
    document.querySelector('input[name=saveMode][value=folder]').checked = true;
    showFolderName();
  } catch (e) {
    if (e.name !== 'AbortError') alert('选文件夹失败：' + e.message);
  }
});

$('settings').addEventListener('close', async () => {
  if ($('settings').returnValue !== 'save') return;
  settings = {
    ...pickProvider(),
    targetLang: $('targetLang').value.trim() || DEFAULTS.targetLang,
    profile: $('profile').value.trim(),
    translateOn: $('translateOn').checked,
    micOn: $('micOn').checked,
    autoExport: $('autoExport').checked,
    saveMode: document.querySelector('input[name=saveMode]:checked')?.value || 'downloads',
    downloadsSubdir: safeName($('downloadsSubdir').value) || DEFAULTS.downloadsSubdir,
  };
  if (settings.saveMode === 'folder' && !(await getFolder())) {
    settings.saveMode = 'downloads';
    setStatus('没选文件夹，先存到下载目录', true);
  }
  await chrome.storage.local.set({ settings });
  refreshFolderBanner();
  loadBgFile();
  if ($('status').classList.contains('err')) return;
  setStatus('设置已保存');
});
$('settingsBtn').addEventListener('click', openSettings);

function pickProvider() {
  const s = draftSettings();
  const perProvider = {};
  for (const [id, v] of Object.entries(draft)) perProvider[id] = { baseUrl: v.baseUrl, apiKey: v.apiKey, model: v.model };
  return { provider: s.provider, baseUrl: s.baseUrl, apiKey: s.apiKey, model: s.model, perProvider };
}

// 点保存那一下顺便申请访问自定义接口域名（必须在点击里申请）
$('saveSettings').addEventListener('click', () => {
  ensureHostPermission(draftSettings()).catch((e) => setStatus(e.message, true));
});

// ---------- 背景资料（人名、岗位、术语） ----------
let bgLocal = ''; // 侧栏里写的，存在本机
let bgFile = ''; // Obsidian 文件夹里「会议背景资料.md」的内容

function backgroundText() {
  return [bgFile.trim(), bgLocal.trim()].filter(Boolean).join('\n\n').slice(0, 90000);
}

async function loadBgFile() {
  const r = await readBackgroundFile();
  const bgFolder = await getBgFolder();
  $('bgFolderName').textContent = bgFolder ? bgFolder.name : `没选（用纪要文件夹里的 ${BG_FILE}）`;
  $('clearBgFolder').hidden = !bgFolder;
  const info = $('bgFileInfo');
  const list = $('bgFileList');
  list.innerHTML = '';
  if (r?.text != null) {
    bgFile = r.text;
    info.textContent =
      `已读取「${r.source}」里 ${r.files.length} 个文件，共 ${r.text.length} 字` +
      (r.skipped ? `；超出上限没读的 ${r.skipped} 个` : '');
    info.className = 'small';
    for (const f of r.files) {
      const li = document.createElement('li');
      li.textContent = `${f.path}（${f.chars} 字）`;
      list.appendChild(li);
    }
  } else {
    bgFile = '';
    info.className = 'small muted';
    if (!r) info.textContent = '还没选背景资料文件夹，只用下面框里的内容。';
    else if (r.missing) info.textContent = `「${r.source}」里没有 ${BG_FILE}，只用下面框里的内容。`;
    else info.textContent = `读不到背景资料：${r.error}。在侧栏点一下授权后会自动重读。`;
  }
}

$('pickBgFolder').addEventListener('click', async () => {
  try {
    await pickBgFolder();
    await loadBgFile();
    refreshFolderBanner();
  } catch (e) {
    if (e.name !== 'AbortError') setStatus('选文件夹失败：' + e.message, true);
  }
});
$('reloadBg').addEventListener('click', () => loadBgFile());
$('clearBgFolder').addEventListener('click', async () => {
  await clearBgFolder();
  loadBgFile();
  refreshFolderBanner();
});

let bgSaveTimer = null;
$('bgText').addEventListener('input', () => {
  bgLocal = $('bgText').value;
  clearTimeout(bgSaveTimer);
  bgSaveTimer = setTimeout(() => chrome.storage.local.set({ bgLocal }), 500);
});

function appendBg(text) {
  const cur = $('bgText').value.trimEnd();
  $('bgText').value = (cur ? cur + '\n\n' : '') + text.trim() + '\n';
  $('bgText').dispatchEvent(new Event('input'));
}

$('bgImport').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  appendBg(await f.text());
  e.target.value = '';
  setStatus(`已导入 ${f.name}`);
});

$('bgSpeakers').addEventListener('click', () => {
  const known = backgroundText();
  const names = [...new Set(lines.map((l) => l.speaker).filter(Boolean))].filter((n) => !known.includes(n));
  if (!names.length) return setStatus(lines.length ? '本场发言人都已经在背景资料里了' : '还没有字幕');
  appendBg('# 人员（待补岗位）\n' + names.map((n) => `${n} — `).join('\n'));
  setStatus(`加了 ${names.length} 个发言人，在每行「—」后面补上岗位`);
});

function aiReady() {
  return !!settings.model && (!!settings.apiKey || !needsKey(settings));
}

function claude(opts) {
  const bg = backgroundText();
  const background = bg
    ? `以下是用户提供的背景资料，可能包括人名岗位、术语，以及会前准备的事实、数据、进度、口径和立场。` +
      '字幕是语音识别的，人名和术语常被听错，据此纠正拼写、统一译名；提到人时可注明岗位。' +
      '给用户建议回答时，优先用资料里的具体事实和数据作答，口径和立场与资料保持一致；资料和字幕里都没有的不要编，留占位符让用户填。' +
      `\n<背景资料>\n${bg}\n</背景资料>`
    : '';
  return callLLM(settings, { ...opts, background });
}

// ---------- 状态栏 ----------
let captionsVisible = null;
function setStatus(text, isErr = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('err', isErr);
}
function captionHint() {
  if (captionsVisible === false) setStatus('没看到实时字幕：在 Teams 会议里「更多 → 语言和语音 → 打开实时字幕」');
  else if (captionsVisible === true) setStatus('正在读取实时字幕');
}

// ---------- Tab 切换 ----------
document.querySelectorAll('nav button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x === b));
    b.classList.remove('ping');
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  })
);

// ---------- 字幕 ----------
// line: { id, speaker, text, ts, updatedAt, firstAt, tr, trFor, segs }
// meeting 是侧栏正在显示的这场会，lines 和 byId 跟着它走。换场时整个换掉，旧的那场照样在生成纪要。
const store = createMeetingStore(chrome.storage.local);
let meeting = newMeeting();
let lines = meeting.lines;
const byId = new Map();
const endedIds = new Set(); // 已经结束的会里的字幕，晚到的更新不算新会
const exportingMeetings = new Set();
const noteCache = new WeakMap(); // 每场会的分段笔记

function showMeeting(m) {
  meeting = m;
  lines = m.lines;
  byId.clear();
  lines.forEach((l) => byId.set(l.id, l));
  asks.clear();
  $('summaryOut').innerHTML = md(m.summary || '');
  $('replyOut').innerHTML = '';
  renderAll();
  store.setCurrent(m.id);
}

// 上一场已经结束、现在又有新会：换一份新记录
function ensureOpenMeeting() {
  if (meeting.ended) showMeeting(newMeeting());
}

const STALE_MS = 15 * 60000;
let restoredAt = 0;

function upsertCaption(m) {
  let l = byId.get(m.id);
  if (!l) {
    if (endedIds.has(m.id)) return;
    // 侧栏关着的时候上一场已经开完了，恢复出来的旧字幕不能和这场混在一起
    if (restoredAt && lines.length && m.ts - lines.at(-1).ts > STALE_MS) finishMeeting();
    restoredAt = 0;
    ensureOpenMeeting();
  }
  const now = Date.now();
  if (!l) {
    l = { id: m.id, speaker: m.speaker, text: m.text, ts: m.ts, firstAt: now, updatedAt: now, tr: '', trFor: '' };
    lines.push(l);
    byId.set(l.id, l);
  } else {
    l.text = m.text;
    if (m.speaker) l.speaker = m.speaker;
    l.updatedAt = now;
  }
  if (!meeting.ended) meeting.saved = false; // 存过之后又有人说话，要再存
  renderLine(l);
  saveSoon();
}

const linesEl = $('lines');
function renderLine(l) {
  if (byId.get(l.id) !== l) return; // 上一场的，不在屏幕上了
  const nearBottom = linesEl.parentElement.scrollHeight - linesEl.parentElement.scrollTop - linesEl.parentElement.clientHeight < 80;
  let el = document.getElementById('L' + l.id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'line';
    el.id = 'L' + l.id;
    el.innerHTML = '<div class="who"></div><div class="orig"></div><div class="tr"></div>';
    linesEl.appendChild(el);
  }
  const time = new Date(l.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  el.querySelector('.who').textContent = `${l.speaker || '某人'} · ${time}`;
  el.querySelector('.orig').textContent = l.text;
  const tr = el.querySelector('.tr');
  const stale = settings.translateOn && l.trFor !== l.text;
  tr.textContent = l.tr || (stale ? '…' : '');
  tr.classList.toggle('pending', stale);
  $('empty').style.display = lines.length ? 'none' : '';
  if (nearBottom) linesEl.parentElement.scrollTop = linesEl.parentElement.scrollHeight;
}

function renderAll() {
  linesEl.innerHTML = '';
  lines.forEach((l) => {
    renderLine(l);
    if (l.suggest) renderSuggest(l);
  });
  $('empty').style.display = lines.length ? 'none' : '';
}

// 存到本机，侧栏关掉再开不丢
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return; // 一直有人说话时也要每隔一会儿存一次
  saveTimer = setTimeout(() => {
    saveTimer = null;
    store.save(meeting).catch((e) => setStatus('字幕没存到本机：' + e.message, true));
  }, 2000);
}

// ---------- 实时翻译 ----------
// 字幕会一个词一个词地涨。按句切开，说完的句子翻一次就不再翻；没说完的等它停 1.2 秒。
let translating = false;
async function translateTick() {
  if (translating || !settings.translateOn || !aiReady()) return;
  const now = Date.now();
  const all = [...[...exportingMeetings].filter((m) => m !== meeting).flatMap((m) => m.lines), ...lines];
  const batch = [];
  for (const l of all) {
    if (l.trFor === l.text) continue;
    const settled = now - l.updatedAt > 1200;
    const todo = pendingSentences(l, settled);
    if (!todo.length && settled) {
      applyTranslations(l, {}); // 识别改回了翻过的句子，直接用现成的译文
      renderLine(l);
    }
    for (const text of todo) if (batch.length < 10) batch.push({ l, text });
  }
  if (!batch.length) return;
  const first = batch[0];
  const list = lines.includes(first.l) ? lines : all;
  const firstIdx = list.indexOf(first.l);
  const context = list.slice(Math.max(0, firstIdx - 6), firstIdx).map((l) => `${l.speaker || '某人'}: ${l.text}`);
  const said = first.l.text.slice(0, Math.max(0, first.l.text.indexOf(first.text))).trim();
  if (said) context.push(`${first.l.speaker || '某人'}: ${said}`);

  translating = true;
  try {
    const prompt = [
      context.length ? '前文（仅供理解，不要翻译）：\n' + context.join('\n').slice(-1500) + '\n' : '',
      '需要翻译的字幕：',
      ...batch.map((b, i) => `[${i + 1}] ${b.l.speaker || '某人'}: ${b.text}`),
    ].join('\n');
    const { text } = await claude({
      system:
        `你是会议同传。把 Teams 实时字幕翻译成${settings.targetLang}。字幕是语音识别自动生成的，可能有错词，按说话人的本意翻得自然口语化。` +
        `已经是${settings.targetLang}的就原样输出。每条输入输出一行，格式严格为「[编号] 译文」，不要带说话人，不要任何别的内容。`,
      prompt,
      maxTokens: 4000,
      effort: 'low',
    });
    const map = new Map();
    for (const row of text.split('\n')) {
      const m = row.match(/^\s*\[(\d+)\]\s*(.*)$/);
      if (m) map.set(Number(m[1]), m[2].trim());
    }
    const byLine = new Map();
    batch.forEach((b, i) => {
      if (!byLine.has(b.l)) byLine.set(b.l, {});
      byLine.get(b.l)[b.text] = map.get(i + 1) ?? ''; // 模型漏了这条就别反复重试
    });
    for (const [l, translated] of byLine) {
      applyTranslations(l, translated);
      renderLine(l);
    }
    saveSoon();
    if (captionsVisible) captionHint();
  } catch (e) {
    setStatus('翻译失败：' + e.message, true);
    await new Promise((r) => setTimeout(r, 5000));
  } finally {
    translating = false;
  }
}
setInterval(translateTick, 800);

function transcriptText(list = lines) {
  return list
    .map((l) => {
      const t = new Date(l.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      return `[${t}] ${l.speaker || '某人'}: ${l.text}`;
    })
    .join('\n');
}

// ---------- 简单 Markdown 渲染 ----------
function esc(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
function md(src) {
  const out = [];
  let inList = false;
  for (const raw of src.split('\n')) {
    let line = esc(raw).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    const h = line.match(/^(#{1,3})\s+(.*)/);
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
    if (li) {
      if (!inList) out.push('<ul>');
      inList = true;
      out.push(`<li>${li[1]}</li>`);
      continue;
    }
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
    if (h) out.push(`<h3>${h[2]}</h3>`);
    else if (line.trim()) out.push(`<p>${line}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('');
}

async function streamInto(el, btn, opts) {
  btn && (btn.disabled = true);
  el.classList.remove('muted');
  el.innerHTML = '<p class="muted">思考中…</p>';
  try {
    const o = typeof opts === 'function' ? await opts((t) => (el.innerHTML = `<p class="muted">${esc(t)}</p>`)) : opts;
    const { text, complete } = await completeText(claude, { ...o, onText: (t) => (el.innerHTML = md(t)) });
    const full = complete ? text : `${text}\n\n${INCOMPLETE}`;
    el.innerHTML = md(full);
    return full;
  } catch (e) {
    el.innerHTML = `<p class="muted">出错了：${esc(e.message)}</p>`;
  } finally {
    btn && (btn.disabled = false);
  }
}

// ---------- 总结 ----------
const INCOMPLETE = '（内容太长，模型没能写完，后面可能有遗漏。可以换个输出更长的模型再试。）';

// 总结和纪要共用：太长的会先分段记笔记
function materialOf(m, onProgress) {
  if (!noteCache.has(m)) noteCache.set(m, new Map());
  return meetingMaterial(claude, {
    rows: transcriptText(m.lines).split('\n'),
    limit: transcriptLimit(settings),
    lang: settings.targetLang,
    cache: noteCache.get(m),
    onProgress,
  });
}

async function summarize() {
  if (!lines.length) return setStatus('还没有字幕可以总结', true);
  const m = meeting;
  const text = await streamInto($('summaryOut'), $('summaryBtn'), async (progress) => {
    const material = await materialOf(m, (i, n) => progress(`会比较长，正在整理第 ${i} / ${n} 段…`));
    return {
      system:
        `你是会议记录员。根据会议实时字幕（语音识别生成，可能有错词）用${settings.targetLang}写总结。` +
        '按这几个小标题输出，没有内容的小标题省略：## 主题、## 要点、## 已做的决定、## 待办（谁做什么、何时）、## 还没定的问题。' +
        '只写字幕里有依据的内容，不要编。简洁，每条一行。',
      prompt: `${material.label}：\n${material.text}`,
      maxTokens: 8000,
      effort: 'medium',
    };
  });
  if (text) m.summary = text;
}
$('summaryBtn').addEventListener('click', summarize);

let autoTimer = null;
$('autoSummary').addEventListener('change', (e) => {
  clearInterval(autoTimer);
  if (e.target.checked) {
    summarize();
    autoTimer = setInterval(summarize, 5 * 60 * 1000);
  }
});

// ---------- 建议回答 ----------
// 我是谁、我的立场、要不要自动：存在本机
let me = { myNames: '', stance: '', autoReply: false };
const myAliases = () =>
  me.myNames
    .split(/[,，、;；]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
const isMe = (speaker) => !!speaker && myAliases().some((a) => speaker.toLowerCase().includes(a.toLowerCase()));
const mentionsMe = (text) => myAliases().some((a) => text.toLowerCase().includes(a.toLowerCase()));
const asks = createAskQueue();

function saveMe() {
  chrome.storage.local.set({ me });
}
$('myNames').addEventListener('input', () => {
  me.myNames = $('myNames').value;
  saveMe();
});
$('myStance').addEventListener('input', () => {
  me.stance = $('myStance').value;
  saveMe();
});
$('autoReply').addEventListener('change', () => {
  me.autoReply = $('autoReply').checked;
  if (me.autoReply && !myAliases().length) setStatus('先填「我在 Teams 里的名字」，才能分清谁在问你', true);
  // 打开时之前的字幕不再回头处理，只看之后的
  lines.forEach((l) => asks.skip(l));
  saveMe();
});
$('pickSpeaker').addEventListener('focus', () => {
  const sel = $('pickSpeaker');
  const names = [...new Set(lines.map((l) => l.speaker).filter(Boolean))];
  sel.innerHTML = '<option value="">从发言人选…</option>' + names.map((n) => `<option>${esc(n)}</option>`).join('');
});
$('pickSpeaker').addEventListener('change', () => {
  const n = $('pickSpeaker').value;
  if (!n) return;
  const cur = myAliases();
  if (!cur.includes(n)) $('myNames').value = [...cur, n].join(', ');
  $('myNames').dispatchEvent(new Event('input'));
  $('pickSpeaker').value = '';
});

function replySystem(auto) {
  const who = myAliases().length ? `用户在会议里的名字是：${myAliases().join(' / ')}。` : '';
  const common =
    '回答用会议正在使用的语言写，口语化、能直接念出来，每个不超过 3 句；' +
    `每个回答下面用${settings.targetLang}附一行意思说明。回答要符合用户的立场，守住立场里的底线，但语气专业得体。` +
    '不知道的事实不要编，用占位符如 [日期] [数量] 让用户自己填。';
  if (auto) {
    return (
      `你在会议中实时帮用户应对提问。${who}` +
      '看「最新这句话」：如果它不是在问用户、请用户回应，或者用户不需要接话（比如在问别人、只是陈述、用户刚已经回答过），' +
      '只输出 NO_REPLY_NEEDED，别的什么都不要写。' +
      `否则先用一行 **${settings.targetLang}** 写「谁 · 在问什么」，然后给 3 个不同取向的回答，标号 1-3，` +
      '取向写在【】里（比如【直接回答】【先确认再答复】【委婉推回】，按场合选）。' +
      common
    );
  }
  return (
    `你在会议中帮用户想下一句怎么说。${who}先用一句话判断：刚才有没有人在问用户问题、在问什么。` +
    '然后给 3 个不同取向的建议回答（比如：直接回答 / 争取时间或追问 / 委婉推回），取向写在【】里。' +
    common
  );
}

function replyPrompt(recent, extra) {
  return (
    (settings.profile ? `我的身份背景：${settings.profile}\n\n` : '') +
    (me.stance.trim() ? `我在这场会上的立场 / 目标：${me.stance.trim()}\n\n` : '') +
    (meeting.summary ? `会议目前的总结：\n${meeting.summary}\n\n` : '') +
    `最近的对话：\n${transcriptText(recent)}` +
    (extra ? `\n\n${extra}` : '')
  );
}

$('replyBtn').addEventListener('click', () => {
  if (!lines.length) return setStatus('还没有字幕', true);
  const hint = $('replyHint').value.trim();
  streamInto($('replyOut'), $('replyBtn'), {
    system: replySystem(false),
    prompt: replyPrompt(lines.slice(-40), hint ? `我的想法：${hint}` : ''),
    maxTokens: 6000,
    effort: 'medium',
  });
});

// ---------- 有人问我时自动生成 ----------
let autoBusy = false;
async function autoReplyTick() {
  if (!me.autoReply || !myAliases().length || !aiReady()) return;
  asks.scan(lines, Date.now(), { isMe, mentionsMe }); // 模型忙的时候也照样登记
  if (autoBusy) return;
  const now = Date.now();
  const item = asks.next(now);
  if (!item) return;
  const target = item.line;
  const earlier = target.suggest || '';

  autoBusy = true;
  // 排队等过的话，后面几句也带上，模型能看出用户是不是已经自己答了
  const from = Math.max(0, lines.indexOf(target) - 29);
  let shown = false;
  try {
    const { text } = await claude({
      system: replySystem(true),
      prompt: replyPrompt(
        lines.slice(from),
        `最新这句话（${target.speaker || '某人'}说的）：${item.text}`
      ),
      maxTokens: 3000,
      effort: 'low',
      onText: (t) => {
        const s = t.trimStart();
        if (s.length < 16 || s.startsWith('NO_REPLY')) return; // 先等开头，判断是不是「不需要回答」
        shown = true;
        target.suggest = t;
        renderSuggest(target);
      },
    });
    const s = text.trim();
    if (!s || s.startsWith('NO_REPLY')) {
      target.suggest = earlier; // 同一条字幕前面给过的建议还留着
      renderSuggest(target);
      return;
    }
    target.suggest = s;
    renderSuggest(target);
    $('replyOut').classList.remove('muted');
    $('replyOut').innerHTML = md(s);
    const replyTab = document.querySelector('nav button[data-tab=reply]');
    if (!replyTab.classList.contains('active')) replyTab.classList.add('ping');
    saveSoon();
  } catch (e) {
    if (shown) target.suggest += `\n\n（生成中断：${e.message}）`;
    else if (item.mention) asks.retry(item); // 点了名的再试一次
    renderSuggest(target);
    setStatus('自动建议回复失败：' + e.message, true);
  } finally {
    autoBusy = false;
  }
}
setInterval(autoReplyTick, 700);

// 在「实时翻译」里那句话下面显示建议回复
function renderSuggest(l) {
  if (byId.get(l.id) !== l) return;
  const el = document.getElementById('L' + l.id);
  if (!el) return;
  let card = el.querySelector('.suggest');
  if (!l.suggest) return card?.remove();
  if (!card) {
    card = document.createElement('div');
    card.className = 'suggest';
    card.innerHTML = '<div class="head">建议回复<span class="spacer"></span><button class="ghost">收起</button></div><div class="md"></div>';
    card.querySelector('button').addEventListener('click', (e) => {
      card.classList.toggle('collapsed');
      e.target.textContent = card.classList.contains('collapsed') ? '展开' : '收起';
    });
    el.appendChild(card);
    linesEl.parentElement.scrollTop = linesEl.parentElement.scrollHeight;
  }
  card.querySelector('.md').innerHTML = md(l.suggest);
}

// ---------- 帮我说 ----------
$('sayInput').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  const want = $('sayInput').value.trim();
  if (!want) return;
  streamInto($('sayOut'), null, {
    system:
      '把用户用中文写的意思，改成适合在这场会议里直接说出口的话。用会议正在使用的语言（看不出来就用英文）。' +
      '给 2 个版本：一个简短直接，一个更礼貌正式。每个版本单独一行，前面标「简短：」「正式：」，不要别的解释。',
    prompt:
      (lines.length ? `最近的对话（帮你判断语言和语气）：\n${transcriptText(lines.slice(-15))}\n\n` : '') +
      `我想表达：${want}`,
    maxTokens: 2000,
    effort: 'low',
  });
});

// ---------- 录音 ----------
let recording = false;
let recStartedAt = 0;
function setRec(on, startedAt) {
  recording = on;
  recStartedAt = startedAt || 0;
  $('recBtn').classList.toggle('on', on);
  $('recLabel').textContent = on ? '停止录音' : '录音';
  if (!on) $('recTime').textContent = '';
}
setInterval(() => {
  if (!recording) return;
  const s = Math.floor((Date.now() - recStartedAt) / 1000);
  $('recTime').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}, 500);

const TEAMS_RE = /^https:\/\/(teams\.microsoft\.com|teams\.live\.com|teams\.cloud\.microsoft)\//;

$('recBtn').addEventListener('click', async () => {
  $('recBtn').disabled = true;
  try {
    if (recording) {
      await chrome.runtime.sendMessage({ type: 'rec-stop' });
      setRec(false);
      setStatus('正在保存录音…');
      return;
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !TEAMS_RE.test(tab.url || '')) {
      setStatus('请先切到 Teams 会议的标签页再点录音', true);
      return;
    }
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (e) {
      setStatus('拿不到标签页声音：先点一下浏览器工具栏里的插件图标，再点录音。（' + e.message + '）', true);
      return;
    }
    const r = await chrome.runtime.sendMessage({ type: 'rec-start', streamId, mic: settings.micOn });
    if (!r?.ok) throw new Error(r?.error || '未知错误');
    setRec(true, r.startedAt);
    recMeeting = meeting;
    setStatus(r.note || '正在录音。请记得告知参会者。', !!r.note);
  } catch (e) {
    setStatus('录音失败：' + e.message, true);
  } finally {
    $('recBtn').disabled = false;
  }
});

// ---------- 会议纪要导出 ----------
let teamsTabId = null;
let inCall = false;
let exportQueue = Promise.resolve();
let recMeeting = null; // 正在录音的那场会

function cleanTitle(t) {
  // Teams 标签页标题形如「会议名 | Microsoft Teams」
  return safeName((t || '').replace(/\s*[|｜]\s*Microsoft Teams.*$/i, '').replace(/^\(\d+\)\s*/, ''));
}

async function fillTitle(m) {
  if (m.title || teamsTabId == null) return;
  m.title = cleanTitle((await chrome.tabs.get(teamsTabId).catch(() => null))?.title);
}

async function buildMinutes(m) {
  const { lines } = m;
  await loadBgFile();
  const start = new Date(lines[0].ts);
  const end = new Date(lines[lines.length - 1].ts);
  const mins = Math.max(1, Math.round((end - start) / 60000));
  const speakers = [...new Set(lines.map((l) => l.speaker).filter(Boolean))];
  if (m === meeting) await fillTitle(m);
  const title = m.title || 'Teams 会议';

  let minutes = '';
  if (aiReady()) {
    try {
      const material = await materialOf(m, (i, n) => setStatus(`会比较长，正在整理第 ${i} / ${n} 段…`));
      const r = await completeText(claude, {
        system:
          `你是会议记录员，根据 Teams 会议实时字幕（语音识别生成，可能有错词）用${settings.targetLang}写正式会议纪要。` +
          '按这几个二级标题输出，没有内容的省略：## 摘要（3-5 句）、## 讨论要点、## 决定、## 待办（谁 / 做什么 / 何时）、## 未决问题。' +
          '只写字幕里有依据的内容，不要编，人名保留原文。不要输出一级标题和会议基本信息。' +
          '最后加一节 ## 新出现的人员：列出背景资料里没有的发言人或被提到的人，每行「名字 — 从会上能看出的岗位或职责（看不出就写「待确认」）」，方便用户补进背景资料；都已经有就省略这一节。',
        prompt: `会议：${title}\n参会发言人：${speakers.join('、') || '未知'}\n\n${material.label}：\n${material.text}`,
        maxTokens: 16000,
        effort: 'medium',
      });
      minutes = r.text;
      if (!r.complete || !material.complete) minutes += `\n\n${INCOMPLETE}`;
      m.summary = minutes;
    } catch (e) {
      minutes = `（AI 纪要生成失败：${e.message}。下面的字幕原文已完整保存。）`;
    }
  } else {
    minutes = '（没配置 AI 服务，只保存了字幕原文。）';
  }

  const fmt = (d) => d.toLocaleString('zh-CN', { hour12: false });
  const body =
    `# ${title}\n\n` +
    `- 时间：${fmt(start)} – ${end.toLocaleTimeString('zh-CN', { hour12: false })}（约 ${mins} 分钟）\n` +
    `- 发言人：${speakers.join('、') || '未知'}\n\n` +
    `${minutes}\n\n---\n\n## 字幕原文与翻译\n\n` +
    lines
      .map((l) => {
        const t = new Date(l.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
        return `**${l.speaker || '某人'}** ${t}\n${l.text}\n${l.tr && l.tr !== l.text ? '> ' + l.tr + '\n' : ''}`;
      })
      .join('\n');

  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}_${pad(start.getHours())}${pad(start.getMinutes())}`;
  return { body, fileName: `${stamp}_${safeName(title) || '会议纪要'}.md` };
}

// 一场一场排队存，上一场没存完又散会也不会漏
function exportMinutes(m, opts) {
  exportingMeetings.add(m);
  exportQueue = exportQueue.then(() => runExport(m, opts));
  return exportQueue;
}

async function runExport(m, { auto }) {
  $('exportBtn').disabled = true;
  try {
    setStatus(auto ? '会议结束了，正在生成会议纪要…' : '正在生成会议纪要…');
    const count = m.lines.length;
    const { body, fileName } = await buildMinutes(m);
    const r = await saveText(fileName, body, settings);
    if (m.ended || m.lines.length === count) m.saved = true;
    await store.save(m);
    if (m === meeting) $('summaryOut').innerHTML = md(m.summary || '');
    refreshFolderBanner();
    setStatus(r.fallback ? `文件夹授权过期，这次存到了 ${r.where}` : `会议纪要已保存：${r.where}`, r.fallback);
    // 已经存好，侧栏腾给下一场会用（记录还在本机）。这期间下一场已经开始的话，不动它
    if (auto && m === meeting) showMeeting(newMeeting());
  } catch (e) {
    setStatus('保存会议纪要失败：' + e.message + '（字幕还在，可以点「导出」再试）', true);
  } finally {
    exportingMeetings.delete(m);
    $('exportBtn').disabled = exportingMeetings.size > 0;
  }
}

$('exportBtn').addEventListener('click', async () => {
  // 在点击里先把文件夹权限要好，生成完纪要后就能直接写
  if (settings.saveMode === 'folder') await ensureFolderPermission();
  const older = (await store.unsaved()).filter((m) => m.id !== meeting.id && ![...exportingMeetings].some((x) => x.id === m.id));
  if (!lines.length && !older.length) return setStatus('没有内容可导出', true);
  if (older.length) {
    const names = older.map((m) => `${new Date(m.startedAt).toLocaleString('zh-CN', { hour12: false })} ${m.title || 'Teams 会议'}`);
    const also = confirm(`之前还有 ${older.length} 场会没存纪要，一起存吗？\n\n${names.join('\n')}\n\n选「取消」以后不再问。`);
    for (const m of older) {
      if (also) exportMinutes(m, { auto: false });
      else store.save({ ...m, skipped: true });
    }
  }
  if (lines.length) exportMinutes(meeting, { auto: false });
});

// 指定文件夹的写权限：浏览器重启或插件更新后会失效，必须用户点一下才能重新拿到。
// 所以侧栏里任何一次点击都顺手要一下；还没拿到时显示一个提示条。
async function refreshFolderBanner() {
  const names = await foldersNeedingPermission(settings.saveMode);
  $('folderBanner').hidden = !names.length;
  if (names.length) $('folderBanner').textContent = `点这里授权文件夹「${names.join('」「')}」（存纪要 / 读背景资料要用）`;
}
document.addEventListener(
  'click',
  async (e) => {
    if (e.target.closest('#pickBgFolder, #pickFolder')) return; // 选文件夹本身会授权
    if (!(await foldersNeedingPermission(settings.saveMode)).length) return;
    await ensureFolderPermission();
    refreshFolderBanner();
    loadBgFile();
  },
  true
);

// 这场会到此为止：之后的字幕算下一场
function finishMeeting() {
  const m = meeting;
  if (m.ended || !m.lines.length) return;
  m.ended = true;
  m.lines.forEach((l) => endedIds.add(l.id));
  if (m.lines.length < 3) m.skipped = true; // 误入、试麦，不值得出纪要
  store.save(m);
  if (settings.autoExport && !m.skipped) exportMinutes(m, { auto: true });
}

function onMeetingEnded() {
  if (!inCall) return;
  inCall = false;
  // 会开完了录音也停掉，存到纪要旁边
  if (recording) {
    recMeeting ||= meeting;
    chrome.runtime.sendMessage({ type: 'rec-stop' }).catch(() => {});
    setRec(false);
  }
  finishMeeting();
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === teamsTabId) onMeetingEnded();
});

$('clearBtn').addEventListener('click', async () => {
  if (!confirm('清空本场的字幕、翻译和总结？（录音文件不受影响）')) return;
  lines.forEach((l) => endedIds.add(l.id));
  const old = meeting;
  old.deleted = true; // 正在生成的纪要存完后不要又写回来
  const next = newMeeting();
  next.title = old.ended ? '' : old.title;
  showMeeting(next);
  await store.remove(old.id);
});

// ---------- 消息 ----------
// 录音和纪要存在同一个地方，文件名用同样的「日期_时间_会议名」开头
async function saveRecording({ url, startedAt }) {
  const blob = await (await fetch(url)).blob();
  const m = recMeeting || meeting;
  recMeeting = null;
  await fillTitle(m);
  return saveRecordingFile(blob, startedAt, m.title);
}

async function saveRecordingFile(blob, startedAt, title) {
  const d = new Date(startedAt || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const r = await saveText(`${stamp}_${safeName(title) || 'Teams会议'}_录音.webm`, blob, settings);
  refreshFolderBanner();
  setStatus(r.fallback ? `文件夹授权过期，录音存到了 ${r.where}` : `录音已保存：${r.where}`, r.fallback);
  return r.where;
}

// 浏览器崩了或被强退，没来得及存成文件的录音，下次打开侧栏时补存。
// 锁还被录音页拿着的说明正在录或正在存，不碰。
async function recoverRecordings() {
  for (const id of await listRecordings()) {
    await navigator.locks.request(lockName(id), { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      const chunks = await readChunks(id);
      if (chunks.length) {
        const blob = new Blob(chunks.map((c) => c.blob), { type: 'audio/webm' });
        const where = await saveRecordingFile(blob, id, '中断的录音');
        setStatus(`上次没存完的录音补存好了：${where}`);
      }
      await removeRecording(id);
    });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'rec-save') {
    saveRecording(msg).then(
      (where) => sendResponse({ saved: true, where }),
      (e) => {
        setStatus('录音存到指定位置失败，改存下载目录：' + e.message, true);
        sendResponse({ saved: false });
      }
    );
    return true;
  }
  if (sender?.tab?.id != null && (msg.type === 'caption' || msg.type === 'call-state')) teamsTabId = sender.tab.id;
  if (msg.type === 'call-state') {
    if (msg.inCall) {
      inCall = true;
      ensureOpenMeeting();
      if (msg.title) meeting.title = cleanTitle(msg.title);
      loadBgFile(); // 每场会开始时重读，Obsidian 里刚改的也能用上
    } else {
      onMeetingEnded();
    }
    return;
  }
  if (msg.type === 'caption') {
    if (!inCall) inCall = true; // 有字幕就说明在会上（防止漏掉「入会」信号）
    if (captionsVisible !== true) {
      captionsVisible = true;
      captionHint();
    }
    upsertCaption(msg);
  } else if (msg.type === 'caption-status') {
    captionsVisible = msg.captionsVisible;
    captionHint();
  } else if (msg.type === 'rec-state') {
    setRec(msg.recording, msg.startedAt);
  }
});

// ---------- 启动 ----------
(async () => {
  await loadSettings();
  const last = await store.loadCurrent();
  if (last && !(last.ended && (last.saved || last.skipped))) {
    showMeeting(last);
    restoredAt = Date.now();
  } else {
    showMeeting(meeting); // 新的一场也要登记成「当前」，中途重开侧栏才找得回来
  }
  refreshFolderBanner();
  const { me: savedMe } = await chrome.storage.local.get('me');
  me = { ...me, ...(savedMe || {}) };
  $('myNames').value = me.myNames;
  $('myStance').value = me.stance;
  $('autoReply').checked = me.autoReply;
  lines.forEach((l) => asks.skip(l)); // 恢复出来的旧字幕不再触发
  const { bgLocal: saved } = await chrome.storage.local.get('bgLocal');
  bgLocal = saved || '';
  $('bgText').value = bgLocal;
  loadBgFile();

  const r = await chrome.runtime.sendMessage({ type: 'rec-status' }).catch(() => null);
  if (r?.recording) setRec(true, r.startedAt);
  recoverRecordings().catch((e) => setStatus('上次中断的录音没能补存：' + e.message, true));

  if (!aiReady()) {
    setStatus('先点右上角「设置」选 AI 服务商、填 API Key');
    openSettings();
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && TEAMS_RE.test(tab.url || '')) {
    chrome.tabs.sendMessage(tab.id, { type: 'ping-captions' }).catch(() => {
      setStatus('这个 Teams 页面是插件装好之前打开的，刷新一下页面', true);
    });
  } else if (aiReady()) {
    setStatus('打开 Teams 网页版会议后，这里会自动出现字幕');
  }
  if (settings.autoExport) {
    const n = (await store.unsaved()).length;
    if (n) setStatus(`有 ${n} 场会的纪要没存成，点「导出」补存`, true);
  }
})();
