import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { RpcFrameDecoder } from "../src/omp/frame-decoder.ts";

describe("RpcFrameDecoder", () => {
  test("decodes standard JSONL frames and ignores blank lines", () => {
    const decoder = new RpcFrameDecoder();
    expect(Effect.runSync(decoder.decodeLine("   "))).toBeNull();
    const frame = Effect.runSync(
      decoder.decodeLine('{"type":"ready","protocolVersion":1}'),
    );
    expect(frame).toEqual({ type: "ready", protocolVersion: 1 });
  });

  test("reassembles multi-part rpc_chunk frames losslessly", () => {
    const decoder = new RpcFrameDecoder();
    const payloadObj = {
      type: "response",
      id: "req_1",
      command: "get_messages",
      success: true,
      data: { text: "你好世界 🚀 ".repeat(50) },
    };
    const rawBytes = Buffer.from(JSON.stringify(payloadObj), "utf-8");
    const splitAt = Math.floor(rawBytes.length / 2);
    const part0 = rawBytes.subarray(0, splitAt).toString("base64");
    const part1 = rawBytes.subarray(splitAt).toString("base64");

    const chunk0 = JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-1",
      index: 0,
      count: 2,
      byteLength: rawBytes.length,
      data: part0,
    });
    const chunk1 = JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-1",
      index: 1,
      count: 2,
      byteLength: rawBytes.length,
      data: part1,
    });

    expect(Effect.runSync(decoder.decodeLine(chunk0))).toBeNull();
    expect(Effect.runSync(decoder.decodeLine(chunk1))).toEqual(payloadObj);
  });

  test("rejects interrupted rpc_chunk sequence", () => {
    const decoder = new RpcFrameDecoder();
    const chunk0 = JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-2",
      index: 0,
      count: 2,
      byteLength: 20,
      data: Buffer.from('{"type":"a').toString("base64"),
    });

    expect(Effect.runSync(decoder.decodeLine(chunk0))).toBeNull();
    const interrupted = Effect.runSync(
      Effect.result(decoder.decodeLine('{"type":"session_settled"}')),
    );
    expect(Result.isFailure(interrupted)).toBe(true);
  });

  test("rejects oversized rpc_chunk beyond reassembly limit", () => {
    const decoder = new RpcFrameDecoder(16);
    const chunk = JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-3",
      index: 0,
      count: 1,
      byteLength: 100,
      data: Buffer.from("x".repeat(100)).toString("base64"),
    });
    const res = Effect.runSync(Effect.result(decoder.decodeLine(chunk)));
    expect(Result.isFailure(res)).toBe(true);
  });
});
