import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Predicate,
  Queue,
  Ref,
  Schema,
  Stream,
} from "effect";
import { AppConfig } from "../config.ts";
import { QQAuth } from "./auth.ts";
import { parseInteractionEvent, type QQInteractionEvent } from "./keyboard.ts";
import { QQRest } from "./rest.ts";
import {
  C2CMessageEventSchema,
  FATAL_WS_CLOSE_CODES,
  GatewayPayloadSchema,
  GroupAtMessageEventSchema,
  HelloDataSchema,
  type InboundAttachment,
  type InboundMessage,
  INTENT_GROUP_AND_C2C,
  INTENT_INTERACTION,
  isSessionInvalidCloseCode,
  makeChatKey,
  normalizeAttachment,
  normalizeGroupContentWithMentions,
  parseMessageSceneExt,
  parseQQMsgElements,
  QQGatewayError,
  ReadyDataSchema,
  resolveGroupSenderName,
} from "./schema.ts";

const RECONNECT_BACKOFF_SECONDS = [2, 5, 10, 30, 60] as const;
const MAX_ACTIVE_RECONNECT_ATTEMPTS = 100;
const SLOW_PROBE_SECONDS = 300;
const RATE_LIMIT_DELAY_SECONDS = 60;
const QUICK_DISCONNECT_THRESHOLD_MS = 5_000;
const MAX_QUICK_DISCONNECTS = 3;

const decodeGatewayPayload = Schema.decodeUnknownEffect(GatewayPayloadSchema);
const decodeHelloData = Schema.decodeUnknownEffect(HelloDataSchema);
const decodeReadyData = Schema.decodeUnknownEffect(ReadyDataSchema);
const decodeC2CMessage = Schema.decodeUnknownEffect(C2CMessageEventSchema);
const decodeGroupAtMessage = Schema.decodeUnknownEffect(
  GroupAtMessageEventSchema,
);

interface SessionState {
  readonly sessionId: string | null;
  readonly lastSeq: number | null;
}

type WsEvent =
  | { readonly _tag: "Message"; readonly raw: string }
  | { readonly _tag: "Close"; readonly code: number; readonly reason: string }
  | { readonly _tag: "Error"; readonly message: string };

export class QQGateway extends Context.Service<
  QQGateway,
  {
    readonly inbound: Stream.Stream<InboundMessage>;
    readonly interactions: Stream.Stream<QQInteractionEvent>;
    readonly run: Effect.Effect<void, QQGatewayError>;
  }
