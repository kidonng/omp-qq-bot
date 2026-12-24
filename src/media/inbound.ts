import {
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { AppConfig } from "../config.ts";
import type { OmpImageContent } from "../omp/protocol.ts";
import { QQAuth } from "../qq/auth.ts";
import type { InboundAttachment, InboundMessage } from "../qq/schema.ts";

const INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
]);

const MIME_TO_EXT: ReadonlyMap<string, string> = new Map([
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  ["video/mp4", ".mp4"],
  ["application/pdf", ".pdf"],
  ["text/plain", ".txt"],
  ["application/json", ".json"],
]);

export interface PreparedInboundPrompt {
  readonly text: string;
  readonly images: ReadonlyArray<OmpImageContent>;
  readonly savedPaths: ReadonlyArray<string>;
}

const sanitizeSenderLabel = (raw: string): string =>
  raw
    .replace(/[\r\n[\]]/g, " ")
    .trim()
    .slice(0, 64);

/**
 * Formats the current user message text for OMP, adding a `[nickname]: ` prefix
 * in group chats while leaving C2C messages and native OMP slash commands intact.
 */
export const formatPromptMessageText = (
  msg: Pick<InboundMessage, "chatType" | "senderId" | "senderName">,
  text: string,
  hasAttachments = false,
): string => {
  const trimmed = text.trim();
  if (msg.chatType !== "group") {
    return trimmed;
  }
  // Preserve OMP native slash commands (e.g. /skill:..., /session ...) at start of prompt.
  if (trimmed.startsWith("/")) {
    return trimmed;
  }
  const rawLabel =
    msg.senderName !== null && msg.senderName.trim().length > 0
      ? msg.senderName
      : msg.senderId.slice(0, 8);
  const label = sanitizeSenderLabel(rawLabel) || "member";
  if (trimmed.length === 0) {
    return hasAttachments ? `[${label}] 发送了以下附件：` : "";
  }
  return `[${label}]: ${trimmed}`;
};

const isPrivateHostname = (host: string): boolean => {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "0.0.0.0" ||
    lower === "::1" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:")
  ) {
    return true;
  }
  return false;
};

export const isSafeRemoteUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (!parsed.hostname || isPrivateHostname(parsed.hostname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

export const sanitizeFileName = (raw: string, fallback: string): string => {
  const base = raw
    .replace(/[/\\]/g, "_")
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 96);
  return base.length > 0 ? base : fallback;
};

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};

const normalizeImageMime = (contentType: string): string => {
  const base = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
};

const isVoiceAttachment = (att: InboundAttachment): boolean =>
  att.contentType === "voice" || att.contentType.startsWith("audio/");

const isImageAttachment = (att: InboundAttachment): boolean =>
  att.contentType.startsWith("image/");

/**
 * Prepares an inline `OmpImageContent` within the remaining byte budget using
 * `Bun.Image` off-thread resizing when the original exceeds the single-image
 * or remaining budget.
 */
export const buildInlineImagePreview = Effect.fn(
  "InboundMedia.buildInlineImagePreview",
)(function* (
  rawBytes: Uint8Array,
  contentType: string,
  singleImageLimit: number,
  remainingBudget: number,
): Effect.fn.Return<
  Option.Option<{
    readonly image: OmpImageContent;
    readonly rawByteLength: number;
    readonly resized: boolean;
  }>
> {
  const budget = Math.min(singleImageLimit, remainingBudget);
  if (budget <= 0) {
    return Option.none();
  }

  const mime = normalizeImageMime(contentType);
  if (INLINE_IMAGE_MIMES.has(mime) && rawBytes.byteLength <= budget) {
    return Option.some({
      image: {
        type: "image",
        mimeType: mime,
        data: Buffer.from(rawBytes).toString("base64"),
      },
      rawByteLength: rawBytes.byteLength,
      resized: false,
    });
  }

  const attempts: ReadonlyArray<readonly [number, number]> = [
    [1280, 80],
    [800, 65],
  ];

  for (const [maxDim, quality] of attempts) {
    const resizedRes = yield* Effect.tryPromise({
      try: () =>
        new Bun.Image(rawBytes)
          .resize(maxDim, maxDim, {
            fit: "inside",
            withoutEnlargement: true,
          })
          .jpeg({ quality })
          .toBuffer(),
      catch: (cause) => cause,
    }).pipe(Effect.result);

    if (Result.isFailure(resizedRes)) {
      return Option.none();
    }

    const buf = resizedRes.success;
    if (buf.byteLength <= budget) {
      return Option.some({
        image: {
          type: "image",
          mimeType: "image/jpeg",
          data: Buffer.from(buf).toString("base64"),
        },
        rawByteLength: buf.byteLength,
        resized: true,
      });
    }
  }

  return Option.none();
});

