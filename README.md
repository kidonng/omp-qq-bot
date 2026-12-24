# omp-qq-bot

将 [OMP (Oh My Pi)](https://omp.sh) 接入 [QQ 官方机器人平台 API v2](https://bot.q.qq.com/wiki/develop/api-v2/) 的桥接服务，基于 **Bun + TypeScript + Effect v4 + SQLite** 构建。

## 核心特性

- **私聊与群聊双场景**：通过 QQ 官方 WebSocket Gateway 接入 C2C 私聊与群聊，支持群聊“仅获取 @ 消息”“获取 @ 的最近 10 条”以及“获取群内全部消息”三种权限范围。
- **群全量消息本地滑动窗口**：在开启全量消息模式时，将允许群内的所有消息持久化至 SQLite 滑动窗口，按会话维护增量游标注入（带发言人昵称前缀），并基于 `ref_msg_idx` 自动还原引用消息的发言人与附件。
- **持久化会话与进程池管理**：SQLite 持久化会话绑定与工作区路径（不绑定 PID）；支持未绑定自动创建会话、空闲 OMP 进程自动回收、再次发消息时通过 `open_session` 透明恢复，以及 `MAX_WORKERS` 空闲淘汰。
- **实时反馈与流式控制**：
  - 工具调用前的中途（interim）助手消息即时推送，并按私聊/群聊分别设置配额上限。
  - 任务执行期间发送普通消息会实时 `steer` 引导当前轮次，也可使用 `/followup` 显式排入下一轮或 `/stop` 立即中止。
  - Outbox 异步投递、单调 `msg_seq`、被动回复过期转主动降级、Markdown/键盘被拒自动降级，以及 Markdown 代码块围栏安全分片（≤ 4000 字符）。
- **入站/出站图片与文件附件**：
  - **入站**：自动从 QQ CDN 带鉴权下载当前消息及引用消息附件（含 SSRF 校验），使用 `Bun.Image` 缩放内联图片以适配 OMP 1 MiB 帧上限，超预算与历史消息附件以本地路径注入，支持按天数自动清理。
  - **出站**：通过 OMP Host Tool `qq_send_media` 发送本地文件或 URL；支持腾讯云 COS 分片上传、可配置路径安全边界（默认限制在当前会话工作区与入站附件目录内），以及按文件大小分级（小文件同步回执、大文件预检后入 Outbox 后台上传）。
- **交互式工具支持（`--mode rpc-ui --no-ui`）**：
  - 支持 OMP `ask` 工具的 HTML `<form>` 逐题问答以及 `confirm` / `select` / `input` / `editor` 对话，同时保持扩展与审批无头运行。
  - 支持 QQ 原生 **Inline Keyboard** 按钮点击（`INTERACTION_CREATE` 实时 ACK 与白名单鉴权）和文本回复（编号 / 多选逗号 / 自定义 Other / `跳过` / `/cancel`）双模降级。
- **安全边界**：先鉴权去重再产生副作用；OMP 子进程默认过滤 `QQ_APP_ID`、`QQ_CLIENT_SECRET` 等敏感环境变量；禁止在聊天中收集 `password` / `secret` 类型敏感输入。

## 环境要求

- [Bun](https://bun.sh)（建议最新稳定版，支持 `Bun.Image` 与内置 SQLite）
- 已安装并配置好模型凭证的 [`omp`](https://omp.sh) CLI（建议创建独立 profile，如 `omp-qq-bot`）
- [QQ 开放平台](https://q.qq.com/) 机器人应用（获取 `AppID` 与 `AppSecret`）

## 快速开始

### 1. 安装依赖

```bash
bun install
```

### 2. 配置环境变量

复制模板并填入机器人凭证：

```bash
cp .env.example .env
```

编辑 `.env`（Bun 会自动加载根目录下的 `.env`，切勿提交该文件）：

```dotenv
QQ_APP_ID=你的AppID
QQ_CLIENT_SECRET=你的AppSecret
OMP_PROFILE=omp-qq-bot
```

> **如何获取 `QQ_ALLOWED_USERS` / `QQ_ALLOWED_GROUPS`？**
> 白名单默认留空（拒绝所有来信）。先启动服务并给机器人发一条私聊消息或在群里 `@` 机器人，服务端日志会打印被拒绝请求的 `user_openid` / `group_openid` / `member_openid`，填入 `.env` 后重启即可。

### 3. 启动服务

```bash
# 生产运行
bun run start

# 开发热重载
bun run dev
```

## 容器化隔离部署（推荐 Linux 服务器 / 开放群友）

如果你在 Linux 服务器部署，希望隔离宿主机权限与 Bot 凭证（保护宿主机免受误操作、防止 Agent 接触 `QQ_CLIENT_SECRET` 与 SQLite 数据库），仓库提供了**双容器 + Unix Socket 桥接**方案（无需挂载 `docker.sock`）：

- **`bot` 容器**（`oven/bun:1.5.0-slim`）：仅运行 `omp-qq-bot`，独占 QQ 凭证与 `/data`（SQLite / outbox），强制 `WORKSPACE_ALLOW_ANY_PATH=false`。
- **`agent` 容器**（`fedora:45` + `git` + [`mise`](https://mise.jdx.dev/) + 独立编译的 `omp-spawner`）：非 root（UID `1000`）、只读根文件系统、`cap_drop: [ALL]`、CPU/内存/PID 限额；`inbox` 以只读挂载（`/srv/inbox:ro`），并自动将沙箱环境与 `mise` 使用规范注入 `omp` 的 `--append-system-prompt`。
- **`omp` 本体由 `mise` 在持久化卷中管理**：镜像本身不打包 `omp` 二进制，首次启动自动 `mise use -g oh-my-pi@latest`，后续升级无需重建镜像。

### 1. 准备配置

```bash
cp .env.example .env
# 可选：通过环境变量配置模型 API Key（也可跳过，直接进容器交互式登录）
cp .env.agent.example .env.agent
```

### 2. 构建并启动

```bash
docker compose up -d --build
```

首次启动时 `agent` 容器会自动通过 `mise` 拉取最新版 `oh-my-pi` 并启动 Unix Socket 服务，`bot` 会在 `agent` 健康检查通过后自动启动。

### 3. 模型认证与日常运维

```bash
# 方式 A：在 .env.agent 中配置 ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY 等并重启 agent
docker compose up -d agent

# 方式 B：直接进入 agent 容器交互式配置/登录（凭据自动持久化到 agent_home 卷）
docker compose exec -it agent omp --profile omp-qq-bot

# 升级 omp（零镜像重建，新会话自动生效；遇 GitHub API 限流可临时加 -e GITHUB_TOKEN=...）
docker compose exec agent mise upgrade oh-my-pi

# 查看日志
docker compose logs -f bot agent
```

> **提示**：如服务器上还跑有内网敏感服务，可在宿主机防火墙限制 `agent` 容器网桥访问私网网段与云厂商元数据地址（`169.254.169.254`）。

## 聊天命令

在私聊中直接发送，或在群聊中 `@机器人 <命令>`：

| 命令                      | 说明                                                         |
| ------------------------- | ------------------------------------------------------------ |
| `/new [目录名或路径]`     | 在指定工作目录开启新 OMP 会话                                |
| `/resume [session_id]`    | 恢复最近一次或指定的 OMP 会话                                |
| `/close`                  | 关闭当前会话绑定（保留历史记录与工作区文件）                 |
| `/stop`                   | 中止当前运行中的任务、取消活动交互并清空排队                 |
| `/followup <消息>`        | 显式排入下一轮任务队列                                       |
| `/status`                 | 查看工作区、Session ID、OMP 进程、模型、上下文占用及运行状态 |
| `/model [provider/model]` | 查看可用模型或切换模型                                       |
| `/thinking [level]`       | 查看或切换思考等级                                           |
| `/compact [说明]`         | 压缩当前会话上下文                                           |
| `/help`                   | 显示命令帮助                                                 |

未识别的 `/` 命令（例如 OMP 原生斜杠命令或 `/skill:...`）会直接透传给 OMP 处理。

## 环境变量配置

完整默认值见 [`.env.example`](.env.example)。

### QQ 凭证与访问控制

| 变量                       | 默认值   | 说明                                                                   |
| -------------------------- | -------- | ---------------------------------------------------------------------- |
| `QQ_APP_ID`                | _(必填)_ | QQ 开放平台机器人 AppID                                                |
| `QQ_CLIENT_SECRET`         | _(必填)_ | QQ 开放平台机器人 AppSecret                                            |
| `QQ_ALLOWED_USERS`         | `""`     | 允许私聊的 `user_openid` 逗号列表（留空拒绝全部私聊）                  |
| `QQ_ALLOWED_GROUPS`        | `""`     | 允许服务的 `group_openid` 逗号列表（留空拒绝全部群聊）                 |
| `QQ_ALLOWED_GROUP_MEMBERS` | `""`     | 可选，限制允许触发机器人的 `member_openid`（留空表示允许群内所有成员） |

### QQ 消息与交互行为

| 变量                     | 默认值 | 说明                                                                                    |
| ------------------------ | ------ | --------------------------------------------------------------------------------------- |
| `QQ_MARKDOWN_SUPPORT`    | `true` | 是否以 Markdown（`msg_type=2`）发送回复，失败时自动降级为纯文本                         |
| `QQ_INLINE_KEYBOARD`     | `true` | 是否订阅 `INTERACTION`（`1 << 26`）并在交互提示中附带原生按钮；无按钮权限时设为 `false` |
| `QQ_C2C_TYPING`          | `true` | 私聊收到消息时发送“正在输入”状态提示                                                    |
| `QQ_C2C_INTERIM_LIMIT`   | `2`    | 私聊单轮最多立即发送的中途（interim）消息条数（`0` 表示关闭）                           |
| `QQ_GROUP_INTERIM_LIMIT` | `10`   | 群聊单轮最多立即发送的中途（interim）消息条数（`0` 表示关闭）                           |

### OMP 进程配置

| 变量                 | 默认值                       | 说明                                                                                |
| -------------------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| `OMP_BINARY`         | `omp`                        | OMP 可执行文件路径或命令名（本地直拉模式生效）                                      |
| `OMP_SPAWNER_SOCKET` | `""`                         | 可选，远程 `omp-spawner` Unix Socket 路径（双容器隔离部署时启用，留空走本地子进程） |
| `OMP_RPC_MODE`       | `rpc-ui`                     | RPC 启动模式（`rpc-ui` 或 `rpc`）                                                   |
| `OMP_NO_UI`          | `true`                       | 是否附加 `--no-ui`（配合 `rpc-ui` 仅启用工具 UI，保持扩展与审批无头）               |
| `OMP_PROFILE`        | `""`                         | 指定 OMP Profile（如 `omp-qq-bot`）                                                 |
| `OMP_EXTRA_ARGS`     | `""`                         | 附加给 OMP 的额外 CLI 参数                                                          |
| `OMP_ENV_DENY`       | `QQ_APP_ID,QQ_CLIENT_SECRET` | 启动本地 OMP 子进程时剥离的环境变量名列表                                           |

### 存储与工作池

| 变量                       | 默认值                          | 说明                                                           |
| -------------------------- | ------------------------------- | -------------------------------------------------------------- |
| `DATA_DIR`                 | `./data`                        | SQLite 数据库与出站媒体快照目录                                |
| `INBOUND_DIR`              | `${DATA_DIR}/attachments/inbox` | 可选，独立入站附件目录（容器部署中可单独以只读挂载给 `agent`） |
| `WORKSPACE_ROOT`           | `./workspaces`                  | 默认会话工作区根目录                                           |
| `WORKSPACE_ALLOW_ANY_PATH` | `true`                          | 设为 `false` 时限制 `/new` 只能在 `WORKSPACE_ROOT` 内创建会话  |
| `MAX_WORKERS`              | `8`                             | 允许同时存活的 OMP 进程上限（超限时淘汰最久空闲会话）          |
| `QUEUE_CAPACITY`           | `16`                            | 单会话待执行任务队列上限                                       |
| `IDLE_TIMEOUT_SECONDS`     | `1800`                          | 空闲 OMP 进程自动回收时间（秒，`0` 禁用）                      |

### 入站/出站媒体附件

| 变量                                   | 默认值     | 说明                                                                        |
| -------------------------------------- | ---------- | --------------------------------------------------------------------------- |
| `QQ_INBOUND_MAX_FILE_BYTES`            | `20971520` | 入站单文件最大下载体积（字节，默认 20 MiB）                                 |
| `QQ_INBOUND_MAX_INLINE_IMAGES`         | `4`        | 单轮最多内联给模型的图片数量                                                |
| `QQ_INBOUND_MAX_INLINE_BYTES`          | `665600`   | 单轮内联图片总预算（字节，适配 OMP 1 MiB stdin 帧上限）                     |
| `QQ_INBOUND_SINGLE_IMAGE_INLINE_BYTES` | `393216`   | 单张图片缩放后的目标字节预算                                                |
| `QQ_INBOUND_RETENTION_DAYS`            | `7`        | 入站附件本地保留天数（`0` 禁用自动清理）                                    |
| `QQ_OUTBOUND_ALLOW_ANY_PATH`           | `false`    | 设为 `true` 允许 `qq_send_media` 发送工作区外的任意本地文件                 |
| `QQ_OUTBOUND_SYNC_MAX_BYTES`           | `10485760` | 小于等于该大小（默认 10 MiB）同步上传发送；更大文件预检后入 Outbox 后台上传 |

### 群全量消息滑动窗口

| 变量                            | 默认值 | 说明                                     |
| ------------------------------- | ------ | ---------------------------------------- |
| `QQ_GROUP_CONTEXT_ENABLED`      | `true` | 是否启用群消息本地滑动窗口缓存与增量注入 |
| `QQ_GROUP_CONTEXT_MAX_MESSAGES` | `20`   | 单轮最多注入的增量历史群消息条数         |
| `QQ_GROUP_CONTEXT_STORE_LIMIT`  | `100`  | 每个群在 SQLite 中保留的最新消息上限     |
| `QQ_GROUP_CONTEXT_MAX_CHARS`    | `6000` | 注入群上下文的字符预算上限               |
| `QQ_GROUP_CONTEXT_TTL_SECONDS`  | `3600` | 参与上下文注入的历史消息最大时效（秒）   |

## QQ 开放平台配置建议

- **连接模式**：使用官方 WebSocket 长连接，无需配置公网 Webhook 回调。
- **群消息范围**：在群机器人设置中开启「获取群内全部消息」可获得最完整的发言人上下文与引用溯源体验；若仅开放「获取 @ 机器人的最近 10 条消息」或「仅获取 @ 机器人的消息」，桥接同样兼容。
- **按钮权限**：如果机器人在 QQ 开放平台未开通 Inline Keyboard / 互动事件权限，请将 `QQ_INLINE_KEYBOARD=false` 以避免网关返回 `4014` 错误；关闭后交互式工具会自动使用纯文本编号回复。
- **被动回复配额**：QQ 官方 API 对同一 `msg_id` 的被动回复存在 60 分钟有效期与次数上限（私聊 4 次、普通群 5 次、群主/管理员部署的机器人群聊 50 次）。若遇到配额不足，可调低 `QQ_C2C_INTERIM_LIMIT` / `QQ_GROUP_INTERIM_LIMIT`。

## 开发与验证

```bash
bun run format      # 代码格式化（bun fmt）
bun run lint        # 静态检查（bun lint --no-script）
bun run typecheck   # TypeScript 类型检查（bun check）
bun test            # 单元测试与真实 OMP RPC 集成测试
```

### 目录结构

```text
src/
├── config.ts             # Effect Config 环境变量加载
├── main.ts               # Effect Layer 装配与启动入口
├── db/
│   ├── client.ts         # SQLite 客户端与迁移
│   └── store.ts          # bindings / seen_messages / outbox / group_messages 持久化
├── qq/
│   ├── auth.ts           # AccessToken 单飞刷新管理
│   ├── schema.ts         # QQ Gateway / REST Schema 与消息解析
│   ├── keyboard.ts       # Inline Keyboard 构造与 INTERACTION_CREATE 解析
│   ├── rest.ts           # QQ REST API 客户端（含 /interactions ACK）
│   ├── upload.ts         # 腾讯云 COS 本地分片上传与 URL 上传
│   └── gateway.ts        # WebSocket 长连接、心跳看门狗与断线重连
├── media/
│   └── inbound.ts        # 入站附件鉴权下载、Bun.Image 缩放与清理
├── omp/
│   ├── protocol.ts         # OMP RPC v2 协议帧、Host Tool 与 Extension UI Schema
│   ├── frame-decoder.ts    # 严格 JSONL + rpc_chunk 分片重组器
│   ├── spawner-protocol.ts # 跨容器 Unix Socket 二进制帧协议
│   ├── spawner-server.ts   # agent 侧独立可编译的 Unix Socket spawner 服务端
│   ├── spawner-client.ts   # bot 侧 Unix Socket 进程传输层客户端
│   └── client.ts           # OMP 子进程/远程 spawner 生命周期与 RPC 客户端
└── bridge/
    ├── commands.ts         # 桥接斜杠命令解析
    ├── chunker.ts          # Markdown 围栏安全分片器
    ├── interactive.ts      # HTML <form> 解析与逐题交互状态机
    ├── delivery.ts         # Outbox 投递与交互卡片发送
    ├── worker.ts           # 每会话串行 Actor、Host Tool 与对话编排
    └── router.ts           # ACL 鉴权与 msg_id 去重路由
docker/                     # 双容器隔离部署（Bot: oven/bun:1.5.0-slim, Agent: fedora:45 + git + mise）
compose.yaml                # 双容器 + Unix Socket 桥接编排
test/                       # 单元测试与 OMP 集成测试
```

## 待办事项

后续规划详见 [`TODO.md`](TODO.md)。
