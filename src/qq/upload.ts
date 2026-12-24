import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Path,
  Predicate,
  Result,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { ChatType } from "../db/store.ts";
import { formatBytes } from "../media/inbound.ts";
import { QQRest } from "./rest.ts";
import {
  MEDIA_TYPE_FILE,
  MEDIA_TYPE_IMAGE,
  MEDIA_TYPE_VIDEO,
  MEDIA_TYPE_VOICE,
  QQ_UPLOAD_DAILY_LIMIT_CODE,
  QQ_UPLOAD_FILE_TOO_LARGE_CODE,
  QQ_UPLOAD_HARD_LIMIT_BYTES,
  QQ_UPLOAD_PART_RETRYABLE_CODE,
  type QQApiError,
  type QQAuthError,
  QQUploadError,
} from "./schema.ts";

export type MediaKind = "auto" | "image" | "file" | "video" | "voice";

const MD5_10M_SIZE = 10_002_432;
const MAX_CONCURRENT_PARTS = 10;
const PART_UPLOAD_MAX_RETRIES = 2;
const COMPLETE_UPLOAD_MAX_RETRIES = 2;
const PART_FINISH_DEFAULT_TIMEOUT_SEC = 120;
const PART_FINISH_MAX_TIMEOUT_SEC = 600;

const IMAGE_EXTS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
]);
const VIDEO_EXTS: ReadonlySet<string> = new Set([
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".3gp",
]);
const VOICE_EXTS: ReadonlySet<string> = new Set([
  ".silk",
  ".amr",
  ".ogg",
  ".opus",
  ".mp3",
  ".wav",
  ".m4a",
  ".flac",
]);

export interface FileHashes {
  readonly md5: string;
  readonly sha1: string;
  readonly md5_10m: string;
}

export interface PreparePart {
  readonly index: number;
  readonly presignedUrl: string;
  readonly blockSize: number;
}

export interface PrepareUploadResult {
  readonly uploadId: string;
  readonly blockSize: number;
  readonly parts: ReadonlyArray<PreparePart>;
  readonly concurrency: number;
  readonly retryTimeoutSec: number;
}

export interface LocalUploadParams {
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly filePath: string;
  readonly fileSize: number;
  readonly fileType: number;
  readonly fileName: string;
}

export interface UrlUploadParams {
  readonly chatType: ChatType;
  readonly targetId: string;
  readonly url: string;
  readonly fileType: number;
  readonly fileName?: string;
}

export const detectMediaFileType = (
  pathOrUrl: string,
  kind: MediaKind = "auto",
): number => {
  if (kind === "image") return MEDIA_TYPE_IMAGE;
  if (kind === "video") return MEDIA_TYPE_VIDEO;
  if (kind === "voice") return MEDIA_TYPE_VOICE;
  if (kind === "file") return MEDIA_TYPE_FILE;

  let pathname = pathOrUrl;
  try {
    const parsed = new URL(pathOrUrl);
    pathname = parsed.pathname;
  } catch {
    // Local file path
  }
  const dot = pathname.lastIndexOf(".");
  const ext = dot >= 0 ? pathname.slice(dot).toLowerCase() : "";
  if (IMAGE_EXTS.has(ext)) return MEDIA_TYPE_IMAGE;
  if (VIDEO_EXTS.has(ext)) return MEDIA_TYPE_VIDEO;
  if (VOICE_EXTS.has(ext)) return MEDIA_TYPE_VOICE;
  return MEDIA_TYPE_FILE;
};

/**
 * Computes `md5`, `sha1`, and `md5_10m` (first 10,002,432 bytes) in a single
 * streaming pass using Bun's native CryptoHasher.
 */
