import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { log, info, error } from "../logger.js";
import { captureExceptionOnce } from "../observability.js";
import { getHookErrorFirstLine } from "./error-message.js";
import type { Hook, HookFailure, HookRunResult } from "./types.js";

const HOOKS_DIR = join(import.meta.dirname, "../../hooks");

export async function runHooks(page: Page, hooksDir = HOOKS_DIR): Promise<HookRunResult> {
  const files = await readdir(hooksDir).catch(() => []);

  const hookFiles = files
    .filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
    .filter((f) => !f.startsWith("."))
    .sort();

  if (hookFiles.length === 0) return { hookCount: 0, failures: [] };

  info(`Running ${hookFiles.length} hook(s)...`);
  const failures: HookFailure[] = [];

  for (const file of hookFiles) {
    try {
      log(`  Executing: ${file}`);
      const mod = await import(join(hooksDir, file));
      const hook: Hook = mod.default;
      await hook(page);
    } catch (err) {
      const rawErrorMessage = err instanceof Error ? err.message : String(err);
      const errorMessage = getHookErrorFirstLine(rawErrorMessage);
      const reportedError = new Error(`Hook ${file} failed: ${errorMessage}`, {
        cause: new Error(errorMessage),
      });
      try {
        captureExceptionOnce(reportedError);
      } catch {
        error(`Failed to report Hook failure: ${file}`);
      }
      error(`Hook failed: ${file}: ${errorMessage}`);
      failures.push({ fileName: file, errorMessage });
    }
  }

  return { hookCount: hookFiles.length, failures };
}
