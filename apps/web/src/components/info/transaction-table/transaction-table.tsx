import { getAccountByMfId } from "@mf-dashboard/db";
import {
  getTransactions,
  getTransactionsByAccountId,
  getTransactionsByMonth,
  getTransactionYears,
} from "@mf-dashboard/db";
import { ListOrdered } from "lucide-react";
import { isStaticExport } from "../../../lib/static-export";
import { EmptyState } from "../../ui/empty-state";
import { TransactionTableClient } from "./transaction-table.client";

interface TransactionTableProps {
  month?: string;
  mfId?: string;
  groupId?: string;
  showYearSelector?: boolean;
  /**
   * Year to show with `showYearSelector`; falls back to the latest year with transactions.
   * Ignored with `month` or `mfId`, and in a static export.
   */
  year?: string | string[];
}

export async function TransactionTable({
  month,
  mfId,
  groupId,
  showYearSelector,
  year,
}: TransactionTableProps) {
  const account = mfId ? await getAccountByMfId(mfId, groupId) : null;

  // A static export cannot read the URL on the server, so the browser filters every year there.
  const years =
    showYearSelector && !isStaticExport() ? await getTransactionYears(groupId) : undefined;
  const selectedYear = years?.find((candidate) => candidate === year) ?? years?.[0];

  const transactions = account
    ? await getTransactionsByAccountId(account.id, groupId)
    : month
      ? await getTransactionsByMonth(month, groupId)
      : await getTransactions({
          groupId,
          ...(selectedYear && {
            startDate: `${selectedYear}-01-01`,
            endDate: `${selectedYear}-12-31`,
          }),
        });

  if (transactions.length === 0) {
    if (mfId) return null;
    return <EmptyState icon={ListOrdered} title="詳細一覧" />;
  }

  return (
    <TransactionTableClient
      transactions={transactions}
      isMonthView={!!month}
      showYearSelector={showYearSelector}
      serverYears={years && selectedYear ? { selected: selectedYear, available: years } : undefined}
    />
  );
}
