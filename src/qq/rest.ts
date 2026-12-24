import { Context, Effect, Layer, Predicate, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { ChatType } from "../db/store.ts";
import { QQAuth } from "./auth.ts";
import type { InlineKeyboard } from "./keyboard.ts";
import {
  GatewayResponseSchema,
  isFinalQQErrorCode,
  MSG_TYPE_INPUT_NOTIFY,
  MSG_TYPE_MARKDOWN,
  MSG_TYPE_MEDIA,
  MSG_TYPE_TEXT,
  PERMANENT_HTTP_STATUS_CODES,
  QQ_API_BASE,
  QQ_GATEWAY_PATH,
  QQ_MAX_MESSAGE_LENGTH,
  QQApiError,
  type QQAuthError,
  SendMessageResponseSchema,
} from "./schema.ts";

export interface SendMessageParams {
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly content: string;
  readonly replyToMsgId: string | null;
  readonly msgSeq: number;
  readonly markdown: boolean;
  readonly keyboard?: InlineKeyboard | null;
}

export interface SendMessageResult {
  readonly id: string | null;
  readonly refIdx: string | null;
}

export interface SendTypingParams {
  readonly userOpenId: string;
  readonly replyToMsgId: string;
  readonly msgSeq: number;
  readonly durationSeconds?: number;
}

export interface SendRichMediaParams {
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly fileInfo: string;
  readonly replyToMsgId: string | null;
  readonly msgSeq: number;
}

const parseOptionalInt = (value: unknown): number | null => {
  if (Predicate.isNumber(value) && Number.isInteger(value)) {
    return value;
  }
  if (Predicate.isString(value) && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }
  return null;
};

const decodeGatewayResponse = Schema.decodeUnknownEffect(GatewayResponseSchema);
const decodeSendMessageResponse = Schema.decodeUnknownEffect(
  SendMessageResponseSchema,
);

export class QQRest extends Context.Service<
  QQRest,
  {
    readonly getGatewayUrl: Effect.Effect<string, QQAuthError | QQApiError>;
    postJson(
      path: string,
      body: unknown,
    ): Effect.Effect<unknown, QQAuthError | QQApiError>;
    sendMessage(
      params: SendMessageParams,
    ): Effect.Effect<SendMessageResult, QQAuthError | QQApiError>;
    sendRichMedia(
      params: SendRichMediaParams,
    ): Effect.Effect<SendMessageResult, QQAuthError | QQApiError>;
    sendTyping(
      params: SendTypingParams,
    ): Effect.Effect<void, QQAuthError | QQApiError>;
    ackInteraction(
      interactionId: string,
      code?: number,
    ): Effect.Effect<void, QQAuthError | QQApiError>;
  }
>()("omp-qq-bot/qq/QQRest") {
  static readonly layer = Layer.effect(
    QQRest,
    Effect.gen(function* () {
      const auth = yield* QQAuth;
      const httpClient = yield* HttpClient.HttpClient;

      const executeJson = Effect.fn("QQRest.executeJson")(function* (
        method: "GET" | "POST" | "PUT",
        path: string,
        body?: unknown,
        allowAuthRetry = true,
      ): Effect.fn.Return<unknown, QQAuthError | QQApiError> {
        const token = yield* auth.getAccessToken;
        const baseRequest =
          method === "GET"
            ? HttpClientRequest.get(`${QQ_API_BASE}${path}`)
            : method === "PUT"
              ? HttpClientRequest.put(`${QQ_API_BASE}${path}`).pipe(
                  HttpClientRequest.bodyJsonUnsafe(body ?? {}),
                )
              : HttpClientRequest.post(`${QQ_API_BASE}${path}`).pipe(
                  HttpClientRequest.bodyJsonUnsafe(body ?? {}),
                );

        const request = baseRequest.pipe(
          HttpClientRequest.setHeader("Authorization", `QQBot ${token}`),
          HttpClientRequest.setHeader("User-Agent", "omp-qq-bot/0.1.0"),
          HttpClientRequest.acceptJson,
        );

        const response = yield* httpClient.execute(request).pipe(
          Effect.mapError(
            (cause) =>
              new QQApiError({
                status: 0,
                path,
                message: `HTTP transport error: ${String(cause)}`,
                qqCode: null,
                errCode: null,
                permanent: false,
              }),
          ),
        );

        const rawText = yield* response.text.pipe(
          Effect.orElseSucceed(() => ""),
        );
        let parsed: unknown = {};
        if (rawText.trim().length > 0) {
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parsed = { message: rawText.slice(0, 300) };
          }
        }

        if (response.status === 401 && allowAuthRetry) {
          yield* auth.invalidate;
          return yield* executeJson(method, path, body, false);
        }

        if (response.status >= 400) {
          const obj = Predicate.isObject(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
          const qqCode = parseOptionalInt(obj.code);
          const errCode = parseOptionalInt(obj.err_code);
          const codes = [errCode, qqCode].filter(
            (c): c is number => c !== null,
          );
          const detail = Predicate.isString(obj.message)
            ? obj.message
            : rawText.slice(0, 200);
          const permanent =
            PERMANENT_HTTP_STATUS_CODES.has(response.status) ||
            isFinalQQErrorCode(codes);

          return yield* new QQApiError({
            status: response.status,
            path,
            message: detail || `HTTP ${response.status}`,
            qqCode,
            errCode,
            permanent,
          });
        }

        return parsed;
      });

      const getGatewayUrl = Effect.gen(function* () {
        const raw = yield* executeJson("GET", QQ_GATEWAY_PATH);
        const decoded = yield* decodeGatewayResponse(raw).pipe(
          Effect.mapError(
            (cause) =>
              new QQApiError({
                status: 200,
                path: QQ_GATEWAY_PATH,
                message: `Invalid gateway response: ${cause.message}`,
                qqCode: null,
                errCode: null,
                permanent: false,
              }),
          ),
        );
        return decoded.url;
      }).pipe(Effect.withSpan("QQRest.getGatewayUrl"));

      const sendMessage = Effect.fn("QQRest.sendMessage")(function* (
        params: SendMessageParams,
      ) {
        const path =
          params.chatType === "c2c"
            ? `/v2/users/${params.targetId}/messages`
            : `/v2/groups/${params.targetId}/messages`;

        const clipped = params.content.slice(0, QQ_MAX_MESSAGE_LENGTH);
        const payload: Record<string, unknown> = params.markdown
          ? {
              msg_type: MSG_TYPE_MARKDOWN,
              markdown: { content: clipped },
              msg_seq: params.msgSeq,
            }
          : {
              msg_type: MSG_TYPE_TEXT,
              content: clipped,
              msg_seq: params.msgSeq,
            };

        if (params.replyToMsgId !== null && params.replyToMsgId.length > 0) {
          payload.msg_id = params.replyToMsgId;
        }
        if (
          params.markdown &&
          params.keyboard !== undefined &&
          params.keyboard !== null
        ) {
          payload.keyboard = params.keyboard;
        }

        const raw = yield* executeJson("POST", path, payload);
        const decoded = yield* decodeSendMessageResponse(raw).pipe(
          Effect.orElseSucceed(() => ({ id: undefined, ext_info: undefined })),
        );

        return {
          id: decoded.id ?? null,
          refIdx: decoded.ext_info?.ref_idx ?? null,
        };
      });

      const postJson = Effect.fn("QQRest.postJson")(function* (
        path: string,
        body: unknown,
      ) {
        return yield* executeJson("POST", path, body);
      });

      const sendRichMedia = Effect.fn("QQRest.sendRichMedia")(function* (
        params: SendRichMediaParams,
      ) {
        const path =
          params.chatType === "c2c"
            ? `/v2/users/${params.targetId}/messages`
            : `/v2/groups/${params.targetId}/messages`;

        const payload: Record<string, unknown> = {
          msg_type: MSG_TYPE_MEDIA,
          media: { file_info: params.fileInfo },
          msg_seq: params.msgSeq,
        };
        if (params.replyToMsgId !== null && params.replyToMsgId.length > 0) {
          payload.msg_id = params.replyToMsgId;
        }

        const raw = yield* executeJson("POST", path, payload);
        const decoded = yield* decodeSendMessageResponse(raw).pipe(
          Effect.orElseSucceed(() => ({ id: undefined, ext_info: undefined })),
        );

        return {
          id: decoded.id ?? null,
          refIdx: decoded.ext_info?.ref_idx ?? null,
        };
      });

      const sendTyping = Effect.fn("QQRest.sendTyping")(function* (
        params: SendTypingParams,
      ) {
        const path = `/v2/users/${params.userOpenId}/messages`;
        const body = {
          msg_type: MSG_TYPE_INPUT_NOTIFY,
          msg_id: params.replyToMsgId,
          msg_seq: params.msgSeq,
          input_notify: {
            input_type: 1,
            input_second: params.durationSeconds ?? 60,
          },
        };
        yield* executeJson("POST", path, body);
      });

      const ackInteraction = Effect.fn("QQRest.ackInteraction")(function* (
        interactionId: string,
        code = 0,
      ) {
        yield* executeJson("PUT", `/interactions/${interactionId}`, { code });
      });

      return QQRest.of({
        getGatewayUrl,
        postJson,
        sendMessage,
        sendRichMedia,
        sendTyping,
        ackInteraction,
      });
    }),
  );
}
