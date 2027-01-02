# Hooks

MoneyForward への認証成功後、家計簿データの取得前に自動実行されるカスタム処理を定義するディレクトリです。

## 仕組み

`hooks/` ディレクトリ内の `.ts` / `.js` ファイルが **ファイル名の昇順** で順番に実行されます。
各 hook は Playwright の `Page` オブジェクトを受け取り、ブラウザ操作を行えます。

- `.` で始まるファイルは無視されます
- 更新の進捗には `Hook を実行` step として表示されます。Hook がない場合は skipped、すべて成功した場合は完了、1 つ以上失敗した場合は warning になります
- 1 つの hook でエラーが発生しても、残りの hook と家計簿データの取得・保存は引き続き実行されます
- 失敗した hook のファイル名とエラーメッセージの 1 行目は、設定済みの Slack と Discord に 1 回の更新につき 1 通ずつまとめて通知されます。Sentry が設定されている場合は、失敗した hook ごとに 1 行目だけを含む例外が送信されます
- Slack または Discord への通知に失敗しても、家計簿データの取得・保存は続行されます

Hook の失敗理由は進捗には表示されません。ログには失敗した hook のファイル名とエラーメッセージの 1 行目が出ます。Slack、Discord、Sentry に送るエラーメッセージも 1 行目だけです。個人情報の漏えいを防ぐため、例外メッセージや例外に渡す値に、取引明細の内容、金額、口座名を含めないでください。

## 取引の取り込み

`20-transaction-import.ts` は `TRANSACTION_IMPORT_URL` が設定されているときだけ、指定 URL に 1 回 POST します。未設定または空文字の場合は何もしません。Docker Compose では `.env` に `TRANSACTION_IMPORT_URL` を設定してください。

取り込み元は次の形で受け取った `from` 以降の取引を返します。

```http
POST <TRANSACTION_IMPORT_URL>
Content-Type: application/json

{ "from": "2026-01-01" }
```

```json
{
  "account": "Example Pay",
  "transactions": [
    {
      "id": 1,
      "date": "2026-01-10",
      "kind": "payment",
      "description": "Example Shop",
      "amount": 500
    },
    {
      "id": 2,
      "date": "2026-01-09",
      "kind": "charge",
      "description": "Example charge",
      "amount": 1000
    }
  ],
  "refreshError": null
}
```

`account` は Money Forward ME の口座名です。利用明細を登録するときは、口座名の後に `(` が続く支出元候補がちょうど 1 つ必要です。チャージを振替に変更するときは、口座名を含む支出元候補がちょうど 1 つで、その口座名の後に `(` が続くことと、口座名を含む振替先候補がちょうど 1 つあることが必要です。候補が 0 件または複数なら Hook は失敗します。判定では NFKC 正規化後に大小文字を無視し、口座名を正規表現ではなく文字列として扱います。

`transactions[].id` は取り込み元が付ける正の整数で、同じ取引には常に同じ値を使ってください。一度使った値を別の取引に再利用せず、取り込み元を切り替える場合も DB に残っている ID と重ならない値にしてください。重複登録の防止に使います。`date` は `YYYY-MM-DD`、`kind` は `payment` または `charge`、`description` は文字列、`amount` は円単位の正の整数です。取り込み元は `from` 以降の明細を返し、取得が無効なときは空配列を返します。

`payment` は未登録分を支出として Money Forward ME に登録します。`charge` は新しい取引として登録しません。Money Forward ME にある既存明細のうち、摘要に口座名を含むチャージ支出を振替に変更し、振替先を設定します。手入力の明細、計算対象外の支出、振替先が設定済みの振替は変更しません。振替先が未設定の振替には振替先を設定し、失敗した場合は次の実行で再処理します。変更と再処理の対象は、実行日 (日本時間) の当月と前 2 か月の明細だけです。

最新データにできない場合も HTTP 200 で保存済みの取引を返し、`refreshError` に 1 行の理由と対処を設定してください。取引は登録したあとに Hook が失敗します。`refreshError` に取引内容、金額、認証情報を入れないでください。最新データにできた場合は `null` を指定します。形が違う応答、HTTP 200 以外、または 5 分以内に応答しない場合、Hook は失敗し取引を登録しません。取り込み元の応答時間は 4 分以内としてください。

利用明細の確認待ちで Hook が失敗した場合は、DB の `imported_payments` テーブルで `money_forward_transaction_id` が未設定の行を確認してください。支払日、内容、金額をもとに Money Forward ME に支出が登録済みか確認し、日付、内容、金額が異なる支出があれば一致するよう修正してください。支出がない場合だけ追加してください。次回の実行で明細と対応付けられます。

## hook の作り方

### 1. ファイルを作成する

`hooks/` ディレクトリに TypeScript ファイルを作成します。
実行順を制御するため、ファイル名にプレフィックス番号を付けてください。

```
hooks/
  01-first-hook.ts    # 最初に実行
  02-second-hook.ts   # 次に実行
```

### 2. Hook 関数を実装する

`Hook` 型（`(page: Page) => Promise<void>`）に準拠した関数を `default export` します。

```ts
import type { Hook } from "../src/hooks/types.js";

const hook: Hook = async (page) => {
  // Playwright の Page API を使ってブラウザ操作を行う
  await page.goto("https://moneyforward.com/cf", {
    waitUntil: "domcontentloaded",
  });

  // 任意の処理...
};

export default hook;
```

## ヘルパー関数

`src/hooks/helpers.ts` に共通ユーティリティが用意されています。

| 関数                                                      | 説明                                     |
| --------------------------------------------------------- | ---------------------------------------- |
| `getCsrfToken(page)`                                      | ページから CSRF トークンを取得する       |
| `getTransactionRows(page)`                                | `/cf` ページの取引一覧の行を取得する     |
| `getTransactionId(row)`                                   | 取引行からトランザクション ID を取得する |
| `updateTransactionCategory(page, csrfToken, id, options)` | 取引のカテゴリを API 経由で更新する      |

### 使用例

```ts
import {
  getCsrfToken,
  getTransactionId,
  getTransactionRows,
  updateTransactionCategory,
} from "../src/hooks/helpers.js";
import type { Hook } from "../src/hooks/types.js";

const hook: Hook = async (page) => {
  await page.goto("https://moneyforward.com/cf", {
    waitUntil: "domcontentloaded",
  });
  await page.waitForTimeout(2000);

  const csrfToken = await getCsrfToken(page);
  if (!csrfToken) return;

  const rows = getTransactionRows(page);
  const rowCount = await rows.count();

  for (let i = 0; i < rowCount; i++) {
    const row = rows.nth(i);
    const id = await getTransactionId(row);
    if (!id) continue;

    // カテゴリを更新
    await updateTransactionCategory(page, csrfToken, id, {
      largeCategoryId: "11", // 大カテゴリ ID
      middleCategoryId: "41", // 中カテゴリ ID
    });
  }
};

export default hook;
```

## `updateTransactionCategory` のオプション

| プロパティ         | 型        | 必須 | デフォルト | 説明             |
| ------------------ | --------- | ---- | ---------- | ---------------- |
| `largeCategoryId`  | `string`  | Yes  | —          | 大カテゴリ ID    |
| `middleCategoryId` | `string`  | Yes  | —          | 中カテゴリ ID    |
| `isIncome`         | `boolean` | No   | `false`    | 収入かどうか     |
| `isTarget`         | `boolean` | No   | `true`     | 集計対象かどうか |
