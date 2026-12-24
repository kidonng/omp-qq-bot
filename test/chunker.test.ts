import { describe, expect, test } from "bun:test";
import { chunkMarkdown } from "../src/bridge/chunker.ts";

describe("chunkMarkdown", () => {
  test("returns empty array for blank text", () => {
    expect(chunkMarkdown("   \n\t  ")).toEqual([]);
  });

  test("keeps short text as a single chunk", () => {
    expect(chunkMarkdown("hello world", 100)).toEqual(["hello world"]);
  });

  test("splits multi-paragraph text within limit", () => {
    const paragraphs = Array.from(
      { length: 10 },
      (_, i) => `Paragraph ${i}: ${"a".repeat(60)}`,
    );
    const text = paragraphs.join("\n\n");
    const chunks = chunkMarkdown(text, 250);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(250);
    }
    expect(chunks.join("\n")).toContain("Paragraph 0:");
    expect(chunks.join("\n")).toContain("Paragraph 9:");
  });

  test("closes and reopens fenced code blocks across chunk boundaries", () => {
    const codeLines = Array.from(
      { length: 20 },
      (_, i) => `const line${i} = "${"x".repeat(25)}"`,
    );
    const md = [
      "Before code:",
      "",
      "```ts",
      ...codeLines,
      "```",
      "",
      "After code.",
    ].join("\n");
    const chunks = chunkMarkdown(md, 250);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(250);
      const fenceCount = chunk
        .split("\n")
        .filter((l) => l.trim().startsWith("```")).length;
      expect(fenceCount % 2).toBe(0);
    }
    expect(chunks[1]?.startsWith("```ts\n")).toBe(true);
  });
});
