import type { Page } from "playwright";

export type Hook = (page: Page) => Promise<void>;

export interface HookFailure {
  fileName: string;
  errorMessage: string;
}

export interface HookRunResult {
  hookCount: number;
  failures: HookFailure[];
}
