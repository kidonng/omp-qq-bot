import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Option, Path, Result } from "effect";
import { resolveConfinedOutboundPath } from "../src/bridge/worker.ts";
import {
  buildInlineImagePreview,
  formatPromptMessageText,
  isSafeRemoteUrl,
} from "../src/media/inbound.ts";
import {
  MEDIA_TYPE_FILE,
  MEDIA_TYPE_IMAGE,
  MEDIA_TYPE_VIDEO,
  MEDIA_TYPE_VOICE,
  normalizeGroupContentWithMentions,
  parseMessageSceneExt,
  parseQQMsgElements,
  resolveGroupSenderName,
} from "../src/qq/schema.ts";
import { computeFileHashes, detectMediaFileType } from "../src/qq/upload.ts";

describe("parseQQMsgElements", () => {
  test("splits real QQ multi-message msg_elements into quoted message and recent group context", () => {
    const sampleContent = [
      "=== 消息 1 ===",
      '[消息内容] 先发一张测试图<attachmentType="image/jpeg",attachmentIndex=0,description="eyJ0ZXh0IjoiW+WbvueJh10ifQ==">',
      "[消息类型] 引用消息",
      "[附件1] 类型:图片 文件名:sample.jpg 尺寸:994x1000 大小:123.7KB URL:https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=AAA&spec=0",
      "",
      "=== 消息 2 ===",
      "[消息内容] 普通历史文本消息",
      "",
      "=== 消息 3 ===",
      '[消息内容] 另一张图<attachmentType="image/png",attachmentIndex=0,description="abc">',
      "[附件1] 类型:图片 文件名:other.png 尺寸:216x216 大小:5.7KB URL:https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=BBB&spec=0",
    ].join("\n");

    const parsed = parseQQMsgElements(103, [{ content: sampleContent }]);

    expect(parsed.quoted).not.toBeNull();
    expect(parsed.quoted?.text).toBe("先发一张测试图");
    expect(parsed.quoted?.attachments.length).toBe(1);
    expect(parsed.quoted?.attachments[0]?.filename).toBe("sample.jpg");
    expect(parsed.quoted?.attachments[0]?.contentType).toBe("image/jpeg");

    expect(parsed.recentMessages.length).toBe(2);
    expect(parsed.recentMessages[0]?.text).toBe("普通历史文本消息");
    expect(parsed.recentMessages[1]?.text).toBe("另一张图");
    expect(parsed.recentMessages[1]?.attachments[0]?.contentType).toBe(
      "image/png",
    );
  });
});

describe("group sender nickname prefix", () => {
  test("prefers member_nickname over username", () => {
    expect(
      resolveGroupSenderName({ member_nickname: "群名片", username: "QQ昵称" }),
    ).toBe("群名片");
    expect(resolveGroupSenderName({ username: "QQ昵称" })).toBe("QQ昵称");
    expect(resolveGroupSenderName({})).toBeNull();
  });

  test("prefixes group text messages but preserves C2C and native slash commands", () => {
    expect(
      formatPromptMessageText(
        { chatType: "group", senderId: "2179DCA8FC7F", senderName: "Kid" },
        "帮我看下这段代码",
      ),
    ).toBe("[Kid]: 帮我看下这段代码");

    expect(
      formatPromptMessageText(
        { chatType: "group", senderId: "2179DCA8FC7F", senderName: null },
        "你好",
      ),
    ).toBe("[2179DCA8]: 你好");

    expect(
      formatPromptMessageText(
        { chatType: "group", senderId: "2179DCA8FC7F", senderName: "Kid" },
        "/skill:commit fix typo",
      ),
    ).toBe("/skill:commit fix typo");

    expect(
      formatPromptMessageText(
        { chatType: "group", senderId: "2179DCA8FC7F", senderName: "Kid" },
        "",
        true,
      ),
    ).toBe("[Kid] 发送了以下附件：");

    expect(
      formatPromptMessageText(
        { chatType: "c2c", senderId: "2179DCA8FC7F", senderName: "Kid" },
        "私聊不加前缀",
      ),
    ).toBe("私聊不加前缀");
  });

  test("extracts msg_idx and ref_msg_idx from message_scene.ext and strips bot mentions", () => {
    expect(
      parseMessageSceneExt([
        "ref_msg_idx=REFIDX_OLD",
        "msg_idx=REFIDX_NEW",
        "auth_token=abc",
      ]),
    ).toEqual({
      msgIdx: "REFIDX_NEW",
      refMsgIdx: "REFIDX_OLD",
    });

    expect(
      normalizeGroupContentWithMentions(
        "<@BOT_ID> 帮我总结 <@USER_2> 刚才的话",
        [
          {
            id: "BOT_ID",
            member_openid: "BOT_ID",
            is_you: true,
            member_nickname: "智乃",
          },
          {
            id: "USER_2",
            member_openid: "USER_2",
            is_you: false,
            member_nickname: "Sakurako",
          },
        ],
        false,
      ),
    ).toBe("帮我总结 @Sakurako 刚才的话");
  });
});

