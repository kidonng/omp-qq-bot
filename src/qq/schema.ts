import { Schema } from "effect";
import type { ChatType } from "../db/store.ts";

export const QQ_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
export const QQ_API_BASE = "https://api.sgroup.qq.com";
export const QQ_GATEWAY_PATH = "/gateway";

export const INTENT_GROUP_AND_C2C = 1 << 25;
export const INTENT_INTERACTION = 1 << 26;

export const MSG_TYPE_TEXT = 0;
export const MSG_TYPE_MARKDOWN = 2;
export const MSG_TYPE_INPUT_NOTIFY = 6;
export const MSG_TYPE_MEDIA = 7;

export const MEDIA_TYPE_IMAGE = 1;
export const MEDIA_TYPE_VIDEO = 2;
export const MEDIA_TYPE_VOICE = 3;
export const MEDIA_TYPE_FILE = 4;

export const QQ_MAX_MESSAGE_LENGTH = 4000;
export const QQ_UPLOAD_HARD_LIMIT_BYTES = 200 * 1024 * 1024;
export const QQ_UPLOAD_DAILY_LIMIT_CODE = 40093002;
export const QQ_UPLOAD_FILE_TOO_LARGE_CODE = 850031;
export const QQ_UPLOAD_PART_RETRYABLE_CODE = 40093001;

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

export class QQUploadError extends Schema.TaggedError<QQUploadError>()(
  "QQUploadError",
  {
    reason: Schema.Literals([
      "daily_limit",
      "file_too_large",
      "invalid_file",
      "upload_failed",
    ]),
    message: Schema.String,
    retryable: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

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
  ext_info: Schema.optional(
    Schema.Struct({
      ref_idx: Schema.optional(Schema.String),
    }),
  ),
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

export const QQAttachmentSchema = Schema.Struct({
  content_type: Schema.optional(Schema.String),
  filename: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  url: Schema.optional(Schema.String),
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  asr_refer_text: Schema.optional(Schema.String),
  voice_wav_url: Schema.optional(Schema.String),
});
export type QQAttachment = (typeof QQAttachmentSchema)["Type"];

export const QQMentionSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  member_openid: Schema.optional(Schema.String),
  member_nickname: Schema.optional(Schema.String),
  username: Schema.optional(Schema.String),
  is_you: Schema.optional(Schema.Boolean),
  bot: Schema.optional(Schema.Boolean),
  scope: Schema.optional(Schema.String),
});
export type QQMention = (typeof QQMentionSchema)["Type"];

export const QQMessageSceneSchema = Schema.Struct({
  ext: Schema.optional(Schema.Array(Schema.String)),
  source: Schema.optional(Schema.String),
});

export const QQMsgElementSchema = Schema.Struct({
  content: Schema.optional(Schema.String),
  msg_idx: Schema.optional(Schema.String),
  attachments: Schema.optional(Schema.Array(QQAttachmentSchema)),
});

export const C2CMessageEventSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  content: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  attachments: Schema.optional(Schema.Array(QQAttachmentSchema)),
  message_type: Schema.optional(
    Schema.Union([Schema.Number, Schema.NumberFromString]),
  ),
  msg_elements: Schema.optional(Schema.Array(QQMsgElementSchema)),
  message_scene: Schema.optional(QQMessageSceneSchema),
  author: Schema.Struct({
    user_openid: Schema.NonEmptyString,
  }),
});

export const GroupAtMessageEventSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  content: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  group_openid: Schema.NonEmptyString,
  attachments: Schema.optional(Schema.Array(QQAttachmentSchema)),
  mentions: Schema.optional(Schema.Array(QQMentionSchema)),
  message_type: Schema.optional(
    Schema.Union([Schema.Number, Schema.NumberFromString]),
  ),
  msg_elements: Schema.optional(Schema.Array(QQMsgElementSchema)),
  message_scene: Schema.optional(QQMessageSceneSchema),
  author: Schema.Struct({
    member_openid: Schema.NonEmptyString,
    member_nickname: Schema.optional(Schema.String),
    username: Schema.optional(Schema.String),
    bot: Schema.optional(Schema.Boolean),
  }),
});

export interface InboundAttachment {
  readonly url: string;
  readonly contentType: string;
  readonly filename: string;
  readonly size: number | null;
  readonly asrReferText: string | null;
}

