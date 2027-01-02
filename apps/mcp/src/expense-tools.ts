import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { captureExceptionOnce } from "./observability.js";

// The MCP Portal in front of this server cuts tool calls off at 60 seconds.
const REQUEST_TIMEOUT_MS = 50_000;

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

export function registerExpenseTools(
  server: McpServer,
  { crawlerUrl, token }: { crawlerUrl: string; token: string },
) {
  server.registerTool(
    "getExpenseOptions",
    {
      description:
        "支出の登録に使える支出元と、支出の大・中カテゴリの一覧を取得する。支出元やカテゴリは推測せず、必ずこの一覧にある名前から選ぶこと。fetchedAt は一覧を取得した時刻で、crawler の実行中は古い一覧を返すことがある",
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      try {
        const response = await fetch(`${crawlerUrl}/expense-options`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (response.status === 202) {
          return textResult(
            "一覧を取得中です。30 秒ほど待ってから getExpenseOptions をもう一度呼んでください。",
          );
        }
        if (response.status === 409) {
          return textResult(
            "crawler の実行中で、保存済みの一覧もないため、取得できません。実行は 40 分ほどかかることがあります。すぐに呼び直さず、時間をおいて試すようユーザーに伝えてください。",
          );
        }
        if (!response.ok) {
          throw new Error(`Failed to get expense options (HTTP ${response.status}).`);
        }

        return textResult(JSON.stringify(await response.json(), null, 2));
      } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        captureExceptionOnce(error);
        return textResult(
          "一覧の取得に失敗しました。一度だけ呼び直し、それでも失敗する場合は支出元やカテゴリを推測せず、crawler の確認が必要だとユーザーに伝えてください。",
          true,
        );
      }
    },
  );
}
