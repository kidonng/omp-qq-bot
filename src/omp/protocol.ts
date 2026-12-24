import { Predicate, Schema } from "effect";

export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024; // 64 MiB

export class OmpRpcError extends Schema.TaggedError<OmpRpcError>()(
  "OmpRpcError",
  {
    message: Schema.String,
    command: Schema.optional(Schema.String),
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ReadyFrameSchema = Schema.Struct({
  type: Schema.Literal("ready"),
  protocolVersion: Schema.Int,
  supportedProtocolVersions: Schema.optional(Schema.Array(Schema.Int)),
  maxFrameBytes: Schema.optional(Schema.Int),
  maxReassembledFrameBytes: Schema.optional(Schema.Int),
});
export type ReadyFrame = (typeof ReadyFrameSchema)["Type"];

export const RpcChunkFrameSchema = Schema.Struct({
  type: Schema.Literal("rpc_chunk"),
  chunkId: Schema.NonEmptyString,
  index: Schema.Int,
  count: Schema.Int,
  byteLength: Schema.Int,
  data: Schema.String,
});
export type RpcChunkFrame = (typeof RpcChunkFrameSchema)["Type"];

export const RpcResponseSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  type: Schema.Literal("response"),
  command: Schema.String,
  success: Schema.Boolean,
  data: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});
export type RpcResponse = (typeof RpcResponseSchema)["Type"];

export const PromptResultErrorSchema = Schema.Struct({
  message: Schema.String,
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  httpStatus: Schema.optional(Schema.Number),
  retryable: Schema.optional(Schema.Boolean),
  code: Schema.optional(Schema.String),
});

export const PromptResultFrameSchema = Schema.Struct({
  type: Schema.Literal("prompt_result"),
  id: Schema.optional(Schema.String),
  agentInvoked: Schema.Boolean,
  status: Schema.Literals(["completed", "aborted", "error"]),
  error: Schema.optional(PromptResultErrorSchema),
  sessionSettled: Schema.Boolean,
});
export type PromptResultFrame = (typeof PromptResultFrameSchema)["Type"];

export const OpenSessionResultSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  resumed: Schema.Boolean,
  sessionId: Schema.String,
  sessionFile: Schema.optional(Schema.String),
});
export type OpenSessionResult = (typeof OpenSessionResultSchema)["Type"];

export const ModelRefSchema = Schema.Struct({
  provider: Schema.String,
  id: Schema.String,
});
export type ModelRef = (typeof ModelRefSchema)["Type"];

export const ContextUsageSchema = Schema.Struct({
  tokens: Schema.Number,
  contextWindow: Schema.Number,
  percent: Schema.Number,
});

export const OmpSessionStateSchema = Schema.Struct({
  model: Schema.optional(Schema.NullOr(ModelRefSchema)),
  thinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
  configuredThinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
  thinkingLevels: Schema.optional(Schema.Array(Schema.String)),
  isStreaming: Schema.optional(Schema.Boolean),
  isCompacting: Schema.optional(Schema.Boolean),
  sessionFile: Schema.optional(Schema.NullOr(Schema.String)),
  sessionId: Schema.optional(Schema.NullOr(Schema.String)),
  sessionName: Schema.optional(Schema.NullOr(Schema.String)),
  fastModeEnabled: Schema.optional(Schema.Boolean),
  fastModeActive: Schema.optional(Schema.Boolean),
  isSettled: Schema.optional(Schema.Boolean),
  hasPendingAsyncWork: Schema.optional(Schema.Boolean),
  queuedMessageCount: Schema.optional(Schema.Number),
  contextUsage: Schema.optional(Schema.NullOr(ContextUsageSchema)),
});
export type OmpSessionState = (typeof OmpSessionStateSchema)["Type"];

export interface OmpImageContent {
  readonly type: "image";
  readonly mimeType: string;
  readonly data: string;
}

export interface HostToolDefinition {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly loadMode?: "essential" | "discoverable";
}

export const HostToolCallFrameSchema = Schema.Struct({
  type: Schema.Literal("host_tool_call"),
  id: Schema.NonEmptyString,
  toolCallId: Schema.optional(Schema.String),
  toolName: Schema.NonEmptyString,
  arguments: Schema.optional(Schema.Unknown),
});
export type HostToolCallFrame = (typeof HostToolCallFrameSchema)["Type"];

export const HostToolCancelFrameSchema = Schema.Struct({
  type: Schema.Literal("host_tool_cancel"),
  id: Schema.optional(Schema.String),
  targetId: Schema.NonEmptyString,
});
export type HostToolCancelFrame = (typeof HostToolCancelFrameSchema)["Type"];

export const ExtensionUIOptionDetailSchema = Schema.Struct({
  description: Schema.optional(Schema.String),
});

export const ExtensionUIRequestFrameSchema = Schema.Struct({
  type: Schema.Literal("extension_ui_request"),
  id: Schema.optional(Schema.String),
  method: Schema.String,
  title: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Schema.String)),
  optionDetails: Schema.optional(Schema.Array(ExtensionUIOptionDetailSchema)),
  placeholder: Schema.optional(Schema.String),
  prefill: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.Boolean),
  html: Schema.optional(Schema.String),
  targetId: Schema.optional(Schema.String),
  timeout: Schema.optional(Schema.Number),
  approval: Schema.optional(Schema.Boolean),
  planFilePath: Schema.optional(Schema.String),
});
export type ExtensionUIRequestFrame =
  (typeof ExtensionUIRequestFrameSchema)["Type"];

export type OmpEventFrame =
  | {
      readonly type: "_process_exit";
      readonly exitCode: number | null;
      readonly reason: string;
    }
  | ({ readonly type: string } & Readonly<Record<string, unknown>>);

export interface ExtractedAssistantMessage {
  readonly text: string;
  readonly stopReason: string | null;
  readonly errorMessage: string | null;
  readonly isInterim: boolean;
}

/**
 * Extract displayable assistant text and terminal metadata from an OMP `message_end`
 * or `agent_end` message object.
 */
export const extractAssistantMessage = (
  message: unknown,
): ExtractedAssistantMessage | null => {
  if (!Predicate.isObject(message)) {
    return null;
  }
  const obj = message as Record<string, unknown>;
  if (obj.role !== "assistant") {
    return null;
  }

  let text = "";
  let hasToolCalls = false;
  const content = obj.content;
  if (Predicate.isString(content)) {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: Array<string> = [];
    for (const block of content) {
      if (Predicate.isObject(block)) {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && Predicate.isString(b.text)) {
          parts.push(b.text);
        } else if (b.type === "toolCall" || b.type === "tool_use") {
          hasToolCalls = true;
        }
      }
    }
    text = parts.join("");
  }

  const stopReason = Predicate.isString(obj.stopReason) ? obj.stopReason : null;
  const errorMessage = Predicate.isString(obj.errorMessage)
    ? obj.errorMessage
    : Predicate.isString(obj.errorClassificationMessage)
      ? obj.errorClassificationMessage
      : null;

  const isInterim =
    hasToolCalls || stopReason === "toolUse" || stopReason === "tool_use";

  return {
    text,
    stopReason,
    errorMessage,
    isInterim,
  };
};
