# @mf-dashboard/mcp

MCP (Model Context Protocol) サーバー。crawler がローカルの SQLite に保存した家計データを、Codex や Claude Desktop などの MCP クライアントから read-only で照会できる。設定すると、支出の選択肢も crawler 経由で取得できる。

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

## 支出の選択肢の取得

`CRAWLER_URL` と `EXPENSE_API_TOKEN` を両方設定すると、`getExpenseOptions` を公開する。片方だけの場合は起動時に警告を出し、公開しない。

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

`getExpenseOptions` は、Money Forward ME の登録フォームにある支出元と、支出の大・中カテゴリを名前で返す読み取りツール。DB のグループには依存せず、crawler が Money Forward ME にログインして取得する。取得中は選択中のグループを「グループ選択なし」に切り替え、終わったら元に戻す (失敗や時間切れでも戻そうとする)。

- 取得した一覧は、取得時刻 `fetchedAt` とともに crawler の状態ファイルと同じディレクトリの `expense-options.json` に保存し、10 分間は保存した一覧を返す
- crawler の実行中は、10 分を過ぎていても保存した一覧を返す。保存した一覧がなければ実行中と返す
- 45 秒以内に取得が終わらない場合は処理中と返す

## 利用可能なツール

`packages/analytics` の既存 tool 定義と、上記の `getExpenseOptions` を MCP tool として公開する。

- Financial tools: 口座・残高、取引履歴、保有資産、月次収支、カテゴリ別集計、資産推移、財務メトリクス
- Analysis tools: 月次収支、支出比較、ポートフォリオリスク、貯蓄推移、収入安定性の分析

`packages/analytics` の tool は、DB に保存された既定グループだけを照会する。既定グループは crawler 実行時に決まり、`DEFAULT_GROUP_NAME` 設定時は名前が完全一致するグループ、未設定時は crawler 開始時に Money Forward で選択中のグループになる。変更は次の crawler 実行後に反映され、MCP サーバーの再起動は不要。MCP サーバーはデータを書き込む tool を公開しない。

## 開発

```bash
DB_PATH=/absolute/path/to/mf-dashboard/data/demo.db pnpm --filter @mf-dashboard/mcp dev
pnpm --filter @mf-dashboard/mcp test
pnpm --filter @mf-dashboard/mcp typecheck
```
