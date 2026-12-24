import {
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  PubSub,
  Queue,
  Result,
  Schema,
  Scope,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { AppConfig } from "../config.ts";
import { type Binding, BridgeStore, type ChatType } from "../db/store.ts";
import {
  formatBytes,
  formatPromptMessageText,
  InboundMediaService,
  isSafeRemoteUrl,
  sanitizeFileName,
} from "../media/inbound.ts";
import { type OmpClientHandle, spawnOmpClient } from "../omp/client.ts";
import {
  type ExtensionUIRequestFrame,
  ExtensionUIRequestFrameSchema,
  extractAssistantMessage,
  HostToolCallFrameSchema,
  HostToolCancelFrameSchema,
  type HostToolDefinition,
  type OmpEventFrame,
  OmpRpcError,
  PromptResultFrameSchema,
} from "../omp/protocol.ts";
import type { QQInteractionEvent } from "../qq/keyboard.ts";
import {
  type InboundAttachment,
  type InboundMessage,
  makeChatKey,
  QQ_UPLOAD_HARD_LIMIT_BYTES,
  type QuotedContext,
  type RecentContextMessage,
} from "../qq/schema.ts";
import {
  detectMediaFileType,
  type MediaKind,
  QQUploader,
} from "../qq/upload.ts";
import { HELP_TEXT, parseUserInput } from "./commands.ts";
import { DeliveryService } from "./delivery.ts";
import {
  createConfirmDialog,
  createFormDialog,
  createSelectDialog,
  createTextDialog,
  type DialogInputOutcome,
  type DialogSession,
  parseAskFormHtml,
} from "./interactive.ts";

const MAX_ACCUMULATED_TEXT_CHARS = 256 * 1024;
const decodePromptResult = Schema.decodeUnknownEffect(PromptResultFrameSchema);
const decodeHostToolCall = Schema.decodeUnknownEffect(HostToolCallFrameSchema);
const decodeHostToolCancel = Schema.decodeUnknownEffect(
  HostToolCancelFrameSchema,
);
const decodeExtensionUIRequest = Schema.decodeUnknownEffect(
  ExtensionUIRequestFrameSchema,
);

const PRESENTATION_UI_METHODS: ReadonlySet<string> = new Set([
  "notify",
  "setStatus",
  "setWidget",
  "setTitle",
  "set_editor_text",
  "open_url",
]);

const QQ_SEND_MEDIA_TOOL_NAME = "qq_send_media";

const QQ_SEND_MEDIA_TOOL: HostToolDefinition = {
  name: QQ_SEND_MEDIA_TOOL_NAME,
  label: "Send QQ Media",
  description:
    "Send an image, file, video, or voice attachment to the current QQ chat. Accepts a local file path (relative to the workspace or absolute) or an HTTP(S) URL. Optional caption is delivered as a follow-up text message.",
  loadMode: "essential",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Local file path (relative to session workspace or absolute) or HTTP(S) URL to send.",
      },
      kind: {
        type: "string",
        enum: ["auto", "image", "file", "video", "voice"],
        description:
          "Media type override. Defaults to 'auto' (inferred from file extension).",
      },
      caption: {
        type: "string",
        description:
          "Optional caption text to send alongside the media attachment.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export interface ConfinedOutboundFile {
  readonly realPath: string;
  readonly size: number;
  readonly fileName: string;
}

export const resolveConfinedOutboundPath = Effect.fn(
  "WorkerManager.resolveConfinedOutboundPath",
)(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rawPath: string,
  workspaceDir: string,
  allowedRoots: ReadonlyArray<string>,
  allowAnyPath: boolean,
): Effect.fn.Return<ConfinedOutboundFile, string> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return yield* Effect.fail("文件路径不能为空。");
  }

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(workspaceDir, trimmed);

  const realPathRes = yield* fs.realPath(candidate).pipe(Effect.result);
  if (Result.isFailure(realPathRes)) {
    return yield* Effect.fail(`找不到文件或无法访问：${trimmed}`);
  }
  const realPath = realPathRes.success;

  if (!allowAnyPath) {
    let insideAllowed = false;
    for (const root of allowedRoots) {
      const realRootRes = yield* fs.realPath(root).pipe(Effect.result);
      const resolvedRoot = Result.isSuccess(realRootRes)
        ? realRootRes.success
        : path.resolve(root);
      if (
        realPath === resolvedRoot ||
        realPath.startsWith(`${resolvedRoot}${path.sep}`)
      ) {
        insideAllowed = true;
        break;
      }
    }
    if (!insideAllowed) {
      return yield* Effect.fail(
        `路径安全边界拒绝访问：${trimmed} 不在当前会话工作区或入站附件目录内（如需放开请设置 QQ_OUTBOUND_ALLOW_ANY_PATH=true）。`,
      );
    }
  }

  const statRes = yield* fs.stat(realPath).pipe(Effect.result);
  if (Result.isFailure(statRes)) {
    return yield* Effect.fail(`无法读取文件元数据：${trimmed}`);
  }
  if (statRes.success.type !== "File") {
    return yield* Effect.fail(`目标不是普通文件：${trimmed}`);
  }

  const size = Number(statRes.success.size);
  if (size <= 0) {
    return yield* Effect.fail(`文件为空（0 字节）：${trimmed}`);
  }
  if (size > QQ_UPLOAD_HARD_LIMIT_BYTES) {
    return yield* Effect.fail(
      `文件大小（${formatBytes(size)}）超出 QQ 单文件硬上限（200 MiB）。`,
    );
  }

  return {
    realPath,
    size,
    fileName: path.basename(realPath) || "file",
  };
});

interface QueuedTurn {
  readonly msg: InboundMessage;
  readonly textOverride?: string;
}

interface ActiveTurn {
  readonly requestId: string;
  readonly ownerSenderId: string;
  replyToMsgId: string;
  readonly fiber: Fiber.Fiber<void, never>;
  aborted: boolean;
}

interface ActiveDialog {
  readonly session: DialogSession;
  replyToMsgId: string;
}

interface AttachedRuntime {
  readonly client: OmpClientHandle;
  readonly scope: Scope.Closeable;
  readonly cwd: string;
  lastActivityMs: number;
}

interface ChatState {
  readonly chatKey: string;
  readonly chatType: ChatType;
  readonly targetId: string;
  binding: Binding | null;
  runtime: AttachedRuntime | null;
  activeTurn: ActiveTurn | null;
  activeDialog: ActiveDialog | null;
  readonly pendingQueue: Array<QueuedTurn>;
}

type ActorMessage =
  | { readonly _tag: "Inbound"; readonly msg: InboundMessage }
  | { readonly _tag: "Interaction"; readonly event: QQInteractionEvent }
  | {
      readonly _tag: "ExtensionUIRequest";
      readonly turnRequestId: string;
      readonly frame: ExtensionUIRequestFrame;
    }
  | { readonly _tag: "TurnDone"; readonly requestId: string }
  | { readonly _tag: "EvictIfIdle" };

const sanitizeWorkspaceName = (raw: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
  return cleaned.length > 0 ? cleaned : "default";
};

const resolveCanonicalPath = Effect.fn("WorkerManager.resolveCanonicalPath")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, rawPath: string) {
    let probe = path.resolve(rawPath);
    const trailing: Array<string> = [];
    while (true) {
      const realRes = yield* fs.realPath(probe).pipe(Effect.result);
      if (Result.isSuccess(realRes)) {
        return trailing.length > 0
          ? path.resolve(realRes.success, ...trailing.reverse())
          : realRes.success;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return path.resolve(rawPath);
      }
      trailing.push(path.basename(probe));
      probe = parent;
    }
  },
);

