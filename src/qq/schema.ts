import { Schema } from "effect";
import type { ChatType } from "../db/store.ts";

export const QQ_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
export const QQ_API_BASE = "https://api.sgroup.qq.com";
export const QQ_GATEWAY_PATH = "/gateway";

export const INTENT_GROUP_AND_C2C = 1 << 25;

export const MSG_TYPE_TEXT = 0;
export const MSG_TYPE_MARKDOWN = 2;
export const MSG_TYPE_INPUT_NOTIFY = 6;

export const QQ_MAX_MESSAGE_LENGTH = 4000;

export const PERMANENT_HTTP_STATUS_CODES: ReadonlySet<number> = new Set([
  401, 403, 404,
]);

export const FINAL_QQ_ERROR_CODES: ReadonlySet<number> = new Set([
  11251, // missing API permission
  11253, // missing proactive/send permission
  304103, // passive reply msg_id expired
  40034005, // passive reply msg_id expired
  40034024, // msg_id invalid or not this bot's
  40034102, // proactive message permission denied
  40034105, // proactive message: no permission
  40034128, // passive reply window or count exceeded
  40054004, // no friend relationship
  40054005, // duplicate (msg_id, msg_seq) deduplicated
  40054013, // user refuses bot messages
]);

export const FATAL_WS_CLOSE_CODES: ReadonlyMap<number, string> = new Map([
  [4001, "invalid opcode"],
  [4002, "invalid payload"],
  [4010, "invalid shard"],
  [4011, "sharding required"],
  [4012, "invalid API version"],
  [4013, "invalid intent"],
  [4014, "intent not authorized"],
  [4914, "bot offline or sandbox-only"],
  [4915, "bot banned"],
]);

export const isSessionInvalidCloseCode = (code: number): boolean =>
  code === 4006 || code === 4007 || (code >= 4900 && code <= 4913);

export const isFinalQQErrorCode = (codes: ReadonlyArray<number>): boolean =>
  codes.some((code) => FINAL_QQ_ERROR_CODES.has(code));

export class QQAuthError extends Schema.TaggedError<QQAuthError>()(
  "QQAuthError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class QQApiError extends Schema.TaggedError<QQApiError>()("QQApiError", {
  status: Schema.Int,
  path: Schema.String,
  message: Schema.String,
  qqCode: Schema.NullOr(Schema.Int),
  errCode: Schema.NullOr(Schema.Int),
  permanent: Schema.Boolean,
}) {}

export class QQGatewayError extends Schema.TaggedError<QQGatewayError>()(
  "QQGatewayError",
  {
    message: Schema.String,
    code: Schema.optional(Schema.Int),
    fatal: Schema.Boolean,
  },
) {}

export const TokenResponseSchema = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Union([Schema.Number, Schema.NumberFromString]),
});

export const GatewayResponseSchema = Schema.Struct({
  url: Schema.NonEmptyString,
});

export const SendMessageResponseSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
});

export const GatewayPayloadSchema = Schema.Struct({
  op: Schema.Int,
  d: Schema.optional(Schema.Unknown),
  s: Schema.optional(Schema.NullOr(Schema.Int)),
  t: Schema.optional(Schema.NullOr(Schema.String)),
});

export const HelloDataSchema = Schema.Struct({
  heartbeat_interval: Schema.Number,
});

export const ReadyDataSchema = Schema.Struct({
  session_id: Schema.NonEmptyString,
});

export const C2CMessageEventSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  content: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  author: Schema.Struct({
    user_openid: Schema.NonEmptyString,
  }),
});

export const GroupAtMessageEventSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  content: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  group_openid: Schema.NonEmptyString,
  author: Schema.Struct({
    member_openid: Schema.NonEmptyString,
  }),
});

export interface InboundMessage {
  readonly chatType: ChatType;
  readonly chatKey: string;
  readonly targetId: string;
  readonly senderId: string;
  readonly msgId: string;
  readonly content: string;
  readonly timestamp: string;
}

export const makeChatKey = (chatType: ChatType, targetId: string): string =>
  `${chatType}:${targetId}`;

export const stripLeadingAtMention = (raw: string): string =>
  raw
    .trim()
    .replace(/^@\S+\s*/, "")
    .trim();
