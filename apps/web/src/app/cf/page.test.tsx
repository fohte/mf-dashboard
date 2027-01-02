import { describe, expect, it } from "vitest";
import PLPage from "./page";

describe("PLPage", () => {
  it("クエリの tab と year だけを引き継ぎ、groupId は受け付けない", async () => {
    const element = await PLPage({
      params: Promise.resolve({}),
      searchParams: Promise.resolve({ groupId: "group-a", tab: "transactions", year: "2025" }),
    });

    expect(element.props).toEqual({ tab: "transactions", year: "2025" });
  });
});
