import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path, Result } from "effect";
import {
  decodeKillPayload,
  decodeSpawnRequest,
  encodeSpawnerFrame,
  encodeSpawnerJsonFrame,
  SpawnerFrameReader,
  SpawnerFrameType,
} from "./spawner-protocol.ts";

export interface OmpSpawnerServerOptions {
  readonly socketPath: string;
  readonly socketMode?: number;
  readonly binary?: string;
  readonly allowedRoot?: string | null;
  readonly appendSystemPromptFile?: string | null;
  readonly envDeny?: ReadonlySet<string>;
}

export interface RunningOmpSpawnerServer {
  readonly socketPath: string;
  stop(): Promise<void>;
}

const DEFAULT_SPAWNER_ENV_DENY: ReadonlySet<string> = new Set([
  "OMP_SPAWNER_SOCKET",
  "OMP_SPAWNER_SOCKET_MODE",
  "OMP_SPAWNER_BINARY",
  "OMP_SPAWNER_ALLOWED_ROOT",
  "OMP_SPAWNER_ENV_DENY",
  "OMP_APPEND_SYSTEM_PROMPT_FILE",
  "GITHUB_TOKEN",
  "MISE_GITHUB_TOKEN",
]);

interface ConnectionState {
  readonly reader: SpawnerFrameReader;
  readonly writeQueue: Array<Uint8Array>;
  proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null;
  spawnStarted: boolean;
  closing: boolean;
  endAfterDrain: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
}

const hasSystemPromptFlag = (args: ReadonlyArray<string>): boolean =>
  args.some(
    (arg) =>
      arg === "--system-prompt" ||
      arg.startsWith("--system-prompt=") ||
      arg === "--system-prompt-template" ||
      arg.startsWith("--system-prompt-template=") ||
      arg === "--append-system-prompt" ||
      arg.startsWith("--append-system-prompt="),
  );

const buildChildEnv = (deny: ReadonlySet<string>): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !deny.has(key)) {
      result[key] = value;
    }
  }
  return result;
};

const resolveCanonicalPathEffect = Effect.fn("OmpSpawner.resolveCanonicalPath")(
  function* (rawPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let probe = path.resolve(rawPath);
    const trailing: Array<string> = [];
    while (true) {
      const realRes = yield* fs.realPath(probe).pipe(Effect.result);
      if (Result.isSuccess(realRes)) {
        return trailing.length > 0
          ? path.resolve(realRes.success, ...trailing.reverse())
          : realRes.success;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return path.resolve(rawPath);
      }
      trailing.push(path.basename(probe));
      probe = parent;
    }
  },
);

const validateCwdEffect = Effect.fn("OmpSpawner.validateCwd")(function* (
  cwd: string,
  allowedRoot: string | null,
): Effect.fn.Return<string, string, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(cwd)) {
    return yield* Effect.fail(`Working directory must be absolute: ${cwd}`);
  }

  const canonicalCwd = yield* resolveCanonicalPathEffect(cwd);

  if (allowedRoot !== null && allowedRoot.trim().length > 0) {
    const canonicalRoot = yield* resolveCanonicalPathEffect(allowedRoot.trim());
    const inside =
      canonicalCwd === canonicalRoot ||
      canonicalCwd.startsWith(`${canonicalRoot}${path.sep}`);
    if (!inside) {
      return yield* Effect.fail(
        `Working directory "${cwd}" is outside allowed root "${allowedRoot}"`,
      );
    }
  }

  const exists = yield* fs
    .exists(canonicalCwd)
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    yield* fs
      .makeDirectory(canonicalCwd, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            `Failed to create working directory "${canonicalCwd}": ${String(cause)}`,
        ),
      );
  }

  return canonicalCwd;
});

const runWithBunServices = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

