import {
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Path,
  Redacted,
} from "effect";

export interface AppConfigShape {
  readonly qq: {
    readonly appId: string;
    readonly clientSecret: Redacted.Redacted<string>;
    readonly allowedUsers: ReadonlySet<string>;
    readonly allowedGroups: ReadonlySet<string>;
    readonly allowedGroupMembers: ReadonlySet<string>;
    readonly markdownSupport: boolean;
    readonly inlineKeyboard: boolean;
    readonly c2cTyping: boolean;
    readonly c2cInterimLimit: number;
    readonly groupInterimLimit: number;
  };
  readonly omp: {
    readonly binary: string;
    readonly spawnerSocket: Option.Option<string>;
    readonly rpcMode: "rpc" | "rpc-ui";
    readonly noUi: boolean;
    readonly profile: Option.Option<string>;
    readonly extraArgs: ReadonlyArray<string>;
    readonly envDeny: ReadonlySet<string>;
  };
  readonly storage: {
    readonly dataDir: string;
    readonly dbPath: string;
    readonly inboundDir: string;
    readonly workspaceRoot: string;
    readonly workspaceAllowAnyPath: boolean;
  };
  readonly worker: {
    readonly maxWorkers: number;
    readonly queueCapacity: number;
    readonly idleTimeout: Option.Option<Duration.Duration>;
  };
  readonly media: {
    readonly inboundMaxFileBytes: number;
    readonly inboundMaxInlineImages: number;
    readonly inboundMaxInlineBytes: number;
    readonly inboundSingleImageInlineBytes: number;
    readonly inboundRetentionDays: number;
    readonly outboundAllowAnyPath: boolean;
    readonly outboundSyncMaxBytes: number;
  };
  readonly groupContext: {
    readonly enabled: boolean;
    readonly maxMessages: number;
    readonly storeLimit: number;
    readonly maxChars: number;
    readonly ttlSeconds: number;
  };
}

const parseCsvSet = (raw: string): ReadonlySet<string> =>
  new Set(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

const parseShellArgs = (raw: string): ReadonlyArray<string> => {
  const args: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    args.push(current);
  }
  return args;
};

