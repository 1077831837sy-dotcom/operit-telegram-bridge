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

## 环境要求

- Node.js 18 或更新。`fetch` 从 18 开始自带。
- `node --env-file=.env` 要 **Node 20.6+**。18 上用这条会报 unknown option，改成 `export $(grep -v '^#' .env | xargs) && node bridge.mjs`，或者用 `env TG_TOKEN=... node bridge.mjs`。
- `curl` 在 PATH 里。Node 的 fetch 连不上 Telegram 时，桥会自动切 curl 重发。

## 跑起来

```bash
npm i                  # 无依赖，仅占位
cp .env.example .env   # 填四个值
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

- `TG_TOKEN`：Telegram bot token。
- `OPERIT_BASE`：Operit 地址，默认 `http://127.0.0.1:8094`。
- `OPERIT_TOKEN`：Operit API token。
- `OPERIT_CHAT_ID`：要接的那个对话 id。

## 文件和日志

两个文件都落在 **`bridge.mjs` 所在目录**，跟你从哪个目录敲 `node` 没关系：

- `state.json`：`offset`（getUpdates 断点）、`allowChatId`（绑定的那个人）、`pending`。删掉它等于重置绑定，下个说话的人重新绑。
- `bridge.log`：一行一条，ISO 时间开头，`console.log` 也同时打到 stdout。

两个都在 `.gitignore` 里。跑着的时候不要去编辑器里改 `state.json`，桥每处理一条消息都会整份覆盖。

## 细节（用久了会遇到的）

- **首条消息即绑定**：`state.json` 里没有 `allowChatId` 时，谁先说话就绑谁，并回一句提示。想换人，删 `state.json` 重来。
- **思考过程过滤**：`clean()` 会剥掉 `<think>...</think>` 和 `<tool_xxx>...</tool_xxx>` 块，只发正文。
- **90 秒超时 + 严格补发**：Operit 一次回复超过 90 秒就断流，桥会记下这条请求发出时的最后一条消息序号，再去 `GET /api/web/chats/<id>/messages?limit=10` 只看序号更大的消息。如果这中间有别的东西插进来（你在 Operit 窗口自己说了话、或另一端回了别的），它就放弃补发，直接回你一句"这条没跑起来，operit 那边报了错。"——宁可报错，也不把别人的回复串给你。
- **curl 兜底**：部分网络下 Node 的 `fetch` 连 Telegram 会莫名失败（`ipv4first` 也救不了），失败自动切到 `curl` 子进程重发。
- **长消息切分**：超过 3800 字按换行切段发送。

## 长期跑

### 服务器 / 一直插电的机器

`systemd` 或 `pm2` 都行，核心是一句话：保持 `node bridge.mjs` 活着。它自己会重连，出错只写日志不退出。

### Android（跑 Operit 的那台手机）

这一块容易误判成"必须亮屏"。桥本身与屏幕无关，它只走网络。息屏掐掉的是"运行环境"，不是桥。

三层靠山，缺一层就会在某次息屏后失联：

1. 脱离终端会话。在 Operit 里开的终端，一关界面会话就断了，进程跟着走。用 nohup 让它挂到 init 上：

```bash
cd /path/to/operit-telegram-bridge
nohup node bridge.mjs >> bridge.log 2>&1 &
```

起来后确认父进程是 1，不是那个 shell：

```bash
ps -o pid,ppid,args -p <pid>
```

2. Operit 的前台服务得在。`com.ai.assistance.operit` 有一个 `AIForegroundService`，通知栏留着它就是留着命。验证：

```bash
dumpsys activity services com.ai.assistance.operit | grep -A2 AIForegroundService
```

要看到 `isForeground=true`。

3. 把 Operit 放进系统电池优化的白名单（"不受限制"/"允许后台活动"），并打开自启动。验证：

```bash
dumpsys deviceidle whitelist | grep operit
```

三层都在，息屏、锁屏、放一晚上都能收发。被省电策略清掉时的表现很单一：TG 发过去没有回应。重新 `nohup` 起一次就恢复；反复掉就去看厂商的省电/自启动设置，与桥的代码无关。

## 语音

这个仓库只管文字。语音条是单独的一块：把回复文本交给 GPT-SoVITS 合成，转 opus 后 `sendVoice` 发出去，代码在 [operit-voice](https://github.com/1077831837sy-dotcom/operit-voice)。需要自备显卡机器上的 GPT-SoVITS 服务、一段参考音频和对应原文，以及一个能访问到的地址（Tailscale / NPS / 局域网）。

## 安全

- `.env`、`state.json`、`bridge.log` 都在 `.gitignore` 里，别提交。
- 桥本身没有鉴权，只靠 `allowChatId` 认人。别把它暴露到公网。
- bot token 泄露等于别人能冒充你的 bot，泄露了就去 BotFather `/revoke`。

MIT
