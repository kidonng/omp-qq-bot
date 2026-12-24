import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Queue,
  Ref,
  Result,
} from "effect";
import { AppConfig } from "../config.ts";
import {
  BridgeStore,
  type EnqueueOutboxInput,
  type OutboxItem,
} from "../db/store.ts";
import { QQRest } from "../qq/rest.ts";
import type { QQApiError, QQAuthError } from "../qq/schema.ts";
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

export class DeliveryService extends Context.Service<
  DeliveryService,
  {
    enqueue(input: EnqueueOutboxInput): Effect.Effect<number>;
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

      const sendSingleChunk = Effect.fn("DeliveryService.sendSingleChunk")(
        function* (
          item: OutboxItem,
          chunk: string,
        ): Effect.fn.Return<void, QQApiError | QQAuthError> {
          const seqKey = item.reply_to_msg_id ?? item.target_id;
          const markdown = config.qq.markdownSupport;

          const attemptSend = (
            replyToMsgId: string | null,
            useMarkdown: boolean,
          ) =>
            Effect.gen(function* () {
              const msgSeq = yield* nextMsgSeq(seqKey);
              yield* rest.sendMessage({
                chatType: item.chat_type,
                targetId: item.target_id,
                content: chunk,
                replyToMsgId,
                msgSeq,
                markdown: useMarkdown,
              });
            });

          return yield* attemptSend(item.reply_to_msg_id, markdown).pipe(
            Effect.catchTag("QQApiError", (err) => {
              // If passive reply expired or hit count quota, retry once proactively (without msg_id).
              if (
                item.reply_to_msg_id !== null &&
                hasPassiveFallbackCode(err)
              ) {
                return Effect.gen(function* () {
                  yield* Effect.logWarning(
                    `Passive reply failed (code=${err.qqCode ?? err.errCode}) for outbox #${item.id}; retrying without msg_id`,
                  );
                  return yield* attemptSend(null, markdown);
                });
              }
              // If Markdown payload was rejected with a non-permanent 400 error, fall back to plain text.
              if (markdown && err.status === 400 && !err.permanent) {
                return Effect.gen(function* () {
                  yield* Effect.logWarning(
                    `Markdown send rejected for outbox #${item.id} (${err.message}); falling back to plain text`,
                  );
                  return yield* attemptSend(item.reply_to_msg_id, false);
                });
              }
              return Effect.fail(err);
            }),
          );
        },
      );

      const deliverItem = Effect.fn("DeliveryService.deliverItem")(function* (
        item: OutboxItem,
      ) {
        const chunks = chunkMarkdown(item.content);
        if (chunks.length === 0) {
          yield* store.markOutboxSent(item.id);
          return;
        }

        const result = yield* Effect.forEach(
          chunks,
          (chunk) => sendSingleChunk(item, chunk),
          { concurrency: 1 },
        ).pipe(Effect.result);

        if (Result.isSuccess(result)) {
          yield* store.markOutboxSent(item.id);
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
            // Brief pause before checking if retriable items remain.
            yield* Effect.sleep(Duration.millis(250));
            return;
          }
          yield* Queue.take(wakeupQueue).pipe(
            Effect.timeoutOption(Duration.seconds(5)),
          );
        }),
      ).pipe(Effect.withSpan("DeliveryService.run"));

      return DeliveryService.of({
        enqueue,
        sendC2CTyping,
        run,
      });
    }),
  );
}
