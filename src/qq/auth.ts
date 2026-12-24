import {
  Context,
  DateTime,
  Effect,
  Layer,
  Redacted,
  SynchronizedRef,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { AppConfig } from "../config.ts";
import { QQ_TOKEN_URL, QQAuthError, TokenResponseSchema } from "./schema.ts";

interface CachedToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

const TOKEN_REFRESH_BUFFER_MS = 60_000;

export class QQAuth extends Context.Service<
  QQAuth,
  {
    readonly getAccessToken: Effect.Effect<string, QQAuthError>;
    readonly invalidate: Effect.Effect<void>;
  }
>()("omp-qq-bot/qq/QQAuth") {
  static readonly layer = Layer.effect(
    QQAuth,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.filterStatusOk,
      );
      const cache = yield* SynchronizedRef.make<CachedToken | null>(null);

      const fetchToken = Effect.fn("QQAuth.fetchToken")(function* () {
        const request = HttpClientRequest.post(QQ_TOKEN_URL).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({
            appId: config.qq.appId,
            clientSecret: Redacted.value(config.qq.clientSecret),
          }),
        );

        const response = yield* httpClient.execute(request).pipe(
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(TokenResponseSchema),
          ),
          Effect.mapError(
            (cause) =>
              new QQAuthError({
                message: `Failed to fetch QQ access token: ${String(cause)}`,
                cause,
              }),
          ),
        );

        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const expiresInSec = Math.max(60, Math.floor(response.expires_in));
        const next: CachedToken = {
          token: response.access_token,
          expiresAtMs: nowMs + expiresInSec * 1000,
        };

        yield* Effect.logInfo(
          `Refreshed QQ access token (expires in ${expiresInSec}s)`,
        );
        return next;
      });

      const getAccessToken = SynchronizedRef.modifyEffect(cache, (current) =>
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          if (
            current !== null &&
            nowMs < current.expiresAtMs - TOKEN_REFRESH_BUFFER_MS
          ) {
            return [current.token, current] as const;
          }
          const fresh = yield* fetchToken();
          return [fresh.token, fresh] as const;
        }),
      ).pipe(Effect.withSpan("QQAuth.getAccessToken"));

      const invalidate = SynchronizedRef.set(cache, null).pipe(
        Effect.tap(() => Effect.logDebug("Invalidated cached QQ access token")),
      );

      return QQAuth.of({
        getAccessToken,
        invalidate,
      });
    }),
  );
}
