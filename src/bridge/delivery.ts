import {
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Path,
  Queue,
  Ref,
  Result,
} from "effect";
import { AppConfig } from "../config.ts";
import {
  BridgeStore,
  type ChatType,
  type EnqueueOutboxInput,
  type OutboxItem,
} from "../db/store.ts";
import { QQRest, type SendMessageResult } from "../qq/rest.ts";
import type { InlineKeyboard } from "../qq/keyboard.ts";
import {
  type QQApiError,
  type QQAuthError,
  QQUploadError,
} from "../qq/schema.ts";
import {
  detectMediaFileType,
  type MediaKind,
  QQUploader,
} from "../qq/upload.ts";
import { chunkMarkdown } from "./chunker.ts";

const MAX_DELIVERY_ATTEMPTS = 5;
const MSG_SEQ_CACHE_MAX = 2000;
const PASSIVE_FALLBACK_CODES: ReadonlySet<number> = new Set([
  304103, // passive reply msg_id expired
  40034005, // passive reply msg_id expired
  40034128, // passive reply window or reply count exceeded
]);
const TYPING_DEBOUNCE_MS = 50_000;

const hasPassiveFallbackCode = (err: QQApiError): boolean =>
  (err.qqCode !== null && PASSIVE_FALLBACK_CODES.has(err.qqCode)) ||
  (err.errCode !== null && PASSIVE_FALLBACK_CODES.has(err.errCode));