export const computeFileHashes = Effect.fn("QQUploader.computeFileHashes")(
  function* (
    filePath: string,
    fileSize: number,
  ): Effect.fn.Return<FileHashes, QQUploadError> {
    return yield* Effect.tryPromise({
      try: async () => {
        const md5 = new Bun.CryptoHasher("md5");
        const sha1 = new Bun.CryptoHasher("sha1");
        const md5_10m = new Bun.CryptoHasher("md5");
        const need10m = fileSize > MD5_10M_SIZE;
        let bytesRead = 0;

        const stream = Bun.file(filePath).stream();
        const reader = stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            md5.update(value);
            sha1.update(value);
            if (need10m) {
              const remaining = MD5_10M_SIZE - bytesRead;
              if (remaining > 0) {
                md5_10m.update(
                  value.byteLength <= remaining
                    ? value
                    : value.subarray(0, remaining),
                );
              }
            }
            bytesRead += value.byteLength;
          }
        } finally {
          reader.releaseLock();
        }

        const fullMd5 = md5.digest("hex");
        return {
          md5: fullMd5,
          sha1: sha1.digest("hex"),
          md5_10m: need10m ? md5_10m.digest("hex") : fullMd5,
        };
      },
      catch: (cause) =>
        new QQUploadError({
          reason: "invalid_file",
          message: `Failed to hash file ${filePath}: ${String(cause)}`,
          retryable: false,
          cause,
        }),
    });
  },
);

const extractNumber = (value: unknown): number => {
  if (Predicate.isNumber(value) && Number.isFinite(value)) return value;
  if (Predicate.isString(value) && value.trim().length > 0) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
};

const parsePrepareResponse = (
  raw: unknown,
): Effect.Effect<PrepareUploadResult, QQUploadError> => {
  if (!Predicate.isObject(raw)) {
    return Effect.fail(
      new QQUploadError({
        reason: "upload_failed",
        message: "upload_prepare returned non-object payload",
        retryable: true,
      }),
    );
  }
  const obj = raw as Record<string, unknown>;
  const src = Predicate.isObject(obj.data)
    ? (obj.data as Record<string, unknown>)
    : obj;
  const uploadId = Predicate.isString(src.upload_id) ? src.upload_id : "";
  if (uploadId.length === 0) {
    return Effect.fail(
      new QQUploadError({
        reason: "upload_failed",
        message: "upload_prepare response missing upload_id",
        retryable: true,
      }),
    );
  }
  const blockSize = Math.floor(extractNumber(src.block_size));
  const rawParts = Array.isArray(src.parts)
    ? src.parts
    : Array.isArray(src.part_list)
      ? src.part_list
      : [];
  const parts: Array<PreparePart> = [];
  for (const item of rawParts) {
    if (!Predicate.isObject(item)) continue;
    const p = item as Record<string, unknown>;
    const index = Math.floor(extractNumber(p.part_index ?? p.index));
    const presignedUrl = Predicate.isString(p.presigned_url)
      ? p.presigned_url
      : Predicate.isString(p.url)
        ? p.url
        : "";
    const partBlockSize = Math.floor(extractNumber(p.block_size));
    if (index > 0 && presignedUrl.length > 0) {
      parts.push({ index, presignedUrl, blockSize: partBlockSize });
    }
  }
  if (parts.length === 0) {
    return Effect.fail(
      new QQUploadError({
        reason: "upload_failed",
        message: "upload_prepare response missing upload parts",
        retryable: true,
      }),
    );
  }

  const concurrencyRaw = Math.floor(extractNumber(src.concurrency));
  const retryRaw = extractNumber(src.retry_timeout);

  return Effect.succeed({
    uploadId,
    blockSize,
    parts,
    concurrency:
      concurrencyRaw > 0 ? Math.min(concurrencyRaw, MAX_CONCURRENT_PARTS) : 1,
    retryTimeoutSec: Math.min(
      retryRaw > 0 ? retryRaw : PART_FINISH_DEFAULT_TIMEOUT_SEC,
      PART_FINISH_MAX_TIMEOUT_SEC,
    ),
  });
};

