import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Predicate,
  PubSub,
  Queue,
  Ref,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcFrameDecoder } from "./frame-decoder.ts";
import {
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_REASSEMBLED_BYTES,
  type HostToolDefinition,
  type OmpEventFrame,
  type OmpImageContent,
  OmpRpcError,
  type OmpSessionState,
  OmpSessionStateSchema,
  type OpenSessionResult,
  OpenSessionResultSchema,
  type ReadyFrame,
  ReadyFrameSchema,
  type RpcResponse,
  RpcResponseSchema,
} from "./protocol.ts";
import {
  type OmpProcessTransport,
  spawnSocketProcessTransport,
} from "./spawner-client.ts";

export interface SpawnOmpOptions {
  readonly binary: string;
  readonly spawnerSocket?: Option.Option<string>;
  readonly rpcMode?: "rpc" | "rpc-ui";
  readonly noUi?: boolean;
  readonly profile: Option.Option<string>;
  readonly extraArgs: ReadonlyArray<string>;
  readonly envDeny: ReadonlySet<string>;
  readonly cwd: string;
}

export interface PromptAck {
  readonly requestId: string;
  readonly agentInvoked: boolean;
}

export interface AvailableModelInfo {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
}

export interface PromptOptions {
  readonly streamingBehavior?: "steer" | "followUp";
  readonly images?: ReadonlyArray<OmpImageContent>;
}

export interface OmpClientHandle {
  readonly ready: ReadyFrame;
  readonly protocolVersion: number;
  readonly isAlive: Effect.Effect<boolean>;
  readonly subscribeEvents: Effect.Effect<
    PubSub.Subscription<OmpEventFrame>,
    never,
    Scope.Scope
  >;
  call(
    command: string,
    params?: Record<string, unknown>,
    timeout?: Duration.Input,
  ): Effect.Effect<RpcResponse, OmpRpcError>;
  prompt(
    message: string,
    options?: PromptOptions,
  ): Effect.Effect<PromptAck, OmpRpcError>;
  setHostTools(
    tools: ReadonlyArray<HostToolDefinition>,
  ): Effect.Effect<ReadonlyArray<string>, OmpRpcError>;
  sendHostToolResult(
    id: string,
    text: string,
    isError?: boolean,
  ): Effect.Effect<void, OmpRpcError>;
  sendExtensionUIResponse(
    response: Record<string, unknown>,
  ): Effect.Effect<void, OmpRpcError>;
  abort(): Effect.Effect<void, OmpRpcError>;
  openSession(options: {
    readonly sessionDir?: string;
    readonly sessionId?: string;
  }): Effect.Effect<OpenSessionResult, OmpRpcError>;
  newSession(): Effect.Effect<{ readonly cancelled: boolean }, OmpRpcError>;
  switchSession(
    sessionId: string,
  ): Effect.Effect<{ readonly cancelled: boolean }, OmpRpcError>;
  getState(): Effect.Effect<OmpSessionState, OmpRpcError>;
  setModel(
    provider: string,
    modelId: string,
  ): Effect.Effect<unknown, OmpRpcError>;
  getAvailableModels(): Effect.Effect<
    ReadonlyArray<AvailableModelInfo>,
    OmpRpcError
  >;
  setThinkingLevel(level: string): Effect.Effect<void, OmpRpcError>;
  getAvailableThinkingLevels(): Effect.Effect<
    ReadonlyArray<string>,
    OmpRpcError
  >;
  compact(customInstructions?: string): Effect.Effect<unknown, OmpRpcError>;
}

const textEncoder = new TextEncoder();
const decodeReadyFrame = Schema.decodeUnknownEffect(ReadyFrameSchema);
const decodeRpcResponse = Schema.decodeUnknownEffect(RpcResponseSchema);
const decodeOpenSessionResult = Schema.decodeUnknownEffect(
  OpenSessionResultSchema,
);
const decodeSessionState = Schema.decodeUnknownEffect(OmpSessionStateSchema);

const buildFilteredEnv = (
  deny: ReadonlySet<string>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !deny.has(key)) {
      result[key] = value;
    }
  }
  return result;
};

const buildOmpArgs = (options: SpawnOmpOptions): Array<string> => {
  const mode = options.rpcMode ?? "rpc-ui";
  const noUi = options.noUi ?? true;
  const args: Array<string> = ["--mode", mode];
  if (noUi) {
    args.push("--no-ui");
  }
  if (Option.isSome(options.profile)) {
    args.push("--profile", options.profile.value);
  }
  args.push("--cwd", options.cwd);
  for (const arg of options.extraArgs) {
    args.push(arg);
  }
  return args;
};

