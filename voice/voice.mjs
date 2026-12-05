// voice.mjs — 把一段文字合成语音，当成 Telegram 语音条（voice message）发出去。
// 依赖：ffmpeg（PATH 里能找到）、一个跑着 GPT-SoVITS api_v2 的服务。
// 用法：
//   node voice/voice.mjs "我在呢，你讲，我听得见。"
//   node voice/voice.mjs "早点睡" <chat_id>
// 作为模块：
//   import { maybeVoice } from './voice/voice.mjs';
//   await maybeVoice(replyText, { chatId, force: true });

import fs from 'node:fs';
import { spawn } from 'node:child_process';

const need = (k) => {
  const v = process.env[k];
  if (!v) throw new Error('缺环境变量 ' + k);
  return v;
};

const CFG = {
  tgToken: () => need('TG_TOKEN'),
  ttsBase: (process.env.TTS_BASE || 'http://127.0.0.1:9880').replace(/\/+$/, ''),
  refAudio: () => need('TTS_REF_AUDIO'),      // 参考音频路径，服务器的绝对路径
  promptText: () => need('TTS_PROMPT_TEXT'),  // 参考音频里说的那句原话
  textLang: process.env.TTS_TEXT_LANG || 'yue',
  promptLang: process.env.TTS_PROMPT_LANG || 'yue',
  splitMethod: process.env.TTS_SPLIT || 'cut5',
  timeoutMs: Number(process.env.TTS_TIMEOUT_MS || 200000),
  maxChars: Number(process.env.VOICE_MAX_CHARS || 60),
  ffmpeg: process.env.FFMPEG || 'ffmpeg',
};

let vseq = 0;

function runFfmpeg(args) {
  return new Promise((res, rej) => {
    const p = spawn(CFG.ffmpeg, args);
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg exit ' + c + ' ' + err.slice(-200)))));
    p.on('error', rej);
  });
}

export async function probeTts() {
  try {
    await fetch(CFG.ttsBase + '/', { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

export async function synthVoice(text) {
  const q = new URLSearchParams({
    text,
    text_lang: CFG.textLang,
    ref_audio_path: CFG.refAudio(),
    prompt_lang: CFG.promptLang,
    prompt_text: CFG.promptText(),
    text_split_method: CFG.splitMethod,
    media_type: 'wav',
    streaming_mode: 'false',
  });
  const r = await fetch(CFG.ttsBase + '/tts?' + q.toString(), { signal: AbortSignal.timeout(CFG.timeoutMs) });
  if (!r.ok) throw new Error('tts http ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return Buffer.from(await r.arrayBuffer());
}

export async function sendVoiceNote(chatId, oggBuf) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('voice', new Blob([oggBuf], { type: 'audio/ogg' }), 'v.ogg');
  const r = await fetch('https://api.telegram.org/bot' + CFG.tgToken() + '/sendVoice', {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(40000),
  });
  const j = await r.json();
  if (!j.ok) throw new Error('sendVoice ' + JSON.stringify(j).slice(0, 150));
  return j;
}

// 截短：长回复只念开头到句号为止，60 字以内。念连串代码/纯英文没意义，直接跳过。
export function pickSpoken(text, max = CFG.maxChars) {
  let t = String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/#\s*voice\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  if (t.length > max * 3) {
    const parts = t.split(/(?<=[。！？!?；;])/);
    let acc = '';
    for (const p of parts) { if ((acc + p).length > max) break; acc += p; }
    t = (acc || t.slice(0, max)).trim();
  } else if (t.length > max) {
    t = t.slice(0, max);
  }
  if (!/[\u4e00-\u9fa5]/.test(t)) return '';
  return t;
}

export async function maybeVoice(text, { chatId, force = false, bankDir = '' } = {}) {
  const to = chatId || process.env.TG_CHAT_ID;
  if (!to) throw new Error('没有 chat_id');
  // 默认只在明确要求时出声；想每条都念就设 VOICE_ALWAYS=1
  if (!force && process.env.VOICE_ALWAYS !== '1') return false;
  const t = pickSpoken(text);
  if (!t) return false;

  if (!(await probeTts())) {
    // TTS 不通时退到预录句子库（可选）：bankDir 里放 01_xxx.wav，文件名前缀随便排
    if (bankDir && fs.existsSync(bankDir)) {
      const f = fs.readdirSync(bankDir).filter((n) => n.endsWith('.wav'))[0];
      if (f) {
        const fp = bankDir + '/' + f;
        const op = '/tmp/tgb_' + process.pid + '_' + ++vseq + '.ogg';
        try {
          await runFfmpeg(['-y', '-loglevel', 'error', '-i', fp, '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1', op]);
          await sendVoiceNote(to, fs.readFileSync(op));
          return true;
        } finally { try { fs.unlinkSync(op); } catch {} }
      }
    }
    return false;
  }

  const wav = await synthVoice(t);
  const id = process.pid + '_' + ++vseq;
  const wp = '/tmp/tgv_' + id + '.wav';
  const op = '/tmp/tgv_' + id + '.ogg';
  try {
    fs.writeFileSync(wp, wav);
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', wp, '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1', op]);
    await sendVoiceNote(to, fs.readFileSync(op));
    return true;
  } finally {
    try { fs.unlinkSync(wp); } catch {}
    try { fs.unlinkSync(op); } catch {}
  }
}

// 直接跑：node voice/voice.mjs "文本" [chat_id]
const isMain = process.argv[1] && process.argv[1].endsWith('voice.mjs');
if (isMain) {
  const [text, chatId] = process.argv.slice(2);
  if (!text) {
    console.error('用法: node voice/voice.mjs "要说的话" [chat_id]');
    process.exit(1);
  }
  maybeVoice(text, { chatId, force: true })
    .then((ok) => { console.log(ok ? 'VOICE OK' : 'VOICE SKIP（TTS 不通或文本不可念）'); process.exit(ok ? 0 : 2); })
    .catch((e) => { console.error('VOICE FAIL ' + (e.message || e)); process.exit(1); });
}