export const resolveWorkspacePath = Effect.fn(
  "WorkerManager.resolveWorkspacePath",
)(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: Option.Option<string>,
  workspaceRoot: string,
  allowAnyPath: boolean,
  target: string | null,
  fallbackDir: string | null,
  chatKey: string,
): Effect.fn.Return<string, string> {
  const defaultDir = path.resolve(
    workspaceRoot,
    sanitizeWorkspaceName(chatKey),
  );
  let candidate: string;

  if (target !== null) {
    const trimmed = target.trim();
    if (trimmed.length === 0) {
      candidate = fallbackDir !== null ? path.resolve(fallbackDir) : defaultDir;
    } else if (path.isAbsolute(trimmed)) {
      candidate = path.resolve(trimmed);
    } else if (trimmed === "~" || trimmed.startsWith("~/")) {
      const home = Option.getOrElse(homeDir, () => workspaceRoot);
      candidate =
        trimmed === "~"
          ? path.resolve(home)
          : path.resolve(path.join(home, trimmed.slice(2)));
    } else if (!allowAnyPath) {
      candidate = path.resolve(workspaceRoot, trimmed);
    } else {
      candidate = path.resolve(workspaceRoot, sanitizeWorkspaceName(trimmed));
    }
  } else if (fallbackDir !== null) {
    candidate = path.resolve(fallbackDir);
  } else {
    candidate = defaultDir;
  }

  if (allowAnyPath) {
    return candidate;
  }

  const canonicalRoot = yield* resolveCanonicalPath(fs, path, workspaceRoot);
  const canonicalCandidate = yield* resolveCanonicalPath(fs, path, candidate);
  const insideRoot =
    canonicalCandidate === canonicalRoot ||
    canonicalCandidate.startsWith(`${canonicalRoot}${path.sep}`);

  if (!insideRoot) {
    if (target === null) {
      return yield* resolveCanonicalPath(fs, path, defaultDir);
    }
    return yield* Effect.fail(
      `工作区路径安全边界拒绝访问：${target} 仅允许在工作区根目录内创建会话（如需放开请设置 WORKSPACE_ALLOW_ANY_PATH=true）。`,
    );
  }

  return canonicalCandidate;
});

const parseMediaKindArg = (value: unknown): MediaKind => {
  if (
    value === "auto" ||
    value === "image" ||
    value === "file" ||
    value === "video" ||
    value === "voice"
  ) {
    return value;
  }
  return "auto";
};

const parseStoredAttachments = (
  raw: string | null,
): ReadonlyArray<InboundAttachment> => {
  if (raw === null || raw.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: Array<InboundAttachment> = [];
    for (const item of parsed) {
      if (!Predicate.isObject(item)) continue;
      const obj = item as Record<string, unknown>;
      if (Predicate.isString(obj.url) && obj.url.length > 0) {
        result.push({
          url: obj.url,
          contentType: Predicate.isString(obj.contentType)
            ? obj.contentType
            : "",
          filename: Predicate.isString(obj.filename) ? obj.filename : "",
          size: Predicate.isNumber(obj.size) ? obj.size : null,
          asrReferText: Predicate.isString(obj.asrReferText)
            ? obj.asrReferText
            : null,
        });
      }
    }
    return result;
  } catch {
    return [];
  }
};

const isHttpUrlString = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

export class WorkerManager extends Context.Service<
  WorkerManager,
  {
    dispatch(msg: InboundMessage): Effect.Effect<void>;
    dispatchInteraction(event: QQInteractionEvent): Effect.Effect<void>;
    readonly activeRuntimeCount: Effect.Effect<number>;
  }
