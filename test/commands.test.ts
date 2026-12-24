import { describe, expect, test } from "bun:test";
import { parseUserInput } from "../src/bridge/commands.ts";

describe("parseUserInput", () => {
  test("parses normal text as Prompt", () => {
    expect(parseUserInput("你好，帮我看下代码")).toEqual({
      _tag: "Prompt",
      text: "你好，帮我看下代码",
    });
  });

  test("parses bridge commands with optional arguments", () => {
    expect(parseUserInput("/new")).toEqual({ _tag: "New", target: null });
    expect(parseUserInput("/new demo-app")).toEqual({
      _tag: "New",
      target: "demo-app",
    });
    expect(parseUserInput("/resume")).toEqual({
      _tag: "Resume",
      sessionId: null,
    });
    expect(parseUserInput("/resume abc-123")).toEqual({
      _tag: "Resume",
      sessionId: "abc-123",
    });
    expect(parseUserInput("/close")).toEqual({ _tag: "Close" });
    expect(parseUserInput("/stop")).toEqual({ _tag: "Stop" });
    expect(parseUserInput("/status")).toEqual({ _tag: "Status" });
    expect(parseUserInput("/model openai/gpt-5")).toEqual({
      _tag: "Model",
      spec: "openai/gpt-5",
    });
    expect(parseUserInput("/thinking high")).toEqual({
      _tag: "Thinking",
      level: "high",
    });
    expect(parseUserInput("/compact keep API notes")).toEqual({
      _tag: "Compact",
      instructions: "keep API notes",
    });
    expect(parseUserInput("/followup run tests next")).toEqual({
      _tag: "Followup",
      message: "run tests next",
    });
    expect(parseUserInput("/help")).toEqual({ _tag: "Help" });
  });

  test("passes unrecognized slash inputs through as Prompt", () => {
    expect(parseUserInput("/skill:commit fix typo")).toEqual({
      _tag: "Prompt",
      text: "/skill:commit fix typo",
    });
    expect(parseUserInput("/Users/kid/project")).toEqual({
      _tag: "Prompt",
      text: "/Users/kid/project",
    });
  });
});
