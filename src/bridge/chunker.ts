const DEFAULT_CHUNK_LIMIT = 3800;

const FENCE_RE = /^(`{3,})(.*)$/;

interface FenceState {
  readonly marker: string;
  readonly header: string;
}

const updateFenceState = (
  line: string,
  current: FenceState | null,
): FenceState | null => {
  const trimmed = line.trimStart();
  const match = FENCE_RE.exec(trimmed);
  if (!match) {
    return current;
  }
  const marker = match[1]!;
  const info = (match[2] ?? "").trim();
  if (current === null) {
    return { marker, header: `${marker}${info}` };
  }
  if (marker.length >= current.marker.length && info.length === 0) {
    return null;
  }
  return current;
};

/**
 * Splits Markdown text into chunks within `maxLen` characters while keeping fenced
 * code blocks syntactically closed on every chunk.
 */
export const chunkMarkdown = (
  text: string,
  maxLen: number = DEFAULT_CHUNK_LIMIT,
): ReadonlyArray<string> => {
  const normalized = text.trim();
  if (normalized.length === 0) {
    return [];
  }
  if (normalized.length <= maxLen) {
    return [normalized];
  }

  const effectiveLimit = Math.max(200, maxLen);
  const lines = normalized.split("\n");
  const chunks: Array<string> = [];

  let buffer: Array<string> = [];
  let bufferLen = 0;
  let activeFence: FenceState | null = null;

  const flush = (reopenFence: boolean): void => {
    if (buffer.length === 0) {
      return;
    }
    if (activeFence !== null) {
      buffer.push(activeFence.marker);
    }
    const piece = buffer.join("\n").trim();
    if (piece.length > 0) {
      chunks.push(piece);
    }
    buffer = [];
    bufferLen = 0;
    if (reopenFence && activeFence !== null) {
      buffer.push(activeFence.header);
      bufferLen = activeFence.header.length;
    }
  };

  for (const line of lines) {
    // Reserve space for a closing fence if we are inside a code block.
    const closingReserve =
      activeFence !== null ? activeFence.marker.length + 1 : 0;
    const lineAddition = (buffer.length > 0 ? 1 : 0) + line.length;

    if (
      buffer.length > 0 &&
      bufferLen + lineAddition + closingReserve > effectiveLimit
    ) {
      flush(true);
    }

    // Handle a single line longer than the chunk budget.
    const available =
      effectiveLimit - closingReserve - (buffer.length > 0 ? bufferLen + 1 : 0);
    if (line.length > available && buffer.length === 0) {
      const sliceLimit = Math.max(
        100,
        effectiveLimit -
          closingReserve -
          (activeFence ? activeFence.header.length + 1 : 0),
      );
      let offset = 0;
      while (offset < line.length) {
        const part = line.slice(offset, offset + sliceLimit);
        offset += sliceLimit;
        buffer.push(part);
        bufferLen += (buffer.length > 1 ? 1 : 0) + part.length;
        if (offset < line.length) {
          flush(true);
        }
      }
      activeFence = updateFenceState(line, activeFence);
      continue;
    }

    buffer.push(line);
    bufferLen += (buffer.length > 1 ? 1 : 0) + line.length;
    activeFence = updateFenceState(line, activeFence);
  }

  flush(false);
  return chunks;
};
