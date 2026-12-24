import { Predicate } from "effect";

export const SPAWNER_FRAME_HEADER_BYTES = 5;
export const SPAWNER_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export const SpawnerFrameType = {
  SPAWN: 0x01,
  STDIN: 0x02,
  STDIN_EOF: 0x03,
  KILL: 0x04,
  STDOUT: 0x11,
  STDERR: 0x12,
  EXIT: 0x13,
  ERROR: 0x14,
} as const;

export type SpawnerFrameTypeValue =
  (typeof SpawnerFrameType)[keyof typeof SpawnerFrameType];

export interface SpawnerFrame {
  readonly type: number;
  readonly payload: Uint8Array;
}

export interface SpawnerSpawnRequest {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}

export interface SpawnerExitPayload {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface SpawnerKillPayload {
  readonly signal: "SIGTERM" | "SIGKILL";
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const encodeSpawnerFrame = (
  type: number,
  payload?: Uint8Array,
): Uint8Array => {
  const body = payload ?? new Uint8Array(0);
  if (body.byteLength > SPAWNER_MAX_FRAME_BYTES) {
    throw new Error(
      `Spawner frame payload (${body.byteLength} bytes) exceeds limit (${SPAWNER_MAX_FRAME_BYTES})`,
    );
  }
  const frame = new Uint8Array(SPAWNER_FRAME_HEADER_BYTES + body.byteLength);
  frame[0] = type & 0xff;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(1, body.byteLength, false);
  if (body.byteLength > 0) {
    frame.set(body, SPAWNER_FRAME_HEADER_BYTES);
  }
  return frame;
};

export const encodeSpawnerJsonFrame = (
  type: number,
  value: unknown,
): Uint8Array =>
  encodeSpawnerFrame(type, textEncoder.encode(JSON.stringify(value)));

export class SpawnerFrameReader {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): Array<SpawnerFrame> {
    if (chunk.byteLength === 0) {
      return [];
    }

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk.slice();
    } else {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.byteLength);
      this.buffer = merged;
    }

    const frames: Array<SpawnerFrame> = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= SPAWNER_FRAME_HEADER_BYTES) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        SPAWNER_FRAME_HEADER_BYTES,
      );
      const type = view.getUint8(0);
      const length = view.getUint32(1, false);
      if (length > SPAWNER_MAX_FRAME_BYTES) {
        throw new Error(
          `Incoming spawner frame length (${length} bytes) exceeds limit (${SPAWNER_MAX_FRAME_BYTES})`,
        );
      }
      const totalLength = SPAWNER_FRAME_HEADER_BYTES + length;
      if (this.buffer.byteLength - offset < totalLength) {
        break;
      }
      const payload = this.buffer.slice(
        offset + SPAWNER_FRAME_HEADER_BYTES,
        offset + totalLength,
      );
      frames.push({ type, payload });
      offset += totalLength;
    }

    if (offset > 0) {
      this.buffer =
        offset === this.buffer.byteLength
          ? new Uint8Array(0)
          : this.buffer.slice(offset);
    }

    return frames;
  }
}

const parseJsonObject = (
  payload: Uint8Array,
): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(payload));
    return Predicate.isObject(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export const decodeSpawnRequest = (
  payload: Uint8Array,
): SpawnerSpawnRequest | null => {
  const obj = parseJsonObject(payload);
  if (obj === null) return null;
  if (!Predicate.isString(obj.cwd) || obj.cwd.trim().length === 0) {
    return null;
  }
  if (!Array.isArray(obj.args) || !obj.args.every(Predicate.isString)) {
    return null;
  }
  return {
    args: obj.args,
    cwd: obj.cwd,
  };
};

export const decodeExitPayload = (payload: Uint8Array): SpawnerExitPayload => {
  const obj = parseJsonObject(payload);
  if (obj === null) {
    return { code: null, signal: null };
  }
  return {
    code: Predicate.isNumber(obj.code) ? obj.code : null,
    signal: Predicate.isString(obj.signal) ? obj.signal : null,
  };
};

export const decodeErrorPayload = (payload: Uint8Array): string => {
  const obj = parseJsonObject(payload);
  if (obj !== null && Predicate.isString(obj.message)) {
    return obj.message;
  }
  const raw = textDecoder.decode(payload).trim();
  return raw.length > 0 ? raw : "Unknown spawner error";
};

export const decodeKillPayload = (payload: Uint8Array): SpawnerKillPayload => {
  const obj = parseJsonObject(payload);
  if (obj !== null && obj.signal === "SIGKILL") {
    return { signal: "SIGKILL" };
  }
  return { signal: "SIGTERM" };
};
