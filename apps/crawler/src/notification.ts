import type { Group } from "@mf-dashboard/db/types";
import { formatUpdatedAt } from "./data-builder.js";
import {
  sendDiscordNotification,
  sendDiscordErrorNotification,
  sendDiscordHookFailureNotification,
} from "./discord.js";
import type { HookFailure } from "./hooks/types.js";
import { error, warn } from "./logger.js";
import { captureExceptionOnce } from "./observability.js";
import type { GroupData } from "./scraper.js";
import {
  sendSlackNotification,
  sendErrorNotification,
  sendHookFailureNotification as sendSlackHookFailureNotification,
} from "./slack.js";
import type { ScrapedData } from "./types.js";

export function selectNotificationGroup(
  groupDataList: GroupData[],
  defaultGroup: Group | null,
): GroupData | undefined {
  return (
    groupDataList.find((groupData) => groupData.group.id === defaultGroup?.id) ?? groupDataList[0]
  );
}

export function buildNotificationPayload(groupData: GroupData, now = new Date()): ScrapedData {
  const accountIssues = groupData.registeredAccounts.accounts
    .filter((account) => account.status === "updating" || account.status === "error")
    .map((account) => ({
      name: account.name,
      status: account.status as "updating" | "error",
      errorMessage: account.errorMessage,
    }));

  return {
    summary: groupData.summary,
    items: groupData.items,
    updatedAt: formatUpdatedAt(now),
    groupName: groupData.group.name,
    accountIssues,
  };
}

export async function sendSuccessNotifications(
  groupDataList: GroupData[],
  defaultGroup: Group | null,
) {
  const notifyGroupData = selectNotificationGroup(groupDataList, defaultGroup);

  if (!notifyGroupData) {
    warn("No data available for notification");
    return;
  }

  const notifyPayload = buildNotificationPayload(notifyGroupData);
  const results = await Promise.allSettled([
    sendSlackNotification(notifyPayload),
    sendDiscordNotification(notifyPayload),
  ]);

  logNotificationFailures(results, "Failed to send notification:");
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
}

export async function sendFailureNotifications(err: Error) {
  const results = await Promise.allSettled([
    sendErrorNotification(err),
    sendDiscordErrorNotification(err),
  ]);

  reportDeliveryFailures(results, "Failed to send error notification:");
}

export async function sendHookFailureNotifications(failures: readonly HookFailure[]) {
  const results = await Promise.allSettled([
    sendSlackHookFailureNotification(failures),
    sendDiscordHookFailureNotification(failures),
  ]);

  reportDeliveryFailures(results, "Failed to send Hook failure notification:");
}

function reportDeliveryFailures(results: PromiseSettledResult<void>[], message: string) {
  logNotificationFailures(results, message);
  for (const result of results) {
    if (result.status === "rejected") {
      try {
        captureExceptionOnce(result.reason);
      } catch {
        error("Failed to report notification delivery failure");
      }
    }
  }
}

function logNotificationFailures(results: PromiseSettledResult<void>[], message: string) {
  for (const result of results) {
    if (result.status === "rejected") {
      error(message, result.reason);
    }
  }
}
