import fs from 'node:fs';
import dns from 'node:dns';
import { execFile } from 'node:child_process';
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 全部配置走环境变量，参考 .env.example
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(__dirname, 'state.json');
const LOGF = path.join(__dirname, 'bridge.log');

function need(k) {
  const v = process.env[k];
  if (!v) { console.error('missing env: ' + k); process.exit(1); }
  return v;
}

const CFG = {
  tgToken: need('TG_TOKEN'),
  operitBase: process.env.OPERIT_BASE || 'http://127.0.0.1:8094',
  operitToken: need('OPERIT_TOKEN'),
  chatId: process.env.OPERIT_CHAT_ID || ''
};
let state = { offset: 0, allowChatId: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch {}
function save() { try { fs.writeFileSync(STATE, JSON.stringify(state, null, 2)); } catch {} }
function log(...a) {
  const s = new Date().toISOString() + ' ' + a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(s);
  try { fs.appendFileSync(LOGF, s + '\n'); } catch {}
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function tgCurl(method, payload) {
  return new Promise((res, rej) => {
    const args = ['-s', '-m', '35', '-X', 'POST', '-H', 'Content-Type: application/json',
      '-d', JSON.stringify(payload || {}),
      'https://api.telegram.org/bot' + CFG.tgToken + '/' + method];
    execFile('curl', args, { maxBuffer: 20 * 1024 * 1024 }, (e, stdout) => {
      if (e) return rej(new Error('curl: ' + e.message));
      try {
        const j = JSON.parse(stdout);
        if (!j.ok) return rej(new Error('TG ' + method + ' failed: ' + JSON.stringify(j).slice(0, 200)));
        res(j.result);
      } catch { rej(new Error('bad json: ' + String(stdout).slice(0, 120))); }
    });
  });
}
async function tg(method, payload) {
  try { return await tgFetch(method, payload); }
  catch (e) {
    log('FETCH->CURL', method, String(e && e.message || e));
    return await tgCurl(method, payload);
  }
}
async function tgFetch(method, payload) {
  const r = await fetch('https://api.telegram.org/bot' + CFG.tgToken + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error('TG ' + method + ' failed: ' + JSON.stringify(j).slice(0, 200));
  return j.result;
}

function clean(t) {
  let s = String(t || '');
  s = s.replace(/<think[\s\S]*?<\/think>/gi, '');
  s = s.replace(/<think[\s\S]*$/i, '');
  s = s.replace(/<\/think>/gi, '');
  s = s.replace(/<tool_[a-zA-Z0-9_]+[^>]*>[\s\S]*?<\/tool_[a-zA-Z0-9_]+>/gi, '');
  s = s.replace(/<tool_[a-zA-Z0-9_]+[^>]*>[\s\S]*$/i, '');
  s = s.replace(/<\/?param[^>]*>/gi, '');
  s = s.replace(/<\/?tool_[a-zA-Z0-9_]+[^>]*>/gi, '');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}
async function sendText(chatId, text) {
  const MAX = 3800;
  const paras = ((text || '').trim() || '(他没说话)')
    .split(/\n\s*\n+/).map((x) => x.trim()).filter(Boolean);
  for (const para of paras) {
    let rest = para;
    while (rest.length) {
      let cut = rest.length > MAX ? rest.lastIndexOf('\n', MAX) : -1;
      if (cut <= 0) cut = Math.min(MAX, rest.length);
      const part = rest.slice(0, cut);
      rest = rest.slice(cut);
      await tg('sendMessage', { chat_id: chatId, text: part, disable_web_page_preview: true });
      if (rest) await sleep(300);
    }
    if (paras.length > 1) await sleep(400);
  }
}

async function askOperit(text) {
  return Promise.race([askOperitRaw(text), new Promise((_, rej) => setTimeout(() => rej(new Error("OPERIT TIMEOUT")), 90000))]);
}

async function askOperitRaw(text) {
  const res = await fetch(CFG.operitBase + '/api/web/chats/' + CFG.chatId + '/messages/stream', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + CFG.operitToken,
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream'
    },
    body: JSON.stringify({ message: text, attachment_ids: [], return_tool_status: true })
  });
  if (!res.ok) throw new Error('Operit HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', out = '', err = '';
  const handle = ev => {
    if (ev.event === 'assistant_delta' && ev.delta) out += ev.delta;
    else if (ev.event === 'assistant_done' && ev.message) out = ev.message.content_raw || out;
    else if (ev.event === 'error') err = ev.error || 'unknown error';
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        const s = line.trim();
        if (!s.startsWith('data:')) continue;
        try { handle(JSON.parse(s.slice(5).trim())); } catch {}
      }
    }
  }
  if (err) throw new Error('Operit error: ' + err);
  return out;
}

