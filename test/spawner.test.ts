import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Option, Path, Result, Stream } from "effect";
import { spawnOmpClient } from "../src/omp/client.ts";
import { spawnSocketProcessTransport } from "../src/omp/spawner-client.ts";
import {
  encodeSpawnerFrame,
  encodeSpawnerJsonFrame,
  SPAWNER_FRAME_HEADER_BYTES,
  SPAWNER_MAX_FRAME_BYTES,
  SpawnerFrameReader,
  SpawnerFrameType,
} from "../src/omp/spawner-protocol.ts";
import { startOmpSpawnerServer } from "../src/omp/spawner-server.ts";

describe("SpawnerFrameReader", () => {
  test("parses split and coalesced frames cleanly", () => {
    const reader = new SpawnerFrameReader();
    const f1 = encodeSpawnerJsonFrame(SpawnerFrameType.SPAWN, {
      args: ["--mode", "rpc-ui"],
      cwd: "/srv/workspaces/a",
    });
    const f2 = encodeSpawnerFrame(
      SpawnerFrameType.STDOUT,
      new TextEncoder().encode("hello\n"),
    );
    const f3 = encodeSpawnerFrame(SpawnerFrameType.STDIN_EOF);

    const combined = new Uint8Array(
      f1.byteLength + f2.byteLength + f3.byteLength,
    );
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);
    combined.set(f3, f1.byteLength + f2.byteLength);

    // Feed byte-by-byte to exercise partial header & payload buffering.
    const parsed = [];
    for (let i = 0; i < combined.byteLength; i++) {
      parsed.push(...reader.push(combined.subarray(i, i + 1)));
    }

    expect(parsed.length).toBe(3);
    expect(parsed[0]!.type).toBe(SpawnerFrameType.SPAWN);
    expect(parsed[1]!.type).toBe(SpawnerFrameType.STDOUT);
    expect(new TextDecoder().decode(parsed[1]!.payload)).toBe("hello\n");
    expect(parsed[2]!.type).toBe(SpawnerFrameType.STDIN_EOF);
    expect(parsed[2]!.payload.byteLength).toBe(0);
  });

  test("rejects frames exceeding SPAWNER_MAX_FRAME_BYTES", () => {
    const reader = new SpawnerFrameReader();
    const badHeader = new Uint8Array(SPAWNER_FRAME_HEADER_BYTES);
    badHeader[0] = SpawnerFrameType.STDOUT;
    new DataView(badHeader.buffer).setUint32(
      1,
      SPAWNER_MAX_FRAME_BYTES + 1,
      false,
    );
    expect(() => reader.push(badHeader)).toThrow(/exceeds limit/);
  });
});

describe("OMP Unix socket spawner server & client", () => {
  test("runs full OmpClient RPC handshake over Unix socket and injects env prompt & envDeny", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpDir = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-spawner-test-",
          });
          const wsRoot = path.join(tmpDir, "workspaces");
          const chatWs = path.join(wsRoot, "chat_1");
          yield* fs.makeDirectory(chatWs, { recursive: true });

          const promptFile = path.join(tmpDir, "env-prompt.md");
          yield* fs.writeFileString(promptFile, "## Sandboxed Fedora Agent\n");

          // Mock OMP binary executable script (runs via bun) that verifies args & env and speaks RPC v2.
          const mockOmpPath = path.join(tmpDir, "mock-omp.ts");
          const mockScript = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const out = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
out({
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
});

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.type === "negotiate_protocol") {
      out({ type: "response", id: req.id, command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    } else if (req.type === "get_state") {
      out({
        type: "response",
        id: req.id,
        command: "get_state",
        success: true,
        data: {
          sessionId: "mock-session-1",
          sessionFile: JSON.stringify({
            args,
            cwd: process.cwd(),
            hasGithubToken: process.env.GITHUB_TOKEN !== undefined,
          }),
          isStreaming: false,
        },
      });
    }
  }
}
`;
          yield* fs.writeFileString(mockOmpPath, mockScript);
          yield* fs.chmod(mockOmpPath, 0o755);

          const socketPath = path.join(tmpDir, "spawner.sock");
          const prevToken = process.env.GITHUB_TOKEN;
          process.env.GITHUB_TOKEN = "ghp_should_be_stripped";

          const server = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startOmpSpawnerServer({
                socketPath,
                binary: mockOmpPath,
                allowedRoot: wsRoot,
                appendSystemPromptFile: promptFile,
              }),
            ),
            (running) =>
              Effect.promise(() => running.stop()).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (prevToken === undefined) {
                      delete process.env.GITHUB_TOKEN;
                    } else {
                      process.env.GITHUB_TOKEN = prevToken;
                    }
                  }),
                ),
              ),
          );

          const client = yield* spawnOmpClient({
            binary: "unused-when-spawner-socket-set",
            spawnerSocket: Option.some(server.socketPath),
            rpcMode: "rpc-ui",
            noUi: true,
            profile: Option.some("omp-qq-bot"),
            extraArgs: [],
            envDeny: new Set(["QQ_APP_ID", "QQ_CLIENT_SECRET"]),
            cwd: chatWs,
          });

          expect(client.protocolVersion).toBe(2);
          expect(yield* client.isAlive).toBe(true);

          const state = yield* client.getState();
          expect(state.sessionId).toBe("mock-session-1");

          const meta = JSON.parse(state.sessionFile ?? "{}") as {
            args: Array<string>;
            cwd: string;
            hasGithubToken: boolean;
          };
          expect(meta.hasGithubToken).toBe(false);
          expect(meta.args).toContain("--mode");
          expect(meta.args).toContain("rpc-ui");
          expect(meta.args).toContain("--append-system-prompt");
          expect(meta.args).toContain(promptFile);
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });

  test("rejects cwd outside allowedRoot on server side", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpDir = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-spawner-deny-",
          });
          const wsRoot = path.join(tmpDir, "workspaces");
          const outside = path.join(tmpDir, "outside");
          yield* fs.makeDirectory(wsRoot, { recursive: true });
          yield* fs.makeDirectory(outside, { recursive: true });

          const socketPath = path.join(tmpDir, "spawner.sock");
          const server = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startOmpSpawnerServer({
                socketPath,
                binary: "bun",
                allowedRoot: wsRoot,
              }),
            ),
            (running) => Effect.promise(() => running.stop()),
          );

          const transport = yield* spawnSocketProcessTransport({
            socketPath: server.socketPath,
            args: ["--version"],
            cwd: outside,
          });

          const stderrText = yield* transport.stderr.pipe(
            Stream.decodeText(),
            Stream.mkString,
          );
          const code = yield* transport.exitCode.pipe(Effect.result);

          expect(Result.isSuccess(code)).toBe(true);
          if (Result.isSuccess(code)) {
            expect(code.success).toBe(1);
          }
          expect(stderrText).toContain("outside allowed root");
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });
});
