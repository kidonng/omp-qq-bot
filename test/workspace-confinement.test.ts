import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Option, Path, Result } from "effect";
import { resolveWorkspacePath } from "../src/bridge/worker.ts";

describe("resolveWorkspacePath confinement", () => {
  test("allows relative and nested paths inside workspaceRoot when allowAnyPath=false", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-root-",
          });
          const canonicalRoot = yield* fs.realPath(root);

          const simple = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some("/tmp/fake-home"),
            root,
            false,
            "my-project",
            null,
            "group:abc",
          );
          expect(simple).toBe(path.join(canonicalRoot, "my-project"));

          const nested = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some("/tmp/fake-home"),
            root,
            false,
            "team/sub-proj",
            null,
            "group:abc",
          );
          expect(nested).toBe(path.join(canonicalRoot, "team", "sub-proj"));

          const absInside = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some("/tmp/fake-home"),
            root,
            false,
            path.join(root, "explicit-inside"),
            null,
            "group:abc",
          );
          expect(absInside).toBe(path.join(canonicalRoot, "explicit-inside"));
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });

  test("rejects absolute, home, traversal, and symlink escapes when allowAnyPath=false", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-root-",
          });
          const outside = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-outside-",
          });

          // Create a symlink inside root pointing outside.
          yield* fs.symlink(outside, path.join(root, "escape-link"));

          const absOutside = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            false,
            outside,
            null,
            "c2c:user1",
          ).pipe(Effect.result);
          expect(Result.isFailure(absOutside)).toBe(true);

          const homeOutside = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            false,
            "~/secret",
            null,
            "c2c:user1",
          ).pipe(Effect.result);
          expect(Result.isFailure(homeOutside)).toBe(true);

          const traversal = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            false,
            "../outside-dir",
            null,
            "c2c:user1",
          ).pipe(Effect.result);
          expect(Result.isFailure(traversal)).toBe(true);

          const symlinkEscape = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            false,
            "escape-link/nested",
            null,
            "c2c:user1",
          ).pipe(Effect.result);
          expect(Result.isFailure(symlinkEscape)).toBe(true);
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });

  test("falls back inside workspaceRoot if stored fallbackDir is outside when target=null", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-root-",
          });
          const outside = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-outside-",
          });
          const canonicalRoot = yield* fs.realPath(root);

          const resolved = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            false,
            null,
            outside,
            "c2c:user1",
          );
          expect(resolved).toBe(path.join(canonicalRoot, "c2c_user1"));
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });

  test("allows arbitrary absolute and home paths when allowAnyPath=true", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-root-",
          });
          const outside = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-ws-outside-",
          });

          const absRes = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            true,
            outside,
            null,
            "c2c:user1",
          );
          expect(absRes).toBe(path.resolve(outside));

          const homeRes = yield* resolveWorkspacePath(
            fs,
            path,
            Option.some(outside),
            root,
            true,
            "~/repo",
            null,
            "c2c:user1",
          );
          expect(homeRes).toBe(path.resolve(outside, "repo"));
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });
});
