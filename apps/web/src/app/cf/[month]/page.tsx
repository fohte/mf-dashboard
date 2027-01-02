import {
  getAvailableMonths,
  getMonthCoverages,
  getMonthlySummaryByMonth,
  isDatabaseAvailable,
} from "@mf-dashboard/db";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CategoryBreakdown } from "../../../components/info/category-breakdown/category-breakdown";
import { DailySpendingHeatmap } from "../../../components/info/daily-spending-heatmap";
import { DateFilterProvider } from "../../../components/info/date-filter-context";
import { FixedVariableBreakdown } from "../../../components/info/fixed-variable-breakdown";
import { SankeyDiagram } from "../../../components/info/sankey-diagram";
import { TransactionTable } from "../../../components/info/transaction-table/transaction-table";
import { MonthSelector } from "../../../components/layout/month-selector";
import { PageLayout } from "../../../components/layout/page-layout";
import { EmptyState } from "../../../components/ui/empty-state";
import { formatCashFlowPageTitle } from "./page-title";

export async function generateStaticParams() {
  if (!isDatabaseAvailable()) return [{ month: "_" }];
  const months = await getAvailableMonths();
  if (months.length === 0) return [{ month: "_" }];
  return months.map(({ month }) => ({ month }));
}

export async function generateMetadata({ params }: PageProps<"/cf/[month]">): Promise<Metadata> {
  const { month } = await params;
  return {
    title: formatCashFlowPageTitle(month),
  };
}

export async function CFMonthContent({ month, groupId }: { month: string; groupId?: string }) {
  const summary = await getMonthlySummaryByMonth(month, groupId);

  if (!summary) {
    notFound();
  }

  const [{ coverage }] = await getMonthCoverages([month], groupId);
  const basePath = groupId ? `/${groupId}/cf` : "/cf";
  const layoutProps = {
    // The static export placeholder month cannot be formatted as a date.
    title: formatCashFlowPageTitle(month),
    href: mfUrls.cashFlow,
    options: <MonthSelector currentMonth={month} basePath={basePath} groupId={groupId} />,
  };

  if (coverage === "none") {
    return (
      <PageLayout {...layoutProps}>
        <EmptyState message="この月の取引履歴はまだ取得していません" />
      </PageLayout>
    );
  }

  return (
    <PageLayout {...layoutProps}>
      {coverage === "partial" && (
        <p className="text-sm text-muted-foreground">
          この月は一部の日の取引履歴だけを取得済みです
        </p>
      )}

      <SankeyDiagram month={month} groupId={groupId} />

      <div className="grid gap-6 grid-cols-1 md:grid-cols-2">
        <CategoryBreakdown month={month} type="income" groupId={groupId} />
        <CategoryBreakdown month={month} type="expense" groupId={groupId} />
      </div>

      <DateFilterProvider>
        <div className="grid gap-6 grid-cols-1 md:grid-cols-2">
          <FixedVariableBreakdown month={month} groupId={groupId} />
          <DailySpendingHeatmap month={month} groupId={groupId} />
        </div>

        <TransactionTable month={month} groupId={groupId} />
      </DateFilterProvider>
    </PageLayout>
  );
}

export default async function PLMonthPage({ params }: PageProps<"/cf/[month]">) {
  const { month } = await params;
  return <CFMonthContent month={month} />;
}
