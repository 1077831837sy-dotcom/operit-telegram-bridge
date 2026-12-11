# operit-telegram-bridge

把手机上的 Operit AI（本地 HTTP 服务）接到 Telegram 的一个小桥。你在 TG 里发一句话，它转给 Operit 那个长期对话，再把回复原样发回 TG。没有公网 IP、没有回调域名、没有 webhook，全程长轮询。

## 它怎么工作

```
Telegram 用户 ──getUpdates 长轮询──> bridge.mjs ──POST /api/web/chats/<id>/messages/stream──> Operit（同一台设备/内网）
      ^                                   │                                                    │
      └──────── sendMessage ──────────────┴────────────────── assistant_delta / done ──────────┘
```

- 只用 Telegram Bot API 的 `getUpdates`，**不需要 webhook、不需要端口映射**。
- Operit 侧用的是本地 Web API（默认 `http://127.0.0.1:8094`），SSE 流式返回，桥把 `assistant_delta` 拼起来。
- 第一个跟 bot 说话的人会被自动记住为唯一允许的 chat_id，其余一律忽略。

## 细节（用久了会遇到的）

- **首条消息即绑定**：`state.json` 里没有 `allowChatId` 时，谁先说话就绑谁，并回一句提示。想换人，删 `state.json` 重来。
- **思考过程过滤**：`clean()` 会剥掉 `<think>...</think>` 和 `<tool_xxx>...</tool_xxx>` 块，只发正文。
- **90 秒超时 + 严格补发**：Operit 一次回复超过 90 秒就断流，桥会记下这条请求发出时的最后一条消息序号，再去 `GET /api/web/chats/<id>/messages?limit=10` 只看序号更大的消息。如果这中间有别的东西插进来（你在 Operit 窗口自己说了话、或另一端回了别的），它就放弃补发，直接回你一句"这条没跑起来，operit 那边报了错。"——宁可报错，也不把别人的回复串给你。
- **curl 兜底**：部分网络下 Node 的 `fetch` 连 Telegram 会莫名失败（`ipv4first` 也救不了），失败自动切到 `curl` 子进程重发。
- **按空行分段**：回复里有空行就拆成多条消息发出，段间停 400ms；单段超过 3800 字才继续按换行切。
- 状态只存在两个本地文件：`state.json`（offset / allowChatId / pending）、`bridge.log`。

## 跑起来

```bash
npm i            # 无依赖，仅占位
cp .env.example .env   # 填三个值
node --env-file=.env bridge.mjs
```

需要：

1. 一个 Telegram bot token（找 @BotFather）。
2. 一台能跑 Operit 的设备，且 Operit 的本地 Web 服务开着。
3. Operit 的 API token，以及要接的那个对话的 chat id（Operit 里能看到）。

常用命令：

- `/id` 回当前 chat_id
- `/start` 回一句"在"

## 配置

| 变量 | 说明 |
| --- | --- |
| `TG_TOKEN` | Telegram bot token |
| `OPERIT_BASE` | Operit 地址，默认 `http://127.0.0.1:8094` |
| `OPERIT_TOKEN` | Operit API token |
| `OPERIT_CHAT_ID` | 要接的那个对话 id |

## 长期跑

`systemd` 或 `pm2` 都行，核心是一句话：保持 `node bridge.mjs` 活着。它自己会重连，出错只写日志不退出。

## 语音

这个仓库只管文字。语音条是单独的一块：把回复文本交给 GPT-SoVITS 合成，转 opus 后 `sendVoice` 发出去，代码在 [operit-voice](https://github.com/1077831837sy-dotcom/operit-voice)。需要自备显卡机器上的 GPT-SoVITS 服务、一段参考音频和对应原文，以及一个能访问到的地址（Tailscale / NPS / 局域网）。

## 安全

- `.env`、`state.json`、`bridge.log` 都在 `.gitignore` 里，别提交。
- 桥本身没有鉴权，只靠 `allowChatId` 认人。别把它暴露到公网。
- bot token 泄露等于别人能冒充你的 bot，泄露了就去 BotFather `/revoke`。

MIT