export interface QuotedContext {
  readonly text: string;
  readonly attachments: ReadonlyArray<InboundAttachment>;
  readonly senderName?: string | null;
}

export interface RecentContextMessage {
  readonly text: string;
  readonly attachments: ReadonlyArray<InboundAttachment>;
  readonly senderName?: string | null;
}

export interface InboundMessage {
  readonly chatType: ChatType;
  readonly chatKey: string;
  readonly targetId: string;
  readonly senderId: string;
  readonly senderName: string | null;
  readonly isBot: boolean;
  readonly shouldRespond: boolean;
  readonly msgId: string;
  readonly msgIdx: string | null;
  readonly refMsgIdx: string | null;
  readonly content: string;
  readonly timestamp: string;
  readonly attachments: ReadonlyArray<InboundAttachment>;
  readonly quoted: QuotedContext | null;
  readonly recentMessages: ReadonlyArray<RecentContextMessage>;
}

export const parseMessageSceneExt = (
  ext: ReadonlyArray<string> | undefined,
): { readonly msgIdx: string | null; readonly refMsgIdx: string | null } => {
  let msgIdx: string | null = null;
  let refMsgIdx: string | null = null;
  if (ext === undefined) {
    return { msgIdx, refMsgIdx };
  }
  for (const item of ext) {
    if (item.startsWith("msg_idx=")) {
      const value = item.slice("msg_idx=".length).trim();
      if (value.length > 0) msgIdx = value;
    } else if (item.startsWith("ref_msg_idx=")) {
      const value = item.slice("ref_msg_idx=".length).trim();
      if (value.length > 0) refMsgIdx = value;
    }
  }
  return { msgIdx, refMsgIdx };
};

export const normalizeGroupContentWithMentions = (
  raw: string,
  mentions: ReadonlyArray<QQMention> | undefined,
  stripPlainLeadingAt: boolean,
): string => {
  let text = raw.trim();
  if (mentions !== undefined && mentions.length > 0) {
    for (const m of mentions) {
      const ids = new Set<string>();
      if (m.id) ids.add(m.id);
      if (m.member_openid) ids.add(m.member_openid);
      const replacement = m.is_you
        ? ""
        : `@${resolveGroupSenderName(m) ?? m.member_openid?.slice(0, 8) ?? "member"}`;
      for (const id of ids) {
        text = text.replaceAll(`<@${id}>`, replacement);
      }
    }
  }
  text = text.trim();
  if (stripPlainLeadingAt) {
    text = stripLeadingAtMention(text);
  }
  return text.trim();
};

export const resolveGroupSenderName = (author: {
  readonly member_nickname?: string;
  readonly username?: string;
}): string | null => {
  const nick = (author.member_nickname ?? "").trim();
  if (nick.length > 0) {
    return nick;
  }
  const username = (author.username ?? "").trim();
  if (username.length > 0) {
    return username;
  }
  return null;
};

export const makeChatKey = (chatType: ChatType, targetId: string): string =>
  `${chatType}:${targetId}`;

export const stripLeadingAtMention = (raw: string): string =>
  raw
    .trim()
    .replace(/^@\S+\s*/, "")
    .trim();

export const normalizeAttachment = (
  att: QQAttachment,
): InboundAttachment | null => {
  const rawUrl = (att.url ?? "").trim();
  if (rawUrl.length === 0) {
    return null;
  }
  const url = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
  const contentType = (att.content_type ?? "").trim().toLowerCase();
  const filename = (att.filename ?? "").trim();
  const asr = (att.asr_refer_text ?? "").trim();
  return {
    url,
    contentType,
    filename,
    size: att.size !== undefined && Number.isFinite(att.size) ? att.size : null,
    asrReferText: asr.length > 0 ? asr : null,
  };
};

