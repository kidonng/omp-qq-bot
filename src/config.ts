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
    readonly c2cTyping: boolean;
    readonly c2cInterimLimit: number;
    readonly groupInterimLimit: number;
  };
  readonly omp: {
    readonly binary: string;
    readonly profile: Option.Option<string>;
    readonly extraArgs: ReadonlyArray<string>;
    readonly envDeny: ReadonlySet<string>;
  };
  readonly storage: {
    readonly dataDir: string;
    readonly dbPath: string;
    readonly workspaceRoot: string;
  };
  readonly worker: {
    readonly maxWorkers: number;
    readonly queueCapacity: number;
    readonly idleTimeout: Option.Option<Duration.Duration>;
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
      const workspaceRootRaw = (yield* Config.String("WORKSPACE_ROOT").pipe(
        Config.withDefault("./workspaces"),
      )).trim();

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

      const dataDir = path.resolve(dataDirRaw);
      const workspaceRoot = path.resolve(workspaceRootRaw);

      return AppConfig.of({
        qq: {
          appId,
          clientSecret,
          allowedUsers: parseCsvSet(allowedUsersRaw),
          allowedGroups: parseCsvSet(allowedGroupsRaw),
          allowedGroupMembers: parseCsvSet(allowedGroupMembersRaw),
          markdownSupport,
          c2cTyping,
          c2cInterimLimit,
          groupInterimLimit,
        },
        omp: {
          binary,
          profile:
            profileRaw.length > 0 ? Option.some(profileRaw) : Option.none(),
          extraArgs: parseShellArgs(extraArgsRaw),
          envDeny: parseCsvSet(envDenyRaw),
        },
        storage: {
          dataDir,
          dbPath: path.join(dataDir, "omp-qq-bot.db"),
          workspaceRoot,
        },
        worker: {
          maxWorkers,
          queueCapacity,
          idleTimeout:
            idleTimeoutSeconds > 0
              ? Option.some(Duration.seconds(idleTimeoutSeconds))
              : Option.none(),
        },
      });
    }),
  );
}