export class InboundMediaService extends Context.Service<
  InboundMediaService,
  {
    readonly inboxRootDir: string;
    prepareForPrompt(msg: InboundMessage): Effect.Effect<PreparedInboundPrompt>;
    pruneExpired(): Effect.Effect<void>;
  }
>()("omp-qq-bot/media/InboundMediaService") {
  static readonly layer = Layer.effect(
    InboundMediaService,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const auth = yield* QQAuth;
      const httpClient = yield* HttpClient.HttpClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const inboxRootDir = path.join(
        config.storage.dataDir,
        "attachments",
        "inbox",
      );

      const downloadAttachment = Effect.fn("InboundMedia.downloadAttachment")(
        function* (
          att: InboundAttachment,
          destDir: string,
          index: number,
        ): Effect.fn.Return<
          Option.Option<{
            readonly savedPath: string;
            readonly bytes: Uint8Array;
            readonly mimeType: string;
            readonly displayName: string;
          }>
        > {
          if (!isSafeRemoteUrl(att.url)) {
            yield* Effect.logWarning(`Blocked unsafe inbound attachment URL`);
            return Option.none();
          }
          if (
            att.size !== null &&
            att.size > config.media.inboundMaxFileBytes
          ) {
            yield* Effect.logWarning(
              `Skipping oversized inbound attachment (${formatBytes(att.size)} > ${formatBytes(config.media.inboundMaxFileBytes)})`,
            );
            return Option.none();
          }

          const tokenRes = yield* auth.getAccessToken.pipe(Effect.result);
          const baseReq = HttpClientRequest.get(att.url).pipe(
            HttpClientRequest.setHeader("User-Agent", "omp-qq-bot/0.1.0"),
          );
          const req = Result.isSuccess(tokenRes)
            ? HttpClientRequest.setHeader(
                baseReq,
                "Authorization",
                `QQBot ${tokenRes.success}`,
              )
            : baseReq;

          const respRes = yield* httpClient.execute(req).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(30),
              orElse: () => Effect.fail("download timed out"),
            }),
            Effect.result,
          );
          if (Result.isFailure(respRes)) {
            yield* Effect.logWarning(
              `Failed to download inbound attachment: ${String(respRes.failure)}`,
            );
            return Option.none();
          }

          const resp = respRes.success;
          if (resp.status < 200 || resp.status >= 300) {
            yield* Effect.logWarning(
              `Inbound attachment download returned HTTP ${resp.status}`,
            );
            return Option.none();
          }

          const contentLengthHeader = resp.headers["content-length"];
          if (contentLengthHeader !== undefined) {
            const declared = Number(contentLengthHeader);
            if (
              Number.isFinite(declared) &&
              declared > config.media.inboundMaxFileBytes
            ) {
              yield* Effect.logWarning(
                `Skipping inbound attachment exceeding size cap (${formatBytes(declared)})`,
              );
              return Option.none();
            }
          }

          const bufRes = yield* resp.arrayBuffer.pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(30),
              orElse: () => Effect.fail("body read timed out"),
            }),
            Effect.result,
          );
          if (Result.isFailure(bufRes)) {
            yield* Effect.logWarning(
              `Failed reading inbound attachment body: ${String(bufRes.failure)}`,
            );
            return Option.none();
          }

          const bytes = new Uint8Array(bufRes.success);
          if (bytes.byteLength === 0) {
            return Option.none();
          }
          if (bytes.byteLength > config.media.inboundMaxFileBytes) {
            yield* Effect.logWarning(
              `Discarding downloaded inbound attachment exceeding cap (${formatBytes(bytes.byteLength)})`,
            );
            return Option.none();
          }

          const headerMime = (resp.headers["content-type"] ?? "")
            .split(";")[0]
            ?.trim()
            .toLowerCase();
          const mimeType =
            att.contentType.length > 0
              ? att.contentType
              : headerMime && headerMime.length > 0
                ? headerMime
                : "application/octet-stream";

          const ext = MIME_TO_EXT.get(normalizeImageMime(mimeType)) ?? "";
          const rawName =
            att.filename.length > 0
              ? att.filename
              : `attachment_${index + 1}${ext}`;
          const safeName = sanitizeFileName(
            rawName,
            `attachment_${index + 1}${ext}`,
          );
          const uniqueName = `${String(index + 1).padStart(2, "0")}_${safeName}`;
          const savedPath = path.join(destDir, uniqueName);

          const dirRes = yield* fs
            .makeDirectory(destDir, { recursive: true })
            .pipe(Effect.result);
          if (Result.isFailure(dirRes)) {
            yield* Effect.logWarning(
              `Failed to create inbound attachment dir: ${String(dirRes.failure)}`,
            );
            return Option.none();
          }

          const writeRes = yield* fs
            .writeFile(savedPath, bytes)
            .pipe(Effect.result);
          if (Result.isFailure(writeRes)) {
            yield* Effect.logWarning(
              `Failed to save inbound attachment: ${String(writeRes.failure)}`,
            );
            return Option.none();
          }

          return Option.some({
            savedPath,
            bytes,
            mimeType,
            displayName: safeName,
          });
        },
      );

      const prepareForPrompt = Effect.fn("InboundMedia.prepareForPrompt")(
        function* (msg: InboundMessage) {
          const hasCurrentAttachments = msg.attachments.length > 0;
          const hasQuoted = msg.quoted !== null;
          const hasRecent = msg.recentMessages.length > 0;
          if (!hasCurrentAttachments && !hasQuoted && !hasRecent) {
            return {
              text: formatPromptMessageText(msg, msg.content, false),
              images: [],
              savedPaths: [],
            };
          }

          const msgDirName = sanitizeFileName(msg.msgId, "msg");
          const destDir = path.join(inboxRootDir, msgDirName);
          const inlineImages: Array<OmpImageContent> = [];
          const savedPaths: Array<string> = [];
          const seenFileKeys = new Map<string, string>();
          let remainingInlineBytes = config.media.inboundMaxInlineBytes;
          let fileCounter = 0;

          const attachmentDedupKey = (att: InboundAttachment): string => {
            try {
              const u = new URL(att.url);
              const fileId = u.searchParams.get("fileid");
              if (fileId) return `fileid:${fileId}`;
            } catch {
              // ignore
            }
            return att.filename ? `name:${att.filename}` : `url:${att.url}`;
          };

          const processList = Effect.fnUntraced(function* (
            list: ReadonlyArray<InboundAttachment>,
            allowInline: boolean,
          ) {
            const notes: Array<string> = [];
            for (const att of list) {
              if (isVoiceAttachment(att) && att.asrReferText !== null) {
                notes.push(`[Voice] ${att.asrReferText}`);
                continue;
              }

              const dedupKey = attachmentDedupKey(att);
              const alreadySavedPath = seenFileKeys.get(dedupKey);
              if (alreadySavedPath !== undefined) {
                const label = att.filename || att.contentType || "attachment";
                notes.push(
                  `[Attachment (same as above): ${label} -> ${alreadySavedPath}]`,
                );
                continue;
              }

              const idx = fileCounter++;
              const downloadedOpt = yield* downloadAttachment(
                att,
                destDir,
                idx,
              );
              if (Option.isNone(downloadedOpt)) {
                const label = att.filename || att.contentType || "attachment";
                notes.push(`[Attachment unavailable: ${label}]`);
                continue;
              }

              const dl = downloadedOpt.value;
              savedPaths.push(dl.savedPath);
              seenFileKeys.set(dedupKey, dl.savedPath);

              if (isImageAttachment(att) || dl.mimeType.startsWith("image/")) {
                if (
                  allowInline &&
                  inlineImages.length < config.media.inboundMaxInlineImages &&
                  remainingInlineBytes > 0
                ) {
                  const previewOpt = yield* buildInlineImagePreview(
                    dl.bytes,
                    dl.mimeType,
                    config.media.inboundSingleImageInlineBytes,
                    remainingInlineBytes,
                  );
                  if (Option.isSome(previewOpt)) {
                    inlineImages.push(previewOpt.value.image);
                    remainingInlineBytes -= previewOpt.value.rawByteLength;
                    const suffix = previewOpt.value.resized
                      ? "preview inlined; full original saved"
                      : "inlined";
                    notes.push(
                      `[Image (${suffix}, ${formatBytes(dl.bytes.byteLength)}): ${dl.displayName} -> ${dl.savedPath}]`,
                    );
                    continue;
                  }
                }
                notes.push(
                  `[Image (saved, not inlined; ${formatBytes(dl.bytes.byteLength)}): ${dl.displayName} -> ${dl.savedPath}]`,
                );
              } else {
                const kind = dl.mimeType.startsWith("video/")
                  ? "Video"
                  : isVoiceAttachment(att)
                    ? "Voice"
                    : "File";
                notes.push(
                  `[${kind} (untrusted user attachment, ${dl.mimeType}, ${formatBytes(dl.bytes.byteLength)}): ${dl.displayName} -> ${dl.savedPath}]`,
                );
              }
            }
            return notes;
          });

          // High-intent: current message attachments first, then quoted message attachments.
          const currentNotes = yield* processList(msg.attachments, true);
          const quotedNotes =
            msg.quoted !== null
              ? yield* processList(msg.quoted.attachments, true)
              : [];

          // Low-intent: recent group context messages (never auto-inlined into prompt.images;
          // download at most the 3 most recent unique attachments to disk for on-demand `read`).
          const recentBlocks: Array<string> = [];
          let recentDownloadBudget = 3;
          for (const recent of msg.recentMessages) {
            const lines: Array<string> = [];
            if (recent.text.length > 0) {
              lines.push(recent.text);
            }
            if (recent.attachments.length > 0) {
              const toDownload: Array<InboundAttachment> = [];
              const placeholderNotes: Array<string> = [];
              for (const att of recent.attachments) {
                const key = attachmentDedupKey(att);
                const existing = seenFileKeys.get(key);
                if (existing !== undefined) {
                  placeholderNotes.push(
                    `[Attachment (same as above): ${att.filename || att.contentType} -> ${existing}]`,
                  );
                } else if (recentDownloadBudget > 0) {
                  recentDownloadBudget -= 1;
                  toDownload.push(att);
                } else {
                  placeholderNotes.push(
                    `[Attachment (recent chat, not downloaded): ${att.filename || att.contentType}]`,
                  );
                }
              }
              const dlNotes =
                toDownload.length > 0
                  ? yield* processList(toDownload, false)
                  : [];
              lines.push(...dlNotes, ...placeholderNotes);
            }
            if (lines.length > 0) {
              const joined = lines.join("\n");
              const sender = recent.senderName
                ? sanitizeSenderLabel(recent.senderName)
                : "";
              recentBlocks.push(
                sender.length > 0 ? `- [${sender}]: ${joined}` : joined,
              );
            }
          }

          const sections: Array<string> = [];

          if (recentBlocks.length > 0) {
            const hasAttributed = msg.recentMessages.some(
              (r) =>
                r.senderName !== undefined &&
                r.senderName !== null &&
                r.senderName.length > 0,
            );
            const recentJoined = hasAttributed
              ? recentBlocks.join("\n")
              : recentBlocks.map((b, i) => `(${i + 1}) ${b}`).join("\n\n");
            const maxChars = config.groupContext.maxChars;
            const clipped =
              recentJoined.length > maxChars
                ? recentJoined.slice(recentJoined.length - maxChars)
                : recentJoined;
            sections.push(
              `[Recent group messages (background context)]:\n${clipped}`,
            );
          }

          if (msg.quoted !== null) {
            const quotedLines: Array<string> = [];
            if (msg.quoted.text.length > 0) {
              quotedLines.push(msg.quoted.text);
            }
            for (const note of quotedNotes) {
              quotedLines.push(note);
            }
            if (quotedLines.length > 0) {
              const quoteSender = msg.quoted.senderName
                ? sanitizeSenderLabel(msg.quoted.senderName)
                : "";
              const quoteHeader =
                quoteSender.length > 0
                  ? `[Quoted message from ${quoteSender}]:`
                  : "[Quoted message]:";
              sections.push(`${quoteHeader}\n${quotedLines.join("\n")}`);
            }
          }

          const formattedContent = formatPromptMessageText(
            msg,
            msg.content,
            currentNotes.length > 0,
          );
          if (formattedContent.length > 0) {
            sections.push(formattedContent);
          }

          if (currentNotes.length > 0) {
            sections.push(currentNotes.join("\n"));
          }

          const finalText =
            sections.join("\n\n").trim() || "请查看上述附件内容并回复。";

          return {
            text: finalText,
            images: inlineImages,
            savedPaths,
          };
        },
      );

      const pruneExpired = Effect.fn("InboundMedia.pruneExpired")(function* () {
        if (config.media.inboundRetentionDays <= 0) {
          return;
        }
        const exists = yield* fs
          .exists(inboxRootDir)
          .pipe(Effect.orElseSucceed(() => false));
        if (!exists) {
          return;
        }
        const entriesRes = yield* fs
          .readDirectory(inboxRootDir)
          .pipe(Effect.result);
        if (Result.isFailure(entriesRes)) {
          return;
        }
        const cutoffMs =
          DateTime.toEpochMillis(yield* DateTime.now) -
          config.media.inboundRetentionDays * 24 * 60 * 60 * 1000;

        for (const entry of entriesRes.success) {
          const fullPath = path.join(inboxRootDir, entry);
          const statRes = yield* fs.stat(fullPath).pipe(Effect.result);
          if (Result.isFailure(statRes)) {
            continue;
          }
          const mtimeOpt = statRes.success.mtime;
          if (Option.isSome(mtimeOpt) && mtimeOpt.value.getTime() < cutoffMs) {
            yield* fs
              .remove(fullPath, { recursive: true, force: true })
              .pipe(Effect.ignore);
          }
        }
      });

      // Periodic retention janitor (every 6 hours).
      if (config.media.inboundRetentionDays > 0) {
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep(Duration.hours(6));
              yield* pruneExpired();
            }),
          ),
        );
      }

      return InboundMediaService.of({
        inboxRootDir,
        prepareForPrompt,
        pruneExpired,
      });
    }),
  );
}