export const startOmpSpawnerServer = async (
  options: OmpSpawnerServerOptions,
): Promise<RunningOmpSpawnerServer> => {
  const binary = (options.binary ?? "omp").trim() || "omp";
  const socketMode = options.socketMode ?? 0o600;
  const allowedRoot =
    options.allowedRoot !== undefined &&
    options.allowedRoot !== null &&
    options.allowedRoot.trim().length > 0
      ? options.allowedRoot.trim()
      : null;
  const appendSystemPromptFile =
    options.appendSystemPromptFile !== undefined &&
    options.appendSystemPromptFile !== null &&
    options.appendSystemPromptFile.trim().length > 0
      ? options.appendSystemPromptFile.trim()
      : null;
  const envDeny = options.envDeny ?? DEFAULT_SPAWNER_ENV_DENY;

  // Ensure socket directory exists and remove any stale socket file.
  await runWithBunServices(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.dirname(options.socketPath);
      yield* fs.makeDirectory(dir, { recursive: true });
      const exists = yield* fs
        .exists(options.socketPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        yield* fs.remove(options.socketPath).pipe(Effect.ignore);
      }
    }),
  );

  const activeConnections = new Set<Bun.Socket<ConnectionState>>();

  const flushSocket = (socket: Bun.Socket<ConnectionState>): void => {
    const state = socket.data;
    while (state.writeQueue.length > 0) {
      const head = state.writeQueue[0]!;
      const written = socket.write(head);
      if (written < head.byteLength) {
        state.writeQueue[0] = head.subarray(written);
        return;
      }
      state.writeQueue.shift();
    }
    if (state.endAfterDrain && !state.closing) {
      state.closing = true;
      socket.end();
    }
  };

  const sendFrame = (
    socket: Bun.Socket<ConnectionState>,
    frame: Uint8Array,
    endAfter = false,
  ): void => {
    const state = socket.data;
    if (state.closing) {
      return;
    }
    if (endAfter) {
      state.endAfterDrain = true;
    }
    if (state.writeQueue.length > 0) {
      state.writeQueue.push(frame);
      return;
    }
    const written = socket.write(frame);
    if (written < frame.byteLength) {
      state.writeQueue.push(frame.subarray(written));
      return;
    }
    if (state.endAfterDrain) {
      state.closing = true;
      socket.end();
    }
  };

  const terminateChild = (
    state: ConnectionState,
    signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
  ): void => {
    const proc = state.proc;
    if (proc === null) {
      return;
    }
    try {
      proc.stdin.end();
    } catch {
      // already closed
    }
    try {
      proc.kill(signal);
    } catch {
      // already exited
    }
    if (signal === "SIGTERM" && state.killTimer === null) {
      state.killTimer = setTimeout(() => {
        state.killTimer = null;
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
      }, 3000);
    }
  };

  const pipeReadable = async (
    stream: ReadableStream<Uint8Array>,
    socket: Bun.Socket<ConnectionState>,
    frameType: number,
  ): Promise<void> => {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (
          value !== undefined &&
          value.byteLength > 0 &&
          !socket.data.closing
        ) {
          sendFrame(socket, encodeSpawnerFrame(frameType, value));
        }
      }
    } catch {
      // stream aborted on disconnect
    } finally {
      reader.releaseLock();
    }
  };

  const handleSpawn = async (
    socket: Bun.Socket<ConnectionState>,
    payload: Uint8Array,
  ): Promise<void> => {
    const state = socket.data;
    if (state.spawnStarted) {
      sendFrame(
        socket,
        encodeSpawnerJsonFrame(SpawnerFrameType.ERROR, {
          message: "Duplicate SPAWN request on connection",
        }),
        true,
      );
      return;
    }
    state.spawnStarted = true;

    const req = decodeSpawnRequest(payload);
    if (req === null) {
      sendFrame(
        socket,
        encodeSpawnerJsonFrame(SpawnerFrameType.ERROR, {
          message: "Invalid SPAWN request payload",
        }),
        true,
      );
      return;
    }

    const cwdValidation = await runWithBunServices(
      validateCwdEffect(req.cwd, allowedRoot).pipe(Effect.result),
    );
    if (Result.isFailure(cwdValidation)) {
      sendFrame(
        socket,
        encodeSpawnerJsonFrame(SpawnerFrameType.ERROR, {
          message: cwdValidation.failure,
        }),
        true,
      );
      return;
    }
    const cwd = cwdValidation.success;

    const finalArgs = [...req.args];
    if (appendSystemPromptFile !== null && !hasSystemPromptFlag(finalArgs)) {
      const promptFileExists = await runWithBunServices(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* fs
            .exists(appendSystemPromptFile)
            .pipe(Effect.orElseSucceed(() => false));
        }),
      );
      if (promptFileExists) {
        finalArgs.push("--append-system-prompt", appendSystemPromptFile);
      }
    }

    if (state.closing) {
      return;
    }

    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = Bun.spawn([binary, ...finalArgs], {
        cwd,
        env: buildChildEnv(envDeny),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (cause) {
      sendFrame(
        socket,
        encodeSpawnerJsonFrame(SpawnerFrameType.ERROR, {
          message: `Failed to spawn "${binary}": ${String(cause)}`,
        }),
        true,
      );
      return;
    }

    state.proc = proc;

    const stdoutDone = pipeReadable(
      proc.stdout,
      socket,
      SpawnerFrameType.STDOUT,
    );
    const stderrDone = pipeReadable(
      proc.stderr,
      socket,
      SpawnerFrameType.STDERR,
    );

    const exitCode = await proc.exited;
    await Promise.allSettled([stdoutDone, stderrDone]);

    if (state.killTimer !== null) {
      clearTimeout(state.killTimer);
      state.killTimer = null;
    }
    state.proc = null;

    if (!state.closing) {
      sendFrame(
        socket,
        encodeSpawnerJsonFrame(SpawnerFrameType.EXIT, {
          code: exitCode,
          signal: proc.signalCode ?? null,
        }),
        true,
      );
    }
  };

  const server = Bun.listen<ConnectionState>({
    unix: options.socketPath,
    socket: {
      open(socket) {
        socket.data = {
          reader: new SpawnerFrameReader(),
          writeQueue: [],
          proc: null,
          spawnStarted: false,
          closing: false,
          endAfterDrain: false,
          killTimer: null,
        };
        activeConnections.add(socket);
      },
      data(socket, chunk) {
        const state = socket.data;
        let frames;
        try {
          frames = state.reader.push(
            chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk),
          );
        } catch (err) {
          sendFrame(
            socket,
            encodeSpawnerJsonFrame(SpawnerFrameType.ERROR, {
              message: String(err),
            }),
            true,
          );
          return;
        }

        for (const frame of frames) {
          switch (frame.type) {
            case SpawnerFrameType.SPAWN: {
              void handleSpawn(socket, frame.payload);
              break;
            }
            case SpawnerFrameType.STDIN: {
              if (state.proc !== null && frame.payload.byteLength > 0) {
                try {
                  state.proc.stdin.write(frame.payload);
                  void state.proc.stdin.flush();
                } catch {
                  // stdin closed
                }
              }
              break;
            }
            case SpawnerFrameType.STDIN_EOF: {
              if (state.proc !== null) {
                try {
                  state.proc.stdin.end();
                } catch {
                  // already closed
                }
              }
              break;
            }
            case SpawnerFrameType.KILL: {
              const { signal } = decodeKillPayload(frame.payload);
              terminateChild(state, signal);
              break;
            }
            default: {
              sendFrame(
                socket,
                encodeSpawnerJsonFrame(SpawnerFrameType.ERROR, {
                  message: `Unknown spawner frame type: 0x${frame.type.toString(16)}`,
                }),
                true,
              );
              return;
            }
          }
        }
      },
      drain(socket) {
        flushSocket(socket);
      },
      close(socket) {
        const state = socket.data;
        state.closing = true;
        activeConnections.delete(socket);
        terminateChild(state, "SIGTERM");
      },
      error(socket) {
        const state = socket.data;
        state.closing = true;
        activeConnections.delete(socket);
        terminateChild(state, "SIGTERM");
      },
    },
  });

  await runWithBunServices(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.chmod(options.socketPath, socketMode).pipe(Effect.ignore);
    }),
  );

  let stopped = false;

  return {
    socketPath: options.socketPath,
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      server.stop(true);
      for (const socket of activeConnections) {
        socket.data.closing = true;
        terminateChild(socket.data, "SIGTERM");
        try {
          socket.end();
        } catch {
          // ignore
        }
      }
      activeConnections.clear();
      await runWithBunServices(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(options.socketPath).pipe(Effect.ignore);
        }),
      );
    },
  };
};

