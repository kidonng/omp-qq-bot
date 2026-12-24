import {
  type Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Queue,
  type Scope,
  Sink,
  Stream,
} from "effect";
import { OmpRpcError } from "./protocol.ts";
import {
  decodeErrorPayload,
  decodeExitPayload,
  encodeSpawnerFrame,
  encodeSpawnerJsonFrame,
  SpawnerFrameReader,
  SpawnerFrameType,
} from "./spawner-protocol.ts";

export interface OmpProcessTransport {
  readonly stdin: Sink.Sink<void, Uint8Array, never, unknown>;
  readonly stdout: Stream.Stream<Uint8Array, unknown>;
  readonly stderr: Stream.Stream<Uint8Array, unknown>;
  readonly exitCode: Effect.Effect<number, unknown>;
  kill(options?: {
    readonly forceKillAfter?: Duration.Input;
  }): Effect.Effect<void, unknown>;
}

export interface SocketTransportOptions {
  readonly socketPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}

const textEncoder = new TextEncoder();

export const spawnSocketProcessTransport = Effect.fn("OmpSpawnerClient.spawn")(
  function* (
    options: SocketTransportOptions,
  ): Effect.fn.Return<OmpProcessTransport, OmpRpcError, Scope.Scope> {
    const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const stderrQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exitDeferred = yield* Deferred.make<number, OmpRpcError>();

    const reader = new SpawnerFrameReader();
    const writeQueue: Array<Uint8Array> = [];
    let socketClosed = false;
    let exited = false;
    let socketRef: Bun.Socket<undefined> | null = null;

    const endStreams = () => {
      Queue.endUnsafe(stdoutQueue);
      Queue.endUnsafe(stderrQueue);
    };

    const flush = (socket: Bun.Socket<undefined>) => {
      while (writeQueue.length > 0) {
        const head = writeQueue[0]!;
        const written = socket.write(head);
        if (written < head.byteLength) {
          writeQueue[0] = head.subarray(written);
          return;
        }
        writeQueue.shift();
      }
    };

    const sendFrame = (frame: Uint8Array) => {
      if (socketClosed || socketRef === null) {
        return;
      }
      if (writeQueue.length > 0) {
        writeQueue.push(frame);
        return;
      }
      const written = socketRef.write(frame);
      if (written < frame.byteLength) {
        writeQueue.push(frame.subarray(written));
      }
    };

    const socket = yield* Effect.tryPromise({
      try: () =>
        Bun.connect({
          unix: options.socketPath,
          socket: {
            open(sock) {
              socketRef = sock;
              sendFrame(
                encodeSpawnerJsonFrame(SpawnerFrameType.SPAWN, {
                  args: options.args,
                  cwd: options.cwd,
                }),
              );
            },
            data(_sock, chunk) {
              let frames;
              try {
                frames = reader.push(
                  chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk),
                );
              } catch (err) {
                exited = true;
                Queue.offerUnsafe(
                  stderrQueue,
                  textEncoder.encode(
                    `Spawner protocol error: ${String(err)}\n`,
                  ),
                );
                Deferred.doneUnsafe(
                  exitDeferred,
                  Exit.fail(
                    new OmpRpcError({
                      message: `Spawner protocol error: ${String(err)}`,
                    }),
                  ),
                );
                endStreams();
                return;
              }

              for (const frame of frames) {
                switch (frame.type) {
                  case SpawnerFrameType.STDOUT:
                    if (frame.payload.byteLength > 0) {
                      Queue.offerUnsafe(stdoutQueue, frame.payload);
                    }
                    break;
                  case SpawnerFrameType.STDERR:
                    if (frame.payload.byteLength > 0) {
                      Queue.offerUnsafe(stderrQueue, frame.payload);
                    }
                    break;
                  case SpawnerFrameType.EXIT: {
                    const { code } = decodeExitPayload(frame.payload);
                    exited = true;
                    Deferred.doneUnsafe(exitDeferred, Exit.succeed(code ?? 1));
                    endStreams();
                    break;
                  }
                  case SpawnerFrameType.ERROR: {
                    const message = decodeErrorPayload(frame.payload);
                    exited = true;
                    Queue.offerUnsafe(
                      stderrQueue,
                      textEncoder.encode(`${message}\n`),
                    );
                    Deferred.doneUnsafe(exitDeferred, Exit.succeed(1));
                    endStreams();
                    break;
                  }
                  default:
                    break;
                }
              }
            },
            drain(sock) {
              flush(sock);
            },
            close() {
              socketClosed = true;
              if (!exited) {
                exited = true;
                Deferred.doneUnsafe(exitDeferred, Exit.succeed(1));
              }
              endStreams();
            },
            error(_sock, err) {
              socketClosed = true;
              if (!exited) {
                exited = true;
                Queue.offerUnsafe(
                  stderrQueue,
                  textEncoder.encode(`Spawner socket error: ${err.message}\n`),
                );
                Deferred.doneUnsafe(exitDeferred, Exit.succeed(1));
              }
              endStreams();
            },
          },
        }),
      catch: (cause) =>
        new OmpRpcError({
          message: `Failed to connect to OMP spawner socket "${options.socketPath}": ${String(cause)}`,
          cause,
        }),
    });

    socketRef = socket;

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (!socketClosed) {
          socketClosed = true;
          try {
            socket.end();
          } catch {
            // ignore
          }
        }
        endStreams();
      }),
    );

    const stdinSink: Sink.Sink<void, Uint8Array> = Sink.forEach<
      Uint8Array,
      void,
      never,
      never
    >((chunk) =>
      Effect.sync(() => {
        if (chunk.byteLength > 0) {
          sendFrame(encodeSpawnerFrame(SpawnerFrameType.STDIN, chunk));
        }
      }),
    ).pipe(
      Sink.ensuring(
        Effect.sync(() => {
          sendFrame(encodeSpawnerFrame(SpawnerFrameType.STDIN_EOF));
        }),
      ),
    );

    const kill = (killOptions?: {
      readonly forceKillAfter?: Duration.Input;
    }): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (socketClosed) {
          return;
        }
        sendFrame(
          encodeSpawnerJsonFrame(SpawnerFrameType.KILL, { signal: "SIGTERM" }),
        );
        const waitDuration =
          killOptions?.forceKillAfter !== undefined
            ? Duration.fromInputUnsafe(killOptions.forceKillAfter)
            : Duration.seconds(3);
        const exitedOpt = yield* Deferred.await(exitDeferred).pipe(
          Effect.timeoutOption(waitDuration),
          Effect.catch(() => Effect.succeed(Option.none())),
        );
        if (Option.isNone(exitedOpt) && !socketClosed) {
          sendFrame(
            encodeSpawnerJsonFrame(SpawnerFrameType.KILL, {
              signal: "SIGKILL",
            }),
          );
          socketClosed = true;
          try {
            socket.end();
          } catch {
            // ignore
          }
        }
      });

    return {
      stdin: stdinSink,
      stdout: Stream.fromQueue(stdoutQueue),
      stderr: Stream.fromQueue(stderrQueue),
      exitCode: Deferred.await(exitDeferred),
      kill,
    };
  },
);
