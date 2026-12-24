import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

export const ChatType = Schema.Literals(["c2c", "group"]);
export type ChatType = (typeof ChatType)["Type"];

export const BindingStatus = Schema.Literals(["open", "closed"]);
export type BindingStatus = (typeof BindingStatus)["Type"];

export const OutboxStatus = Schema.Literals(["pending", "sent", "failed"]);
export type OutboxStatus = (typeof OutboxStatus)["Type"];

export class Binding extends Schema.Class<Binding>("omp-qq-bot/db/Binding")({
  chat_key: Schema.String,
  chat_type: ChatType,
  target_id: Schema.String,
  workspace_dir: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  session_file: Schema.NullOr(Schema.String),
  status: BindingStatus,
  generation: Schema.Int,
  updated_at: Schema.Int,
}) {}

export class OutboxItem extends Schema.Class<OutboxItem>(
  "omp-qq-bot/db/OutboxItem",
)({
  id: Schema.Int,
  chat_key: Schema.String,
  chat_type: ChatType,
  target_id: Schema.String,
  reply_to_msg_id: Schema.NullOr(Schema.String),
  content: Schema.String,
  media_path: Schema.NullOr(Schema.String),
  media_kind: Schema.NullOr(Schema.String),
  media_name: Schema.NullOr(Schema.String),
  status: OutboxStatus,
  attempts: Schema.Int,
  last_error: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  sent_at: Schema.NullOr(Schema.Int),
}) {}

export interface UpsertBindingInput {
  readonly chatKey: string;
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly workspaceDir: string;
  readonly sessionId: string | null;
  readonly sessionFile: string | null;
  readonly status: BindingStatus;
  readonly bumpGeneration?: boolean;
}

export interface EnqueueOutboxInput {
  readonly chatKey: string;
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly replyToMsgId: string | null;
  readonly content: string;
  readonly mediaPath?: string | null;
  readonly mediaKind?: string | null;
  readonly mediaName?: string | null;
}

const InsertedIdRow = Schema.Struct({
  id: Schema.Int,
});

const CountRow = Schema.Struct({
  count: Schema.Int,
});

export class BridgeStore extends Context.Service<
  BridgeStore,
  {
    getBinding(chatKey: string): Effect.Effect<Option.Option<Binding>>;
    upsertBinding(input: UpsertBindingInput): Effect.Effect<Binding>;
    closeBinding(chatKey: string): Effect.Effect<Option.Option<Binding>>;
    listBindings(): Effect.Effect<ReadonlyArray<Binding>>;
    recordMessageIfNew(msgId: string): Effect.Effect<boolean>;
    pruneSeenMessages(maxAgeMs: number): Effect.Effect<void>;
    enqueueOutbox(input: EnqueueOutboxInput): Effect.Effect<number>;
    listPendingOutbox(limit: number): Effect.Effect<ReadonlyArray<OutboxItem>>;
    markOutboxSent(id: number): Effect.Effect<void>;
    markOutboxAttemptFailed(
      id: number,
      attempts: number,
      error: string,
      terminal: boolean,
    ): Effect.Effect<void>;
  }
