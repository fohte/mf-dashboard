import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export function assertDatabasePathConfigured(environment: NodeJS.ProcessEnv = process.env) {
  const databasePath = environment.DB_PATH;

  if (!databasePath || databasePath !== databasePath.trim() || !isAbsolute(databasePath)) {
    throw new Error("DB_PATH is required and must be an absolute path");
  }

  if (!statSync(databasePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("DB_PATH must reference an existing file");
  }
}

export function getHttpPort(environment: NodeJS.ProcessEnv = process.env) {
  const value = environment.MCP_PORT;

  if (value === undefined) {
    return undefined;
  }

  const port = Number(value);

  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error("MCP_PORT must be an integer between 1 and 65535");
  }

  return port;
}

export function getExpenseApiConfig(
  environment: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => {},
) {
  const crawlerUrl = environment.CRAWLER_URL?.trim();
  const token = environment.EXPENSE_API_TOKEN;

  if (crawlerUrl && token) {
    return { crawlerUrl: crawlerUrl.replace(/\/+$/, ""), token };
  }

  if (crawlerUrl || token) {
    warn("Expense tools are disabled: set both CRAWLER_URL and EXPENSE_API_TOKEN.");
  }

  return undefined;
}