const parseEnvSet = (raw: string | undefined): ReadonlySet<string> => {
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_SPAWNER_ENV_DENY;
  }
  const merged = new Set(DEFAULT_SPAWNER_ENV_DENY);
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      merged.add(trimmed);
    }
  }
  return merged;
};

if (import.meta.main) {
  const socketPath = (
    process.env.OMP_SPAWNER_SOCKET ?? "/run/omp-bridge/spawner.sock"
  ).trim();
  const modeRaw = (process.env.OMP_SPAWNER_SOCKET_MODE ?? "600").trim();
  const parsedMode = Number.parseInt(modeRaw, 8);
  const socketMode = Number.isNaN(parsedMode) ? 0o600 : parsedMode;
  const binary = (process.env.OMP_SPAWNER_BINARY ?? "omp").trim() || "omp";
  const allowedRoot = process.env.OMP_SPAWNER_ALLOWED_ROOT?.trim() || null;
  const appendSystemPromptFile =
    process.env.OMP_APPEND_SYSTEM_PROMPT_FILE?.trim() || null;
  const envDeny = parseEnvSet(process.env.OMP_SPAWNER_ENV_DENY);

  const running = await startOmpSpawnerServer({
    socketPath,
    socketMode,
    binary,
    allowedRoot,
    appendSystemPromptFile,
    envDeny,
  });

  console.error(
    `[omp-spawner] Listening on ${running.socketPath} (binary=${binary}, allowedRoot=${allowedRoot ?? "*"}, appendPrompt=${appendSystemPromptFile ?? "-"})`,
  );

  const shutdown = (signal: string) => {
    console.error(`[omp-spawner] Received ${signal}, shutting down...`);
    void running.stop().finally(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
