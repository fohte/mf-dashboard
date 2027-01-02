import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { captureExceptionOnce } from "./observability.js";

// The MCP Portal in front of this server cuts tool calls off at 60 seconds.
const REQUEST_TIMEOUT_MS = 50_000;

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

interface Registration {
  status: string;
  reason?: string;
  category: string;
  sync: string;
}

function nextStep({ status, reason, category, sync }: Registration): string {
  switch (status) {
    case "queued":
      return "受け付け済みです。あとで同じ requestId で getExpenseRegistration を呼んでください。crawler の実行が終わるまで queued のままのことがあります。";
    case "processing":
      return "受け付け済みで、処理中です。あとで同じ requestId で getExpenseRegistration を呼んでください。10 分たっても processing のままなら、同じ requestId と同じ内容で registerExpense を呼び直してください。";
    case "registered":
      return [
        "Money Forward ME に登録できました。登録し直さないでください。",
        sync === "pending" &&
          `${category === "pending" ? "カテゴリの設定と " : ""}SQLite への同期は終わっていないので、あとで getExpenseRegistration で確かめてください。`,
        sync === "failed" && "SQLite への同期は失敗しましたが、次の定期実行で反映されます。",
        category === "failed" &&
          "カテゴリは設定できなかったので、Money Forward ME の画面で設定するようユーザーに伝えてください。",
      ]
        .filter(Boolean)
        .join("");
    case "unknown":
      return "登録されたか判別できません。同じ requestId と同じ内容で registerExpense を呼び直すと、明細を確かめてから判断します。それでも unknown なら、Money Forward ME の画面を確かめるようユーザーに伝えてください。新しい requestId で登録し直さないでください。";
    case "not_registered":
      break;
    default:
      throw new Error("Unknown registration status.");
  }

  switch (reason) {
    case "possible_duplicate":
      return "同じ支出がすでにある可能性があるため、登録していません。別の支出かどうかをユーザーに確かめてください。別の支出なら、同じ requestId と同じ内容に allowDuplicate: true を付けて registerExpense を呼び直してください。確かめずに allowDuplicate を付けないでください。";
    case "unknown_source":
    case "unknown_category":
      return "支出元またはカテゴリの名前を特定できないため、登録していません (Money Forward ME には送っていません)。candidates の候補をユーザーに示し、選び直した内容は新しい requestId で登録してください。";
    case "month_unavailable":
      return "指定した日付の明細を Money Forward ME から取得できないため、登録していません (Money Forward ME には送っていません)。同じ内容で再試行しても変わらないので、ユーザーに日付を確かめてください。日付を直す場合は新しい requestId で登録してください。";
    case "dry_run":
      return "crawler が DRY_RUN で動いているため、登録していません。再試行しても変わらないので、crawler の設定を確かめるようユーザーに伝えてください。";
    default:
      return "登録されていません。同じ requestId と同じ内容で registerExpense を呼び直して再試行できます。";
  }
}

async function registrationResult(response: Response) {
  if (!response.ok) throw new Error("Unexpected response status.");
  const registration = (await response.json()) as Registration;
  return textResult(`${JSON.stringify(registration, null, 2)}\n\n${nextStep(registration)}`);
}

// The original error is not passed on, because its message can quote the response body or the
// authorization header.
function reportFailure(error: unknown, status: number | undefined) {
  const name = error instanceof Error ? error.name : "unknown error";
  const safeError = new Error(
    `Expense API request failed (${status ? `HTTP ${status}, ` : ""}${name}).`,
  );
  console.error(safeError.message);
  captureExceptionOnce(safeError);
}

const requestIdSchema = z
  .uuid()
  .describe("支出 1 件ごとに新しく作る UUID。同じ支出の再試行では同じ値を使う");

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

  server.registerTool(
    "registerExpense",
    {
      description:
        "Money Forward ME に支出を 1 件登録する。支出元とカテゴリは getExpenseOptions の一覧にある名前から選び、推測しない。現金で払った支出は、一覧にある現金の支出元を選ぶ。カテゴリが決まらなければ category と subCategory を両方省略する。省略した場合は crawler の設定に従って自動で判定し、決まらなければ未分類になる (結果の category が skipped)。requestId は支出 1 件ごとに新しい UUID を作り、同じ支出の再試行では同じ requestId と同じ内容を使う (date を省略した場合は省略したままにする)。結果に書かれた指示に従うこと",
      inputSchema: {
        requestId: requestIdSchema,
        date: z.iso
          .date()
          .optional()
          .describe(
            "支払った日 (YYYY-MM-DD)。省略すると日本時間の当日。指定できるのは前年の 1 月 1 日から当日まで",
          ),
        amount: z.number().int().min(1).describe("金額 (円)"),
        description: z.string().min(1).describe("支出の内容"),
        source: z.string().min(1).describe("getExpenseOptions にある支出元の名前"),
        category: z
          .string()
          .min(1)
          .optional()
          .describe("getExpenseOptions にある大カテゴリの名前。subCategory と一緒に指定する"),
        subCategory: z
          .string()
          .min(1)
          .optional()
          .describe("getExpenseOptions にある中カテゴリの名前。category と一緒に指定する"),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe(
            "possible_duplicate で止まり、別の支出だとユーザーに確認できた場合だけ true にする",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      let response: Response | undefined;
      try {
        response = await fetch(`${crawlerUrl}/expenses`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (response.status === 400) {
          const { field } = (await response.json()) as { field: string };
          return textResult(
            `入力が不正なため、今回の呼び出しは受け付けられていません (不正な項目: ${field})。値を推測で変えず、ユーザーに確かめてから直して呼び直してください。`,
            true,
          );
        }
        if (response.status === 409) {
          return textResult(
            "この requestId は別の内容で使われているため、今回の内容は受け付けていません。先の登録の状態を getExpenseRegistration で確かめてください。同じ支出の再試行なら最初と同じ内容で呼び、別の支出なら新しい requestId を使ってください。",
            true,
          );
        }
        return await registrationResult(response);
      } catch (error) {
        reportFailure(error, response?.status);
        return textResult(
          "登録が受け付けられたか分かりません。同じ requestId で getExpenseRegistration を呼んで確かめてください。新しい requestId で登録し直さないでください。",
          true,
        );
      }
    },
  );

  server.registerTool(
    "getExpenseRegistration",
    {
      description:
        "registerExpense で使った requestId の登録状態を取得する。登録 (status)、カテゴリ (category)、SQLite への同期 (sync) の結果を返す",
      inputSchema: { requestId: requestIdSchema },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ requestId }) => {
      let response: Response | undefined;
      try {
        response = await fetch(`${crawlerUrl}/expenses/${requestId}`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (response.status === 404) {
          return textResult(
            "この requestId の登録は受け付けられていません。同じ requestId で registerExpense を呼び直せます。",
          );
        }
        return await registrationResult(response);
      } catch (error) {
        reportFailure(error, response?.status);
        return textResult(
          "登録の状態を確認できませんでした。時間をおいて、同じ requestId で getExpenseRegistration を呼び直してください。失敗が続く場合は、crawler の確認が必要だとユーザーに伝えてください。新しい requestId で登録し直さないでください。",
          true,
        );
      }
    },
  );
}
