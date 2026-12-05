# voice —— 让桥用语音条回话

主仓库只做文字。这块单独拿出来：把要回的话丢给 GPT-SoVITS 合成 wav，用 ffmpeg 转成 Telegram 认的 opus，再 `sendVoice` 发出去。对面收到的是语音条，不是音频文件。

```
bridge 取回复文本 ─> voice.mjs ─GET /tts──> GPT-SoVITS api（吃显卡）
                        └─ffmpeg 转 opus 48k 单声道─> sendVoice ─> Telegram
```

## 要准备三样东西

**1. 一个能出声的 GPT-SoVITS 服务**

上游是 [RVC-Boss/GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)，用 `api_v2.py` 起服务，默认端口 9880，显存 6G 以上，纯 CPU 慢到不可用。起好后 `curl http://127.0.0.1:9880/` 能连通就行。

**2. 一段参考音频 + 它说的那句话**

3～10 秒干净人声，wav。`TTS_REF_AUDIO` 填这个文件在 **TTS 那台机器上** 的路径，`TTS_PROMPT_TEXT` 填音频里说的原文，一个字都别差。音色相似度基本由这一步决定。

**3. 一个 bridge 能访问到的地址**

最容易卡在这里：TTS 在显卡机器上，bridge 可能在别处。

- **Tailscale**（最省事）：两边都装，直接填 `http://100.x.x.x:9880`。
- **NPS / frp**（自己搭穿透）：公网服务器跑服务端，把家里的 9880 映射出去，填公网地址。NPS 是带 Web 面板的 nps/npc，frp 更裸但配置简单，二选一。
- **同局域网**：`http://192.168.x.x:9880`。

家用宽带 IP 会变，别写死裸 IP，用 Tailscale 或域名。

## 配置

```bash
TG_TOKEN=123456:ABC-your-bot-token
TG_CHAT_ID=123456789            # 也可以命令行传
TTS_BASE=http://127.0.0.1:9880
TTS_REF_AUDIO=/abs/path/ref.wav
TTS_PROMPT_TEXT=参考音频里说的那句原话
TTS_TEXT_LANG=yue               # zh / yue / en / ja ...
TTS_PROMPT_LANG=yue
VOICE_MAX_CHARS=60
VOICE_ALWAYS=1                  # 不加就只在明确要求时出声
```

## 跑

```bash
node --env-file=.env voice/voice.mjs "我在呢，你讲，我听得见。"
# VOICE OK
```

接进主流程：

```js
import { maybeVoice } from './voice/voice.mjs';
await maybeVoice(reply, { chatId, force: /#\s*voice/i.test(reply) });
```

## 坑

- **必须转 opus 48k 单声道**，直接发 wav 会被当文件。参数照抄 `-c:a libopus -b:a 48k -ar 48000 -ac 1`。
- **`/tts` 很慢**，首次加载模型能到一两分钟，超时按 200 秒给，别按默认 30 秒。
- **长文本不要整段念**，脚本会截到第一个句号为止、默认 60 字；纯英文和代码块直接跳过。
- **端口别混**：api_v2 默认 9880，网上不少教程写的 9881 是自己改过的，以你实际启动日志为准。
- **TTS 不通时**：`bankDir` 里可以放几个预录 wav 兜底，没有就静默跳过，不报错、不影响文字回复。
- **变调**：慢速播放（rubberband 之类）会有明显回音感，别用，宁可原速。