export const spawnOmpClient = Effect.fn("OmpClient.spawn")(function* (
  options: SpawnOmpOptions,
): Effect.fn.Return<
  OmpClientHandle,
  OmpRpcError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const args = buildOmpArgs(options);
  const spawnerSocket = options.spawnerSocket ?? Option.none();

  let handle: OmpProcessTransport;
  if (Option.isSome(spawnerSocket)) {
    yield* Effect.logInfo(
      `Spawning remote OMP RPC process via ${spawnerSocket.value} (cwd=${options.cwd}, profile=${Option.getOrElse(options.profile, () => "default")})`,
    );
    handle = yield* spawnSocketProcessTransport({
      socketPath: spawnerSocket.value,
      args,
      cwd: options.cwd,
    });
  } else {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const env = buildFilteredEnv(options.envDeny);
    yield* Effect.logInfo(
      `Spawning OMP RPC process (cwd=${options.cwd}, profile=${Option.getOrElse(options.profile, () => "default")})`,
    );
    handle = yield* spawner
      .spawn(
        ChildProcess.make(options.binary, args, {
          cwd: options.cwd,
          env,
          extendEnv: false,
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OmpRpcError({
              message: `Failed to spawn OMP binary "${options.binary}": ${String(cause)}`,
              cause,
            }),
        ),
      );
  }

  const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const eventPubSub = yield* PubSub.unbounded<OmpEventFrame>();
  const aliveRef = yield* Ref.make(true);
  const nextReqIdRef = yield* Ref.make(1);
  const maxFrameBytesRef = yield* Ref.make(DEFAULT_MAX_FRAME_BYTES);
  const pendingMap = new Map<
    string,
    {
      readonly command: string;
      readonly deferred: Deferred.Deferred<RpcResponse, OmpRpcError>;
    }
  >();
  const readyDeferred = yield* Deferred.make<ReadyFrame, OmpRpcError>();
  const preReadyNoticeRef = yield* Ref.make<string | null>(null);
  const stderrTailRef = yield* Ref.make<Array<string>>([]);
  const decoder = new RpcFrameDecoder(DEFAULT_MAX_REASSEMBLED_BYTES);

  const failAllPending = (reason: string) =>
    Effect.gen(function* () {
      const err = new OmpRpcError({ message: reason });
      yield* Deferred.fail(readyDeferred, err).pipe(Effect.ignore);
      const entries = [...pendingMap.values()];
      pendingMap.clear();
      for (const entry of entries) {
        yield* Deferred.fail(entry.deferred, err).pipe(Effect.ignore);
      }
    });

  const stdinFiber = yield* Stream.fromQueue(stdinQueue).pipe(
    Stream.run(handle.stdin),
    Effect.catchCause((cause) =>
      Effect.logDebug(`OMP stdin writer ended: ${Cause.pretty(cause)}`),
    ),
    Effect.forkScoped,
  );

  const stderrFiber = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        yield* Ref.update(stderrTailRef, (prev) => {
          const next = [...prev, trimmed.slice(0, 400)];
          return next.length > 10 ? next.slice(next.length - 10) : next;
        });
        yield* Effect.logDebug(`[omp stderr] ${trimmed.slice(0, 400)}`);
      });
    }),
    Effect.catchCause(() => Effect.void),
    Effect.forkScoped,
  );

  const handleDecodedFrame = Effect.fnUntraced(function* (
    frame: Record<string, unknown>,
  ) {
    const frameType = frame.type;

    if (frameType === "ready") {
      const ready = yield* decodeReadyFrame(frame).pipe(
        Effect.mapError(
          (cause) =>
            new OmpRpcError({
              message: `Invalid ready frame: ${cause.message}`,
              cause,
            }),
        ),
      );
      if (ready.maxFrameBytes !== undefined && ready.maxFrameBytes > 0) {
        yield* Ref.set(maxFrameBytesRef, ready.maxFrameBytes);
      }
      if (
        ready.maxReassembledFrameBytes !== undefined &&
        ready.maxReassembledFrameBytes > 0
      ) {
        decoder.setMaxReassembledBytes(ready.maxReassembledFrameBytes);
      }
      yield* Deferred.succeed(readyDeferred, ready).pipe(Effect.ignore);
      return;
    }

    if (frameType === "response") {
      const respOpt = yield* decodeRpcResponse(frame).pipe(Effect.option);
      if (respOpt._tag === "None") {
        yield* Effect.logWarning(
          "Ignoring malformed RPC response frame from OMP",
        );
        return;
      }
      const resp = respOpt.value;
      if (resp.id !== undefined) {
        const pending = pendingMap.get(resp.id);
        if (pending !== undefined) {
          pendingMap.delete(resp.id);
          if (pending.command !== resp.command && resp.command !== "parse") {
            yield* Deferred.fail(
              pending.deferred,
              new OmpRpcError({
                message: `Mismatched RPC response command: expected ${pending.command}, got ${resp.command}`,
                command: pending.command,
              }),
            ).pipe(Effect.ignore);
          } else {
            yield* Deferred.succeed(pending.deferred, resp).pipe(Effect.ignore);
          }
          return;
        }
      }
      yield* Effect.logDebug(
        `Unmatched OMP RPC response: command=${resp.command} id=${resp.id ?? "-"}`,
      );
      return;
    }

    if (frameType === "notice" && Predicate.isString(frame.message)) {
      const readyDone = yield* Deferred.isDone(readyDeferred);
      if (!readyDone) {
        yield* Ref.set(preReadyNoticeRef, frame.message);
      }
    }

    if (Predicate.isString(frameType)) {
      yield* PubSub.publish(eventPubSub, frame as OmpEventFrame);
    }
  });

  const stdoutFiber = yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        const decoded = yield* decoder.decodeLine(line);
        if (decoded !== null) {
          yield* handleDecodedFrame(decoded);
        }
      }),
    ),
    Effect.catch((err) =>
      Effect.gen(function* () {
        const msg = err instanceof OmpRpcError ? err.message : String(err);
        yield* Effect.logError(`OMP stdout reader error: ${msg}`);
        yield* failAllPending(`OMP stdout reader error: ${msg}`);
      }),
    ),
    Effect.ensuring(
      Effect.gen(function* () {
        yield* Ref.set(aliveRef, false);
        const exitCode = yield* handle.exitCode.pipe(
          Effect.map((code) => Number(code)),
          Effect.timeoutOption(Duration.seconds(3)),
          Effect.map(Option.getOrNull),
          Effect.catch(() => Effect.succeed(null)),
        );
        // Allow stderr fiber a brief moment to finish draining final diagnostic lines.
        yield* Fiber.await(stderrFiber).pipe(
          Effect.timeoutOption(Duration.millis(500)),
          Effect.ignore,
        );
        const preNotice = yield* Ref.get(preReadyNoticeRef);
        const stderrTail = yield* Ref.get(stderrTailRef);
        const detail =
          preNotice ?? (stderrTail.length > 0 ? stderrTail.join(" | ") : null);
        const reason =
          detail !== null
            ? `OMP exited (code=${exitCode ?? "unknown"}): ${detail}`
            : `OMP process exited (code=${exitCode ?? "unknown"})`;
        yield* failAllPending(reason);
        yield* PubSub.publish(eventPubSub, {
          type: "_process_exit",
          exitCode,
          reason,
        });
      }),
    ),
    Effect.forkScoped,
  );

  // Register graceful teardown on scope exit.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Ref.set(aliveRef, false);
      yield* Queue.end(stdinQueue).pipe(Effect.ignore);
      const exited = yield* handle.exitCode.pipe(
        Effect.timeoutOption(Duration.seconds(5)),
        Effect.catch(() => Effect.succeed(Option.none())),
      );
      if (Option.isNone(exited)) {
        yield* handle
          .kill({ forceKillAfter: Duration.seconds(3) })
          .pipe(Effect.ignore);
      }
      yield* Fiber.interrupt(stdinFiber).pipe(Effect.ignore);
      yield* Fiber.interrupt(stdoutFiber).pipe(Effect.ignore);
      yield* Fiber.interrupt(stderrFiber).pipe(Effect.ignore);
      yield* failAllPending("OMP client disposed");
    }),
  );

  const writeCommand = Effect.fnUntraced(function* (
    payload: Record<string, unknown>,
  ) {
    const alive = yield* Ref.get(aliveRef);
    if (!alive) {
      return yield* new OmpRpcError({
        message: "OMP process is not running",
        command: Predicate.isString(payload.type) ? payload.type : undefined,
      });
    }

    const encoded = textEncoder.encode(`${JSON.stringify(payload)}\n`);
    const maxBytes = yield* Ref.get(maxFrameBytesRef);
    if (encoded.byteLength > maxBytes) {
      return yield* new OmpRpcError({
        message: `Outbound RPC frame (${encoded.byteLength} bytes) exceeds maxFrameBytes (${maxBytes})`,
        command: Predicate.isString(payload.type) ? payload.type : undefined,
      });
    }

    const offered = yield* Queue.offer(stdinQueue, encoded);
    if (!offered) {
      return yield* new OmpRpcError({
        message: "OMP stdin queue is closed",
        command: Predicate.isString(payload.type) ? payload.type : undefined,
      });
    }
  });

  const callWithId = Effect.fn("OmpClient.call")(function* (
    command: string,
    params?: Record<string, unknown>,
    timeout: Duration.Input = Duration.seconds(30),
  ) {
    const seq = yield* Ref.getAndUpdate(nextReqIdRef, (n) => n + 1);
    const id = `req_${seq}`;
    const deferred = yield* Deferred.make<RpcResponse, OmpRpcError>();
    pendingMap.set(id, { command, deferred });

    const writeResult = yield* writeCommand({
      id,
      type: command,
      ...(params ?? {}),
    }).pipe(Effect.result);

    if (Result.isFailure(writeResult)) {
      pendingMap.delete(id);
      return yield* writeResult.failure;
    }

    const response = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOrElse({
        duration: Duration.fromInputUnsafe(timeout),
        orElse: () => {
          pendingMap.delete(id);
          return Effect.fail(
            new OmpRpcError({
              message: `RPC command "${command}" timed out`,
              command,
            }),
          );
        },
      }),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          pendingMap.delete(id);
        }),
      ),
    );

    if (!response.success) {
      return yield* new OmpRpcError({
        message: response.error ?? `RPC command "${command}" failed`,
        command,
        code: response.code,
      });
    }

    return response;
  });

  // Handshake: wait for `ready`, then negotiate protocol v2 if advertised.
  const ready = yield* Deferred.await(readyDeferred).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () =>
        Effect.fail(
          new OmpRpcError({
            message: "Timed out waiting for OMP ready frame",
          }),
        ),
    }),
  );

  let protocolVersion = ready.protocolVersion;
  if (ready.supportedProtocolVersions?.includes(2)) {
    yield* callWithId(
      "negotiate_protocol",
      { protocolVersion: 2 },
      Duration.seconds(10),
    );
    protocolVersion = 2;
  }

  yield* Effect.logInfo(
    `OMP RPC ready (protocolVersion=${protocolVersion}, maxFrameBytes=${ready.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES})`,
  );

  const prompt = Effect.fn("OmpClient.prompt")(function* (
    message: string,
    options?: PromptOptions,
  ) {
    const params: Record<string, unknown> = { message };
    if (options?.streamingBehavior !== undefined) {
      params.streamingBehavior = options.streamingBehavior;
    }
    if (options?.images !== undefined && options.images.length > 0) {
      params.images = options.images;
    }
    const response = yield* callWithId("prompt", params, Duration.seconds(35));
    const data = Predicate.isObject(response.data)
      ? (response.data as Record<string, unknown>)
      : {};
    const agentInvoked = data.agentInvoked !== false;
    return {
      requestId: response.id ?? "",
      agentInvoked,
    };
  });

  const setHostTools = Effect.fn("OmpClient.setHostTools")(function* (
    tools: ReadonlyArray<HostToolDefinition>,
  ) {
    const response = yield* callWithId(
      "set_host_tools",
      { tools },
      Duration.seconds(15),
    );
    const data = Predicate.isObject(response.data)
      ? (response.data as Record<string, unknown>)
      : {};
    const names = Array.isArray(data.toolNames)
      ? data.toolNames.filter(Predicate.isString)
      : [];
    return names;
  });

  const sendHostToolResult = Effect.fn("OmpClient.sendHostToolResult")(
    function* (id: string, text: string, isError = false) {
      const frame: Record<string, unknown> = {
        type: "host_tool_result",
        id,
        result: {
          content: [{ type: "text", text }],
        },
      };
      if (isError) {
        frame.isError = true;
      }
      yield* writeCommand(frame);
    },
  );

  const sendExtensionUIResponse = Effect.fn(
    "OmpClient.sendExtensionUIResponse",
  )(function* (response: Record<string, unknown>) {
    yield* writeCommand({
      ...response,
      type: "extension_ui_response",
    });
  });

  const abort = Effect.fn("OmpClient.abort")(function* () {
    yield* callWithId("abort", undefined, Duration.seconds(15));
  });

  const openSession = Effect.fn("OmpClient.openSession")(function* (opts: {
    readonly sessionDir?: string;
    readonly sessionId?: string;
  }) {
    const params: Record<string, unknown> = {};
    if (opts.sessionDir !== undefined) params.sessionDir = opts.sessionDir;
    if (opts.sessionId !== undefined) params.sessionId = opts.sessionId;
    const response = yield* callWithId(
      "open_session",
      params,
      Duration.seconds(30),
    );
    return yield* decodeOpenSessionResult(response.data).pipe(
      Effect.mapError(
        (cause) =>
          new OmpRpcError({
            message: `Invalid open_session response: ${cause.message}`,
            command: "open_session",
            cause,
          }),
      ),
    );
  });

  const newSession = Effect.fn("OmpClient.newSession")(function* () {
    const response = yield* callWithId(
      "new_session",
      undefined,
      Duration.seconds(20),
    );
    const data = Predicate.isObject(response.data)
      ? (response.data as Record<string, unknown>)
      : {};
    return { cancelled: data.cancelled === true };
  });

  const switchSession = Effect.fn("OmpClient.switchSession")(function* (
    sessionId: string,
  ) {
    const response = yield* callWithId(
      "switch_session",
      { sessionId },
      Duration.seconds(30),
    );
    const data = Predicate.isObject(response.data)
      ? (response.data as Record<string, unknown>)
      : {};
    return { cancelled: data.cancelled === true };
  });

  const getState = Effect.fn("OmpClient.getState")(function* () {
    const response = yield* callWithId(
      "get_state",
      undefined,
      Duration.seconds(15),
    );
    return yield* decodeSessionState(response.data).pipe(
      Effect.mapError(
        (cause) =>
          new OmpRpcError({
            message: `Invalid get_state response: ${cause.message}`,
            command: "get_state",
            cause,
          }),
      ),
    );
  });

  const setModel = Effect.fn("OmpClient.setModel")(function* (
    provider: string,
    modelId: string,
  ) {
    const response = yield* callWithId(
      "set_model",
      { provider, modelId },
      Duration.seconds(30),
    );
    return response.data;
  });

  const getAvailableModels = Effect.fn("OmpClient.getAvailableModels")(
    function* () {
      const response = yield* callWithId(
        "get_available_models",
        undefined,
        Duration.seconds(30),
      );
      const modelsRaw = Predicate.isObject(response.data)
        ? (response.data as Record<string, unknown>).models
        : Array.isArray(response.data)
          ? response.data
          : [];
      if (!Array.isArray(modelsRaw)) {
        return [];
      }
      const result: Array<AvailableModelInfo> = [];
      for (const item of modelsRaw) {
        if (Predicate.isObject(item)) {
          const obj = item as Record<string, unknown>;
          if (Predicate.isString(obj.provider) && Predicate.isString(obj.id)) {
            result.push({
              provider: obj.provider,
              id: obj.id,
              name: Predicate.isString(obj.name) ? obj.name : undefined,
            });
          }
        }
      }
      return result;
    },
  );

  const setThinkingLevel = Effect.fn("OmpClient.setThinkingLevel")(function* (
    level: string,
  ) {
    yield* callWithId("set_thinking_level", { level }, Duration.seconds(15));
  });

  const getAvailableThinkingLevels = Effect.fn(
    "OmpClient.getAvailableThinkingLevels",
  )(function* () {
    const response = yield* callWithId(
      "get_available_thinking_levels",
      undefined,
      Duration.seconds(15),
    );
    const data = Predicate.isObject(response.data)
      ? (response.data as Record<string, unknown>)
      : {};
    const rawLevels = data.levels;
    if (!Array.isArray(rawLevels)) {
      return [];
    }
    return rawLevels.filter(Predicate.isString);
  });

  const compact = Effect.fn("OmpClient.compact")(function* (
    customInstructions?: string,
  ) {
    const params: Record<string, unknown> = {};
    if (
      customInstructions !== undefined &&
      customInstructions.trim().length > 0
    ) {
      params.customInstructions = customInstructions.trim();
    }
    const response = yield* callWithId(
      "compact",
      params,
      Duration.seconds(180),
    );
    return response.data;
  });

  return {
    ready,
    protocolVersion,
    isAlive: Ref.get(aliveRef),
    subscribeEvents: PubSub.subscribe(eventPubSub),
    call: callWithId,
    prompt,
    setHostTools,
    sendHostToolResult,
    sendExtensionUIResponse,
    abort,
    openSession,
    newSession,
    switchSession,
    getState,
    setModel,
    getAvailableModels,
    setThinkingLevel,
    getAvailableThinkingLevels,
    compact,
  };
});
