import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, Redacted } from "effect";
import { isAuthorizedMessage } from "../src/bridge/router.ts";
import type { AppConfigShape } from "../src/config.ts";
import { makeSqliteLayer } from "../src/db/client.ts";
import { BridgeStore } from "../src/db/store.ts";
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
  msgId: "msg-1",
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
      }).pipe(Effect.provide(testLayer)),
    );
  });
});
