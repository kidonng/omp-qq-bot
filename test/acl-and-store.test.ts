import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, Redacted } from "effect";
import {
  isAuthorizedInteraction,
  isAuthorizedMessage,
} from "../src/bridge/router.ts";
import type { AppConfigShape } from "../src/config.ts";
import { makeSqliteLayer } from "../src/db/client.ts";
import { BridgeStore } from "../src/db/store.ts";
import type { QQInteractionEvent } from "../src/qq/keyboard.ts";
import type { InboundMessage } from "../src/qq/schema.ts";

const makeQQConfig = (
  overrides: Partial<AppConfigShape["qq"]> = {},
): AppConfigShape["qq"] => ({
  appId: "test-app",
  clientSecret: Redacted.make("secret"),
  allowedUsers: new Set(["user-1"]),
  allowedGroups: new Set(["group-1"]),
  allowedGroupMembers: new Set(),
  markdownSupport: true,
  inlineKeyboard: true,
  c2cTyping: true,
  c2cInterimLimit: 2,
  groupInterimLimit: 10,
  ...overrides,
});

const makeMsg = (overrides: Partial<InboundMessage>): InboundMessage => ({
  chatType: "c2c",
  chatKey: "c2c:user-1",
  targetId: "user-1",
  senderId: "user-1",
  senderName: null,
  isBot: false,
  shouldRespond: true,
  msgId: "msg-1",
  msgIdx: null,
  refMsgIdx: null,
  content: "hello",
  timestamp: "",
  attachments: [],
  quoted: null,
  recentMessages: [],
  ...overrides,
});

describe("isAuthorizedMessage", () => {
  test("enforces C2C user allowlist", () => {
    const cfg = makeQQConfig();
    expect(isAuthorizedMessage(cfg, makeMsg({ senderId: "user-1" }))).toBe(
      true,
    );
    expect(isAuthorizedMessage(cfg, makeMsg({ senderId: "user-2" }))).toBe(
      false,
    );
  });

  test("allows any member in allowed group when QQ_ALLOWED_GROUP_MEMBERS is empty", () => {
    const cfg = makeQQConfig({ allowedGroupMembers: new Set() });
    expect(
      isAuthorizedMessage(
        cfg,
        makeMsg({
          chatType: "group",
          chatKey: "group:group-1",
          targetId: "group-1",
          senderId: "anyone",
        }),
      ),
    ).toBe(true);
    expect(
      isAuthorizedMessage(
        cfg,
        makeMsg({
          chatType: "group",
          chatKey: "group:group-2",
          targetId: "group-2",
          senderId: "anyone",
        }),
      ),
    ).toBe(false);
  });

  test("restricts group members when QQ_ALLOWED_GROUP_MEMBERS is non-empty", () => {
    const cfg = makeQQConfig({ allowedGroupMembers: new Set(["member-a"]) });
    expect(
      isAuthorizedMessage(
        cfg,
        makeMsg({
          chatType: "group",
          chatKey: "group:group-1",
          targetId: "group-1",
          senderId: "member-a",
        }),
      ),
    ).toBe(true);
    expect(
      isAuthorizedMessage(
        cfg,
        makeMsg({
          chatType: "group",
          chatKey: "group:group-1",
          targetId: "group-1",
          senderId: "member-b",
        }),
      ),
    ).toBe(false);
  });

  test("enforces ACL on QQ interaction events", () => {
    const cfg = makeQQConfig({ allowedGroupMembers: new Set(["member-a"]) });
    const baseEvent: QQInteractionEvent = {
      id: "int-1",
      type: 11,
      chatTypeCode: 2,
      scene: "c2c",
      groupOpenId: "",
      groupMemberOpenId: "",
      userOpenId: "user-1",
      operatorOpenId: "user-1",
      buttonData: "ui:abc:0:opt:0",
      buttonId: "o0",
    };
    expect(isAuthorizedInteraction(cfg, baseEvent)).toBe(true);
    expect(
      isAuthorizedInteraction(cfg, {
        ...baseEvent,
        userOpenId: "user-2",
        operatorOpenId: "user-2",
      }),
    ).toBe(false);
    expect(
      isAuthorizedInteraction(cfg, {
        ...baseEvent,
        chatTypeCode: 1,
        scene: "group",
        groupOpenId: "group-1",
        groupMemberOpenId: "member-a",
        userOpenId: "",
        operatorOpenId: "member-a",
      }),
    ).toBe(true);
    expect(
      isAuthorizedInteraction(cfg, {
        ...baseEvent,
        chatTypeCode: 1,
        scene: "group",
        groupOpenId: "group-1",
        groupMemberOpenId: "member-b",
        userOpenId: "",
        operatorOpenId: "member-b",
      }),
    ).toBe(false);
  });
});