>()("omp-qq-bot/qq/QQGateway") {
  static readonly layer = Layer.effect(
    QQGateway,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const auth = yield* QQAuth;
      const rest = yield* QQRest;
      const inboundQueue = yield* Queue.bounded<InboundMessage, Cause.Done>(
        256,
      );
      const interactionQueue = yield* Queue.bounded<
        QQInteractionEvent,
        Cause.Done
      >(128);
      const sessionRef = yield* Ref.make<SessionState>({
        sessionId: null,
        lastSeq: null,
      });

      const sendJson = (ws: WebSocket, payload: unknown): Effect.Effect<void> =>
        Effect.sync(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(payload));
          }
        });

      const sendIdentifyOrResume = Effect.fn("QQGateway.sendIdentifyOrResume")(
        function* (ws: WebSocket) {
          const token = yield* auth.getAccessToken.pipe(
            Effect.mapError(
              (err) =>
                new QQGatewayError({
                  message: `Failed to obtain access token for gateway auth: ${err.message}`,
                  fatal: false,
                }),
            ),
          );
          const session = yield* Ref.get(sessionRef);

          if (session.sessionId !== null && session.lastSeq !== null) {
            yield* sendJson(ws, {
              op: 6,
              d: {
                token: `QQBot ${token}`,
                session_id: session.sessionId,
                seq: session.lastSeq,
              },
            });
            yield* Effect.logInfo(
              `Sent QQ Gateway Resume (session_id=${session.sessionId}, seq=${session.lastSeq})`,
            );
          } else {
            const intents = config.qq.inlineKeyboard
              ? INTENT_GROUP_AND_C2C | INTENT_INTERACTION
              : INTENT_GROUP_AND_C2C;
            yield* sendJson(ws, {
              op: 2,
              d: {
                token: `QQBot ${token}`,
                intents,
                shard: [0, 1],
                properties: {
                  $os: process.platform,
                  $browser: "omp-qq-bot",
                  $device: "omp-qq-bot",
                },
              },
            });
            yield* Effect.logInfo(
              `Sent QQ Gateway Identify (intents=${intents})`,
            );
          }
        },
      );

      const handleDispatchEvent = Effect.fn("QQGateway.handleDispatchEvent")(
        function* (eventType: string, data: unknown) {
          if (eventType === "READY") {
            const ready = yield* decodeReadyData(data).pipe(Effect.option);
            if (ready._tag === "Some") {
              yield* Ref.update(sessionRef, (s) => ({
                ...s,
                sessionId: ready.value.session_id,
              }));
              yield* Effect.logInfo(
                `QQ Gateway READY (session_id=${ready.value.session_id})`,
              );
            }
            return;
          }

          if (eventType === "RESUMED") {
            yield* Effect.logInfo("QQ Gateway session RESUMED");
            return;
          }

          if (eventType === "C2C_MESSAGE_CREATE") {
            const decoded = yield* decodeC2CMessage(data).pipe(Effect.option);
            if (decoded._tag === "None") {
              yield* Effect.logWarning(
                "Ignoring malformed C2C_MESSAGE_CREATE payload",
              );
              return;
            }
            const msg = decoded.value;
            const content = (msg.content ?? "").trim();
            const attachments = (msg.attachments ?? [])
              .map(normalizeAttachment)
              .filter((a): a is InboundAttachment => a !== null);
            const { quoted, recentMessages } = parseQQMsgElements(
              msg.message_type,
              msg.msg_elements,
            );
            if (
              content.length === 0 &&
              attachments.length === 0 &&
              quoted === null
            ) {
              return;
            }
            const { msgIdx, refMsgIdx } = parseMessageSceneExt(
              msg.message_scene?.ext,
            );
            const inboundMsg: InboundMessage = {
              chatType: "c2c",
              chatKey: makeChatKey("c2c", msg.author.user_openid),
              targetId: msg.author.user_openid,
              senderId: msg.author.user_openid,
              senderName: null,
              isBot: false,
              shouldRespond: true,
              msgId: msg.id,
              msgIdx,
              refMsgIdx,
              content,
              timestamp: msg.timestamp ?? "",
              attachments,
              quoted,
              recentMessages,
            };
            yield* Queue.offer(inboundQueue, inboundMsg);
            return;
          }

          if (
            eventType === "GROUP_AT_MESSAGE_CREATE" ||
            eventType === "GROUP_MESSAGE_CREATE"
          ) {
            const decoded = yield* decodeGroupAtMessage(data).pipe(
              Effect.option,
            );
            if (decoded._tag === "None") {
              yield* Effect.logWarning(
                `Ignoring malformed ${eventType} payload`,
              );
              return;
            }
            const msg = decoded.value;
            const isAtEvent = eventType === "GROUP_AT_MESSAGE_CREATE";
            const isBotAuthor = msg.author.bot === true;
            const mentionsBot =
              isAtEvent ||
              (msg.mentions?.some((m) => m.is_you === true) ?? false);
            const shouldRespond = !isBotAuthor && mentionsBot;
            const content = normalizeGroupContentWithMentions(
              msg.content ?? "",
              msg.mentions,
              isAtEvent,
            );
            const attachments = (msg.attachments ?? [])
              .map(normalizeAttachment)
              .filter((a): a is InboundAttachment => a !== null);
            const { quoted, recentMessages } = parseQQMsgElements(
              msg.message_type,
              msg.msg_elements,
            );
            const scene = parseMessageSceneExt(msg.message_scene?.ext);
            const fallbackRefIdx =
              scene.refMsgIdx ??
              msg.msg_elements?.find(
                (el) => el.msg_idx !== undefined && el.msg_idx.length > 0,
              )?.msg_idx ??
              null;
            if (
              content.length === 0 &&
              attachments.length === 0 &&
              quoted === null
            ) {
              return;
            }
            const inboundMsg: InboundMessage = {
              chatType: "group",
              chatKey: makeChatKey("group", msg.group_openid),
              targetId: msg.group_openid,
              senderId: msg.author.member_openid,
              senderName: resolveGroupSenderName(msg.author),
              isBot: isBotAuthor,
              shouldRespond,
              msgId: msg.id,
              msgIdx: scene.msgIdx,
              refMsgIdx: fallbackRefIdx,
              content,
              timestamp: msg.timestamp ?? "",
              attachments,
              quoted,
              recentMessages,
            };
            yield* Queue.offer(inboundQueue, inboundMsg);
            return;
          }

          if (eventType === "INTERACTION_CREATE") {
            const event = parseInteractionEvent(data);
            if (event === null) {
              yield* Effect.logWarning(
                "Ignoring malformed INTERACTION_CREATE payload",
              );
              return;
            }
            yield* rest
              .ackInteraction(event.id, 0)
              .pipe(
                Effect.catch((err) =>
                  Effect.logWarning(
                    `Failed to ACK QQ interaction ${event.id}: ${err.message}`,
                  ),
                ),
              );
            yield* Queue.offer(interactionQueue, event);
            return;
          }

          yield* Effect.logDebug(
            `Ignoring unhandled QQ Gateway dispatch event: ${eventType}`,
          );
        },
      );

      const runSingleConnection = Effect.fn("QQGateway.runSingleConnection")(
        function* () {
          const gatewayUrl = yield* rest.getGatewayUrl.pipe(
            Effect.mapError(
              (err) =>
                new QQGatewayError({
                  message: `Failed to fetch gateway URL: ${err.message}`,
                  fatal: false,
                }),
            ),
          );

          yield* Effect.logInfo(
            `Connecting to QQ WebSocket Gateway: ${gatewayUrl}`,
          );

          const eventQueue = yield* Queue.unbounded<WsEvent>();
          const openedDeferred = yield* Deferred.make<void, QQGatewayError>();

          const ws = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const socket = new WebSocket(gatewayUrl);
              socket.addEventListener("open", () => {
                Deferred.doneUnsafe(openedDeferred, Effect.void);
              });
              socket.addEventListener("message", (event) => {
                if (Predicate.isString(event.data)) {
                  Queue.offerUnsafe(eventQueue, {
                    _tag: "Message",
                    raw: event.data,
                  });
                }
              });
              socket.addEventListener("close", (event) => {
                Deferred.doneUnsafe(
                  openedDeferred,
                  Effect.fail(
                    new QQGatewayError({
                      message: `WebSocket closed before open (code=${event.code}, reason=${event.reason})`,
                      code: event.code,
                      fatal: false,
                    }),
                  ),
                );
                Queue.offerUnsafe(eventQueue, {
                  _tag: "Close",
                  code: event.code,
                  reason: event.reason,
                });
              });
              socket.addEventListener("error", () => {
                Queue.offerUnsafe(eventQueue, {
                  _tag: "Error",
                  message: "WebSocket transport error",
                });
              });
              return socket;
            }),
            (socket) =>
              Effect.sync(() => {
                if (
                  socket.readyState === WebSocket.OPEN ||
                  socket.readyState === WebSocket.CONNECTING
                ) {
                  socket.close(1000, "shutdown");
                }
              }),
          );

          yield* Deferred.await(openedDeferred).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(20),
              orElse: () =>
                Effect.fail(
                  new QQGatewayError({
                    message: "Timed out connecting to QQ WebSocket Gateway",
                    fatal: false,
                  }),
                ),
            }),
          );

          yield* Effect.logInfo("QQ WebSocket connected");

          const heartbeatIntervalMsRef = yield* Ref.make(30_000);
          const lastAckAtMsRef = yield* Ref.make<number | null>(null);
          const heartbeatFiberRef = yield* Ref.make<Fiber.Fiber<
            void,
            never
          > | null>(null);

          const stopHeartbeat = Effect.gen(function* () {
            const existing = yield* Ref.getAndSet(heartbeatFiberRef, null);
            if (existing !== null) {
              yield* Fiber.interrupt(existing);
            }
          });

          const startHeartbeat = (intervalMs: number) =>
            Effect.gen(function* () {
              yield* stopHeartbeat;
              const sendIntervalMs = Math.max(
                5_000,
                Math.floor(intervalMs * 0.8),
              );
              yield* Ref.set(heartbeatIntervalMsRef, sendIntervalMs);
              const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
              yield* Ref.set(lastAckAtMsRef, nowMs);

              const loop = Effect.forever(
                Effect.gen(function* () {
                  yield* Effect.sleep(Duration.millis(sendIntervalMs));
                  const lastAck = yield* Ref.get(lastAckAtMsRef);
                  const currentMs = DateTime.toEpochMillis(yield* DateTime.now);
                  const ackTimeoutMs = Math.max(sendIntervalMs * 2.5, 60_000);

                  if (lastAck !== null && currentMs - lastAck > ackTimeoutMs) {
                    yield* Effect.logWarning(
                      `QQ Gateway heartbeat ACK stale (${Math.round((currentMs - lastAck) / 1000)}s); closing socket to reconnect`,
                    );
                    yield* Effect.sync(() => {
                      if (ws.readyState === WebSocket.OPEN) {
                        ws.close(4000, "heartbeat timeout");
                      }
                    });
                    return;
                  }

                  const session = yield* Ref.get(sessionRef);
                  yield* sendJson(ws, { op: 1, d: session.lastSeq });
                }),
              );

              const fiber = yield* Effect.forkScoped(loop);
              yield* Ref.set(heartbeatFiberRef, fiber);
            });

          try {
            while (true) {
              const event = yield* Queue.take(eventQueue);
              if (event._tag === "Error") {
                yield* Effect.logWarning(
                  `QQ WebSocket error: ${event.message}`,
                );
                continue;
              }
              if (event._tag === "Close") {
                return { code: event.code, reason: event.reason };
              }

              let parsedJson: unknown;
              try {
                parsedJson = JSON.parse(event.raw);
              } catch {
                yield* Effect.logWarning(
                  "Ignoring non-JSON QQ WebSocket frame",
                );
                continue;
              }

              const payloadOpt = yield* decodeGatewayPayload(parsedJson).pipe(
                Effect.option,
              );
              if (payloadOpt._tag === "None") {
                yield* Effect.logWarning(
                  "Ignoring invalid QQ Gateway payload frame",
                );
                continue;
              }

              const payload = payloadOpt.value;
              if (Predicate.isNumber(payload.s)) {
                const seq = payload.s;
                yield* Ref.update(sessionRef, (s) =>
                  s.lastSeq === null || seq > s.lastSeq
                    ? { ...s, lastSeq: seq }
                    : s,
                );
              }

              switch (payload.op) {
                case 10: {
                  const hello = yield* decodeHelloData(payload.d).pipe(
                    Effect.option,
                  );
                  const intervalMs =
                    hello._tag === "Some"
                      ? hello.value.heartbeat_interval
                      : 30_000;
                  yield* Effect.logDebug(
                    `QQ Gateway Hello (heartbeat_interval=${intervalMs}ms)`,
                  );
                  yield* startHeartbeat(intervalMs);
                  yield* sendIdentifyOrResume(ws);
                  break;
                }
                case 0: {
                  if (Predicate.isString(payload.t) && payload.t.length > 0) {
                    yield* handleDispatchEvent(payload.t, payload.d);
                  }
                  break;
                }
                case 11: {
                  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                  yield* Ref.set(lastAckAtMsRef, nowMs);
                  break;
                }
                case 7: {
                  yield* Effect.logInfo(
                    "QQ Gateway requested reconnect (op 7)",
                  );
                  yield* Effect.sync(() => ws.close(4000, "server reconnect"));
                  break;
                }
                case 9: {
                  const resumable = Predicate.isBoolean(payload.d)
                    ? payload.d
                    : false;
                  yield* Effect.logWarning(
                    `QQ Gateway Invalid Session (op 9, resumable=${resumable})`,
                  );
                  if (!resumable) {
                    yield* Ref.set(sessionRef, {
                      sessionId: null,
                      lastSeq: null,
                    });
                  }
                  yield* Effect.sync(() => ws.close(4000, "invalid session"));
                  break;
                }
                default: {
                  yield* Effect.logDebug(
                    `Ignoring unknown QQ Gateway op=${payload.op}`,
                  );
                }
              }
            }
          } finally {
            yield* stopHeartbeat;
          }
        },
      );

      const run = Effect.gen(function* () {
        let backoffIndex = 0;
        let quickDisconnectCount = 0;

        while (true) {
          const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          const outcome = yield* Effect.scoped(runSingleConnection()).pipe(
            Effect.map((close) => ({ _tag: "Closed" as const, ...close })),
            Effect.catchTag("QQGatewayError", (err) =>
              Effect.succeed({ _tag: "Failed" as const, error: err }),
            ),
          );

          const elapsedMs =
            DateTime.toEpochMillis(yield* DateTime.now) - startedAtMs;

          if (outcome._tag === "Failed") {
            if (outcome.error.fatal) {
              return yield* outcome.error;
            }
            yield* Effect.logWarning(
              `QQ Gateway connection failed: ${outcome.error.message}`,
            );
          } else {
            const { code, reason } = outcome;
            yield* Effect.logWarning(
              `QQ Gateway closed (code=${code}, reason=${reason || "-"})`,
            );

            const fatalReason = FATAL_WS_CLOSE_CODES.get(code);
            if (fatalReason !== undefined) {
              return yield* new QQGatewayError({
                message: `QQ Gateway fatal close (${code}): ${fatalReason}. Check QQ Open Platform configuration.`,
                code,
                fatal: true,
              });
            }

            if (elapsedMs < QUICK_DISCONNECT_THRESHOLD_MS) {
              quickDisconnectCount += 1;
              if (quickDisconnectCount >= MAX_QUICK_DISCONNECTS) {
                return yield* new QQGatewayError({
                  message: `Too many quick disconnects (${quickDisconnectCount}x under 5s). Verify QQ_APP_ID, QQ_CLIENT_SECRET, and bot intents.`,
                  code,
                  fatal: true,
                });
              }
            } else {
              quickDisconnectCount = 0;
              backoffIndex = 0;
            }

            if (code === 4004) {
              yield* auth.invalidate;
            }
            if (isSessionInvalidCloseCode(code)) {
              yield* Ref.set(sessionRef, { sessionId: null, lastSeq: null });
            }
            if (code === 4008) {
              yield* Effect.logWarning(
                `QQ Gateway rate limited (4008); sleeping ${RATE_LIMIT_DELAY_SECONDS}s`,
              );
              yield* Effect.sleep(Duration.seconds(RATE_LIMIT_DELAY_SECONDS));
              continue;
            }
          }

          const delaySec =
            backoffIndex >= MAX_ACTIVE_RECONNECT_ATTEMPTS
              ? SLOW_PROBE_SECONDS
              : RECONNECT_BACKOFF_SECONDS[
                  Math.min(backoffIndex, RECONNECT_BACKOFF_SECONDS.length - 1)
                ]!;
          backoffIndex += 1;
          yield* Effect.logInfo(
            `Reconnecting to QQ Gateway in ${delaySec}s (attempt ${backoffIndex})`,
          );
          yield* Effect.sleep(Duration.seconds(delaySec));
        }
      }).pipe(
        Effect.ensuring(
          Effect.all([Queue.end(inboundQueue), Queue.end(interactionQueue)], {
            discard: true,
          }),
        ),
      );

      const inbound = Stream.fromQueue(inboundQueue);
      const interactions = Stream.fromQueue(interactionQueue);

      return QQGateway.of({
        inbound,
        interactions,
        run,
      });
    }),
  );
}
