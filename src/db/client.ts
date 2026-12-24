import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun";
import { Effect, FileSystem, Layer, Path } from "effect";
import { SqlClient } from "effect/sql";
import { AppConfig } from "../config.ts";

const migrations = SqliteMigrator.fromRecord({
  "0001_initial_schema": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bindings (
        chat_key TEXT PRIMARY KEY,
        chat_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        session_id TEXT,
        session_file TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        generation INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS seen_messages (
        msg_id TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_seen_messages_seen_at
      ON seen_messages (seen_at)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        reply_to_msg_id TEXT,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      )
    `;

    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_outbox_status_id
      ON outbox (status, id)
    `;
  }),
  "0002_outbox_media": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE outbox ADD COLUMN media_path TEXT`;
    yield* sql`ALTER TABLE outbox ADD COLUMN media_kind TEXT`;
    yield* sql`ALTER TABLE outbox ADD COLUMN media_name TEXT`;
  }),
  "0003_group_messages": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE bindings ADD COLUMN last_group_msg_id INTEGER NOT NULL DEFAULT 0`;
    yield* sql`
      CREATE TABLE IF NOT EXISTS group_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_openid TEXT NOT NULL,
        msg_id TEXT NOT NULL UNIQUE,
        msg_idx TEXT,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        is_bot INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        attachments_json TEXT,
        created_at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_group_messages_group_id
      ON group_messages (group_openid, id DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_group_messages_idx
      ON group_messages (group_openid, msg_idx)
    `;
  }),
});

export const makeSqliteLayer = (filename: string) => {
  const clientLayer = Layer.unwrap(
    Effect.gen(function* () {
      if (filename !== ":memory:") {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
      }
      return SqliteClient.layer({ filename });
    }),
  );

  const migratorLayer = SqliteMigrator.layer({ loader: migrations });

  return migratorLayer.pipe(Layer.provideMerge(clientLayer));
};

export const DatabaseLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* AppConfig;
    return makeSqliteLayer(config.storage.dbPath);
  }),
);