const extractFileInfo = (raw: unknown): string | null => {
  if (!Predicate.isObject(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (Predicate.isString(obj.file_info) && obj.file_info.length > 0) {
    return obj.file_info;
  }
  if (Predicate.isObject(obj.data)) {
    const nested = (obj.data as Record<string, unknown>).file_info;
    if (Predicate.isString(nested) && nested.length > 0) {
      return nested;
    }
  }
  return null;
};

const restEndpoint = (
  chatType: ChatType,
  targetId: string,
  endpoint: string,
): string =>
  `/${chatType === "c2c" ? "v2/users" : "v2/groups"}/${targetId}/${endpoint}`;

const hasQQCode = (err: QQApiError, code: number): boolean =>
  err.qqCode === code ||
  err.errCode === code ||
  err.message.includes(String(code));

const mapPrepareError = (
  err: QQApiError | QQAuthError,
  fileName: string,
  fileSize: number,
): QQUploadError => {
  if (err._tag === "QQApiError") {
    if (hasQQCode(err, QQ_UPLOAD_DAILY_LIMIT_CODE)) {
      return new QQUploadError({
        reason: "daily_limit",
        message: `QQ 每日累计上传配额已用尽，无法上传 ${fileName}（${formatBytes(fileSize)}），请明天再试。`,
        retryable: false,
      });
    }
    if (hasQQCode(err, QQ_UPLOAD_FILE_TOO_LARGE_CODE)) {
      return new QQUploadError({
        reason: "file_too_large",
        message: `文件 ${fileName}（${formatBytes(fileSize)}）超出 QQ 单文件大小上限（200 MiB）。`,
        retryable: false,
      });
    }
    return new QQUploadError({
      reason: "upload_failed",
      message: `upload_prepare failed: ${err.message}`,
      retryable: !err.permanent,
    });
  }
  return new QQUploadError({
    reason: "upload_failed",
    message: `Auth error during upload_prepare: ${err.message}`,
    retryable: true,
  });
};

export class QQUploader extends Context.Service<
  QQUploader,
  {
    prepareLocalUpload(
      params: LocalUploadParams,
    ): Effect.Effect<PrepareUploadResult, QQUploadError>;
    completePreparedUpload(
      params: LocalUploadParams,
      prepared: PrepareUploadResult,
    ): Effect.Effect<string, QQUploadError>;
    uploadLocalFile(
      params: LocalUploadParams,
    ): Effect.Effect<string, QQUploadError>;
    uploadUrl(params: UrlUploadParams): Effect.Effect<string, QQUploadError>;
  }
>()("omp-qq-bot/qq/QQUploader") {
  static readonly layer = Layer.effect(
    QQUploader,
    Effect.gen(function* () {
      const rest = yield* QQRest;
      const httpClient = yield* HttpClient.HttpClient;
      const path = yield* Path.Path;

      const prepareLocalUpload = Effect.fn("QQUploader.prepareLocalUpload")(
        function* (params: LocalUploadParams) {
          if (params.fileSize <= 0) {
            return yield* new QQUploadError({
              reason: "invalid_file",
              message: `文件 ${params.fileName} 为空，无法上传。`,
              retryable: false,
            });
          }
          if (params.fileSize > QQ_UPLOAD_HARD_LIMIT_BYTES) {
            return yield* new QQUploadError({
              reason: "file_too_large",
              message: `文件 ${params.fileName}（${formatBytes(params.fileSize)}）超出 QQ 200 MiB 硬上限。`,
              retryable: false,
            });
          }

          const hashes = yield* computeFileHashes(
            params.filePath,
            params.fileSize,
          );
          const raw = yield* rest
            .postJson(
              restEndpoint(params.chatType, params.targetId, "upload_prepare"),
              {
                file_type: params.fileType,
                file_name: params.fileName,
                file_size: params.fileSize,
                md5: hashes.md5,
                sha1: hashes.sha1,
                md5_10m: hashes.md5_10m,
              },
            )
            .pipe(
              Effect.mapError((err) =>
                mapPrepareError(err, params.fileName, params.fileSize),
              ),
            );

          return yield* parsePrepareResponse(raw);
        },
      );

      const putPartToCos = Effect.fn("QQUploader.putPartToCos")(function* (
        url: string,
        data: Uint8Array,
        partIndex: number,
        totalParts: number,
      ): Effect.fn.Return<void, QQUploadError> {
        let lastErr = "unknown COS PUT error";
        for (let attempt = 0; attempt <= PART_UPLOAD_MAX_RETRIES; attempt++) {
          const req = HttpClientRequest.put(url).pipe(
            HttpClientRequest.setHeader(
              "Content-Length",
              String(data.byteLength),
            ),
            HttpClientRequest.bodyUint8Array(data),
          );

          const res = yield* httpClient.execute(req).pipe(
            Effect.timeoutOrElse({
              duration: Duration.minutes(5),
              orElse: () => Effect.fail("COS PUT timed out"),
            }),
            Effect.result,
          );

          if (Result.isSuccess(res)) {
            const status = res.success.status;
            if (status >= 200 && status < 300) {
              return;
            }
            const preview = yield* res.success.text.pipe(
              Effect.map((t) => t.slice(0, 200)),
              Effect.orElseSucceed(() => ""),
            );
            lastErr = `COS PUT part ${partIndex}/${totalParts} returned HTTP ${status}: ${preview}`;
          } else {
            lastErr = `COS PUT part ${partIndex}/${totalParts} failed: ${String(res.failure)}`;
          }

          if (attempt < PART_UPLOAD_MAX_RETRIES) {
            const delaySec = Math.pow(2, attempt);
            yield* Effect.logWarning(
              `${lastErr}; retrying in ${delaySec}s (${attempt + 1}/${PART_UPLOAD_MAX_RETRIES})`,
            );
            yield* Effect.sleep(Duration.seconds(delaySec));
          }
        }

        return yield* new QQUploadError({
          reason: "upload_failed",
          message: lastErr,
          retryable: true,
        });
      });

      const finishPartWithRetry = Effect.fn("QQUploader.finishPartWithRetry")(
        function* (
          params: LocalUploadParams,
          prepared: PrepareUploadResult,
          partIndex: number,
          blockSize: number,
          md5: string,
        ): Effect.fn.Return<void, QQUploadError> {
          const endpoint = restEndpoint(
            params.chatType,
            params.targetId,
            "upload_part_finish",
          );
          const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          const timeoutMs = prepared.retryTimeoutSec * 1000;

          while (true) {
            const res = yield* rest
              .postJson(endpoint, {
                upload_id: prepared.uploadId,
                part_index: partIndex,
                block_size: blockSize,
                md5,
              })
              .pipe(Effect.result);

            if (Result.isSuccess(res)) {
              return;
            }

            const err = res.failure;
            if (
              err._tag === "QQApiError" &&
              hasQQCode(err, QQ_UPLOAD_PART_RETRYABLE_CODE)
            ) {
              const elapsedMs =
                DateTime.toEpochMillis(yield* DateTime.now) - startedAtMs;
              if (elapsedMs < timeoutMs) {
                yield* Effect.sleep(Duration.seconds(1));
                continue;
              }
            }

            return yield* new QQUploadError({
              reason: "upload_failed",
              message: `upload_part_finish (part ${partIndex}) failed: ${err.message}`,
              retryable: err._tag === "QQAuthError" || !err.permanent,
            });
          }
        },
      );

      const uploadOnePart = Effect.fn("QQUploader.uploadOnePart")(function* (
        params: LocalUploadParams,
        prepared: PrepareUploadResult,
        part: PreparePart,
      ): Effect.fn.Return<void, QQUploadError> {
        const offset = (part.index - 1) * prepared.blockSize;
        const rawLength =
          part.blockSize > 0 ? part.blockSize : prepared.blockSize;
        const length = Math.min(rawLength, params.fileSize - offset);
        if (length <= 0) {
          return yield* new QQUploadError({
            reason: "invalid_file",
            message: `Invalid part slice offset=${offset} length=${length}`,
            retryable: false,
          });
        }

        const chunk = yield* Effect.tryPromise({
          try: async () => {
            const ab = await Bun.file(params.filePath)
              .slice(offset, offset + length)
              .arrayBuffer();
            const bytes = new Uint8Array(ab);
            if (bytes.byteLength !== length) {
              throw new Error(
                `Short read at offset ${offset}: expected ${length}, got ${bytes.byteLength}`,
              );
            }
            return bytes;
          },
          catch: (cause) =>
            new QQUploadError({
              reason: "invalid_file",
              message: `Failed to read file part ${part.index}: ${String(cause)}`,
              retryable: false,
              cause,
            }),
        });

        const partMd5 = new Bun.CryptoHasher("md5").update(chunk).digest("hex");

        yield* putPartToCos(
          part.presignedUrl,
          chunk,
          part.index,
          prepared.parts.length,
        );
        yield* finishPartWithRetry(
          params,
          prepared,
          part.index,
          length,
          partMd5,
        );
      });

      const completePreparedUpload = Effect.fn(
        "QQUploader.completePreparedUpload",
      )(function* (
        params: LocalUploadParams,
        prepared: PrepareUploadResult,
      ): Effect.fn.Return<string, QQUploadError> {
        yield* Effect.logInfo(
          `Uploading ${params.fileName} (${formatBytes(params.fileSize)}) in ${prepared.parts.length} part(s) (concurrency=${prepared.concurrency})`,
        );

        yield* Effect.forEach(
          prepared.parts,
          (part) => uploadOnePart(params, prepared, part),
          { concurrency: prepared.concurrency },
        );

        const endpoint = restEndpoint(
          params.chatType,
          params.targetId,
          "files",
        );
        let lastErr = "complete_upload failed";

        for (
          let attempt = 0;
          attempt <= COMPLETE_UPLOAD_MAX_RETRIES;
          attempt++
        ) {
          const res = yield* rest
            .postJson(endpoint, { upload_id: prepared.uploadId })
            .pipe(Effect.result);

          if (Result.isSuccess(res)) {
            const fileInfo = extractFileInfo(res.success);
            if (fileInfo !== null) {
              return fileInfo;
            }
            lastErr = "complete_upload response missing file_info";
          } else {
            lastErr = `complete_upload failed: ${res.failure.message}`;
            if (res.failure._tag === "QQApiError" && res.failure.permanent) {
              return yield* new QQUploadError({
                reason: "upload_failed",
                message: lastErr,
                retryable: false,
              });
            }
          }

          if (attempt < COMPLETE_UPLOAD_MAX_RETRIES) {
            yield* Effect.sleep(Duration.seconds(2 * Math.pow(2, attempt)));
          }
        }

        return yield* new QQUploadError({
          reason: "upload_failed",
          message: lastErr,
          retryable: true,
        });
      });

      const uploadLocalFile = Effect.fn("QQUploader.uploadLocalFile")(
        function* (params: LocalUploadParams) {
          const prepared = yield* prepareLocalUpload(params);
          return yield* completePreparedUpload(params, prepared);
        },
      );

      const uploadUrl = Effect.fn("QQUploader.uploadUrl")(function* (
        params: UrlUploadParams,
      ): Effect.fn.Return<string, QQUploadError> {
        const endpoint = restEndpoint(
          params.chatType,
          params.targetId,
          "files",
        );
        const body: Record<string, unknown> = {
          file_type: params.fileType,
          srv_send_msg: false,
          url: params.url,
        };
        if (params.fileType === MEDIA_TYPE_FILE) {
          let resolvedName = params.fileName ?? "";
          if (resolvedName.length === 0) {
            try {
              resolvedName =
                path.basename(new URL(params.url).pathname) || "file";
            } catch {
              resolvedName = "file";
            }
          }
          body.file_name = resolvedName;
        }

        const raw = yield* rest.postJson(endpoint, body).pipe(
          Effect.mapError(
            (err) =>
              new QQUploadError({
                reason: "upload_failed",
                message: `URL media upload failed: ${err.message}`,
                retryable: err._tag === "QQAuthError" || !err.permanent,
              }),
          ),
        );

        const fileInfo = extractFileInfo(raw);
        if (fileInfo === null) {
          return yield* new QQUploadError({
            reason: "upload_failed",
            message: "URL media upload response missing file_info",
            retryable: false,
          });
        }
        return fileInfo;
      });

      return QQUploader.of({
        prepareLocalUpload,
        completePreparedUpload,
        uploadLocalFile,
        uploadUrl,
      });
    }),
  );
}
