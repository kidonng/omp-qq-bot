import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Option } from "effect";
import { spawnOmpClient } from "../src/omp/client.ts";

describe("OmpClient real RPC integration", () => {
  test("spawns omp with profile omp-qq-bot, negotiates v2, and queries state", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-qq-bot-test-",
          });

          const client = yield* spawnOmpClient({
            binary: "omp",
            rpcMode: "rpc-ui",
            noUi: true,
            profile: Option.some("omp-qq-bot"),
            extraArgs: [],
            // Exclude NODE_ENV so bun test's NODE_ENV=test does not alter omp's profile loading.
            envDeny: new Set(["QQ_APP_ID", "QQ_CLIENT_SECRET", "NODE_ENV"]),
            cwd: tmpDir,
          });

          expect(client.protocolVersion).toBe(2);
          expect(yield* client.isAlive).toBe(true);

          const state = yield* client.getState();
          expect(state.isStreaming).toBe(false);
          expect(state.sessionId).toBeTruthy();
          expect(state.model).toBeTruthy();

          const models = yield* client.getAvailableModels();
          expect(models.length).toBeGreaterThan(0);

          const levels = yield* client.getAvailableThinkingLevels();
          expect(levels.length).toBeGreaterThan(0);
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  }, 30_000);
});