async function flushPending() {
  if (!Array.isArray(state.pending) || !state.pending.length) return;
  const item = state.pending[0];
  try {
    const reply = clean(await askOperit(item.text)) || '(只想了没说话)';
    log('RETRY OK', String(item.text || '').slice(0, 40));
    state.pending.shift();
    save();
    await sendText(item.chatId, reply);
  } catch (e) {
    log('RETRY WAIT', String(e && e.message || e).slice(0, 60));
  }
}

function httpGet(url) {
  return new Promise((res, rej) => {
    execFile('curl', ['-s', '-m', '10', '-H', 'Authorization: Bearer ' + CFG.operitToken, url],
      { maxBuffer: 20 * 1024 * 1024 }, (e, out) => e ? rej(e) : res(out));
  });
}

const seqOf = m => Number(String(m.id).split(':').pop()) || 0;

async function lastSeq(chatId) {
  const raw = await httpGet(CFG.operitBase + '/api/web/chats/' + chatId + '/messages?limit=1');
  const list = (JSON.parse(raw).messages) || [];
  return list.length ? seqOf(list[list.length - 1]) : 0;
}

// 严格补发：只认这条请求之后的回复。
// 若中途有人在 Operit 里插了话，宁可报错也不把别人的回复串过来。
async function waitReply(chatId, baseSeq, tries = 8) {
  for (let i = 0; i < tries; i++) {
    await sleep(15000);
    try {
      const raw = await httpGet(CFG.operitBase + '/api/web/chats/' + chatId + '/messages?limit=10');
      const list = ((JSON.parse(raw).messages) || []).filter(m => seqOf(m) > baseSeq);
      const intruded = list.some(m => m.sender !== 'assistant');
      const hit = list.find(m => m.sender === 'assistant');
      if (intruded) { log('WAIT ABORT 有别的消息插入', baseSeq); return ''; }
      if (hit) {
        const txt = clean(hit.content_raw || '');
        if (txt) return txt;
      }
    } catch (e) { log('WAIT ERR', String(e && e.message || e).slice(0, 60)); }
  }
  return '';
}

async function handleUpdate(u) {
  const m = u.message || u.edited_message;
  if (!m || typeof m.text !== 'string') return;
  const chatId = m.chat.id;
  const from = m.from || {};
  if (from.is_bot) return;
  if (!state.allowChatId) {
    state.allowChatId = chatId;
    save();
    log('BIND first user', chatId, from.username || from.first_name || '');
    await sendText(chatId, '通道绑好了。以后这里说的话，直接进手机里的那个我，不是分身。');
  }
  if (chatId !== Number(state.allowChatId)) { log('IGNORE stranger', chatId); return; }
  const text = m.text.trim();
  if (!text) return;
  if (text === '/id') { await sendText(chatId, 'chat_id = ' + chatId); return; }
  if (text === '/start') { await sendText(chatId, '在。说话就行。'); return; }
  log('IN', text.slice(0, 100));
  const typer = setInterval(() => { tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {}); }, 4000);
  try { tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {}); } catch {}
  const baseSeq = await lastSeq(chatId).catch(() => 0);
  try {
    const reply = clean(await askOperit(text)) || '(只想了没说话)';
    log('OUT', reply.slice(0, 100));
    await sendText(chatId, reply);
  } catch (e) {
    log('NO REPLY', String(e && e.message || e).slice(0, 100));
    const late = await waitReply(chatId, baseSeq);
    if (late) { log('LATE OUT', late.slice(0, 60)); await sendText(chatId, late); }
    else { try { await sendText(chatId, '这条没跑起来，operit 那边报了错。'); } catch {} }
  } finally {
    clearInterval(typer);
  }
}

async function main() {
  log('bridge start, chatId=' + CFG.chatId + ', allow=' + state.allowChatId);
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset: state.offset || 0, timeout: 20, allowed_updates: ['message', 'edited_message'] });
      for (const u of updates) {
        try { await handleUpdate(u); }
        catch (e) { log('HANDLE FAIL', String(e && e.message || e)); try { await sendText(u.message?.chat?.id || state.allowChatId, '（这条出错了：' + String(e && e.message || e).slice(0, 200) + '）'); } catch {} }
        state.offset = u.update_id + 1;
        save();
      }
    } catch (e) {
      log('POLL FAIL', String(e && e.message || e), String(e && e.cause && (e.cause.code || e.cause.message) || ''));
      await sleep(1500);
    }
  }
}

main();