describe("inbound URL safety & image downscaling", () => {
  test("blocks private and non-http(s) URLs", () => {
    expect(
      isSafeRemoteUrl(
        "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc",
      ),
    ).toBe(true);
    expect(isSafeRemoteUrl("http://127.0.0.1:3000/secret")).toBe(false);
    expect(isSafeRemoteUrl("http://localhost:8080/a")).toBe(false);
    expect(isSafeRemoteUrl("http://192.168.1.10/a.png")).toBe(false);
    expect(isSafeRemoteUrl("http://169.254.169.254/latest")).toBe(false);
    expect(isSafeRemoteUrl("file:///etc/passwd")).toBe(false);
  });

  test("resizes oversized image using Bun.Image to fit budget", async () => {
    // Build a 1600x1600 24-bit BMP in memory (~7.6 MB) and verify Bun.Image resizes + compresses it.
    const width = 1600;
    const height = 1600;
    const rowSize = width * 3;
    const pixelBytes = rowSize * height;
    const bmp = new Uint8Array(54 + pixelBytes);
    const view = new DataView(bmp.buffer);
    bmp[0] = 0x42; // 'B'
    bmp[1] = 0x4d; // 'M'
    view.setUint32(2, bmp.byteLength, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, width, true);
    view.setInt32(22, height, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    view.setUint32(34, pixelBytes, true);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = 54 + (y * width + x) * 3;
        const block = ((x >> 4) + (y >> 4)) & 1 ? 40 : 0;
        bmp[idx] = ((x * 255) / width + block) & 255;
        bmp[idx + 1] = ((y * 255) / height + block) & 255;
        bmp[idx + 2] = (((x + y) * 127) / width) & 255;
      }
    }

    const largePng = await new Bun.Image(bmp).png().toBuffer();
    expect(largePng.byteLength).toBeGreaterThan(100_000);

    const preview = await Effect.runPromise(
      buildInlineImagePreview(largePng, "image/png", 100_000, 100_000),
    );
    expect(Option.isSome(preview)).toBe(true);
    if (Option.isSome(preview)) {
      expect(preview.value.resized).toBe(true);
      expect(preview.value.image.mimeType).toBe("image/jpeg");
      expect(preview.value.rawByteLength).toBeLessThanOrEqual(100_000);
    }
  });
});

describe("outbound media hashing, type detection, and path confinement", () => {
  test("detects QQ media file_type from extension or explicit kind", () => {
    expect(detectMediaFileType("photo.webp")).toBe(MEDIA_TYPE_IMAGE);
    expect(detectMediaFileType("clip.mp4")).toBe(MEDIA_TYPE_VIDEO);
    expect(detectMediaFileType("note.silk")).toBe(MEDIA_TYPE_VOICE);
    expect(detectMediaFileType("report.pdf")).toBe(MEDIA_TYPE_FILE);
    expect(detectMediaFileType("data.bin", "image")).toBe(MEDIA_TYPE_IMAGE);
  });

  test("computes matching md5, sha1, and md5_10m for small files", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-qq-hash-",
          });
          const filePath = path.join(dir, "hello.txt");
          const data = new TextEncoder().encode("hello omp-qq-bot");
          yield* fs.writeFile(filePath, data);

          const hashes = yield* computeFileHashes(filePath, data.byteLength);
          expect(hashes.md5).toBe(hashes.md5_10m);
          expect(hashes.md5).toHaveLength(32);
          expect(hashes.sha1).toHaveLength(40);
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });

  test("enforces workspace path confinement unless allowAnyPath is enabled", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "omp-qq-confine-",
          });
          const ws = path.join(root, "ws");
          const outside = path.join(root, "outside");
          yield* fs.makeDirectory(ws, { recursive: true });
          yield* fs.makeDirectory(outside, { recursive: true });

          const insideFile = path.join(ws, "ok.txt");
          const outsideFile = path.join(outside, "secret.txt");
          yield* fs.writeFileString(insideFile, "inside");
          yield* fs.writeFileString(outsideFile, "outside");

          const okRes = yield* resolveConfinedOutboundPath(
            fs,
            path,
            "ok.txt",
            ws,
            [ws],
            false,
          ).pipe(Effect.result);
          expect(Result.isSuccess(okRes)).toBe(true);

          const blockedRes = yield* resolveConfinedOutboundPath(
            fs,
            path,
            "../outside/secret.txt",
            ws,
            [ws],
            false,
          ).pipe(Effect.result);
          expect(Result.isFailure(blockedRes)).toBe(true);

          const allowedWhenOpen = yield* resolveConfinedOutboundPath(
            fs,
            path,
            outsideFile,
            ws,
            [ws],
            true,
          ).pipe(Effect.result);
          expect(Result.isSuccess(allowedWhenOpen)).toBe(true);
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  });
});
