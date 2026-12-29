# 振替とグループ収支

生の取引は「グループ選択なし」で取得した内容のまま保存します。グループ別の表示と収支は、保存済み期間と期間外で読み取り時の扱いが変わります。

## 保存済みグループ表示の期間

`group_cash_flow_periods` はグループごとの取得済み日付範囲を記録します。判定には `month` ではなく、取引日が `period_start` 以上 `period_end` 以下かを使います。取得期間に取引がない場合も期間行は保存され、対応する `group_cash_flow_items` は 0 件です。

取得済み日付では、`group_cash_flow_items` に保存された種別、カテゴリ、中カテゴリ、振替状態、計算対象外状態を使います。`mf_id` に対応する取引だけを表示し、項目がない取引は表示しません。金額、日付、内容、口座、振替先は `transactions` から読みます。

収支では、保存済み表示が収入または支出で、振替ではなく、計算対象外でもない項目だけを合計します。振替から収入や支出を推定しません。したがって、グループ表示で支出になった元の振替は支出として数え、グループ表示で振替になった明細は除外します。

## 取得済みでない日付

取得済み期間外では従来の口座所属と振替判定を使います。

### 収入として数える振替

`getDeduplicatedTransferIncome` は、振替元がグループ内、振替先がグループ外で、両口座に共通するユーザー定義グループがない振替を収入として数えます。同じ振替先口座、日付、金額の通常明細があれば通常明細を優先し、振替側を除外します。

### 支出として数える振替

`getDeduplicatedTransferExpense` は、振替元がグループ外、振替先がグループ内の振替を支出として数えます。振替先口座に同じ日付・金額の通常明細があれば通常明細を優先します。対応する通常明細がなければ、振替のみの記録を支出として数えます。

両方向の振替レコードは、日付、金額、振替元、振替先で重複を除きます。通常明細との照合では `packages/db/src/shared/transfer.ts` の mirror 判定を使います。

## 影響するクエリ

一覧、月別収支、年初来収支、カテゴリ別合計、固定費・変動費は、共通の日付範囲判定を使います。取得済み日付では保存済みの表示を集計し、期間外では従来のグループ口座と振替ロジックを使います。

口座収支予測で使う `getTransactions` の `includeTransferTargetAccounts: true` 指定は、取得済み日付でも保存済み表示を使わず、生の取引と口座所属で判定します。

チャット SQL sandbox の `transactions` も同じ範囲で表示内容を切り替えます。保存済み表示の振替は `is_internal_transfer = 1`、通常明細の mirror がある振替は `is_mirrored_transfer = 1` となり、どちらも収支から除外します。`group_cash_flow_periods` と `group_cash_flow_items` は sandbox に公開しません。

## 関連コード

- `packages/db/src/shared/group-cash-flow-view.ts`: 保存期間の判定と保存済み表示の取引取得
- `packages/db/src/shared/transfer.ts`: 通常明細 mirror の照合
- `packages/db/src/queries/transaction.ts`: 明細一覧
- `packages/db/src/queries/summary.ts`: 収支とカテゴリ別合計
- `packages/db/src/queries/read-only-query.ts`: SQL sandbox の表示と説明

「グループ選択なし」(`group_id = '0'`) には保存済みグループ表示を使いません。
