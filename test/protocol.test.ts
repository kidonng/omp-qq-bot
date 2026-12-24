import { describe, expect, test } from "bun:test";
import { extractAssistantMessage } from "../src/omp/protocol.ts";

describe("extractAssistantMessage interim detection", () => {
  test("marks assistant message with toolCall content block as interim", () => {
    const extracted = extractAssistantMessage({
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "我先查一下今天的新闻。" },
        {
          type: "toolCall",
          id: "tc_1",
          name: "web_search",
          arguments: { query: "news" },
        },
      ],
    });

    expect(extracted).toEqual({
      text: "我先查一下今天的新闻。",
      stopReason: "toolUse",
      errorMessage: null,
      isInterim: true,
    });
  });

  test("marks assistant message with toolCall block as interim even if stopReason is omitted", () => {
    const extracted = extractAssistantMessage({
      role: "assistant",
      content: [
        { type: "text", text: "补查一轮国际头条。" },
        { type: "toolCall", id: "tc_2", name: "web_search", arguments: {} },
      ],
    });

    expect(extracted?.isInterim).toBe(true);
    expect(extracted?.text).toBe("补查一轮国际头条。");
  });

  test("marks final assistant message without tool calls as non-interim", () => {
    const extracted = extractAssistantMessage({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "这是今天的新闻整理。" }],
    });

    expect(extracted).toEqual({
      text: "这是今天的新闻整理。",
      stopReason: "stop",
      errorMessage: null,
      isInterim: false,
    });
  });
});