describe("BridgeStore (SQLite)", () => {
  const testLayer = BridgeStore.layer.pipe(
    Layer.provide(makeSqliteLayer(":memory:")),
    Layer.provide(BunServices.layer),
  );

  test("persists bindings, dedup messages, and outbox lifecycle", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* BridgeStore;

        // Dedup check
        expect(yield* store.recordMessageIfNew("m1")).toBe(true);
        expect(yield* store.recordMessageIfNew("m1")).toBe(false);
        expect(yield* store.recordMessageIfNew("m2")).toBe(true);

        // Binding upsert & generation bump
        const b1 = yield* store.upsertBinding({
          chatKey: "group:g1",
          chatType: "group",
          targetId: "g1",
          workspaceDir: "/tmp/ws1",
          sessionId: "sess-1",
          sessionFile: "/tmp/s1.jsonl",
          status: "open",
        });
        expect(b1.generation).toBe(1);

        const b2 = yield* store.upsertBinding({
          chatKey: "group:g1",
          chatType: "group",
          targetId: "g1",
          workspaceDir: "/tmp/ws1",
          sessionId: "sess-2",
          sessionFile: "/tmp/s2.jsonl",
          status: "open",
          bumpGeneration: true,
        });
        expect(b2.generation).toBe(2);

        const closed = yield* store.closeBinding("group:g1");
        expect(Option.isSome(closed)).toBe(true);
        if (Option.isSome(closed)) {
          expect(closed.value.status).toBe("closed");
          expect(closed.value.generation).toBe(3);
        }

        // Outbox enqueue -> fail retry -> mark sent
        const outboxId = yield* store.enqueueOutbox({
          chatKey: "group:g1",
          chatType: "group",
          targetId: "g1",
          replyToMsgId: "m1",
          content: "Hello from omp",
        });
        const pending1 = yield* store.listPendingOutbox(10);
        expect(pending1.length).toBe(1);
        expect(pending1[0]?.id).toBe(outboxId);

        yield* store.markOutboxAttemptFailed(outboxId, 1, "transient", false);
        const pending2 = yield* store.listPendingOutbox(10);
        expect(pending2.length).toBe(1);
        expect(pending2[0]?.attempts).toBe(1);

        yield* store.markOutboxSent(outboxId);
        const pending3 = yield* store.listPendingOutbox(10);
        expect(pending3.length).toBe(0);

        // Group message sliding window, msg_idx lookup, pruning, and incremental cursor
        const id1 = yield* store.recordGroupMessage(
          {
            groupOpenId: "g1",
            msgId: "gm1",
            msgIdx: "REFIDX_1",
            senderId: "u1",
            senderName: "Sakurako",
            isBot: false,
            content: "来自樱子的消息",
            attachmentsJson: null,
          },
          3,
        );
        const id2 = yield* store.recordGroupMessage(
          {
            groupOpenId: "g1",
            msgId: "gm2",
            msgIdx: "REFIDX_2",
            senderId: "__bot__",
            senderName: "Bot",
            isBot: true,
            content: "机器人回复",
            attachmentsJson: null,
          },
          3,
        );
        const id3 = yield* store.recordGroupMessage(
          {
            groupOpenId: "g1",
            msgId: "gm3",
            msgIdx: "REFIDX_3",
            senderId: "u2",
            senderName: "Kid",
            isBot: false,
            content: "引用樱子",
            attachmentsJson: null,
          },
          3,
        );

        // Deduplicate on same msg_id
        const id1Dup = yield* store.recordGroupMessage(
          {
            groupOpenId: "g1",
            msgId: "gm1",
            msgIdx: "REFIDX_1",
            senderId: "u1",
            senderName: "Sakurako",
            isBot: false,
            content: "来自樱子的消息",
            attachmentsJson: null,
          },
          3,
        );
        expect(id1Dup).toBe(id1);

        // Quote lookup by msg_idx recovers speaker
        const foundRef = yield* store.findGroupMessageByIdx("g1", "REFIDX_1");
        expect(Option.isSome(foundRef)).toBe(true);
        if (Option.isSome(foundRef)) {
          expect(foundRef.value.sender_name).toBe("Sakurako");
          expect(foundRef.value.content).toBe("来自樱子的消息");
        }

        // Incremental list excluding bot and triggering msg
        const since0 = yield* store.listGroupMessagesSince({
          groupOpenId: "g1",
          afterId: 0,
          minCreatedAtMs: 0,
          excludeMsgId: "gm3",
          includeBot: true,
          limit: 10,
        });
        expect(since0.map((r) => r.msg_id)).toEqual(["gm1", "gm2"]);

        const sinceId1NoBot = yield* store.listGroupMessagesSince({
          groupOpenId: "g1",
          afterId: id1,
          minCreatedAtMs: 0,
          excludeMsgId: "none",
          includeBot: false,
          limit: 10,
        });
        expect(sinceId1NoBot.map((r) => r.msg_id)).toEqual(["gm3"]);

        // Watermark cursor update on binding
        yield* store.updateBindingGroupCursor("group:g1", id3);
        const reloaded = yield* store.getBinding("group:g1");
        expect(Option.isSome(reloaded)).toBe(true);
        if (Option.isSome(reloaded)) {
          expect(reloaded.value.last_group_msg_id).toBe(id3);
        }

        // Store limit pruning (limit=3, adding 4th evicts gm1)
        const id4 = yield* store.recordGroupMessage(
          {
            groupOpenId: "g1",
            msgId: "gm4",
            msgIdx: "REFIDX_4",
            senderId: "u2",
            senderName: "Kid",
            isBot: false,
            content: "第四条",
            attachmentsJson: null,
          },
          3,
        );
        expect(id4).toBeGreaterThan(id2);
        const evicted = yield* store.findGroupMessageByIdx("g1", "REFIDX_1");
        expect(Option.isNone(evicted)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
    );
  });
});
