import { Context, Duration, Effect, Layer, Stream } from "effect";
import { AppConfig, type AppConfigShape } from "../config.ts";
import { BridgeStore } from "../db/store.ts";
import { QQGateway } from "../qq/gateway.ts";
import type { InboundMessage } from "../qq/schema.ts";
import { WorkerManager } from "./worker.ts";

const SEEN_MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;

export const isAuthorizedMessage = (
  config: AppConfigShape["qq"],
  msg: InboundMessage,
): boolean => {
  if (msg.chatType === "c2c") {
    return config.allowedUsers.has(msg.senderId);
  }
  if (!config.allowedGroups.has(msg.targetId)) {
    return false;
  }
  if (config.allowedGroupMembers.size === 0) {
    return true;
  }
  return config.allowedGroupMembers.has(msg.senderId);
};

export class BridgeRouter extends Context.Service<
  BridgeRouter,
  {
    handleInbound(msg: InboundMessage): Effect.Effect<boolean>;
    readonly run: Effect.Effect<void>;
  }
>()("omp-qq-bot/bridge/BridgeRouter") {
  static readonly layer = Layer.effect(
    BridgeRouter,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const store = yield* BridgeStore;
      const gateway = yield* QQGateway;
      const workers = yield* WorkerManager;

      const handleInbound = Effect.fn("BridgeRouter.handleInbound")(function* (
        msg: InboundMessage,
      ) {
        // Cache every message in allowed groups into the local sliding window
        // without touching `seen_messages` or spawning OMP.
        if (
          msg.chatType === "group" &&
          config.groupContext.enabled &&
          config.qq.allowedGroups.has(msg.targetId)
        ) {
          const senderLabel =
            msg.senderName !== null && msg.senderName.length > 0
              ? msg.senderName
              : msg.senderId.slice(0, 8);
          yield* store.recordGroupMessage(
            {
              groupOpenId: msg.targetId,
              msgId: msg.msgId,
              msgIdx: msg.msgIdx,
              senderId: msg.senderId,
              senderName: senderLabel,
              isBot: msg.isBot,
              content: msg.content,
              attachmentsJson:
                msg.attachments.length > 0
                  ? JSON.stringify(msg.attachments)
                  : null,
            },
            config.groupContext.storeLimit,
          );
        }

        if (!msg.shouldRespond) {
          return false;
        }

        if (!isAuthorizedMessage(config.qq, msg)) {
          if (msg.chatType === "c2c") {
            yield* Effect.logWarning(
              `Rejected unauthorized C2C message (user_openid=${msg.senderId}, msg_id=${msg.msgId}). Add to QQ_ALLOWED_USERS to allow.`,
            );
          } else {
            yield* Effect.logWarning(
              `Rejected unauthorized group message (group_openid=${msg.targetId}, member_openid=${msg.senderId}, msg_id=${msg.msgId}). Check QQ_ALLOWED_GROUPS / QQ_ALLOWED_GROUP_MEMBERS.`,
            );
          }
          return false;
        }

        const isNew = yield* store.recordMessageIfNew(msg.msgId);
        if (!isNew) {
          yield* Effect.logDebug(
            `Ignoring duplicate message (msg_id=${msg.msgId})`,
          );
          return false;
        }

        yield* Effect.logInfo(
          `Inbound ${msg.chatType} message (chat=${msg.chatKey}, sender=${msg.senderId}, len=${msg.content.length})`,
        );
        yield* workers.dispatch(msg);
        return true;
      });

      // Periodic cleanup of expired dedup records.
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep(Duration.hours(1));
            yield* store.pruneSeenMessages(SEEN_MESSAGE_TTL_MS);
          }),
        ),
      );

      const run = gateway.inbound.pipe(
        Stream.runForEach((msg) => handleInbound(msg).pipe(Effect.asVoid)),
        Effect.withSpan("BridgeRouter.run"),
      );

      return BridgeRouter.of({
        handleInbound,
        run,
      });
    }),
  );
}
