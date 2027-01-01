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

## PASELI 利用明細の登録

`20-paseli-payments.ts` は `CRAWLERS_API_URL` で指定した HTTP API を使い、PASELI 取得を開始し、状態を確認して、利用明細とチャージを取得します。API には `POST /api/crawl/paseli`、`GET /api/crawl/paseli/status`、`GET /api/paseli/transactions?from=YYYY-MM-DD` が必要です。環境変数がない場合は何もせず、API が PASELI 取得は無効だと返した場合は、その状態をログに出して登録を省略します。

Docker Compose では `.env` に `CRAWLERS_API_URL` を設定します。PASELI 利用明細を登録するには、Money Forward の支出元候補に、名前を NFKC 正規化して英字の大小を無視したうえで「PASELI (」から始まる口座がちょうど 1 つ必要です。チャージ支出を振替に変更するには、支出元候補に名前が「PASELI (」で始まる口座と、同じ正規化後の名前に PASELI を含む口座がそれぞれちょうど 1 つ、振替先候補に同じ正規化後の名前に PASELI を含む口座がちょうど 1 つ必要です。API で PASELI 取得を有効にすると、未登録の利用明細が Money Forward に登録されます。摘要に PASELI を含む既存のチャージ支出は振替に変更し、PASELI 口座を振替先に設定します。手入力の明細 (振替を含む)、計算対象外の支出、振替先が設定済みの振替は変更しません。振替先未設定の振替は、計算対象外の表示があっても PASELI 口座を設定します。振替先を設定できず Hook が失敗した場合、次の実行で未設定の振替を再処理します。

利用明細の確認待ちで Hook が失敗した場合は、DB の `paseli_payments` テーブルで `money_forward_transaction_id` が未設定の行を確認してください。支払日、内容、金額をもとに Money Forward に支出が登録済みか確認し、日付、内容、金額が異なる支出があれば一致するよう修正してください。支出がない場合だけ追加してください。次回の実行で Money Forward の明細と対応付けられます。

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
