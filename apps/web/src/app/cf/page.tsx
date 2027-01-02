import { getMonthCoverages, listMonthsOfYear } from "@mf-dashboard/db";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Metadata } from "next";
import { Suspense } from "react";
import { BankCashFlowForecast } from "../../components/info/bank-cashflow-forecast";
import { MonthlyIncomeExpenseChart } from "../../components/info/monthly-income-expense-chart";
import { MonthlySummaryCard } from "../../components/info/monthly-summary-card";
import { TransactionStats } from "../../components/info/transaction-stats";
import { TransactionTable } from "../../components/info/transaction-table/transaction-table";
import { PageLayout } from "../../components/layout/page-layout";
import { AmountDisplay } from "../../components/ui/amount-display";
import { getShortMonth } from "../../lib/format";
import { getAllMonthlySummaries } from "../../lib/monthly-summaries";
import { isStaticExport } from "../../lib/static-export";
import { CFTabProvider, CFTabSelector, CFTabContent } from "./_components/cf-tabs";

export const metadata: Metadata = {
  title: "収支",
};

interface CFContentProps {
  groupId?: string;
  tab?: string | string[];
  year?: string | string[];
}

export async function CFContent({ groupId, tab, year }: CFContentProps) {
  // Render only the visible tab, so the browser never receives the transactions of the other one.
  // A static export cannot read the URL, so it ships both tabs.
  // The client tabs read the first value of a repeated parameter.
  const activeTab = Array.isArray(tab) ? tab[0] : tab;
  const rendersSummary = isStaticExport() || activeTab !== "transactions";
  const rendersTransactions = isStaticExport() || activeTab === "transactions";

  const monthlySummaries = rendersSummary ? await getAllMonthlySummaries(groupId) : [];

  // Group summaries by year
  const summariesByYear = monthlySummaries.reduce(
    (acc, summary) => {
      const year = summary.month.substring(0, 4);
      if (!acc[year]) {
        acc[year] = [];
      }
      acc[year].push(summary);
      return acc;
    },
    {} as Record<string, typeof monthlySummaries>,
  );

  // Unfetched months are missing from the summaries, so ask for every month of the shown years.
  const years = Object.keys(summariesByYear);
  const coverages = years.length
    ? await getMonthCoverages(years.flatMap(listMonthsOfYear), groupId)
    : [];

  // Build href with groupId prefix
  const cfPath = groupId ? `/${groupId}/cf` : "/cf";

  const summaryContent = rendersSummary && (
    <>
      {/* Monthly chart */}
      <MonthlyIncomeExpenseChart groupId={groupId} />

      <BankCashFlowForecast groupId={groupId} />

      {/* Monthly summaries list by year */}
      {Object.entries(summariesByYear)
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([year, summaries]) => {
          const yearIncome = summaries.reduce((sum, s) => sum + s.totalIncome, 0);
          const yearExpense = summaries.reduce((sum, s) => sum + s.totalExpense, 0);
          const yearBalance = yearIncome - yearExpense;
          const monthsWith = (coverage: "none" | "partial") =>
            coverages
              .filter((c) => c.month.startsWith(`${year}-`) && c.coverage === coverage)
              .map((c) => getShortMonth(c.month))
              .join("、");
          const unfetchedMonths = monthsWith("none");
          const partialMonths = monthsWith("partial");

          return (
            <div key={year} className="space-y-4">
              <h2 className="text-lg font-semibold text-foreground">{year}年</h2>

              {/* Year cumulative summary */}
              <div className="grid gap-4 grid-cols-1 sm:grid-cols-3">
                <div className="bg-card border border-border rounded-xl p-4">
                  <p className="text-sm text-muted-foreground">累計収入</p>
                  <p className="mt-1">
                    <AmountDisplay amount={yearIncome} type="income" size="2xl" weight="bold" />
                  </p>
                </div>
                <div className="bg-card border border-border rounded-xl p-4">
                  <p className="text-sm text-muted-foreground">累計支出</p>
                  <p className="mt-1">
                    <AmountDisplay amount={yearExpense} type="expense" size="2xl" weight="bold" />
                  </p>
                </div>
                <div className="bg-card border border-border rounded-xl p-4">
                  <p className="text-sm text-muted-foreground">累計収支</p>
                  <p className="mt-1">
                    <AmountDisplay amount={yearBalance} type="balance" size="2xl" weight="bold" />
                  </p>
                </div>
              </div>

              {(unfetchedMonths || partialMonths) && (
                <div className="text-sm text-muted-foreground">
                  {unfetchedMonths && <p>未取得の月: {unfetchedMonths}</p>}
                  {partialMonths && <p>一部の日だけ取得済みの月: {partialMonths}</p>}
                </div>
              )}

              {/* Category breakdown for the year */}
              <TransactionStats year={year} groupId={groupId} />

              <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
                {summaries.map((summary) => (
                  <MonthlySummaryCard
                    key={summary.month}
                    month={summary.month}
                    totalIncome={summary.totalIncome}
                    totalExpense={summary.totalExpense}
                    href={`${cfPath}/${summary.month}/`}
                  />
                ))}
              </div>
            </div>
          );
        })}
    </>
  );

  const transactionsContent = rendersTransactions && (
    <TransactionTable groupId={groupId} year={year} showYearSelector />
  );

  return (
    <Suspense>
      <CFTabProvider>
        <PageLayout title="収支" href={mfUrls.cashFlow} options={<CFTabSelector />}>
          <CFTabContent summaryContent={summaryContent} transactionsContent={transactionsContent} />
        </PageLayout>
      </CFTabProvider>
    </Suspense>
  );
}

export default async function PLPage({ searchParams }: PageProps<"/cf">) {
  const query: Awaited<PageProps<"/cf">["searchParams"]> = isStaticExport()
    ? {}
    : await searchParams;

  return <CFContent tab={query.tab} year={query.year} />;
}
