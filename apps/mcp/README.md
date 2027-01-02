# @mf-dashboard/mcp

MCP (Model Context Protocol) サーバー。crawler がローカルの SQLite に保存した家計データを、Codex や Claude Desktop などの MCP クライアントから照会できる。既定では読み取り専用で、[支出の登録](#支出の登録)を設定すると、crawler 経由で Money Forward ME に支出を登録できる。

## セットアップ

リポジトリルートで依存関係とデモ DB を準備し、MCP サーバーをビルドする。

```bash
pnpm install
pnpm --filter @mf-dashboard/db build:demo
pnpm --filter @mf-dashboard/mcp build
```

ビルド後のエントリーポイントは `apps/mcp/dist/index.cjs`。

## Codex での設定

次の例ではデモ DB を使用する。`/absolute/path/to/mf-dashboard` は、このリポジトリの絶対パスに置き換える。

```bash
codex mcp add moneyforward \
  --env DB_PATH=/absolute/path/to/mf-dashboard/data/demo.db \
  -- node /absolute/path/to/mf-dashboard/apps/mcp/dist/index.cjs
```

設定後、`codex mcp list` で接続状態を確認する。

## Claude Desktop での設定

`~/Library/Application Support/Claude/claude_desktop_config.json` に追加する。

```json
{
  "mcpServers": {
    "moneyforward": {
      "command": "node",
      "args": ["/absolute/path/to/mf-dashboard/apps/mcp/dist/index.cjs"],
      "env": {
        "DB_PATH": "/absolute/path/to/mf-dashboard/data/moneyforward.db"
      }
    }
  }
}
```

`DB_PATH` は必須で、既存の SQLite データベースファイルを絶対パスで指定する。MCP クライアントの起動ディレクトリに依存しないため、相対パスや存在しないファイルは受け付けない。個人データを含まない動作確認には `data/demo.db` の絶対パスを指定する。

## HTTP での起動

stdio で接続できないクライアント向けに、`MCP_PORT` を設定すると Streamable HTTP で起動する。全インターフェースの指定ポートで待ち受け、パス `/mcp` で応答する。`MCP_PORT` がなければ stdio で起動する。

```bash
DB_PATH=/absolute/path/to/mf-dashboard/data/demo.db MCP_PORT=3000 \
  node /absolute/path/to/mf-dashboard/apps/mcp/dist/index.cjs
```

クライアントには `http://localhost:3000/mcp` のように URL を指定する。Codex の場合は次のとおり。

```bash
codex mcp add moneyforward --url http://localhost:3000/mcp
```

サーバーはセッションを持たないため、再起動後もクライアントは接続し直さずに使える。DB に選択中のグループがなくても起動し、crawler がデータを保存するまで tool はエラーを返す。

**認証機能はないため、そのまま外部に公開しないこと。** ネットワーク制限や認証付きのリバースプロキシを前段に置き、到達できる相手を限定する。ブラウザからのアクセスを防ぐため、`Origin` ヘッダーを持つ要求は拒否する。

## 支出の登録

`CRAWLER_URL` と `EXPENSE_API_TOKEN` を両方設定すると、次の支出用ツールを公開する。片方だけの場合は起動時に警告を出し、公開しない。`EXPENSE_API_TOKEN` を設定しなければ、MCP サーバーは読み取り専用のままになる。

| ツール                   | 役割                                 | 種類     |
| ------------------------ | ------------------------------------ | -------- |
| `getExpenseOptions`      | 支出元と、支出の大・中カテゴリの一覧 | 読み取り |
| `registerExpense`        | 支出を 1 件登録する                  | 書き込み |
| `getExpenseRegistration` | `requestId` の登録状態を返す         | 読み取り |

| 環境変数            | 設定先                 | 値                                                                          |
| ------------------- | ---------------------- | --------------------------------------------------------------------------- |
| `CRAWLER_URL`       | MCP サーバー           | crawler の常駐サーバー (`pnpm --filter @mf-dashboard/crawler serve`) の URL |
| `EXPENSE_API_TOKEN` | MCP サーバーと crawler | 両者で同じ値。`REFRESH_TOKEN` とは別の値にする                              |

ローカルでは、[セットアップ](../../docs/setup.md)の認証情報を設定したうえで、次のように起動する。

```bash
# crawler
EXPENSE_API_TOKEN=<token> pnpm --filter @mf-dashboard/crawler serve

# MCP サーバー
codex mcp add moneyforward \
  --env DB_PATH=/absolute/path/to/mf-dashboard/data/moneyforward.db \
  --env CRAWLER_URL=http://127.0.0.1:8766 \
  --env EXPENSE_API_TOKEN=<token> \
  -- node /absolute/path/to/mf-dashboard/apps/mcp/dist/index.cjs
```

支出用ツールは DB の選択中のグループに依存しない。

### 支出の選択肢の取得

`getExpenseOptions` は、Money Forward ME の登録フォームにある支出元と、支出の大・中カテゴリを名前で返す。crawler が Money Forward ME にログインして取得する。取得中は選択中のグループを「グループ選択なし」に切り替え、終わったら元に戻す (失敗や時間切れでも戻そうとする)。

- 取得した一覧は、取得時刻 `fetchedAt` とともに crawler の状態ファイルと同じディレクトリの `expense-options.json` に保存し、10 分間は保存した一覧を返す
- crawler の実行中は、10 分を過ぎていても保存した一覧を返す。保存した一覧がなければ実行中と返す
- 45 秒以内に取得が終わらない場合は処理中と返す

### 登録と確認

`registerExpense` の入力は次のとおり。現金で払った支出は、支出元に現金の口座を指定する。

| 入力                       | 内容                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `requestId`                | 支出 1 件ごとの UUID。再試行では同じ値と同じ内容を使う                                      |
| `date`                     | 支払日 (`YYYY-MM-DD`)。省略すると日本時間の当日。指定できるのは前年の 1 月 1 日から当日まで |
| `amount`                   | 金額 (1 以上の整数)                                                                         |
| `description`              | 支出の内容                                                                                  |
| `source`                   | `getExpenseOptions` にある支出元の名前                                                      |
| `category` / `subCategory` | 両方指定するか、両方省略する                                                                |
| `allowDuplicate`           | 重複の可能性で止まった支出を、別の支出として登録する                                        |

カテゴリを省略した支出は、crawler の[カテゴリ決定](../../docs/setup.md#未分類取引のカテゴリ決定)が有効で判定できた場合だけ分類し、それ以外は未分類のままにする (`category` が `skipped`)。

結果は、登録 (`status`)、カテゴリ (`category`)、SQLite への同期 (`sync`) を分けて返し、次の操作を文で添える。タイムアウトや通信の切断で結果がわからないときは、同じ `requestId` で `getExpenseRegistration` を呼ぶ。

### 制約

- crawler の実行中に受け付けた支出は、実行が終わってから登録される
- 選択中のグループに含まれない支出元の支出は、`getTransactionsByMonth` などの集計ツールに出ないことがある。登録結果は `getExpenseRegistration` で確認できる

### 権限

支出用ツールを公開すると、**MCP サーバーに到達できる人は誰でも Money Forward ME に支出を登録できる。** 前段の認証で相手を限定する。書き込みだけを止めたい場合は、MCP Portal で `registerExpense` を無効にする (ポータルを経由しない接続には効かない)。

### 本番での手順 (MCP Portal 経由で ChatGPT から使う)

1. crawler と MCP サーバーに同じ `EXPENSE_API_TOKEN` を、MCP サーバーに `CRAWLER_URL` を設定して、デプロイする
2. [MCP Portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/) でツールを同期し、有効になっていることを確認する
   - Zero Trust > Access controls > MCP Portals の MCP servers タブで、対象サーバーの三点メニューから Sync capabilities を選ぶ。DCR を使うサーバーは約 2 時間ごとに自動でも同期される。手動 OAuth のサーバーは、どちらの同期でもツールが更新されない
   - 新しいツールは既定で有効になる。`default_disabled` が true の割り当てでは手動で有効にする。ポータルの Edit > Servers の Tools authorized にある Status を切り替え、Save MCP server portal で保存する
3. ChatGPT の設定で、対象アプリの詳細画面から更新する ([developer mode](https://developers.openai.com/api/docs/guides/developer-mode)、[ヘルプセンター](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt))
   - dynamic tools を使うワークスペースでは、接続ごとにツールが検出される
   - `registerExpense` のような書き込みツールは、既定で実行前に確認が出る。権限と状況によって確認の有無は変わる
   - ヘルプセンターが対象に挙げるプランは Business と Enterprise / Edu (web 版のみ)。Free、Plus、Pro で書き込みツールを使えるかは、上の 2 つの文書に記載がない
4. ChatGPT から `getExpenseOptions` を呼び、接続を確認する
5. 実際に支払った支出のうち、支出元が既定グループに含まれるものを 1 件、`registerExpense` で登録する。架空の支出は登録しない
6. `getExpenseRegistration` で `status` が `registered`、`sync` が `synced` であることを確認し、`getTransactionsByMonth` でその支出が返ることを確認する

## 利用可能なツール

`packages/analytics` の既存 tool 定義と、上記の支出用ツールを MCP tool として公開する。

- Financial tools: 口座・残高、取引履歴、保有資産、月次収支、カテゴリ別集計、資産推移、財務メトリクス
- Analysis tools: 月次収支、支出比較、ポートフォリオリスク、貯蓄推移、収入安定性の分析

`packages/analytics` の tool は、DB に保存された既定グループだけを照会する。既定グループは crawler 実行時に決まり、`DEFAULT_GROUP_NAME` 設定時は名前が完全一致するグループ、未設定時は crawler 開始時に Money Forward で選択中のグループになる。変更は次の crawler 実行後に反映され、MCP サーバーの再起動は不要。`packages/analytics` の tool はデータを書き込まない。

## 開発

```bash
DB_PATH=/absolute/path/to/mf-dashboard/data/demo.db pnpm --filter @mf-dashboard/mcp dev
pnpm --filter @mf-dashboard/mcp test
pnpm --filter @mf-dashboard/mcp typecheck
```