export class AppConfig extends Context.Service<AppConfig, AppConfigShape>()(
  "omp-qq-bot/AppConfig",
) {
  static readonly layer = Layer.effect(
    AppConfig,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const appId = (yield* Config.String("QQ_APP_ID")).trim();
      const clientSecret = yield* Config.Redacted("QQ_CLIENT_SECRET");
      const allowedUsersRaw = yield* Config.String("QQ_ALLOWED_USERS").pipe(
        Config.withDefault(""),
      );
      const allowedGroupsRaw = yield* Config.String("QQ_ALLOWED_GROUPS").pipe(
        Config.withDefault(""),
      );
      const allowedGroupMembersRaw = yield* Config.String(
        "QQ_ALLOWED_GROUP_MEMBERS",
      ).pipe(Config.withDefault(""));
      const markdownSupport = yield* Config.Boolean("QQ_MARKDOWN_SUPPORT").pipe(
        Config.withDefault(true),
      );
      const inlineKeyboard = yield* Config.Boolean("QQ_INLINE_KEYBOARD").pipe(
        Config.withDefault(true),
      );
      const c2cTyping = yield* Config.Boolean("QQ_C2C_TYPING").pipe(
        Config.withDefault(true),
      );
      const c2cInterimLimit = Math.max(
        0,
        yield* Config.Int("QQ_C2C_INTERIM_LIMIT").pipe(Config.withDefault(2)),
      );
      const groupInterimLimit = Math.max(
        0,
        yield* Config.Int("QQ_GROUP_INTERIM_LIMIT").pipe(
          Config.withDefault(10),
        ),
      );

      const binary = (yield* Config.String("OMP_BINARY").pipe(
        Config.withDefault("omp"),
      )).trim();
      const spawnerSocketRaw = (yield* Config.String("OMP_SPAWNER_SOCKET").pipe(
        Config.withDefault(""),
      )).trim();
      const rpcModeRaw = (yield* Config.String("OMP_RPC_MODE").pipe(
        Config.withDefault("rpc-ui"),
      ))
        .trim()
        .toLowerCase();
      const rpcMode: "rpc" | "rpc-ui" = rpcModeRaw === "rpc" ? "rpc" : "rpc-ui";
      const noUi = yield* Config.Boolean("OMP_NO_UI").pipe(
        Config.withDefault(true),
      );
      const profileRaw = (yield* Config.String("OMP_PROFILE").pipe(
        Config.withDefault(""),
      )).trim();
      const extraArgsRaw = yield* Config.String("OMP_EXTRA_ARGS").pipe(
        Config.withDefault(""),
      );
      const envDenyRaw = yield* Config.String("OMP_ENV_DENY").pipe(
        Config.withDefault("QQ_APP_ID,QQ_CLIENT_SECRET"),
      );

      const dataDirRaw = (yield* Config.String("DATA_DIR").pipe(
        Config.withDefault("./data"),
      )).trim();
      const inboundDirRaw = (yield* Config.String("INBOUND_DIR").pipe(
        Config.withDefault(""),
      )).trim();
      const workspaceRootRaw = (yield* Config.String("WORKSPACE_ROOT").pipe(
        Config.withDefault("./workspaces"),
      )).trim();
      const workspaceAllowAnyPath = yield* Config.Boolean(
        "WORKSPACE_ALLOW_ANY_PATH",
      ).pipe(Config.withDefault(true));

      const maxWorkers = Math.max(
        1,
        Math.min(
          64,
          yield* Config.Int("MAX_WORKERS").pipe(Config.withDefault(8)),
        ),
      );
      const queueCapacity = Math.max(
        1,
        Math.min(
          1024,
          yield* Config.Int("QUEUE_CAPACITY").pipe(Config.withDefault(16)),
        ),
      );
      const idleTimeoutSeconds = yield* Config.Int("IDLE_TIMEOUT_SECONDS").pipe(
        Config.withDefault(1800),
      );

      const inboundMaxFileBytes = Math.max(
        1024 * 1024,
        yield* Config.Int("QQ_INBOUND_MAX_FILE_BYTES").pipe(
          Config.withDefault(20 * 1024 * 1024),
        ),
      );
      const inboundMaxInlineImages = Math.max(
        0,
        Math.min(
          10,
          yield* Config.Int("QQ_INBOUND_MAX_INLINE_IMAGES").pipe(
            Config.withDefault(4),
          ),
        ),
      );
      const inboundMaxInlineBytes = Math.max(
        64 * 1024,
        Math.min(
          700 * 1024,
          yield* Config.Int("QQ_INBOUND_MAX_INLINE_BYTES").pipe(
            Config.withDefault(650 * 1024),
          ),
        ),
      );
      const inboundSingleImageInlineBytes = Math.max(
        32 * 1024,
        Math.min(
          inboundMaxInlineBytes,
          yield* Config.Int("QQ_INBOUND_SINGLE_IMAGE_INLINE_BYTES").pipe(
            Config.withDefault(384 * 1024),
          ),
        ),
      );
      const inboundRetentionDays = Math.max(
        0,
        yield* Config.Int("QQ_INBOUND_RETENTION_DAYS").pipe(
          Config.withDefault(7),
        ),
      );
      const outboundAllowAnyPath = yield* Config.Boolean(
        "QQ_OUTBOUND_ALLOW_ANY_PATH",
      ).pipe(Config.withDefault(false));
      const outboundSyncMaxBytes = Math.max(
        0,
        yield* Config.Int("QQ_OUTBOUND_SYNC_MAX_BYTES").pipe(
          Config.withDefault(10 * 1024 * 1024),
        ),
      );

      const groupContextEnabled = yield* Config.Boolean(
        "QQ_GROUP_CONTEXT_ENABLED",
      ).pipe(Config.withDefault(true));
      const groupContextMaxMessages = Math.max(
        1,
        Math.min(
          100,
          yield* Config.Int("QQ_GROUP_CONTEXT_MAX_MESSAGES").pipe(
            Config.withDefault(20),
          ),
        ),
      );
      const groupContextStoreLimit = Math.max(
        groupContextMaxMessages,
        Math.min(
          500,
          yield* Config.Int("QQ_GROUP_CONTEXT_STORE_LIMIT").pipe(
            Config.withDefault(100),
          ),
        ),
      );
      const groupContextMaxChars = Math.max(
        500,
        Math.min(
          32_000,
          yield* Config.Int("QQ_GROUP_CONTEXT_MAX_CHARS").pipe(
            Config.withDefault(6000),
          ),
        ),
      );
      const groupContextTtlSeconds = Math.max(
        60,
        yield* Config.Int("QQ_GROUP_CONTEXT_TTL_SECONDS").pipe(
          Config.withDefault(3600),
        ),
      );

      const dataDir = path.resolve(dataDirRaw);
      const inboundDir =
        inboundDirRaw.length > 0
          ? path.resolve(inboundDirRaw)
          : path.join(dataDir, "attachments", "inbox");
      const workspaceRoot = path.resolve(workspaceRootRaw);

      return AppConfig.of({
        qq: {
          appId,
          clientSecret,
          allowedUsers: parseCsvSet(allowedUsersRaw),
          allowedGroups: parseCsvSet(allowedGroupsRaw),
          allowedGroupMembers: parseCsvSet(allowedGroupMembersRaw),
          markdownSupport,
          inlineKeyboard,
          c2cTyping,
          c2cInterimLimit,
          groupInterimLimit,
        },
        omp: {
          binary,
          spawnerSocket:
            spawnerSocketRaw.length > 0
              ? Option.some(path.resolve(spawnerSocketRaw))
              : Option.none(),
          rpcMode,
          noUi,
          profile:
            profileRaw.length > 0 ? Option.some(profileRaw) : Option.none(),
          extraArgs: parseShellArgs(extraArgsRaw),
          envDeny: parseCsvSet(envDenyRaw),
        },
        storage: {
          dataDir,
          dbPath: path.join(dataDir, "omp-qq-bot.db"),
          inboundDir,
          workspaceRoot,
          workspaceAllowAnyPath,
        },
        worker: {
          maxWorkers,
          queueCapacity,
          idleTimeout:
            idleTimeoutSeconds > 0
              ? Option.some(Duration.seconds(idleTimeoutSeconds))
              : Option.none(),
        },
        media: {
          inboundMaxFileBytes,
          inboundMaxInlineImages,
          inboundMaxInlineBytes,
          inboundSingleImageInlineBytes,
          inboundRetentionDays,
          outboundAllowAnyPath,
          outboundSyncMaxBytes,
        },
        groupContext: {
          enabled: groupContextEnabled,
          maxMessages: groupContextMaxMessages,
          storeLimit: groupContextStoreLimit,
          maxChars: groupContextMaxChars,
          ttlSeconds: groupContextTtlSeconds,
        },
      });
    }),
  );
}
