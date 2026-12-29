// 在真浏览器内核里跑插件的真实文件，模拟连开两场会。chrome.* 和 AI 接口是替身，Teams 页面是假的。
// 用法：CHROME=/path/to/chrome-headless-shell npm run test:browser（约半分钟）
// 两段互不依赖，各开一个浏览器同时跑；单跑一段：node tests/browser.mjs meetings 或 recording
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const PART = process.argv[2];
if (!PART) {
  const codes = await Promise.all(
    ['meetings', 'recording'].map((p) => new Promise((r) => spawn(process.execPath, [import.meta.filename, p], { stdio: 'inherit' }).on('exit', r)))
  );
  process.exit(codes.every((c) => c === 0) ? 0 : 1);
}

const ROOT = path.resolve(import.meta.dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function shim(role) {
  const bus = (top.bus ||= { on: [], downloads: [], removed: [] });
  const TAB = { id: 7, url: 'https://teams.microsoft.com/v2/', get title() { return top.meetTitle; } };
  const send = (msg, from) =>
    new Promise((resolve, reject) => {
      const rest = bus.on.filter((l) => l.role !== from && l.role !== 'meet');
      let open = false;
      for (const l of rest) if (l.fn(structuredClone(msg), from === 'meet' ? { tab: TAB } : {}, resolve) === true) open = true;
      if (!open) setTimeout(() => (rest.length ? resolve() : reject(new Error('no receiver'))), 0);
    });
  const evt = () => ({ addListener() {}, removeListener() {} });
  const read = () => JSON.parse(localStorage.store || '{}');
  const changed = (top.changed ||= new Set());
  window.chrome = {
    runtime: { id: 'x', sendMessage: (m) => send(m, role), onMessage: { addListener: (fn) => bus.on.push({ role, fn }) }, onInstalled: evt(), getContexts: async () => [1] },
    sidePanel: { setPanelBehavior: async () => {} },
    offscreen: { createDocument: async () => {} },
    tabs: { query: async () => [TAB], get: async () => TAB, onRemoved: evt(), sendMessage: async (_i, m) => bus.on.filter((l) => l.role === 'meet').forEach((l) => l.fn(m)) },
    tabCapture: { getMediaStreamId: async () => 's' },
    permissions: { contains: async () => true },
    storage: { local: {
      get: async (k) => Object.fromEntries([].concat(k).filter((x) => x in read()).map((x) => [x, read()[x]])),
      set: async (o) => void (localStorage.store = JSON.stringify({ ...read(), ...o })),
      remove: async (k) => { const s = read(); delete s[k]; localStorage.store = JSON.stringify(s); },
    } },
    downloads: {
      onChanged: { addListener: (f) => changed.add(f), removeListener: (f) => changed.delete(f) },
      download: async ({ url, filename }) => {
        const id = bus.downloads.length + 1;
        const blob = await (await fetch(url)).blob();
        bus.downloads.push({ filename, size: blob.size, text: /md$/.test(filename) ? await blob.text() : '' });
        setTimeout(() => changed.forEach((f) => f({ id, state: { current: 'complete' } })), 50);
        return id;
      },
    },
  };
  if (role === 'offscreen') {
    navigator.mediaDevices.getUserMedia = async () => {
      const c = new AudioContext(), o = c.createOscillator(), d = c.createMediaStreamDestination();
      o.connect(d); o.start();
      return d.stream;
    };
  }
}

const translated = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/v1/chat/completions') {
    let raw = '';
    for await (const c of req) raw += c;
    const [{ content: system }, { content: prompt }] = JSON.parse(raw).messages;
    let text = '## 摘要\n纪要内容';
    if (system.includes('会议同传')) {
      const rows = [...prompt.split('需要翻译的字幕：')[1].matchAll(/^\[(\d+)\] (.*)$/gm)];
      translated.push(...rows.map((m) => m[2]));
      text = rows.map((m) => `[${m[1]}] 译${m[1]}`).join('\n');
      await wait(800);
    } else if (system.includes('实时帮用户应对提问')) {
      await wait(1500);
      text = /deliver/.test(prompt.split('最新这句话')[1]) ? '**Bob · 问交付时间**\n1. 【直接回答】 By [date].' : 'NO_REPLY_NEEDED';
    } else await wait(5000);
    return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  }
  const role = { '/sidepanel.html': 'panel', '/offscreen.html': 'offscreen', '/background.html': 'background', '/meet.html': 'meet' }[url.pathname];
  const html = (b) => (res.setHeader('content-type', 'text/html'), res.end(b));
  if (url.pathname === '/') return html(`<script>var meetTitle='A';for(const p of ['background','offscreen','meet','sidepanel']){document.write('<iframe style="width:420px;height:700px" id='+p+' src=/'+p+'.html></iframe>')}</script>`);
  const inject = role && `<script>(${shim})('${role}')</script>`;
  if (role === 'background') return html(`${inject}<script type=module src=background.js></script>`);
  if (role === 'meet') return html(`<body>${inject}<script src=content.js></script>`);
  const f = path.join(ROOT, path.normalize(url.pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) return res.writeHead(404).end();
  if (role) return html(fs.readFileSync(f, 'utf8').replace(/<meta charset="utf-8">/, `$&${inject}`));
  res.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/css');
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://localhost:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tma-'));
const chrome = spawn(process.env.CHROME, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required', '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let failed = null;
try {
  const ws = await new Promise((ok, bad) => {
    let s = '';
    chrome.stderr.on('data', (d) => ((s += d), (d = s.match(/ws:\/\/[^:]+:(\d+)/)) && ok(d[1])));
    chrome.on('exit', () => bad(new Error('浏览器没起来：' + s)));
  });
  const page = (await (await fetch(`http://127.0.0.1:${ws}/json`)).json()).find((t) => t.type === 'page');
  const sock = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (sock.onopen = r));
  let n = 0;
  const waiting = new Map();
  const errors = [];
  sock.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) waiting.get(m.id)(m);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const cdp = (method, params = {}) => new Promise((r) => (waiting.set(++n, r), sock.send(JSON.stringify({ id: n, method, params }))));
  const js = async (expression) => {
    const { result } = await cdp('Runtime.evaluate', { expression: `(async()=>{const P=id=>document.getElementById(id)?.contentDocument;${expression}})()`, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception.description);
    return result.result.value;
  };
  const until = async (what, expr, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await js(`return ${expr}`)) return;
    throw new Error(`等不到：${what}；状态栏：${await js("return P('sidepanel')?.getElementById('status')?.textContent")}`);
  };
  const caption = (id, who, text) =>
    js(`const d=P('meet');let e=d.getElementById('${id}');if(!e){e=d.createElement('div');e.id='${id}';e.dataset.tid='closed-caption-message';e.innerHTML='<b data-tid=author></b><i data-tid=closed-caption-text></i>';d.body.append(e)}e.children[0].textContent=${JSON.stringify(who)};e.children[1].textContent=${JSON.stringify(text)}`);
  const hangup = (on) => js(`const d=P('meet');d.getElementById('hangup-button')?.remove();if(${on}){const b=d.createElement('button');b.id='hangup-button';d.body.append(b)}`);
  const panel = () => js("return P('sidepanel').getElementById('lines').textContent");
  const files = () => js('return bus.downloads');
  const ok = (s) => console.log('✔ ' + s);

  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Page.navigate', { url: origin + '/background.js' });
  await wait(500);
  await js(`localStorage.store=JSON.stringify({settings:{provider:'ollama',baseUrl:'${origin}/v1',model:'fake'},me:{myNames:'Li Wei',stance:'',autoReply:true}})`);
  await cdp('Page.navigate', { url: origin });
  await wait(1500);

  await hangup(true);
  if (PART === 'meetings') {
    await js("P('sidepanel').getElementById('recBtn').click()");
    let text = '';
    for (let i = 0; i < 40; i++) {
      text += ` word${i}${i % 10 === 9 ? '.' : ''}`;
      await caption('a1', 'Bob', text);
      await wait(150);
    }
    await caption('a2', 'Bob', 'The schedule looks tight.');
    await wait(3500);
    await caption('a2', 'Bob', 'The schedule looks tight. Li Wei, when can you deliver?');
    await caption('a3', 'Ann', 'Sounds good to me.');
    await until('建议回复', "P('sidepanel').querySelector('.suggest')?.textContent.includes('问交付时间')");
    ok('停顿后被点名，出了建议回复');
    await until('翻译完', "!P('sidepanel').querySelector('.tr.pending')");
    assert.equal(new Set(translated).size, translated.length);
    ok(`说完的句子没有重复翻译（共 ${translated.length} 句）`);

    await hangup(false);
    await wait(4000);
    await hangup(true);
    await wait(9000);
    assert.equal((await files()).length, 0);
    ok('「离开」按钮消失 4 秒又回来，没有当成散会');

    await hangup(false);
    await until('开始生成纪要', "P('sidepanel').getElementById('exportBtn').disabled");
    await js("meetTitle='B';P('meet').title='B'");
    await hangup(true);
    await caption('b1', 'Eve', 'Second meeting starts here.');
    await until('上一场纪要', "bus.downloads.some(d=>d.filename.endsWith('.md'))");
    await wait(2500);
    const [md] = (await files()).filter((f) => f.filename.endsWith('.md'));
    assert.ok(md.text.includes('Li Wei, when can you deliver?') && !md.text.includes('Second meeting'));
    const shown = await panel();
    assert.ok(shown.includes('Second meeting') && !shown.includes('schedule'));
    const index = await js('return JSON.parse(localStorage.store).meetingIndex');
    assert.deepEqual(index.map((m) => [m.saved, m.count]), [[true, 3], [false, 1]]);
    ok('连开两场：字幕各归各的，两场都留在本机');
    const rec = (await files()).find((f) => f.filename.endsWith('.webm'));
    assert.ok(rec.size > 10000);
    ok(`正常散会的录音存好了（${rec.size} 字节）`);

  } else {
    await caption('b1', 'Eve', 'Second meeting starts here.');
    await js("P('sidepanel').getElementById('recBtn').click()");
    await wait(12000);
    await cdp('Page.navigate', { url: 'about:blank' });
    await wait(500);
    await cdp('Page.navigate', { url: origin });
    await until('补存录音', "globalThis.bus?.downloads.some(d=>d.filename.includes('中断的录音')&&d.size>10000)");
    ok('录到一半页面没了，再打开时补存了录音');
    assert.ok((await panel()).includes('Second meeting'));
    ok('没开完的那场字幕也还在');
  }
  assert.deepEqual(errors, []);
} catch (e) {
  failed = e;
} finally {
  const gone = new Promise((r) => chrome.once('exit', r));
  if (chrome.exitCode == null) (chrome.kill(), await gone);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  server.close();
}
if (failed) {
  console.error('✘', failed.message);
  process.exit(1);
}
process.exit(0);