>()("omp-qq-bot/db/BridgeStore") {
  static readonly layer = Layer.effect(
    BridgeStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const findBindingQuery = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Binding,
        execute: (chatKey) =>
          sql`SELECT * FROM bindings WHERE chat_key = ${chatKey}`,
      });

      const listBindingsQuery = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Binding,
        execute: () => sql`SELECT * FROM bindings ORDER BY updated_at DESC`,
      });

      const listPendingOutboxQuery = SqlSchema.findAll({
        Request: Schema.Int,
        Result: OutboxItem,
        execute: (limit) =>
          sql`SELECT * FROM outbox WHERE status = 'pending' ORDER BY id ASC LIMIT ${limit}`,
      });

      const getLastInsertId = SqlSchema.findOne({
        Request: Schema.Void,
        Result: InsertedIdRow,
        execute: () => sql`SELECT last_insert_rowid() AS id`,
      });

      const getChanges = SqlSchema.findOne({
        Request: Schema.Void,
        Result: CountRow,
        execute: () => sql`SELECT changes() AS count`,
      });

      const getBinding = Effect.fn("BridgeStore.getBinding")(
        (chatKey: string) => findBindingQuery(chatKey).pipe(Effect.orDie),
      );

      const upsertBinding = Effect.fn("BridgeStore.upsertBinding")(function* (
        input: UpsertBindingInput,
      ) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const existing = yield* findBindingQuery(input.chatKey).pipe(
          Effect.orDie,
        );
        const nextGeneration = Option.isSome(existing)
          ? existing.value.generation + (input.bumpGeneration ? 1 : 0)
          : 1;

        yield* sql`
          INSERT INTO bindings (
            chat_key, chat_type, target_id, workspace_dir, session_id, session_file, status, generation, updated_at
          ) VALUES (
            ${input.chatKey},
            ${input.chatType},
            ${input.targetId},
            ${input.workspaceDir},
            ${input.sessionId},
            ${input.sessionFile},
            ${input.status},
            ${nextGeneration},
            ${now}
          )
          ON CONFLICT(chat_key) DO UPDATE SET
            chat_type = excluded.chat_type,
            target_id = excluded.target_id,
            workspace_dir = excluded.workspace_dir,
            session_id = excluded.session_id,
            session_file = excluded.session_file,
            status = excluded.status,
            generation = excluded.generation,
            updated_at = excluded.updated_at
        `.pipe(Effect.orDie);

        return new Binding({
          chat_key: input.chatKey,
          chat_type: input.chatType,
          target_id: input.targetId,
          workspace_dir: input.workspaceDir,
          session_id: input.sessionId,
          session_file: input.sessionFile,
          status: input.status,
          generation: nextGeneration,
          updated_at: now,
        });
      });

      const closeBinding = Effect.fn("BridgeStore.closeBinding")(function* (
        chatKey: string,
      ) {
        const existing = yield* findBindingQuery(chatKey).pipe(Effect.orDie);
        if (Option.isNone(existing)) {
          return Option.none<Binding>();
        }
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const nextGeneration = existing.value.generation + 1;
        yield* sql`
          UPDATE bindings
          SET status = 'closed', generation = ${nextGeneration}, updated_at = ${now}
          WHERE chat_key = ${chatKey}
        `.pipe(Effect.orDie);

        return Option.some(
          new Binding({
            ...existing.value,
            status: "closed",
            generation: nextGeneration,
            updated_at: now,
          }),
        );
      });

      const listBindings = Effect.fn("BridgeStore.listBindings")(() =>
        listBindingsQuery().pipe(Effect.orDie),
      );

      const recordMessageIfNew = Effect.fn("BridgeStore.recordMessageIfNew")(
        function* (msgId: string) {
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`
              INSERT OR IGNORE INTO seen_messages (msg_id, seen_at)
              VALUES (${msgId}, ${now})
            `;
                const changes = yield* getChanges();
                return changes.count > 0;
              }),
            )
            .pipe(Effect.orDie);
        },
      );

      const pruneSeenMessages = Effect.fn("BridgeStore.pruneSeenMessages")(
        function* (maxAgeMs: number) {
          const cutoff = DateTime.toEpochMillis(yield* DateTime.now) - maxAgeMs;
          yield* sql`DELETE FROM seen_messages WHERE seen_at < ${cutoff}`.pipe(
            Effect.orDie,
          );
        },
      );

      const enqueueOutbox = Effect.fn("BridgeStore.enqueueOutbox")(function* (
        input: EnqueueOutboxInput,
      ) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
              INSERT INTO outbox (
                chat_key, chat_type, target_id, reply_to_msg_id, content, media_path, media_kind, media_name, status, attempts, created_at
              ) VALUES (
                ${input.chatKey},
                ${input.chatType},
                ${input.targetId},
                ${input.replyToMsgId},
                ${input.content},
                ${input.mediaPath ?? null},
                ${input.mediaKind ?? null},
                ${input.mediaName ?? null},
                'pending',
                0,
                ${now}
              )
            `;
              const row = yield* getLastInsertId();
              return row.id;
            }),
          )
          .pipe(Effect.orDie);
      });

      const listPendingOutbox = Effect.fn("BridgeStore.listPendingOutbox")(
        (limit: number) => listPendingOutboxQuery(limit).pipe(Effect.orDie),
      );

      const markOutboxSent = Effect.fn("BridgeStore.markOutboxSent")(function* (
        id: number,
      ) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        yield* sql`
          UPDATE outbox
          SET status = 'sent', sent_at = ${now}, last_error = NULL
          WHERE id = ${id}
        `.pipe(Effect.orDie);
      });

      const markOutboxAttemptFailed = Effect.fn(
        "BridgeStore.markOutboxAttemptFailed",
      )(function* (
        id: number,
        attempts: number,
        error: string,
        terminal: boolean,
      ) {
        const nextStatus: OutboxStatus = terminal ? "failed" : "pending";
        yield* sql`
            UPDATE outbox
            SET status = ${nextStatus}, attempts = ${attempts}, last_error = ${error}
            WHERE id = ${id}
          `.pipe(Effect.orDie);
      });

      return BridgeStore.of({
        getBinding,
        upsertBinding,
        closeBinding,
        listBindings,
        recordMessageIfNew,
        pruneSeenMessages,
        enqueueOutbox,
        listPendingOutbox,
        markOutboxSent,
        markOutboxAttemptFailed,
      });
    }),
  );
}
