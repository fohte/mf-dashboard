import { describe, expect, test } from "vitest";
import { buildHookFailureContent } from "./discord.js";

describe("buildHookFailureContent", () => {
  test("includes each Hook error and says collection continues in one message", () => {
    const content = buildHookFailureContent(
      [
        { fileName: "first-hook.ts", errorMessage: "first synthetic error" },
        { fileName: "second-hook.ts", errorMessage: "second synthetic error" },
      ],
      "2026-07-17 08:00",
    );

    expect(content).toContain("家計簿の取得・保存は続行します");
    expect(content).toContain("first-hook.ts: first synthetic error");
    expect(content).toContain("second-hook.ts: second synthetic error");
  });

  test("only includes the first line of each Hook error", () => {
    const content = buildHookFailureContent(
      [{ fileName: "sample-hook.ts", errorMessage: "synthetic first line\nsynthetic second line" }],
      "2026-07-17 08:00",
    );

    expect(content).toContain("sample-hook.ts: synthetic first line");
    expect(content).not.toContain("synthetic second line");
  });

  test("keeps the message within Discord's content limit", () => {
    const content = buildHookFailureContent(
      [
        { fileName: "long-hook.ts", errorMessage: "synthetic error ".repeat(300) },
        { fileName: "second-hook.ts", errorMessage: "second synthetic error" },
      ],
      "2026-07-17 08:00",
    );

    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toContain("second-hook.ts: second synthetic error");
    expect(content).toContain("発生日時: 2026-07-17 08:00");
  });

  test("keeps an error at the exact content limit without truncating it", () => {
    const fileName = "boundary-hook.ts";
    const timestamp = "2026-07-17 08:00";
    const baseLength =
      buildHookFailureContent([{ fileName, errorMessage: "" }], timestamp).length -
      "Unknown error".length;
    const errorMessage = "x".repeat(2000 - baseLength);
    const content = buildHookFailureContent([{ fileName, errorMessage }], timestamp);

    expect(content).toHaveLength(2000);
    expect(content).toContain(`${fileName}: ${errorMessage}`);
  });

  test("truncates an error one character over the content limit", () => {
    const fileName = "boundary-hook.ts";
    const timestamp = "2026-07-17 08:00";
    const baseLength =
      buildHookFailureContent([{ fileName, errorMessage: "" }], timestamp).length -
      "Unknown error".length;
    const maxErrorLength = 2000 - baseLength;
    const errorMessage = "x".repeat(maxErrorLength + 1);
    const content = buildHookFailureContent([{ fileName, errorMessage }], timestamp);

    expect(content).toHaveLength(2000);
    expect(content).toContain(`${fileName}: ${"x".repeat(maxErrorLength - 1)}…`);
  });
});
