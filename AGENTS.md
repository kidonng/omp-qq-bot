# AGENTS.md

Bridge service connecting [OMP](https://omp.sh) (`omp --mode rpc-ui --no-ui`) to the official [QQ Bot API v2](https://bot.q.qq.com/wiki/develop/api-v2/) over WebSocket and REST.

## Stack and Conventions

- **Runtime & Language**: Bun + TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `verbatimModuleSyntax: true`).
- **Effect v4**: Uses `effect@^4.2.2`, `@effect/platform-bun@^4.2.2`, and `@effect/sql-sqlite-bun@^4.2.2`.
  - Treat `node_modules/effect/AGENTS.md` and `node_modules/effect/ai-docs/` as the authoritative API reference rather than Effect v3 patterns.
  - Define services with `Context.Service` + static `Layer`; use `Effect.gen` / `Effect.fn("name")` (pass combinators as extra arguments to `Effect.fn`, not `.pipe`).
  - Use `Schema` (`Schema.Class`, `Schema.TaggedError`, `Schema.decodeUnknownEffect`) for boundary validation and domain models.
  - Use `Predicate` (`Predicate.isObject`, `Predicate.isString`, etc.) instead of hand-written type guards.
  - Use `DateTime` instead of `Date` / `Date.now`.
  - Use Effect's `FileSystem` and `Path` services (provided by `BunServices.layer`) instead of `node:fs` / `node:path` / `node:os`.
  - Use `Effect.result` / `Result` (not `Effect.either`) and `Effect.timeoutOrElse({ duration, orElse })`.
- **Commits**: Use Linux Kernel commit message style (`scope: Short imperative summary` + `### Problem` / `### Solution` / `### References`). Avoid Conventional Commits.

## Directory Layout

- `src/config.ts`: Environment-driven configuration (`AppConfig` via Effect `Config`; Bun auto-loads `.env`).
- `src/db/client.ts`, `src/db/store.ts`: SQLite client (`@effect/sql-sqlite-bun`), migrations, and `BridgeStore` (`bindings`, `seen_messages`, `outbox`, `group_messages` sliding window with per-binding incremental cursor).
- `src/qq/`:
  - `schema.ts`: QQ Gateway / REST schemas, error code classification, `InboundMessage`, `parseMessageSceneExt` (`msg_idx`/`ref_msg_idx`), `normalizeGroupContentWithMentions`, and `parseQQMsgElements` (quoted messages + recent group context).
  - `keyboard.ts`: QQ Inline Keyboard builder (`buildInlineKeyboard`) and `INTERACTION_CREATE` parser (`parseInteractionEvent`).
  - `auth.ts`: `QQAuth` single-flight `AccessToken` manager (refreshes 60s before expiry).
  - `rest.ts`: `QQRest` client (`/gateway`, C2C/Group text + optional Inline Keyboard & RichMedia `msg_type=7`, C2C `input_notify`, `PUT /interactions/{id}` ACK, `ext_info.ref_idx` extraction).
  - `upload.ts`: `QQUploader` local chunked upload to Tencent COS (`upload_prepare` → COS `PUT` → `upload_part_finish` → `/files`) and URL upload.
  - `gateway.ts`: `QQGateway` WebSocket lifecycle (Intent `(1 << 25) | (1 << 26)` when `QQ_INLINE_KEYBOARD=true`, `C2C_MESSAGE_CREATE`, `GROUP_AT_MESSAGE_CREATE`, `GROUP_MESSAGE_CREATE` with `mentions[].is_you` detection, `INTERACTION_CREATE` with immediate ACK, Op 10/2/6/1/11/7/9, heartbeat ACK watchdog, reconnect backoff).
- `src/media/`:
  - `inbound.ts`: `InboundMediaService` authenticated QQ CDN downloads, SSRF checks, `Bun.Image` off-thread resizing to stay within OMP's 1 MiB stdin frame limit, tiered inline budgets (current > quoted; recent group messages never auto-inlined), and retention cleanup.
- `src/omp/`:
  - `protocol.ts`: OMP RPC v2 frame schemas (including `extension_ui_request`), host tool definitions/frames, and assistant message extractor (including `isInterim` detection).
  - `frame-decoder.ts`: Strict JSONL + protocol v2 `rpc_chunk` reassembler.
  - `spawner-protocol.ts`, `spawner-server.ts`, `spawner-client.ts`: Length-prefixed binary stdio bridge over Unix domain socket (`OMP_SPAWNER_SOCKET`) for split-container deployment (`agent` compiles `spawner-server.ts` standalone via `bun build --compile`, enforces `OMP_SPAWNER_ALLOWED_ROOT`, and injects `--append-system-prompt`).
  - `client.ts`: `spawnOmpClient` (local `ChildProcessSpawner` or remote `spawnSocketProcessTransport` + `Effect.acquireRelease`, configurable `OMP_RPC_MODE` / `OMP_NO_UI`, env denylist filtering, `ready` → `negotiate_protocol(2)` handshake, `prompt` with `images`, `setHostTools` / `sendHostToolResult`, `sendExtensionUIResponse`, request ID correlation, graceful stdin EOF shutdown).