const isHttpUrl = (source: string): boolean => {
  try {
    const parsed = new URL(source);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

const toMediaKind = (raw: string | null): MediaKind => {
  if (
    raw === "image" ||
    raw === "file" ||
    raw === "video" ||
    raw === "voice" ||
    raw === "auto"
  ) {
    return raw;
  }
  return "auto";
};

export interface SendMediaSyncParams {
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly replyToMsgId: string | null;
  readonly source: string;
  readonly isUrl: boolean;
  readonly mediaKind: MediaKind;
  readonly fileName: string;
  readonly fileSize: number;
  readonly caption: string | null;
}

export interface SendInteractivePromptParams {
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly replyToMsgId: string | null;
  readonly content: string;
  readonly keyboard: InlineKeyboard | null;
}

export class DeliveryService extends Context.Service<
  DeliveryService,
  {
    readonly outboxMediaRootDir: string;
    enqueue(input: EnqueueOutboxInput): Effect.Effect<number>;
    sendInteractivePrompt(
      params: SendInteractivePromptParams,
    ): Effect.Effect<void>;
    sendMediaSync(
      params: SendMediaSyncParams,
    ): Effect.Effect<void, QQUploadError | QQApiError | QQAuthError>;
    sendC2CTyping(
      userOpenId: string,
      replyToMsgId: string,
    ): Effect.Effect<void>;
    readonly run: Effect.Effect<void>;
  }
>()("omp-qq-bot/bridge/DeliveryService") {
  static readonly layer = Layer.effect(
    DeliveryService,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const store = yield* BridgeStore;
      const rest = yield* QQRest;
      const uploader = yield* QQUploader;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const outboxMediaRootDir = path.join(
        config.storage.dataDir,
        "attachments",
        "outbox",
      );

      const wakeupQueue = yield* Queue.sliding<void>(1);
      const msgSeqRef = yield* Ref.make<Map<string, number>>(new Map());
      const typingDebounceRef = yield* Ref.make<Map<string, number>>(new Map());

      const nextMsgSeq = (key: string): Effect.Effect<number> =>
        Ref.modify(msgSeqRef, (map) => {
          const next = (map.get(key) ?? 0) + 1;
          const copy = new Map(map);
          copy.set(key, next);
          if (copy.size > MSG_SEQ_CACHE_MAX) {
            const firstKey = copy.keys().next().value;
            if (firstKey !== undefined) {
              copy.delete(firstKey);
            }
          }
          return [next, copy] as const;
        });

      const enqueue = Effect.fn("DeliveryService.enqueue")(function* (
        input: EnqueueOutboxInput,
      ) {
        const id = yield* store.enqueueOutbox(input);
        yield* Queue.offer(wakeupQueue, undefined);
        return id;
      });

      const sendC2CTyping = Effect.fn("DeliveryService.sendC2CTyping")(
        function* (userOpenId: string, replyToMsgId: string) {
          if (!config.qq.c2cTyping || replyToMsgId.length === 0) {
            return;
          }
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const shouldSend = yield* Ref.modify(typingDebounceRef, (map) => {
            const last = map.get(userOpenId) ?? 0;
            if (nowMs - last < TYPING_DEBOUNCE_MS) {
              return [false, map] as const;
            }
            const copy = new Map(map);
            copy.set(userOpenId, nowMs);
            return [true, copy] as const;
          });
          if (!shouldSend) {
            return;
          }
          const seq = yield* nextMsgSeq(replyToMsgId);
          yield* rest
            .sendTyping({
              userOpenId,
              replyToMsgId,
              msgSeq: seq,
              durationSeconds: 60,
            })
            .pipe(
              Effect.catch((err) =>
                Effect.logDebug(
                  `C2C typing indicator failed (ignored): ${err.message}`,
                ),
              ),
            );
        },
      );

      const sendTextChunk = Effect.fn("DeliveryService.sendTextChunk")(
        function* (
          chatType: ChatType,
          targetId: string,
          replyToMsgId: string | null,
          chunk: string,
          label: string,
          keyboard: InlineKeyboard | null = null,
        ): Effect.fn.Return<SendMessageResult, QQApiError | QQAuthError> {
          const seqKey = replyToMsgId ?? targetId;
          const markdown = config.qq.markdownSupport;
          const effectiveKeyboard =
            markdown && config.qq.inlineKeyboard ? keyboard : null;

          const attemptSend = (
            msgId: string | null,
            useMarkdown: boolean,
            kb: InlineKeyboard | null,
          ) =>
            Effect.gen(function* () {
              const msgSeq = yield* nextMsgSeq(seqKey);
              return yield* rest.sendMessage({
                chatType,
                targetId,
                content: chunk,
                replyToMsgId: msgId,
                msgSeq,
                markdown: useMarkdown,
                keyboard: kb,
              });
            });

          return yield* attemptSend(
            replyToMsgId,
            markdown,
            effectiveKeyboard,
          ).pipe(
            Effect.catchTag("QQApiError", (err) => {
              if (replyToMsgId !== null && hasPassiveFallbackCode(err)) {
                return Effect.gen(function* () {
                  yield* Effect.logWarning(
                    `Passive reply failed (code=${err.qqCode ?? err.errCode}) for ${label}; retrying without msg_id`,
                  );
                  return yield* attemptSend(null, markdown, effectiveKeyboard);
                });
              }
              if (
                effectiveKeyboard !== null &&
                err.status === 400 &&
                !err.permanent
              ) {
                return Effect.gen(function* () {
                  yield* Effect.logWarning(
                    `Inline keyboard rejected for ${label} (${err.message}); retrying without keyboard`,
                  );
                  return yield* attemptSend(replyToMsgId, markdown, null).pipe(
                    Effect.catchTag("QQApiError", (mdErr) =>
                      markdown && mdErr.status === 400 && !mdErr.permanent
                        ? attemptSend(replyToMsgId, false, null)
                        : Effect.fail(mdErr),
                    ),
                  );
                });
              }
              if (markdown && err.status === 400 && !err.permanent) {
                return Effect.gen(function* () {
                  yield* Effect.logWarning(
                    `Markdown send rejected for ${label} (${err.message}); falling back to plain text`,
                  );
                  return yield* attemptSend(replyToMsgId, false, null);
                });
              }
              return Effect.fail(err);
            }),
          );
        },
      );

      const sendInteractivePrompt = Effect.fn(
        "DeliveryService.sendInteractivePrompt",
      )(function* (params: SendInteractivePromptParams) {
        const chunks = chunkMarkdown(params.content);
        if (chunks.length === 0) {
          return;
        }
        const result = yield* Effect.forEach(
          chunks,
          (chunk, idx) =>
            sendTextChunk(
              params.chatType,
              params.targetId,
              params.replyToMsgId,
              chunk,
              "interactive_prompt",
              idx === chunks.length - 1 ? params.keyboard : null,
            ),
          { concurrency: 1 },
        ).pipe(Effect.result);

        if (Result.isSuccess(result)) {
          if (params.chatType === "group" && config.groupContext.enabled) {
            const first = result.success[0];
            if (first?.id) {
              yield* store.recordGroupMessage(
                {
                  groupOpenId: params.targetId,
                  msgId: first.id,
                  msgIdx: first.refIdx,
                  senderId: "__bot__",
                  senderName: "Bot",
                  isBot: true,
                  content: params.content,
                  attachmentsJson: null,
                },
                config.groupContext.storeLimit,
              );
            }
          }
          return;
        }

        yield* Effect.logWarning(
          `Direct interactive prompt send failed (${result.failure.message}); falling back to outbox text delivery`,
        );
        yield* enqueue({
          chatKey: `${params.chatType}:${params.targetId}`,
          chatType: params.chatType,
          targetId: params.targetId,
          replyToMsgId: params.replyToMsgId,
          content: params.content,
        }).pipe(Effect.ignore);
      });

      const sendRichMediaWithFallback = Effect.fn(
        "DeliveryService.sendRichMediaWithFallback",
      )(function* (
        chatType: ChatType,
        targetId: string,
        replyToMsgId: string | null,
        fileInfo: string,
        label: string,
      ): Effect.fn.Return<void, QQApiError | QQAuthError> {
        const seqKey = replyToMsgId ?? targetId;
        const attemptSend = (msgId: string | null) =>
          Effect.gen(function* () {
            const msgSeq = yield* nextMsgSeq(seqKey);
            yield* rest.sendRichMedia({
              chatType,
              targetId,
              fileInfo,
              replyToMsgId: msgId,
              msgSeq,
            });
          });

        return yield* attemptSend(replyToMsgId).pipe(
          Effect.catchTag("QQApiError", (err) => {
            if (replyToMsgId !== null && hasPassiveFallbackCode(err)) {
              return Effect.gen(function* () {
                yield* Effect.logWarning(
                  `Passive media reply failed (code=${err.qqCode ?? err.errCode}) for ${label}; retrying without msg_id`,
                );
                return yield* attemptSend(null);
              });
            }
            return Effect.fail(err);
          }),
        );
      });

      const sendMediaSync = Effect.fn("DeliveryService.sendMediaSync")(
        function* (
          params: SendMediaSyncParams,
        ): Effect.fn.Return<void, QQUploadError | QQApiError | QQAuthError> {
          const fileType = detectMediaFileType(
            params.fileName || params.source,
            params.mediaKind,
          );
          const fileInfo = params.isUrl
            ? yield* uploader.uploadUrl({
                chatType: params.chatType,
                targetId: params.targetId,
                url: params.source,
                fileType,
                fileName: params.fileName,
              })
            : yield* uploader.uploadLocalFile({
                chatType: params.chatType,
                targetId: params.targetId,
                filePath: params.source,
                fileSize: params.fileSize,
                fileType,
                fileName: params.fileName,
              });

          yield* sendRichMediaWithFallback(
            params.chatType,
            params.targetId,
            params.replyToMsgId,
            fileInfo,
            params.fileName,
          );

          // QQ msg_type=7 ignores the `content` field; deliver any non-empty caption as a text message.
          const caption = (params.caption ?? "").trim();
          if (caption.length > 0) {
            const chunks = chunkMarkdown(caption);
            for (const chunk of chunks) {
              yield* sendTextChunk(
                params.chatType,
                params.targetId,
                params.replyToMsgId,
                chunk,
                `caption:${params.fileName}`,
              );
            }
          }
        },
      );

      const cleanupSnapshotIfOwned = (
        filePath: string,
      ): Effect.Effect<void> => {
        const resolved = path.resolve(filePath);
        const root = path.resolve(outboxMediaRootDir);
        if (!resolved.startsWith(`${root}${path.sep}`)) {
          return Effect.void;
        }
        return fs.remove(resolved, { force: true }).pipe(Effect.ignore);
      };

      const deliverMediaItem = Effect.fn("DeliveryService.deliverMediaItem")(
        function* (item: OutboxItem) {
          const mediaPath = item.media_path!;
          const isUrl = isHttpUrl(mediaPath);
          const fileName = item.media_name ?? path.basename(mediaPath);
          let fileSize = 0;

          if (!isUrl) {
            const statRes = yield* fs.stat(mediaPath).pipe(Effect.result);
            if (Result.isFailure(statRes)) {
              yield* store.markOutboxAttemptFailed(
                item.id,
                item.attempts + 1,
                `Outbox snapshot missing: ${mediaPath}`,
                true,
              );
              return;
            }
            fileSize = Number(statRes.success.size);
          }

          const result = yield* sendMediaSync({
            chatType: item.chat_type,
            targetId: item.target_id,
            replyToMsgId: item.reply_to_msg_id,
            source: mediaPath,
            isUrl,
            mediaKind: toMediaKind(item.media_kind),
            fileName,
            fileSize,
            caption: item.content.trim().length > 0 ? item.content : null,
          }).pipe(Effect.result);

          if (Result.isSuccess(result)) {
            yield* store.markOutboxSent(item.id);
            if (!isUrl) {
              yield* cleanupSnapshotIfOwned(mediaPath);
            }
            yield* Effect.logInfo(
              `Delivered media outbox #${item.id} (${fileName}) to ${item.chat_key}`,
            );
            return;
          }

          const err = result.failure;
          const nextAttempts = item.attempts + 1;
          const isPermanent =
            (err._tag === "QQApiError" && err.permanent) ||
            (err._tag === "QQUploadError" && !err.retryable);
          const terminal = isPermanent || nextAttempts >= MAX_DELIVERY_ATTEMPTS;

          yield* store.markOutboxAttemptFailed(
            item.id,
            nextAttempts,
            err.message,
            terminal,
          );

          if (terminal) {
            if (!isUrl) {
              yield* cleanupSnapshotIfOwned(mediaPath);
            }
            yield* Effect.logError(
              `Media outbox #${item.id} permanently failed for ${item.chat_key}: ${err.message}`,
            );
            yield* enqueue({
              chatKey: item.chat_key,
              chatType: item.chat_type,
              targetId: item.target_id,
              replyToMsgId: item.reply_to_msg_id,
              content: `❌ 后台文件上传发送失败（${fileName}）：${err.message}`,
            }).pipe(Effect.ignore);
          } else {
            yield* Effect.logWarning(
              `Media outbox #${item.id} attempt ${nextAttempts}/${MAX_DELIVERY_ATTEMPTS} failed: ${err.message}`,
            );
          }
        },
      );

      const deliverItem = Effect.fn("DeliveryService.deliverItem")(function* (
        item: OutboxItem,
      ) {
        if (item.media_path !== null && item.media_path.length > 0) {
          yield* deliverMediaItem(item);
          return;
        }

        const chunks = chunkMarkdown(item.content);
        if (chunks.length === 0) {
          yield* store.markOutboxSent(item.id);
          return;
        }

        const result = yield* Effect.forEach(
          chunks,
          (chunk) =>
            sendTextChunk(
              item.chat_type,
              item.target_id,
              item.reply_to_msg_id,
              chunk,
              `outbox #${item.id}`,
            ),
          { concurrency: 1 },
        ).pipe(Effect.result);

        if (Result.isSuccess(result)) {
          yield* store.markOutboxSent(item.id);
          if (item.chat_type === "group" && config.groupContext.enabled) {
            const firstId = result.success[0]?.id ?? `bot_outbox_${item.id}`;
            const firstRefIdx = result.success[0]?.refIdx ?? null;
            yield* store.recordGroupMessage(
              {
                groupOpenId: item.target_id,
                msgId: firstId,
                msgIdx: firstRefIdx,
                senderId: "__bot__",
                senderName: "Bot",
                isBot: true,
                content: item.content,
                attachmentsJson: null,
              },
              config.groupContext.storeLimit,
            );
          }
          yield* Effect.logDebug(
            `Delivered outbox #${item.id} (${chunks.length} chunk(s)) to ${item.chat_key}`,
          );
          return;
        }

        const err = result.failure;
        const nextAttempts = item.attempts + 1;
        const isPermanent = err._tag === "QQApiError" && err.permanent;
        const terminal = isPermanent || nextAttempts >= MAX_DELIVERY_ATTEMPTS;
        const errMessage = err.message;

        yield* store.markOutboxAttemptFailed(
          item.id,
          nextAttempts,
          errMessage,
          terminal,
        );
        if (terminal) {
          yield* Effect.logError(
            `Outbox #${item.id} permanently failed for ${item.chat_key} after ${nextAttempts} attempt(s): ${errMessage}`,
          );
        } else {
          yield* Effect.logWarning(
            `Outbox #${item.id} attempt ${nextAttempts}/${MAX_DELIVERY_ATTEMPTS} failed for ${item.chat_key}: ${errMessage}`,
          );
        }
      });

      const drainPending = Effect.gen(function* () {
        const items = yield* store.listPendingOutbox(20);
        for (const item of items) {
          yield* deliverItem(item);
        }
        return items.length;
      });

      const run = Effect.forever(
        Effect.gen(function* () {
          const processed = yield* drainPending;
          if (processed > 0) {
            yield* Effect.sleep(Duration.millis(250));
            return;
          }
          yield* Queue.take(wakeupQueue).pipe(
            Effect.timeoutOption(Duration.seconds(5)),
          );
        }),
      ).pipe(Effect.withSpan("DeliveryService.run"));

      return DeliveryService.of({
        outboxMediaRootDir,
        enqueue,
        sendInteractivePrompt,
        sendMediaSync,
        sendC2CTyping,
        run,
      });
    }),
  );
}
