import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  sendDiscordErrorNotification,
  sendDiscordHookFailureNotification,
  sendDiscordNotification,
} from "./discord.js";
import {
  buildNotificationPayload,
  selectNotificationGroup,
  sendFailureNotifications,
  sendHookFailureNotifications,
  sendSuccessNotifications,
} from "./notification.js";
import { captureExceptionOnce } from "./observability.js";
import type { GroupData } from "./scraper.js";
import {
  sendErrorNotification,
  sendHookFailureNotification,
  sendSlackNotification,
} from "./slack.js";

vi.mock("./discord.js", () => ({
  sendDiscordNotification: vi.fn<() => Promise<void>>(),
  sendDiscordErrorNotification: vi.fn<() => Promise<void>>(),
  sendDiscordHookFailureNotification: vi.fn<() => Promise<void>>(),
}));
vi.mock("./slack.js", () => ({
  sendSlackNotification: vi.fn<() => Promise<void>>(),
  sendErrorNotification: vi.fn<() => Promise<void>>(),
  sendHookFailureNotification: vi.fn<() => Promise<void>>(),
}));
vi.mock("./observability.js", () => ({
  captureExceptionOnce: vi.fn<() => void>(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendErrorNotification).mockResolvedValue(undefined);
  vi.mocked(sendSlackNotification).mockResolvedValue(undefined);
  vi.mocked(sendDiscordErrorNotification).mockResolvedValue(undefined);
  vi.mocked(sendDiscordHookFailureNotification).mockResolvedValue(undefined);
  vi.mocked(sendHookFailureNotification).mockResolvedValue(undefined);
  vi.mocked(sendDiscordNotification).mockResolvedValue(undefined);
});

function makeGroupData(id: string, name: string): GroupData {
  return {
    group: { id, name, isCurrent: false },
    registeredAccounts: {
      accounts: [
        {
          mfId: `${id}-account-a`,
          name: "Account A",
          type: "自動連携",
          status: "ok",
          lastUpdated: "2026-07-15",
          url: "/accounts/show/account-a",
          totalAssets: 1000,
        },
        {
          mfId: `${id}-account-b`,
          name: "Account B",
          type: "自動連携",
          status: "updating",
          lastUpdated: "2026-07-15",
          url: "/accounts/show/account-b",
          totalAssets: 2000,
        },
        {
          mfId: `${id}-account-c`,
          name: "Account C",
          type: "自動連携",
          status: "error",
          lastUpdated: "2026-07-15",
          url: "/accounts/show/account-c",
          totalAssets: 3000,
          errorMessage: "Connection failed",
        },
      ],
    },
    assetHistory: { points: [] },
    spendingTargets: { categories: [] },
    summary: {
      totalAssets: "6,000",
      dailyChange: "+100",
      dailyChangePercent: "+1.7%",
      monthlyChange: "+500",
      monthlyChangePercent: "+8.3%",
    },
    items: [
      {
        name: "合計",
        balance: "6,000",
        previousBalance: "5,900",
        change: "+100",
      },
    ],
  };
}

describe("selectNotificationGroup", () => {
  test("default groupに一致するデータを選ぶ", () => {
    const groupA = makeGroupData("group-a", "Group A");
    const groupB = makeGroupData("group-b", "Group B");

    expect(selectNotificationGroup([groupA, groupB], groupB.group)).toBe(groupB);
  });

  test("default groupがない場合は先頭データを選ぶ", () => {
    const groupA = makeGroupData("group-a", "Group A");
    const groupB = makeGroupData("group-b", "Group B");

    expect(selectNotificationGroup([groupA, groupB], null)).toBe(groupA);
  });
});

describe("buildNotificationPayload", () => {
  test("通知用payloadにgroup dataとaccount issueを反映する", () => {
    const groupData = makeGroupData("group-a", "Group A");
    const payload = buildNotificationPayload(groupData, new Date("2026-07-15T09:00:00.000Z"));

    expect(payload.summary).toBe(groupData.summary);
    expect(payload.items).toBe(groupData.items);
    expect(payload.groupName).toBe("Group A");
    expect(payload.updatedAt).toContain("2026");
    expect(payload.accountIssues).toEqual([
      {
        name: "Account B",
        status: "updating",
        errorMessage: undefined,
      },
      {
        name: "Account C",
        status: "error",
        errorMessage: "Connection failed",
      },
    ]);
  });
});

describe("sendSuccessNotifications", () => {
  test("通知 channel の失敗を caller に返す", async () => {
    const failure = new Error("notification unavailable");
    vi.mocked(sendSlackNotification).mockRejectedValue(failure);

    await expect(
      sendSuccessNotifications([makeGroupData("group-a", "Group A")], null),
    ).rejects.toBe(failure);
    expect(sendDiscordNotification).toHaveBeenCalledTimes(1);
  });
});

describe("sendFailureNotifications", () => {
  test("reports failures from both notification channels", async () => {
    const slackFailure = new Error("Slack delivery failed");
    const discordFailure = new Error("Discord delivery failed");
    vi.mocked(sendErrorNotification).mockRejectedValueOnce(slackFailure);
    vi.mocked(sendDiscordErrorNotification).mockRejectedValueOnce(discordFailure);

    await sendFailureNotifications(new Error("crawler failed"));

    expect(captureExceptionOnce).toHaveBeenNthCalledWith(1, slackFailure);
    expect(captureExceptionOnce).toHaveBeenNthCalledWith(2, discordFailure);
  });
});

describe("sendHookFailureNotifications", () => {
  test("sends all hook failures through one notification per channel", async () => {
    const failures = [
      { fileName: "first-hook.ts", errorMessage: "first synthetic error" },
      { fileName: "second-hook.ts", errorMessage: "second synthetic error" },
    ];

    await sendHookFailureNotifications(failures);

    expect(sendHookFailureNotification).toHaveBeenCalledOnce();
    expect(sendHookFailureNotification).toHaveBeenCalledWith(failures);
    expect(sendDiscordHookFailureNotification).toHaveBeenCalledOnce();
    expect(sendDiscordHookFailureNotification).toHaveBeenCalledWith(failures);
  });

  test("captures channel delivery failures without rejecting", async () => {
    const slackFailure = new Error("Slack delivery failed");
    const discordFailure = new Error("Discord delivery failed");
    vi.mocked(sendHookFailureNotification).mockRejectedValueOnce(slackFailure);
    vi.mocked(sendDiscordHookFailureNotification).mockRejectedValueOnce(discordFailure);

    await expect(
      sendHookFailureNotifications([
        { fileName: "sample-hook.ts", errorMessage: "synthetic error" },
      ]),
    ).resolves.toBeUndefined();

    expect(captureExceptionOnce).toHaveBeenNthCalledWith(1, slackFailure);
    expect(captureExceptionOnce).toHaveBeenNthCalledWith(2, discordFailure);
  });

  test.each(["Slack", "Discord"] as const)(
    "continues sending to the other channel when %s delivery fails",
    async (failedChannel) => {
      const deliveryFailure = new Error(`${failedChannel} delivery failed`);
      if (failedChannel === "Slack") {
        vi.mocked(sendHookFailureNotification).mockRejectedValueOnce(deliveryFailure);
      } else {
        vi.mocked(sendDiscordHookFailureNotification).mockRejectedValueOnce(deliveryFailure);
      }

      await expect(
        sendHookFailureNotifications([
          { fileName: "sample-hook.ts", errorMessage: "synthetic error" },
        ]),
      ).resolves.toBeUndefined();

      expect(sendHookFailureNotification).toHaveBeenCalledOnce();
      expect(sendDiscordHookFailureNotification).toHaveBeenCalledOnce();
      expect(captureExceptionOnce).toHaveBeenCalledOnce();
      expect(captureExceptionOnce).toHaveBeenCalledWith(deliveryFailure);
    },
  );
});
