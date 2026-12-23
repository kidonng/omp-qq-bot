import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { spawnOmpClient } from "../src/omp/client.ts"

describe("OmpClient real RPC integration", () => {
  test("spawns omp with profile omp-qq-bot, negotiates v2, and queries state", async () => {
    const tmpDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "omp-qq-bot-test-"))
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const client = yield* spawnOmpClient({
              binary: "omp",
              profile: Option.some("omp-qq-bot"),
              extraArgs: [],
              // Exclude NODE_ENV so bun test's NODE_ENV=test does not alter omp's profile loading.
              envDeny: new Set(["QQ_APP_ID", "QQ_CLIENT_SECRET", "NODE_ENV"]),
              cwd: tmpDir
            })

            expect(client.protocolVersion).toBe(2)
            expect(yield* client.isAlive).toBe(true)

            const state = yield* client.getState()
            expect(state.isStreaming).toBe(false)
            expect(state.sessionId).toBeTruthy()
            expect(state.model).toBeTruthy()

            const models = yield* client.getAvailableModels()
            expect(models.length).toBeGreaterThan(0)

            const levels = yield* client.getAvailableThinkingLevels()
            expect(levels.length).toBeGreaterThan(0)
          })
        ).pipe(Effect.provide(BunServices.layer))
      )
    } finally {
      Fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 30_000)
})
