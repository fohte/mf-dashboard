import { createAnalysisTools } from "@mf-dashboard/analytics/insights/analysis-tools";
import { createFinancialTools } from "@mf-dashboard/analytics/insights/tools";
import type { Db } from "@mf-dashboard/db";
import { getCurrentGroup } from "@mf-dashboard/db/queries/groups";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodObject, ZodRawShape } from "zod";
import { getExpenseApiConfig } from "./config.js";
import { registerExpenseTools } from "./expense-tools.js";
import { captureExceptionOnce } from "./observability.js";

type AnalyticsTool = {
  description: string;
  inputSchema: ZodObject<ZodRawShape>;
  execute: (input: Record<string, unknown>) => Promise<unknown>;
};

export class NoCurrentGroupError extends Error {
  constructor() {
    super("No current group found in database. No data yet: run the crawler first.");
    this.name = "NoCurrentGroupError";
  }
}

function createAnalyticsTools(db: Db, groupId: string) {
  return {
    ...createFinancialTools(db, groupId),
    ...createAnalysisTools(db, groupId),
  };
}

async function getRequiredCurrentGroup(db: Db) {
  const group = await getCurrentGroup(db).catch((error: unknown) => {
    // A database the crawler has never written to may not have any tables.
    if (error instanceof Error && String(error.cause).includes("no such table")) {
      return undefined;
    }

    throw error;
  });

  if (!group) {
    throw new NoCurrentGroupError();
  }

  return group;
}

export function createMcpServer(db: Db, initialGroupId: string) {
  const server = new McpServer({
    name: "moneyforward-dashboard",
    version: "1.0.0",
  });
  const tools = createAnalyticsTools(db, initialGroupId);

  for (const [name, tool] of Object.entries(tools)) {
    const { description, inputSchema } = tool as unknown as AnalyticsTool;

    server.registerTool(
      name,
      {
        description,
        inputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async (input) => {
        try {
          const group = await getRequiredCurrentGroup(db);
          const currentTools = createAnalyticsTools(db, group.id) as unknown as Record<
            string,
            AnalyticsTool
          >;
          const currentTool = currentTools[name];

          if (!currentTool) {
            throw new Error(`Tool no longer available: ${name}`);
          }

          const result = await currentTool.execute(input);
          const text = JSON.stringify(result, null, 2) ?? "null";

          return {
            content: [{ type: "text", text }],
          };
        } catch (error) {
          if (!(error instanceof NoCurrentGroupError)) captureExceptionOnce(error);
          throw error;
        }
      },
    );
  }

  const expenseApi = getExpenseApiConfig();
  if (expenseApi) registerExpenseTools(server, expenseApi);

  return server;
}

export async function startMcpServer(db: Db, transport: Parameters<McpServer["connect"]>[0]) {
  const group = await getRequiredCurrentGroup(db);
  const server = createMcpServer(db, group.id);
  await server.connect(transport);

  return server;
}
