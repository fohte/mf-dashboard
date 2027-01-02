import { getMonthlySummaries } from "@mf-dashboard/db";
import { cache } from "react";

/** Shares the full-history aggregation between components of one request. */
export const getAllMonthlySummaries = cache((groupId?: string) => getMonthlySummaries({ groupId }));