const INLINE_ATTACHMENT_TAG_RE =
  /<attachmentType="[^"]*",\s*attachmentIndex=\d+,\s*description="[^"]*">/g;
const SECTION_HEADER_RE = /(?:^|\n)=== 消息 \d+ ===\n/;
const ATTACHMENT_LINE_RE =
  /^\[附件\d+\]\s*类型:(\S+)(?:\s+文件名:(\S+))?.*?\s+URL:(https?:\/\/\S+|\/\/\S+)\s*$/;

const guessMimeFromTypeAndName = (qqKind: string, filename: string): string => {
  const lowerName = filename.toLowerCase();
  if (qqKind === "图片") {
    if (lowerName.endsWith(".png")) return "image/png";
    if (lowerName.endsWith(".gif")) return "image/gif";
    if (lowerName.endsWith(".webp")) return "image/webp";
    return "image/jpeg";
  }
  if (qqKind === "视频") return "video/mp4";
  if (qqKind === "语音") return "audio/silk";
  return "application/octet-stream";
};

const parseFormattedSection = (
  section: string,
): {
  readonly isQuote: boolean;
  readonly text: string;
  readonly attachments: ReadonlyArray<InboundAttachment>;
} => {
  const lines = section.split("\n");
  let isQuote = false;
  const textLines: Array<string> = [];
  const attachments: Array<InboundAttachment> = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "[消息类型] 引用消息") {
      isQuote = true;
      continue;
    }
    const attMatch = ATTACHMENT_LINE_RE.exec(trimmed);
    if (attMatch) {
      const qqKind = attMatch[1] ?? "文件";
      const filename = attMatch[2] ?? "";
      const rawUrl = attMatch[3] ?? "";
      if (rawUrl.length > 0) {
        attachments.push({
          url: rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl,
          contentType: guessMimeFromTypeAndName(qqKind, filename),
          filename,
          size: null,
          asrReferText: null,
        });
      }
      continue;
    }
    const cleaned = rawLine
      .replace(/^\[消息内容\]\s*/, "")
      .replace(INLINE_ATTACHMENT_TAG_RE, "")
      .trimEnd();
    textLines.push(cleaned);
  }

  return {
    isQuote,
    text: textLines.join("\n").trim(),
    attachments,
  };
};

export interface ParsedMsgElements {
  readonly quoted: QuotedContext | null;
  readonly recentMessages: ReadonlyArray<RecentContextMessage>;
}

/**
 * Parses QQ `msg_elements` (emitted on `message_type === 103`), handling both
 * structured `{ content, attachments }` elements and QQ's multi-message
 * `=== 消息 N ===` formatted context bundle (quoted message + recent 10 group messages).
 */
export const parseQQMsgElements = (
  messageType: number | undefined,
  elements: ReadonlyArray<(typeof QQMsgElementSchema)["Type"]> | undefined,
): ParsedMsgElements => {
  if (messageType !== 103 || elements === undefined || elements.length === 0) {
    return { quoted: null, recentMessages: [] };
  }

  const quotedTexts: Array<string> = [];
  const quotedAttachments: Array<InboundAttachment> = [];
  const recentMessages: Array<RecentContextMessage> = [];

  for (const el of elements) {
    const rawContent = (el.content ?? "").trim();
    const structuredAttachments = (el.attachments ?? [])
      .map(normalizeAttachment)
      .filter((a): a is InboundAttachment => a !== null);

    if (SECTION_HEADER_RE.test(rawContent)) {
      const sections = rawContent
        .split(SECTION_HEADER_RE)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const sec of sections) {
        const parsed = parseFormattedSection(sec);
        if (parsed.text.length === 0 && parsed.attachments.length === 0) {
          continue;
        }
        if (parsed.isQuote) {
          if (parsed.text.length > 0) quotedTexts.push(parsed.text);
          quotedAttachments.push(...parsed.attachments);
        } else {
          recentMessages.push({
            text: parsed.text,
            attachments: parsed.attachments,
          });
        }
      }
      if (structuredAttachments.length > 0) {
        quotedAttachments.push(...structuredAttachments);
      }
    } else {
      if (rawContent.length > 0) {
        quotedTexts.push(
          rawContent.replace(INLINE_ATTACHMENT_TAG_RE, "").trim(),
        );
      }
      if (structuredAttachments.length > 0) {
        quotedAttachments.push(...structuredAttachments);
      }
    }
  }

  const quoted: QuotedContext | null =
    quotedTexts.length > 0 || quotedAttachments.length > 0
      ? {
          text: quotedTexts.join("\n"),
          attachments: quotedAttachments,
        }
      : null;

  return { quoted, recentMessages };
};
