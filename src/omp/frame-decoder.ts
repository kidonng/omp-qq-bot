import { Effect, Predicate, Schema } from "effect";
import {
  DEFAULT_MAX_REASSEMBLED_BYTES,
  OmpRpcError,
  RpcChunkFrameSchema,
} from "./protocol.ts";

const decodeChunkFrame = Schema.decodeUnknownSync(RpcChunkFrameSchema);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface ChunkAssemblyState {
  readonly chunkId: string;
  readonly count: number;
  readonly byteLength: number;
  readonly chunks: Array<Uint8Array>;
  receivedBytes: number;
}

/**
 * Decodes OMP RPC JSONL lines, transparently reassembling protocol v2 `rpc_chunk`
 * sequences while strictly validating sequence continuity and size limits.
 */
export class RpcFrameDecoder {
  private maxReassembledBytes: number;
  private pending: ChunkAssemblyState | null = null;

  constructor(maxReassembledBytes = DEFAULT_MAX_REASSEMBLED_BYTES) {
    this.maxReassembledBytes = maxReassembledBytes;
  }

  setMaxReassembledBytes(limit: number): void {
    if (Number.isInteger(limit) && limit > 0) {
      this.maxReassembledBytes = limit;
    }
  }

  reset(): void {
    this.pending = null;
  }

  decodeLine(
    line: string,
  ): Effect.Effect<Record<string, unknown> | null, OmpRpcError> {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return Effect.succeed(null);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch (cause) {
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: `Malformed JSON frame from OMP stdout: ${trimmed.slice(0, 160)}`,
          cause,
        }),
      );
    }

    if (!Predicate.isObject(raw)) {
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: "Expected JSON object frame from OMP stdout",
        }),
      );
    }

    const obj = raw as Record<string, unknown>;
    if (obj.type !== "rpc_chunk") {
      if (this.pending !== null) {
        const interruptedId = this.pending.chunkId;
        this.pending = null;
        return Effect.fail(
          new OmpRpcError({
            message: `Interrupted rpc_chunk sequence (${interruptedId}) by frame type ${String(obj.type)}`,
          }),
        );
      }
      return Effect.succeed(obj);
    }

    let chunk: ReturnType<typeof decodeChunkFrame>;
    try {
      chunk = decodeChunkFrame(obj);
    } catch (cause) {
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: "Invalid rpc_chunk frame schema",
          cause,
        }),
      );
    }

    if (chunk.count <= 0 || chunk.index < 0 || chunk.index >= chunk.count) {
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: `Invalid rpc_chunk index/count (${chunk.index}/${chunk.count})`,
        }),
      );
    }

    if (chunk.byteLength < 0 || chunk.byteLength > this.maxReassembledBytes) {
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: `rpc_chunk byteLength (${chunk.byteLength}) exceeds limit (${this.maxReassembledBytes})`,
        }),
      );
    }

    let decodedBytes: Uint8Array;
    try {
      decodedBytes = Uint8Array.from(Buffer.from(chunk.data, "base64"));
    } catch (cause) {
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: `Invalid base64 payload in rpc_chunk ${chunk.chunkId}`,
          cause,
        }),
      );
    }

    if (this.pending === null) {
      if (chunk.index !== 0) {
        return Effect.fail(
          new OmpRpcError({
            message: `Unexpected initial rpc_chunk index ${chunk.index} for ${chunk.chunkId}`,
          }),
        );
      }
      this.pending = {
        chunkId: chunk.chunkId,
        count: chunk.count,
        byteLength: chunk.byteLength,
        chunks: [],
        receivedBytes: 0,
      };
    } else if (
      this.pending.chunkId !== chunk.chunkId ||
      this.pending.count !== chunk.count ||
      this.pending.byteLength !== chunk.byteLength ||
      this.pending.chunks.length !== chunk.index
    ) {
      const prevId = this.pending.chunkId;
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: `Mismatched rpc_chunk sequence (expected ${prevId}, got ${chunk.chunkId}#${chunk.index})`,
        }),
      );
    }

    this.pending.chunks.push(decodedBytes);
    this.pending.receivedBytes += decodedBytes.byteLength;

    if (this.pending.receivedBytes > this.pending.byteLength) {
      const id = this.pending.chunkId;
      this.pending = null;
      return Effect.fail(
        new OmpRpcError({
          message: `rpc_chunk ${id} exceeded declared byteLength`,
        }),
      );
    }

    if (this.pending.chunks.length < this.pending.count) {
      return Effect.succeed(null);
    }

    const finished = this.pending;
    this.pending = null;

    if (finished.receivedBytes !== finished.byteLength) {
      return Effect.fail(
        new OmpRpcError({
          message: `rpc_chunk ${finished.chunkId} length mismatch (${finished.receivedBytes} !== ${finished.byteLength})`,
        }),
      );
    }

    const assembled = new Uint8Array(finished.byteLength);
    let offset = 0;
    for (const part of finished.chunks) {
      assembled.set(part, offset);
      offset += part.byteLength;
    }

    let text: string;
    try {
      text = utf8Decoder.decode(assembled);
    } catch (cause) {
      return Effect.fail(
        new OmpRpcError({
          message: `Invalid UTF-8 in reassembled rpc_chunk ${finished.chunkId}`,
          cause,
        }),
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      return Effect.fail(
        new OmpRpcError({
          message: `Invalid JSON in reassembled rpc_chunk ${finished.chunkId}`,
          cause,
        }),
      );
    }

    if (!Predicate.isObject(parsed)) {
      return Effect.fail(
        new OmpRpcError({
          message: `Expected object JSON in reassembled rpc_chunk ${finished.chunkId}`,
        }),
      );
    }

    return Effect.succeed(parsed as Record<string, unknown>);
  }
}
