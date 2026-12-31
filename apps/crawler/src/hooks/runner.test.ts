import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runHooks } from "./runner.js";

const mocks = vi.hoisted(() => ({
  captureExceptionOnce: vi.fn<(error: unknown) => void>(),
  error: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock("../logger.js", () => ({
  log: vi.fn<(...args: unknown[]) => void>(),
  info: vi.fn<(...args: unknown[]) => void>(),
  error: mocks.error,
}));
vi.mock("../observability.js", () => ({ captureExceptionOnce: mocks.captureExceptionOnce }));

let hooksDir: string;

beforeEach(async () => {
  hooksDir = await mkdtemp(path.join(os.tmpdir(), "crawler-hooks-"));
  mocks.captureExceptionOnce.mockReset();
  mocks.error.mockReset();
});

afterEach(async () => {
  await rm(hooksDir, { recursive: true, force: true });
});

describe("runHooks", () => {
  test("returns an empty result when no hook files exist", async () => {
    await expect(runHooks({} as Page, hooksDir)).resolves.toEqual({ hookCount: 0, failures: [] });
  });

  test("continues in filename order and captures each failed hook", async () => {
    await writeFile(
      path.join(hooksDir, "01-first.js"),
      'export default async (page) => { page.calls.push("first"); };',
    );
    await writeFile(
      path.join(hooksDir, "02-failure.js"),
      'export default async () => { throw new TypeError("synthetic failure\\nsynthetic second line"); };',
    );
    await writeFile(
      path.join(hooksDir, "03-middle.js"),
      'export default async (page) => { page.calls.push("middle"); };',
    );
    await writeFile(
      path.join(hooksDir, "04-failure.js"),
      'export default async () => { throw new Error("another synthetic failure"); };',
    );
    await writeFile(
      path.join(hooksDir, "05-last.js"),
      'export default async (page) => { page.calls.push("last"); };',
    );
    await writeFile(path.join(hooksDir, ".ignored.js"), "export default async () => {}; ");
    const page = { calls: [] as string[] } as unknown as Page;

    const result = await runHooks(page, hooksDir);

    expect(result).toEqual({
      hookCount: 5,
      failures: [
        { fileName: "02-failure.js", errorMessage: "synthetic failure" },
        { fileName: "04-failure.js", errorMessage: "another synthetic failure" },
      ],
    });
    expect((page as unknown as { calls: string[] }).calls).toEqual(["first", "middle", "last"]);
    expect(mocks.captureExceptionOnce).toHaveBeenCalledTimes(2);
    expect(mocks.captureExceptionOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Hook 02-failure.js failed: synthetic failure",
        cause: expect.objectContaining({ message: "synthetic failure" }),
      }),
    );
    expect(mocks.captureExceptionOnce).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Hook 04-failure.js failed: another synthetic failure" }),
    );
    const reportedError = mocks.captureExceptionOnce.mock.calls[0]?.[0] as Error;
    const reportedCause = reportedError.cause as Error;
    expect(reportedCause.name).toBe("TypeError");
    expect(reportedCause.stack).toContain("at ");
    expect(reportedError.stack).not.toContain("synthetic second line");
    expect(reportedCause.stack).not.toContain("synthetic second line");
    expect(mocks.error).toHaveBeenCalledWith("Hook failed: 02-failure.js: synthetic failure");
    expect(mocks.error).not.toHaveBeenCalledWith(expect.stringContaining("synthetic second line"));
  });
});