- `src/bridge/`:
  - `commands.ts`: Bridge slash command parser (`/new`, `/resume`, `/close`, `/stop`, `/followup`, `/status`, `/model`, `/thinking`, `/compact`, `/help`); unrecognized slash inputs pass through to OMP.
  - `chunker.ts`: Markdown fence-safe message splitter (≤ 4000 chars per QQ message).
  - `interactive.ts`: Zero-dependency HTML `<form>` parser (`parseAskFormHtml`) and step-by-step interactive `DialogSession` state machines (`form`, `confirm`, `select`, `input`, `editor`) supporting Inline Keyboard clicks and text reply fallback.
  - `delivery.ts`: Outbox-backed `DeliveryService` (text + background media snapshots) and direct `sendInteractivePrompt` (Inline Keyboard with keyboard-stripped / plain-text fallback), monotonic `msg_seq`, passive-to-proactive fallback.
  - `worker.ts`: `WorkerManager` per-chat serialized actors, unbound auto-session creation, immediate quota-capped interim message delivery, `extension_ui_request` dialog orchestration (`form`/`confirm`/`select`/`input`/`editor`/`cancel`), `qq_send_media` host tool with configurable path confinement (`QQ_OUTBOUND_ALLOW_ANY_PATH`) and tiered sync/async upload (`QQ_OUTBOUND_SYNC_MAX_BYTES`), live `steer`, bounded followup queue, `maxWorkers` eviction, and idle runtime reaping.
  - `router.ts`: `BridgeRouter` ACL enforcement (`QQ_ALLOWED_USERS`, `QQ_ALLOWED_GROUPS`, optional `QQ_ALLOWED_GROUP_MEMBERS`) for both messages and `INTERACTION_CREATE` events, plus persistent `msg_id` deduplication.
- `src/main.ts`: Layer wiring and `BunRuntime.runMain` entrypoint.
- `docker/`, `compose.yaml`: Split-container Linux server deployment (`bot`: `oven/bun:1.5.0-slim`, `agent`: `fedora:45` + `git` + `mise` managing `oh-my-pi` in persistent volume + `omp-spawner` over shared Unix socket, `INBOUND_DIR` mounted `:ro`, `WORKSPACE_ALLOW_ANY_PATH=false`).
- `test/`: Unit tests and real OMP RPC integration tests.
- `dev/`: Local SnowLuma container setup for end-to-end testing with a real QQ account (see `dev/AGENTS.md`). Not part of the bridge runtime architecture.

## Core Invariants

1. **Auth before side effects**: Always check ACL and deduplicate `msg_id` before dispatching to any worker or spawning OMP.
2. **Never leak bot secrets into OMP**: `spawnOmpClient` uses `extendEnv: false` and strips every key in `OMP_ENV_DENY` (default `QQ_APP_ID,QQ_CLIENT_SECRET`).
3. **Persist session identity, never PID**: SQLite `bindings` tracks `workspace_dir`, `session_id`, `session_file`, and `generation`. Idle OMP processes are released and transparently reattached via `open_session`.
4. **Decouple RPC reading from QQ delivery**: OMP stdout is drained continuously; outbound replies are persisted to SQLite `outbox` and sent independently by `DeliveryService`.
5. **QQ Bot API v2 constraints**:
   - Sent messages cannot be edited.
   - Passive replies (carrying `msg_id`) expire after 60 minutes and are capped per `msg_id` (C2C: 4, Group: 5, Group where bot admin is group owner/admin: 50). Always use distinct `msg_seq` per `msg_id`.
   - Never commit `.env`, `data/`, `workspaces/`, or credentials.

## Development & Verification

```bash
bun run typecheck   # TypeScript type check (bun check)
bun run lint        # Linter (bun lint --no-script)
bun run format      # Formatter (bun fmt)
bun test            # Unit + real OMP RPC integration tests
bun run start       # Start bridge using .env
bun run dev         # Start bridge with file watch
```

- Local development uses the dedicated OMP profile `OMP_PROFILE=omp-qq-bot`.
- Note for tests: `bun test` sets `NODE_ENV=test`, which changes OMP's default model/profile loading. Real `omp` subprocess tests must include `"NODE_ENV"` in `envDeny`.
- For end-to-end QQ verification against the bot, consult `dev/AGENTS.md` to send/read messages via SnowLuma's OneBot HTTP API (`127.0.0.1:3000`).