>()("omp-qq-bot/bridge/WorkerManager") {
  static readonly layer = Layer.effect(
    WorkerManager,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const store = yield* BridgeStore;
      const delivery = yield* DeliveryService;
      const inboundMedia = yield* InboundMediaService;
      const uploader = yield* QQUploader;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* Config.option(Config.String("HOME")).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      const managerScope = yield* Effect.scope;

      const workers = new Map<
        string,
        {
          readonly state: ChatState;
          readonly queue: Queue.Queue<ActorMessage>;
        }
      >();

      const reply = (
        state: ChatState,
        replyToMsgId: string | null,
        content: string,
      ): Effect.Effect<void> =>
        delivery
          .enqueue({
            chatKey: state.chatKey,
            chatType: state.chatType,
            targetId: state.targetId,
            replyToMsgId,
            content,
          })
          .pipe(Effect.asVoid);

      const releaseRuntime = Effect.fn("WorkerManager.releaseRuntime")(
        function* (state: ChatState) {
          const rt = state.runtime;
          if (rt === null) {
            return;
          }
          state.runtime = null;
          yield* Scope.close(rt.scope, Exit.succeed(undefined)).pipe(
            Effect.ignore,
          );
          yield* Effect.logInfo(
            `Released OMP runtime for ${state.chatKey} (cwd=${rt.cwd})`,
          );
        },
      );

      const ensureRuntimeCapacity = Effect.fn(
        "WorkerManager.ensureRuntimeCapacity",
      )(function* (
        requestingChatKey: string,
      ): Effect.fn.Return<void, OmpRpcError> {
        let connected = 0;
        let oldestIdle: ChatState | null = null;

        for (const entry of workers.values()) {
          const st = entry.state;
          if (st.runtime !== null) {
            connected += 1;
            if (
              st.chatKey !== requestingChatKey &&
              st.activeTurn === null &&
              st.pendingQueue.length === 0
            ) {
              if (
                oldestIdle === null ||
                st.runtime.lastActivityMs < oldestIdle.runtime!.lastActivityMs
              ) {
                oldestIdle = st;
              }
            }
          }
        }

        if (connected < config.worker.maxWorkers) {
          return;
        }

        if (oldestIdle !== null) {
          yield* Effect.logInfo(
            `Worker pool at max (${config.worker.maxWorkers}); evicting idle runtime ${oldestIdle.chatKey}`,
          );
          yield* releaseRuntime(oldestIdle);
          return;
        }

        return yield* new OmpRpcError({
          message: `当前同时运行的会话已达上限 (${config.worker.maxWorkers})，请稍后重试。`,
        });
      });

      const attachRuntime = Effect.fn("WorkerManager.attachRuntime")(function* (
        state: ChatState,
        cwd: string,
        resumeSessionId: string | null,
      ): Effect.fn.Return<AttachedRuntime, OmpRpcError> {
        if (state.runtime !== null) {
          const alive = yield* state.runtime.client.isAlive;
          if (alive && state.runtime.cwd === cwd) {
            state.runtime.lastActivityMs = DateTime.toEpochMillis(
              yield* DateTime.now,
            );
            return state.runtime;
          }
          yield* releaseRuntime(state);
        }

        yield* ensureRuntimeCapacity(state.chatKey);

        yield* fs.makeDirectory(cwd, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new OmpRpcError({
                message: `无法创建工作目录 ${cwd}: ${String(cause)}`,
                cause,
              }),
          ),
        );

        const scope = yield* Scope.make();
        const clientResult = yield* spawnOmpClient({
          binary: config.omp.binary,
          spawnerSocket: config.omp.spawnerSocket,
          rpcMode: config.omp.rpcMode,
          noUi: config.omp.noUi,
          profile: config.omp.profile,
          extraArgs: config.omp.extraArgs,
          envDeny: config.omp.envDeny,
          cwd,
        }).pipe(
          Scope.provide(scope),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
          Effect.result,
        );

        if (Result.isFailure(clientResult)) {
          yield* Scope.close(scope, Exit.succeed(undefined)).pipe(
            Effect.ignore,
          );
          return yield* clientResult.failure;
        }

        const client = clientResult.success;

        if (resumeSessionId !== null && resumeSessionId.length > 0) {
          const openRes = yield* client
            .openSession({ sessionId: resumeSessionId })
            .pipe(Effect.result);
          if (Result.isFailure(openRes)) {
            yield* Effect.logWarning(
              `Could not resume session ${resumeSessionId} for ${state.chatKey}: ${openRes.failure.message}; keeping fresh session`,
            );
          }
        }

        // Register outbound media host tool for this session.
        const hostToolRes = yield* client
          .setHostTools([QQ_SEND_MEDIA_TOOL])
          .pipe(Effect.result);
        if (Result.isFailure(hostToolRes)) {
          yield* Effect.logWarning(
            `Failed to register ${QQ_SEND_MEDIA_TOOL_NAME} host tool for ${state.chatKey}: ${hostToolRes.failure.message}`,
          );
        }

        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const runtime: AttachedRuntime = {
          client,
          scope,
          cwd,
          lastActivityMs: nowMs,
        };
        state.runtime = runtime;
        return runtime;
      });

      const syncBindingFromRuntime = Effect.fn(
        "WorkerManager.syncBindingFromRuntime",
      )(function* (
        state: ChatState,
        runtime: AttachedRuntime,
        bumpGeneration = false,
        resetGroupCursor = false,
      ) {
        const stOpt = yield* runtime.client.getState().pipe(Effect.option);
        const sessionId =
          stOpt._tag === "Some"
            ? (stOpt.value.sessionId ?? state.binding?.session_id ?? null)
            : (state.binding?.session_id ?? null);
        const sessionFile =
          stOpt._tag === "Some"
            ? (stOpt.value.sessionFile ?? state.binding?.session_file ?? null)
            : (state.binding?.session_file ?? null);

        const updated = yield* store.upsertBinding({
          chatKey: state.chatKey,
          chatType: state.chatType,
          targetId: state.targetId,
          workspaceDir: runtime.cwd,
          sessionId,
          sessionFile,
          status: "open",
          bumpGeneration,
          resetGroupCursor,
        });
        state.binding = updated;
        return updated;
      });

      const ensureOpenSession = Effect.fn("WorkerManager.ensureOpenSession")(
        function* (
          state: ChatState,
        ): Effect.fn.Return<AttachedRuntime, OmpRpcError> {
          if (state.binding === null) {
            const loaded = yield* store.getBinding(state.chatKey);
            if (Option.isSome(loaded)) {
              state.binding = loaded.value;
            }
          }

          const isOpen =
            state.binding !== null && state.binding.status === "open";
          const cwd = isOpen
            ? state.binding!.workspace_dir
            : yield* resolveWorkspacePath(
                fs,
                path,
                homeDir,
                config.storage.workspaceRoot,
                config.storage.workspaceAllowAnyPath,
                null,
                state.binding?.workspace_dir ?? null,
                state.chatKey,
              ).pipe(
                Effect.mapError((message) => new OmpRpcError({ message })),
              );
          const resumeId = isOpen ? state.binding!.session_id : null;
          const runtime = yield* attachRuntime(state, cwd, resumeId);

          if (!isOpen) {
            yield* syncBindingFromRuntime(state, runtime, true);
          } else if (state.binding!.session_id === null) {
            yield* syncBindingFromRuntime(state, runtime, false);
          }

          return runtime;
        },
      );

      const handleSendMediaHostTool = Effect.fn(
        "WorkerManager.handleSendMediaHostTool",
      )(function* (
        state: ChatState,
        runtime: AttachedRuntime,
        replyToMsgId: string,
        rawArgs: unknown,
      ): Effect.fn.Return<{
        readonly text: string;
        readonly isError: boolean;
      }> {
        if (!Predicate.isObject(rawArgs)) {
          return {
            text: "参数错误：需要对象参数 { path, kind?, caption? }",
            isError: true,
          };
        }
        const args = rawArgs as Record<string, unknown>;
        const rawPath = Predicate.isString(args.path) ? args.path.trim() : "";
        if (rawPath.length === 0) {
          return { text: "参数错误：缺少非空 path 字段", isError: true };
        }
        const mediaKind = parseMediaKindArg(args.kind);
        const caption = Predicate.isString(args.caption)
          ? args.caption.trim() || null
          : null;

        // Branch 1: HTTP(S) URL → synchronous upload & send.
        if (isHttpUrlString(rawPath)) {
          if (!isSafeRemoteUrl(rawPath)) {
            return {
              text: "安全策略拒绝访问私有或本地网络 URL。",
              isError: true,
            };
          }
          let urlName = "media";
          try {
            urlName = path.basename(new URL(rawPath).pathname) || "media";
          } catch {
            // default
          }
          const sendRes = yield* delivery
            .sendMediaSync({
              chatType: state.chatType,
              targetId: state.targetId,
              replyToMsgId,
              source: rawPath,
              isUrl: true,
              mediaKind,
              fileName: urlName,
              fileSize: 0,
              caption,
            })
            .pipe(Effect.result);

          if (Result.isFailure(sendRes)) {
            return {
              text: `发送媒体 URL 失败：${sendRes.failure.message}`,
              isError: true,
            };
          }
          return {
            text: `已成功发送媒体到当前对话（${urlName}）。`,
            isError: false,
          };
        }

        // Branch 2: Local file → enforce path boundary, then tiered sync vs async.
        const fileRes = yield* resolveConfinedOutboundPath(
          fs,
          path,
          rawPath,
          runtime.cwd,
          [runtime.cwd, inboundMedia.inboxRootDir],
          config.media.outboundAllowAnyPath,
        ).pipe(Effect.result);

        if (Result.isFailure(fileRes)) {
          return { text: fileRes.failure, isError: true };
        }

        const file = fileRes.success;
        const fileType = detectMediaFileType(file.fileName, mediaKind);

        // Tier A: Small/medium files (<= outboundSyncMaxBytes) upload & send synchronously.
        if (file.size <= config.media.outboundSyncMaxBytes) {
          const sendRes = yield* delivery
            .sendMediaSync({
              chatType: state.chatType,
              targetId: state.targetId,
              replyToMsgId,
              source: file.realPath,
              isUrl: false,
              mediaKind,
              fileName: file.fileName,
              fileSize: file.size,
              caption,
            })
            .pipe(Effect.result);

          if (Result.isFailure(sendRes)) {
            return {
              text: `发送文件失败（${file.fileName}）：${sendRes.failure.message}`,
              isError: true,
            };
          }
          return {
            text: `已成功发送文件 ${file.fileName}（${formatBytes(file.size)}）到当前对话。`,
            isError: false,
          };
        }

        // Tier B: Large files (> outboundSyncMaxBytes) run upload_prepare preflight first
        // (immediately catching daily quota / size rejections), then snapshot to outbox.
        const preflightRes = yield* uploader
          .prepareLocalUpload({
            chatType: state.chatType,
            targetId: state.targetId,
            filePath: file.realPath,
            fileSize: file.size,
            fileType,
            fileName: file.fileName,
          })
          .pipe(Effect.result);

        if (Result.isFailure(preflightRes)) {
          return {
            text: `大文件上传预检失败（${file.fileName}）：${preflightRes.failure.message}`,
            isError: true,
          };
        }

        const snapshotDir = delivery.outboxMediaRootDir;
        yield* fs
          .makeDirectory(snapshotDir, { recursive: true })
          .pipe(Effect.ignore);
        const snapshotName = `${DateTime.toEpochMillis(yield* DateTime.now)}_${crypto.randomUUID().slice(0, 8)}_${sanitizeFileName(file.fileName, "file")}`;
        const snapshotPath = path.join(snapshotDir, snapshotName);

        const copyRes = yield* fs
          .copyFile(file.realPath, snapshotPath)
          .pipe(Effect.result);
        if (Result.isFailure(copyRes)) {
          return {
            text: `创建后台上传快照失败：${String(copyRes.failure)}`,
            isError: true,
          };
        }

        yield* delivery.enqueue({
          chatKey: state.chatKey,
          chatType: state.chatType,
          targetId: state.targetId,
          replyToMsgId,
          content: caption ?? "",
          mediaPath: snapshotPath,
          mediaKind,
          mediaName: file.fileName,
        });

        return {
          text: `文件 ${file.fileName}（${formatBytes(file.size)}）已通过 QQ 上传预检并加入后台分片上传队列，上传完成后将自动发送到当前对话。`,
          isError: false,
        };
      });

      const enrichGroupMessageContext = Effect.fn(
        "WorkerManager.enrichGroupMessageContext",
      )(function* (
        state: ChatState,
        msg: InboundMessage,
      ): Effect.fn.Return<InboundMessage> {
        if (msg.chatType !== "group" || !config.groupContext.enabled) {
          return msg;
        }

        let quoted: QuotedContext | null = msg.quoted;
        if (msg.refMsgIdx !== null) {
          const refOpt = yield* store.findGroupMessageByIdx(
            msg.targetId,
            msg.refMsgIdx,
          );
          if (Option.isSome(refOpt)) {
            const ref = refOpt.value;
            const storedAtts = parseStoredAttachments(ref.attachments_json);
            const mergedAtts =
              quoted !== null && quoted.attachments.length > 0
                ? quoted.attachments
                : storedAtts;
            const mergedText =
              quoted !== null && quoted.text.length > 0
                ? quoted.text
                : ref.content;
            quoted = {
              text: mergedText,
              attachments: mergedAtts,
              senderName: ref.sender_name,
            };
          }
        }

        const afterId = state.binding?.last_group_msg_id ?? 0;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const minCreatedAtMs = nowMs - config.groupContext.ttlSeconds * 1000;

        const rows = yield* store.listGroupMessagesSince({
          groupOpenId: msg.targetId,
          afterId,
          minCreatedAtMs,
          excludeMsgId: msg.msgId,
          includeBot: afterId === 0,
          limit: config.groupContext.maxMessages,
        });

        // Record/look up the current triggering message's id so the cursor advances past it.
        const currentRowId = yield* store.recordGroupMessage(
          {
            groupOpenId: msg.targetId,
            msgId: msg.msgId,
            msgIdx: msg.msgIdx,
            senderId: msg.senderId,
            senderName: msg.senderName ?? msg.senderId.slice(0, 8),
            isBot: msg.isBot,
            content: msg.content,
            attachmentsJson:
              msg.attachments.length > 0
                ? JSON.stringify(msg.attachments)
                : null,
          },
          config.groupContext.storeLimit,
        );

        let maxRowId = currentRowId;
        for (const r of rows) {
          if (r.id > maxRowId) {
            maxRowId = r.id;
          }
        }

        if (maxRowId > afterId) {
          yield* store.updateBindingGroupCursor(state.chatKey, maxRowId);
          if (state.binding !== null) {
            state.binding = {
              ...state.binding,
              last_group_msg_id: maxRowId,
            };
          }
        }

        const recentMessages: ReadonlyArray<RecentContextMessage> =
          rows.length > 0
            ? rows.map((r) => ({
                text: r.content,
                attachments: parseStoredAttachments(r.attachments_json),
                senderName: r.sender_name,
              }))
            : msg.recentMessages;

        return {
          ...msg,
          quoted,
          recentMessages,
        };
      });

      const startTurn = Effect.fn("WorkerManager.startTurn")(function* (
        state: ChatState,
        actorQueue: Queue.Queue<ActorMessage>,
        turn: QueuedTurn,
      ) {
        const replyToMsgId = turn.msg.msgId;
        const runtimeRes = yield* ensureOpenSession(state).pipe(Effect.result);
        if (Result.isFailure(runtimeRes)) {
          yield* reply(
            state,
            replyToMsgId,
            `❌ 无法启动 OMP 会话：${runtimeRes.failure.message}`,
          );
          return;
        }
        const runtime = runtimeRes.success;

        if (state.chatType === "c2c") {
          yield* delivery.sendC2CTyping(state.targetId, replyToMsgId);
        }

        // Enrich group message with local sliding window & ref_msg_idx quote speaker,
        // then download inbound attachments and assemble prompt + inline images.
        const baseMsg: InboundMessage =
          turn.textOverride !== undefined
            ? { ...turn.msg, content: turn.textOverride }
            : turn.msg;
        const effectiveMsg = yield* enrichGroupMessageContext(state, baseMsg);
        const prepared = yield* inboundMedia.prepareForPrompt(effectiveMsg);

        // Subscribe to events before sending prompt so early frames are never missed.
        const turnScope = yield* Scope.make();
        const events = yield* runtime.client.subscribeEvents.pipe(
          Scope.provide(turnScope),
        );

        const ackRes = yield* runtime.client
          .prompt(prepared.text, {
            images: prepared.images.length > 0 ? prepared.images : undefined,
          })
          .pipe(Effect.result);
        if (Result.isFailure(ackRes)) {
          yield* Scope.close(turnScope, Exit.succeed(undefined)).pipe(
            Effect.ignore,
          );
          yield* reply(
            state,
            replyToMsgId,
            `❌ 提交任务失败：${ackRes.failure.message}`,
          );
          return;
        }

        const ack = ackRes.success;
        const requestId = ack.requestId;

        const currentReplyMsgId = (): string =>
          state.activeTurn?.replyToMsgId ?? replyToMsgId;

        const turnBody = Effect.gen(function* () {
          const interimLimit =
            state.chatType === "c2c"
              ? config.qq.c2cInterimLimit
              : config.qq.groupInterimLimit;
          const commandOutputs: Array<string> = [];
          const activeHostTools = new Map<string, Fiber.Fiber<void, never>>();
          let accumulatedChars = 0;
          let interimSentCount = 0;
          let pendingFinalText: string | null = null;
          let lastStopReason: string | null = null;
          let lastErrorMessage: string | null = null;

          const clipText = (text: string): string => {
            const trimmed = text.trim();
            if (
              trimmed.length === 0 ||
              accumulatedChars >= MAX_ACCUMULATED_TEXT_CHARS
            ) {
              return "";
            }
            const remaining = MAX_ACCUMULATED_TEXT_CHARS - accumulatedChars;
            const piece =
              trimmed.length > remaining
                ? trimmed.slice(0, remaining)
                : trimmed;
            accumulatedChars += piece.length;
            return piece;
          };

          const emitInterim = (text: string): Effect.Effect<void> => {
            if (text.length === 0 || interimSentCount >= interimLimit) {
              return Effect.void;
            }
            interimSentCount += 1;
            return reply(state, currentReplyMsgId(), text);
          };

          const handleEvent = (frame: OmpEventFrame): Effect.Effect<void> =>
            Effect.gen(function* () {
              if (frame.type === "extension_ui_request") {
                const uiOpt = yield* decodeExtensionUIRequest(frame).pipe(
                  Effect.option,
                );
                if (uiOpt._tag === "Some") {
                  yield* Queue.offer(actorQueue, {
                    _tag: "ExtensionUIRequest",
                    turnRequestId: requestId,
                    frame: uiOpt.value,
                  });
                }
                return;
              }

              if (frame.type === "host_tool_call") {
                const callOpt = yield* decodeHostToolCall(frame).pipe(
                  Effect.option,
                );
                if (callOpt._tag === "None") {
                  return;
                }
                const call = callOpt.value;
                const toolFiber = yield* Effect.forkIn(
                  Effect.gen(function* () {
                    const outcome =
                      call.toolName === QQ_SEND_MEDIA_TOOL_NAME
                        ? yield* handleSendMediaHostTool(
                            state,
                            runtime,
                            currentReplyMsgId(),
                            call.arguments,
                          )
                        : {
                            text: `Unknown host tool: ${call.toolName}`,
                            isError: true,
                          };
                    yield* runtime.client
                      .sendHostToolResult(
                        call.id,
                        outcome.text,
                        outcome.isError,
                      )
                      .pipe(Effect.ignore);
                  }).pipe(
                    Effect.catchCause((cause) =>
                      runtime.client
                        .sendHostToolResult(
                          call.id,
                          `Host tool execution failed: ${String(cause)}`,
                          true,
                        )
                        .pipe(Effect.ignore),
                    ),
                    Effect.ensuring(
                      Effect.sync(() => {
                        activeHostTools.delete(call.id);
                      }),
                    ),
                  ),
                  turnScope,
                );
                activeHostTools.set(call.id, toolFiber);
                return;
              }

              if (frame.type === "host_tool_cancel") {
                const cancelOpt = yield* decodeHostToolCancel(frame).pipe(
                  Effect.option,
                );
                if (cancelOpt._tag === "Some") {
                  const target = activeHostTools.get(cancelOpt.value.targetId);
                  if (target !== undefined) {
                    activeHostTools.delete(cancelOpt.value.targetId);
                    yield* Fiber.interrupt(target).pipe(Effect.ignore);
                  }
                }
                return;
              }

              if (frame.type === "message_end") {
                const extracted = extractAssistantMessage(frame.message);
                if (extracted !== null) {
                  if (extracted.stopReason !== null) {
                    lastStopReason = extracted.stopReason;
                  }
                  if (extracted.errorMessage !== null) {
                    lastErrorMessage = extracted.errorMessage;
                  }
                  const piece = clipText(extracted.text);
                  if (piece.length > 0) {
                    if (extracted.isInterim) {
                      if (pendingFinalText !== null) {
                        yield* emitInterim(pendingFinalText);
                        pendingFinalText = null;
                      }
                      yield* emitInterim(piece);
                    } else {
                      if (pendingFinalText !== null) {
                        yield* emitInterim(pendingFinalText);
                      }
                      pendingFinalText = piece;
                    }
                  }
                }
                return;
              }
              if (
                frame.type === "tool_execution_start" &&
                pendingFinalText !== null
              ) {
                const toFlush = pendingFinalText;
                pendingFinalText = null;
                yield* emitInterim(toFlush);
                return;
              }
              if (
                frame.type === "command_output" &&
                Predicate.isString(frame.text)
              ) {
                const piece = clipText(frame.text);
                if (piece.length > 0) {
                  commandOutputs.push(piece);
                }
              }
            });

          if (!ack.agentInvoked) {
            yield* Effect.sleep(Duration.millis(80));
            while (true) {
              const nextOpt = yield* PubSub.take(events).pipe(
                Effect.timeoutOption(Duration.millis(20)),
              );
              if (Option.isNone(nextOpt)) {
                break;
              }
              yield* handleEvent(nextOpt.value);
            }
            const outputText = commandOutputs.join("\n\n") || "✅ 命令已执行。";
            yield* reply(state, replyToMsgId, outputText);
            return;
          }

          let finalStatus: "completed" | "aborted" | "error";
          let resultErrorMsg: string | null = null;
          let processDied = false;

          while (true) {
            const frame = yield* PubSub.take(events);

            if (frame.type === "_process_exit") {
              processDied = true;
              finalStatus = "error";
              resultErrorMsg = Predicate.isString(frame.reason)
                ? frame.reason
                : "OMP 进程异常退出";
              break;
            }

            if (frame.type === "prompt_result") {
              const parsedOpt = yield* decodePromptResult(frame).pipe(
                Effect.option,
              );
              if (parsedOpt._tag === "Some") {
                const pr = parsedOpt.value;
                if (pr.id === undefined || pr.id === requestId) {
                  finalStatus = pr.status;
                  if (pr.error !== undefined) {
                    resultErrorMsg = pr.error.message;
                  }
                  break;
                }
              }
              continue;
            }

            yield* handleEvent(frame);
          }

          if (processDied) {
            yield* releaseRuntime(state);
          } else {
            runtime.lastActivityMs = DateTime.toEpochMillis(
              yield* DateTime.now,
            );
            yield* syncBindingFromRuntime(state, runtime, false).pipe(
              Effect.ignore,
            );
          }

          const bodyText = pendingFinalText ?? commandOutputs.join("\n\n");
          const finalReplyMsgId = currentReplyMsgId();

          if (finalStatus === "aborted" || state.activeTurn?.aborted) {
            const msg =
              bodyText.length > 0
                ? `${bodyText}\n\n---\n⏹️ 任务已中止。`
                : "⏹️ 任务已中止。";
            yield* reply(state, finalReplyMsgId, msg);
          } else if (finalStatus === "error" || lastStopReason === "error") {
            const detail = resultErrorMsg ?? lastErrorMessage ?? "未知错误";
            const msg =
              bodyText.length > 0
                ? `${bodyText}\n\n---\n❌ 执行出错：${detail}`
                : `❌ 执行出错：${detail}`;
            yield* reply(state, finalReplyMsgId, msg);
          } else if (bodyText.length > 0) {
            yield* reply(state, finalReplyMsgId, bodyText);
          } else if (interimSentCount === 0) {
            yield* reply(
              state,
              finalReplyMsgId,
              "✅ 任务已完成（无文本输出）。",
            );
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logError(
                `Turn fiber failed for ${state.chatKey}: ${String(cause)}`,
              );
              yield* reply(
                state,
                currentReplyMsgId(),
                "❌ 执行过程中发生内部错误，请查看服务端日志。",
              );
            }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Scope.close(turnScope, Exit.succeed(undefined)).pipe(
                Effect.ignore,
              );
              yield* Queue.offer(actorQueue, { _tag: "TurnDone", requestId });
            }),
          ),
        );

        const fiber = yield* Effect.forkDetach(turnBody);
        state.activeTurn = {
          requestId,
          ownerSenderId: turn.msg.senderId,
          replyToMsgId,
          fiber,
          aborted: false,
        };
      });

      const cancelActiveDialog = Effect.fn("WorkerManager.cancelActiveDialog")(
        function* (state: ChatState, sendCancelToOmp: boolean) {
          const dlg = state.activeDialog;
          if (dlg === null) {
            return;
          }
          state.activeDialog = null;
          if (sendCancelToOmp && state.runtime !== null) {
            yield* state.runtime.client
              .sendExtensionUIResponse({
                id: dlg.session.requestId,
                cancelled: true,
              })
              .pipe(Effect.ignore);
          }
        },
      );

      const applyDialogOutcome = Effect.fn("WorkerManager.applyDialogOutcome")(
        function* (
          state: ChatState,
          outcome: DialogInputOutcome,
          replyToMsgId: string,
        ) {
          if (outcome._tag === "Prompt") {
            yield* delivery.sendInteractivePrompt({
              chatType: state.chatType,
              targetId: state.targetId,
              replyToMsgId,
              content: outcome.view.content,
              keyboard: outcome.view.keyboard,
            });
            return;
          }

          state.activeDialog = null;
          if (state.runtime !== null) {
            const sendRes = yield* state.runtime.client
              .sendExtensionUIResponse(outcome.response)
              .pipe(Effect.result);
            if (Result.isFailure(sendRes)) {
              yield* Effect.logWarning(
                `Failed to send extension_ui_response for ${state.chatKey}: ${sendRes.failure.message}`,
              );
            }
          }
          if (outcome.summary.length > 0) {
            yield* reply(state, replyToMsgId, outcome.summary);
          }
        },
      );

      const handleExtensionUIRequest = Effect.fn(
        "WorkerManager.handleExtensionUIRequest",
      )(function* (
        state: ChatState,
        turnRequestId: string,
        frame: ExtensionUIRequestFrame,
      ) {
        if (PRESENTATION_UI_METHODS.has(frame.method)) {
          yield* Effect.logDebug(
            `Ignoring presentation extension_ui_request (method=${frame.method}) for ${state.chatKey}`,
          );
          return;
        }

        if (frame.method === "cancel") {
          const dlg = state.activeDialog;
          if (
            dlg !== null &&
            (frame.targetId === undefined ||
              frame.targetId === dlg.session.requestId)
          ) {
            state.activeDialog = null;
            yield* reply(
              state,
              dlg.replyToMsgId,
              "⏱️ 交互请求已超时或被取消。",
            );
          }
          return;
        }

        const uiRequestId = (frame.id ?? "").trim();
        if (uiRequestId.length === 0) {
          return;
        }

        const sendCancelled = (reason?: string, replyToMsgId?: string) =>
          Effect.gen(function* () {
            if (state.runtime !== null) {
              yield* state.runtime.client
                .sendExtensionUIResponse({
                  id: uiRequestId,
                  cancelled: true,
                })
                .pipe(Effect.ignore);
            }
            if (reason && replyToMsgId) {
              yield* reply(state, replyToMsgId, reason);
            }
          });

        if (
          state.activeTurn === null ||
          state.activeTurn.requestId !== turnRequestId ||
          state.runtime === null
        ) {
          yield* sendCancelled();
          return;
        }

        yield* cancelActiveDialog(state, true);

        const ownerSenderId = state.activeTurn.ownerSenderId;
        const replyToMsgId = state.activeTurn.replyToMsgId;
        const shortId = crypto.randomUUID().slice(0, 8);
        let session: DialogSession;

        switch (frame.method) {
          case "form": {
            const parsed = parseAskFormHtml(frame.html ?? "");
            if (!parsed.ok) {
              yield* sendCancelled(
                `⚠️ 无法渲染交互表单（${parsed.error}），已自动取消。`,
                replyToMsgId,
              );
              return;
            }
            session = createFormDialog(
              uiRequestId,
              shortId,
              ownerSenderId,
              parsed.form,
            );
            break;
          }

          case "confirm": {
            session = createConfirmDialog(
              uiRequestId,
              shortId,
              ownerSenderId,
              frame.title ?? "确认操作",
              frame.message ?? "",
            );
            break;
          }

          case "select": {
            const options = frame.options ?? [];
            if (options.length === 0) {
              yield* sendCancelled(
                "⚠️ 交互选择没有可用选项，已自动取消。",
                replyToMsgId,
              );
              return;
            }
            session = createSelectDialog(
              uiRequestId,
              shortId,
              ownerSenderId,
              frame.title ?? "请选择",
              options,
              frame.optionDetails,
            );
            break;
          }

          case "input":
          case "editor": {
            if (frame.secret === true) {
              yield* sendCancelled(
                "⚠️ 安全策略禁止在 QQ 聊天中收集敏感/密码输入，已自动取消。",
                replyToMsgId,
              );
              return;
            }
            session = createTextDialog(
              uiRequestId,
              shortId,
              ownerSenderId,
              frame.method,
              frame.title ?? "请输入内容",
              frame.placeholder ?? frame.prefill,
            );
            break;
          }

          default: {
            yield* Effect.logWarning(
              `Unsupported extension_ui_request method "${frame.method}" for ${state.chatKey}; cancelling`,
            );
            yield* sendCancelled();
            return;
          }
        }

        state.activeDialog = { session, replyToMsgId };
        const view = session.renderCurrent();
        yield* delivery.sendInteractivePrompt({
          chatType: state.chatType,
          targetId: state.targetId,
          replyToMsgId,
          content: view.content,
          keyboard: view.keyboard,
        });
      });

      const handleInteraction = Effect.fn("WorkerManager.handleInteraction")(
        function* (state: ChatState, event: QQInteractionEvent) {
          const dlg = state.activeDialog;
          if (dlg === null) {
            yield* Effect.logDebug(
              `Ignoring interaction ${event.id} for ${state.chatKey}: no active dialog`,
            );
            return;
          }
          if (event.operatorOpenId !== dlg.session.ownerSenderId) {
            yield* Effect.logDebug(
              `Ignoring interaction ${event.id} from non-owner ${event.operatorOpenId} (owner=${dlg.session.ownerSenderId})`,
            );
            return;
          }
          const outcome = dlg.session.handleButton(event.buttonData);
          if (outcome === null) {
            yield* Effect.logDebug(
              `Ignoring stale/unmatched button data "${event.buttonData}" for ${state.chatKey}`,
            );
            return;
          }
          yield* applyDialogOutcome(state, outcome, dlg.replyToMsgId);
        },
      );

      const requireIdle = (
        state: ChatState,
        replyToMsgId: string,
        actionName: string,
      ): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (state.activeTurn !== null || state.pendingQueue.length > 0) {
            yield* reply(
              state,
              replyToMsgId,
              `⚠️ 当前有任务正在运行或排队，无法执行 ${actionName}。请等待完成或先发送 \`/stop\`。`,
            );
            return false;
          }
          return true;
        });

      const handleInbound = Effect.fn("WorkerManager.handleInbound")(function* (
        state: ChatState,
        actorQueue: Queue.Queue<ActorMessage>,
        msg: InboundMessage,
      ) {
        // Messages carrying direct attachments are always treated as prompts (never control commands).
        const parsed =
          msg.attachments.length > 0
            ? ({ _tag: "Prompt", text: msg.content } as const)
            : parseUserInput(msg.content);

        // Route replies from the dialog owner directly into the active interactive dialog
        // (while still allowing /help, /status, and /stop to work normally).
        if (
          state.activeDialog !== null &&
          msg.senderId === state.activeDialog.session.ownerSenderId &&
          parsed._tag !== "Help" &&
          parsed._tag !== "Status" &&
          parsed._tag !== "Stop"
        ) {
          state.activeDialog.replyToMsgId = msg.msgId;
          if (state.activeTurn !== null) {
            state.activeTurn.replyToMsgId = msg.msgId;
          }
          const outcome = state.activeDialog.session.handleText(msg.content);
          yield* applyDialogOutcome(state, outcome, msg.msgId);
          return;
        }

        switch (parsed._tag) {
          case "Help": {
            yield* reply(state, msg.msgId, HELP_TEXT);
            return;
          }

          case "Stop": {
            const dropped = state.pendingQueue.length;
            state.pendingQueue.length = 0;
            yield* cancelActiveDialog(state, true);

            if (state.activeTurn === null) {
              yield* reply(
                state,
                msg.msgId,
                dropped > 0
                  ? `⏹️ 已清空 ${dropped} 条排队任务。`
                  : "当前没有正在运行的任务。",
              );
              return;
            }

            state.activeTurn.aborted = true;
            if (state.runtime !== null) {
              const abortRes = yield* state.runtime.client
                .abort()
                .pipe(Effect.result);
              if (Result.isFailure(abortRes)) {
                yield* Effect.logWarning(
                  `OMP abort failed for ${state.chatKey}: ${abortRes.failure.message}`,
                );
                yield* releaseRuntime(state);
              }
            }
            yield* reply(
              state,
              msg.msgId,
              dropped > 0
                ? `⏹️ 已发送中止请求，并清空 ${dropped} 条排队任务。`
                : "⏹️ 已发送中止请求。",
            );
            return;
          }

          case "Status": {
            if (state.binding === null) {
              const loaded = yield* store.getBinding(state.chatKey);
              if (Option.isSome(loaded)) {
                state.binding = loaded.value;
              }
            }

            const lines: Array<string> = ["**当前会话状态**", ""];
            if (state.binding === null) {
              lines.push(
                "- 绑定状态：未创建（发送任意消息或 `/new` 自动开启）",
              );
            } else {
              lines.push(`- 绑定状态：\`${state.binding.status}\``);
              lines.push(`- 工作目录：\`${state.binding.workspace_dir}\``);
              lines.push(
                `- Session ID：\`${state.binding.session_id ?? "未初始化"}\``,
              );
            }

            const runtimeConnected =
              state.runtime !== null && (yield* state.runtime.client.isAlive);
            lines.push(
              `- OMP 进程：${runtimeConnected ? "已连接" : "空闲已释放"}`,
            );
            lines.push(
              `- 任务状态：${state.activeDialog !== null ? "等待交互回答" : state.activeTurn !== null ? "运行中" : "空闲"}（排队 ${state.pendingQueue.length} 条）`,
            );

            if (runtimeConnected && state.runtime !== null) {
              const stOpt = yield* state.runtime.client
                .getState()
                .pipe(Effect.option);
              if (stOpt._tag === "Some") {
                const st = stOpt.value;
                if (st.model !== null && st.model !== undefined) {
                  lines.push(`- 模型：\`${st.model.provider}/${st.model.id}\``);
                }
                if (
                  st.thinkingLevel !== null &&
                  st.thinkingLevel !== undefined
                ) {
                  lines.push(`- Thinking：\`${st.thinkingLevel}\``);
                }
                if (st.contextUsage !== null && st.contextUsage !== undefined) {
                  lines.push(
                    `- 上下文：${st.contextUsage.tokens}/${st.contextUsage.contextWindow} (${st.contextUsage.percent.toFixed(1)}%)`,
                  );
                }
              }
            }

            yield* reply(state, msg.msgId, lines.join("\n"));
            return;
          }

          case "New": {
            if (!(yield* requireIdle(state, msg.msgId, "/new"))) {
              return;
            }
            if (state.binding === null) {
              const loaded = yield* store.getBinding(state.chatKey);
              if (Option.isSome(loaded)) {
                state.binding = loaded.value;
              }
            }

            const targetDirRes = yield* resolveWorkspacePath(
              fs,
              path,
              homeDir,
              config.storage.workspaceRoot,
              config.storage.workspaceAllowAnyPath,
              parsed.target,
              state.binding?.workspace_dir ?? null,
              state.chatKey,
            ).pipe(Effect.result);
            if (Result.isFailure(targetDirRes)) {
              yield* reply(state, msg.msgId, `❌ ${targetDirRes.failure}`);
              return;
            }
            const targetDir = targetDirRes.success;

            if (state.runtime !== null && state.runtime.cwd === targetDir) {
              const alive = yield* state.runtime.client.isAlive;
              if (alive) {
                const newRes = yield* state.runtime.client
                  .newSession()
                  .pipe(Effect.result);
                if (Result.isFailure(newRes)) {
                  yield* releaseRuntime(state);
                }
              } else {
                yield* releaseRuntime(state);
              }
            } else {
              yield* releaseRuntime(state);
            }

            const runtimeRes = yield* attachRuntime(
              state,
              targetDir,
              null,
            ).pipe(Effect.result);
            if (Result.isFailure(runtimeRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 新建会话失败：${runtimeRes.failure.message}`,
              );
              return;
            }

            const binding = yield* syncBindingFromRuntime(
              state,
              runtimeRes.success,
              true,
              true,
            );
            yield* reply(
              state,
              msg.msgId,
              [
                "✅ 已开启新会话",
                `- 工作目录：\`${binding.workspace_dir}\``,
                `- Session ID：\`${binding.session_id ?? "-"}\``,
              ].join("\n"),
            );
            return;
          }

          case "Resume": {
            if (!(yield* requireIdle(state, msg.msgId, "/resume"))) {
              return;
            }
            if (state.binding === null) {
              const loaded = yield* store.getBinding(state.chatKey);
              if (Option.isSome(loaded)) {
                state.binding = loaded.value;
              }
            }

            const sessionIdToResume =
              parsed.sessionId ?? state.binding?.session_id ?? null;
            if (sessionIdToResume === null) {
              yield* reply(
                state,
                msg.msgId,
                "⚠️ 没有可恢复的历史会话，请先使用 `/new` 或指定 `/resume <session_id>`。",
              );
              return;
            }

            const cwdRes =
              state.binding !== null
                ? yield* resolveWorkspacePath(
                    fs,
                    path,
                    homeDir,
                    config.storage.workspaceRoot,
                    config.storage.workspaceAllowAnyPath,
                    null,
                    state.binding.workspace_dir,
                    state.chatKey,
                  ).pipe(Effect.result)
                : yield* resolveWorkspacePath(
                    fs,
                    path,
                    homeDir,
                    config.storage.workspaceRoot,
                    config.storage.workspaceAllowAnyPath,
                    null,
                    null,
                    state.chatKey,
                  ).pipe(Effect.result);
            if (Result.isFailure(cwdRes)) {
              yield* reply(state, msg.msgId, `❌ ${cwdRes.failure}`);
              return;
            }
            const cwd = cwdRes.success;

            const runtimeRes = yield* attachRuntime(state, cwd, null).pipe(
              Effect.result,
            );
            if (Result.isFailure(runtimeRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 启动 OMP 失败：${runtimeRes.failure.message}`,
              );
              return;
            }

            const openRes = yield* runtimeRes.success.client
              .openSession({
                sessionId: sessionIdToResume,
              })
              .pipe(Effect.result);

            if (Result.isFailure(openRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 恢复会话失败：${openRes.failure.message}`,
              );
              return;
            }

            const binding = yield* syncBindingFromRuntime(
              state,
              runtimeRes.success,
              true,
              true,
            );
            yield* reply(
              state,
              msg.msgId,
              [
                `✅ 会话已${openRes.success.resumed ? "恢复" : "创建"}`,
                `- 工作目录：\`${binding.workspace_dir}\``,
                `- Session ID：\`${openRes.success.sessionId}\``,
              ].join("\n"),
            );
            return;
          }

          case "Close": {
            if (!(yield* requireIdle(state, msg.msgId, "/close"))) {
              return;
            }
            yield* releaseRuntime(state);
            const closed = yield* store.closeBinding(state.chatKey);
            if (Option.isSome(closed)) {
              state.binding = closed.value;
              yield* reply(
                state,
                msg.msgId,
                "✅ 已关闭当前会话（历史记录与工作区文件均已保留）。",
              );
            } else {
              yield* reply(state, msg.msgId, "当前没有打开的会话。");
            }
            return;
          }

          case "Model": {
            const runtimeRes = yield* ensureOpenSession(state).pipe(
              Effect.result,
            );
            if (Result.isFailure(runtimeRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 无法连接 OMP：${runtimeRes.failure.message}`,
              );
              return;
            }
            const client = runtimeRes.success.client;

            if (parsed.spec === null) {
              const stOpt = yield* client.getState().pipe(Effect.option);
              const modelsRes = yield* client
                .getAvailableModels()
                .pipe(Effect.result);
              const current =
                stOpt._tag === "Some" && stOpt.value.model
                  ? `\`${stOpt.value.model.provider}/${stOpt.value.model.id}\``
                  : "未知";
              const lines = [`**当前模型**：${current}`];
              if (Result.isSuccess(modelsRes) && modelsRes.success.length > 0) {
                lines.push("", "**可用模型（前 20 个）**：");
                for (const m of modelsRes.success.slice(0, 20)) {
                  lines.push(`- \`${m.provider}/${m.id}\``);
                }
                lines.push("", "使用 `/model <provider>/<model>` 切换。");
              }
              yield* reply(state, msg.msgId, lines.join("\n"));
              return;
            }

            if (!(yield* requireIdle(state, msg.msgId, "/model"))) {
              return;
            }

            const slashIdx = parsed.spec.indexOf("/");
            if (slashIdx <= 0 || slashIdx === parsed.spec.length - 1) {
              yield* reply(
                state,
                msg.msgId,
                "⚠️ 格式错误，请使用 `/model <provider>/<modelId>`。",
              );
              return;
            }
            const provider = parsed.spec.slice(0, slashIdx);
            const modelId = parsed.spec.slice(slashIdx + 1);
            const setRes = yield* client
              .setModel(provider, modelId)
              .pipe(Effect.result);
            if (Result.isFailure(setRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 切换模型失败：${setRes.failure.message}`,
              );
              return;
            }
            yield* reply(
              state,
              msg.msgId,
              `✅ 已切换模型为 \`${provider}/${modelId}\``,
            );
            return;
          }

          case "Thinking": {
            const runtimeRes = yield* ensureOpenSession(state).pipe(
              Effect.result,
            );
            if (Result.isFailure(runtimeRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 无法连接 OMP：${runtimeRes.failure.message}`,
              );
              return;
            }
            const client = runtimeRes.success.client;

            if (parsed.level === null) {
              const stOpt = yield* client.getState().pipe(Effect.option);
              const levelsRes = yield* client
                .getAvailableThinkingLevels()
                .pipe(Effect.result);
              const current =
                stOpt._tag === "Some"
                  ? (stOpt.value.thinkingLevel ?? "未知")
                  : "未知";
              const levels = Result.isSuccess(levelsRes)
                ? levelsRes.success
                : [];
              yield* reply(
                state,
                msg.msgId,
                [
                  `**当前 Thinking 等级**：\`${current}\``,
                  levels.length > 0
                    ? `**可选等级**：${levels.map((l) => `\`${l}\``).join(", ")}`
                    : "",
                  "使用 `/thinking <level>` 切换。",
                ]
                  .filter((line) => line.length > 0)
                  .join("\n"),
              );
              return;
            }

            if (!(yield* requireIdle(state, msg.msgId, "/thinking"))) {
              return;
            }

            const setRes = yield* client
              .setThinkingLevel(parsed.level)
              .pipe(Effect.result);
            if (Result.isFailure(setRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 切换 Thinking 等级失败：${setRes.failure.message}`,
              );
              return;
            }
            yield* reply(
              state,
              msg.msgId,
              `✅ Thinking 等级已切换为 \`${parsed.level}\``,
            );
            return;
          }

          case "Compact": {
            if (!(yield* requireIdle(state, msg.msgId, "/compact"))) {
              return;
            }
            const runtimeRes = yield* ensureOpenSession(state).pipe(
              Effect.result,
            );
            if (Result.isFailure(runtimeRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 无法连接 OMP：${runtimeRes.failure.message}`,
              );
              return;
            }
            const compactRes = yield* runtimeRes.success.client
              .compact(parsed.instructions ?? undefined)
              .pipe(Effect.result);
            if (Result.isFailure(compactRes)) {
              yield* reply(
                state,
                msg.msgId,
                `❌ 上下文压缩失败：${compactRes.failure.message}`,
              );
              return;
            }
            yield* reply(state, msg.msgId, "✅ 上下文压缩完成。");
            return;
          }

          case "Followup": {
            const turn: QueuedTurn = {
              msg,
              textOverride: parsed.message,
            };
            if (state.activeTurn === null) {
              yield* startTurn(state, actorQueue, turn);
              return;
            }
            if (state.pendingQueue.length >= config.worker.queueCapacity) {
              yield* reply(
                state,
                msg.msgId,
                `⚠️ 队列已满（上限 ${config.worker.queueCapacity} 条），请稍后再试。`,
              );
              return;
            }
            state.pendingQueue.push(turn);
            yield* reply(
              state,
              msg.msgId,
              `📥 已加入下一轮任务队列（当前第 ${state.pendingQueue.length} 位）。`,
            );
            return;
          }

          case "Prompt": {
            if (state.activeTurn !== null) {
              // Messages with direct attachments, quotes, or arriving during an active
              // interactive dialog queue cleanly instead of steering mid-stream.
              if (
                state.runtime !== null &&
                state.activeDialog === null &&
                msg.attachments.length === 0 &&
                msg.quoted === null
              ) {
                const steerText = formatPromptMessageText(msg, parsed.text);
                const steerRes = yield* state.runtime.client
                  .prompt(steerText, { streamingBehavior: "steer" })
                  .pipe(Effect.result);
                if (Result.isSuccess(steerRes)) {
                  yield* Effect.logInfo(
                    `Steered active turn for ${state.chatKey}`,
                  );
                  return;
                }
                yield* Effect.logWarning(
                  `Steer failed for ${state.chatKey} (${steerRes.failure.message}); falling back to followup queue`,
                );
              }

              if (state.pendingQueue.length >= config.worker.queueCapacity) {
                yield* reply(
                  state,
                  msg.msgId,
                  `⚠️ 队列已满（上限 ${config.worker.queueCapacity} 条），请稍后再试。`,
                );
                return;
              }
              state.pendingQueue.push({ msg });
              yield* reply(
                state,
                msg.msgId,
                `📥 已排入下一轮任务队列（第 ${state.pendingQueue.length} 位）。`,
              );
              return;
            }

            yield* startTurn(state, actorQueue, { msg });
            return;
          }
        }
      });

      const getOrCreateWorker = Effect.fn("WorkerManager.getOrCreateWorker")(
        function* (msg: InboundMessage) {
          const existing = workers.get(msg.chatKey);
          if (existing !== undefined) {
            return existing;
          }

          const state: ChatState = {
            chatKey: msg.chatKey,
            chatType: msg.chatType,
            targetId: msg.targetId,
            binding: null,
            runtime: null,
            activeTurn: null,
            activeDialog: null,
            pendingQueue: [],
          };
          const actorQueue = yield* Queue.unbounded<ActorMessage>();

          const actorLoop = Effect.forever(
            Effect.gen(function* () {
              const event = yield* Queue.take(actorQueue);
              switch (event._tag) {
                case "Inbound": {
                  yield* handleInbound(state, actorQueue, event.msg);
                  break;
                }
                case "Interaction": {
                  yield* handleInteraction(state, event.event);
                  break;
                }
                case "ExtensionUIRequest": {
                  yield* handleExtensionUIRequest(
                    state,
                    event.turnRequestId,
                    event.frame,
                  );
                  break;
                }
                case "TurnDone": {
                  if (state.activeTurn?.requestId === event.requestId) {
                    state.activeTurn = null;
                    yield* cancelActiveDialog(state, false);
                  }
                  if (
                    state.activeTurn === null &&
                    state.pendingQueue.length > 0
                  ) {
                    const nextTurn = state.pendingQueue.shift()!;
                    yield* startTurn(state, actorQueue, nextTurn);
                  }
                  break;
                }
                case "EvictIfIdle": {
                  if (
                    state.runtime !== null &&
                    state.activeTurn === null &&
                    state.pendingQueue.length === 0 &&
                    Option.isSome(config.worker.idleTimeout)
                  ) {
                    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                    const timeoutMs = Duration.toMillis(
                      config.worker.idleTimeout.value,
                    );
                    if (nowMs - state.runtime.lastActivityMs >= timeoutMs) {
                      yield* releaseRuntime(state);
                    }
                  }
                  break;
                }
              }
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(
                `Chat actor ${msg.chatKey} crashed: ${String(cause)}`,
              ),
            ),
          );

          yield* Effect.forkIn(actorLoop, managerScope);
          const entry = { state, queue: actorQueue };
          workers.set(msg.chatKey, entry);
          return entry;
        },
      );

      if (Option.isSome(config.worker.idleTimeout)) {
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep(Duration.seconds(60));
              for (const entry of workers.values()) {
                yield* Queue.offer(entry.queue, { _tag: "EvictIfIdle" });
              }
            }),
          ),
        );
      }

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          for (const entry of workers.values()) {
            if (entry.state.activeTurn !== null) {
              yield* Fiber.interrupt(entry.state.activeTurn.fiber).pipe(
                Effect.ignore,
              );
              entry.state.activeTurn = null;
            }
            yield* releaseRuntime(entry.state);
          }
        }),
      );

      const dispatch = Effect.fn("WorkerManager.dispatch")(function* (
        msg: InboundMessage,
      ) {
        const entry = yield* getOrCreateWorker(msg);
        yield* Queue.offer(entry.queue, { _tag: "Inbound", msg });
      });

      const dispatchInteraction = Effect.fn(
        "WorkerManager.dispatchInteraction",
      )(function* (event: QQInteractionEvent) {
        const chatKey =
          event.scene === "c2c"
            ? makeChatKey("c2c", event.userOpenId || event.operatorOpenId)
            : event.scene === "group"
              ? makeChatKey("group", event.groupOpenId)
              : "";
        if (chatKey.length === 0) {
          return;
        }
        const entry = workers.get(chatKey);
        if (entry === undefined) {
          yield* Effect.logDebug(
            `Ignoring interaction ${event.id} for ${chatKey}: no active worker`,
          );
          return;
        }
        yield* Queue.offer(entry.queue, { _tag: "Interaction", event });
      });

      const activeRuntimeCount = Effect.sync(() => {
        let count = 0;
        for (const entry of workers.values()) {
          if (entry.state.runtime !== null) {
            count += 1;
          }
        }
        return count;
      });

      return WorkerManager.of({
        dispatch,
        dispatchInteraction,
        activeRuntimeCount,
      });
    }),
  );
}
