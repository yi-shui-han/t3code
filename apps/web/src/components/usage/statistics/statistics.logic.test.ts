import type { UsageRequest } from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import {
  formatMoney,
  groupRequests,
  heatLevel,
  monthCells,
  requestSeries,
  shiftMonth,
  sumRequests,
  yearWindow,
} from "./statistics.logic";

const request = (atMs: number, patch: Partial<UsageRequest> = {}): UsageRequest => ({
  atMs,
  provider: "deepseek",
  model: "m",
  totals: {
    uncachedInputTokens: 20,
    cachedInputTokens: 70,
    cacheCreationTokens: 10,
    outputTokens: 50,
    reasoningTokens: 0,
  },
  costUsd: 1,
  durationMs: 1_000,
  ...patch,
});

describe("calendar", () => {
  it("lays a month out in whole Monday-first weeks", () => {
    // 1 December 2026 is a Tuesday.
    const december = monthCells("2026-12");
    expect(december.slice(0, 2)).toEqual([null, "2026-12-01"]);
    expect(december).toHaveLength(35);
    // 1 February 2027 is a Monday, and the month is exactly four weeks.
    expect(monthCells("2027-02")).toHaveLength(28);
  });

  it("moves across years", () => {
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-05", -12)).toBe("2025-05");
  });

  it("ends the current year today", () => {
    expect(yearWindow("2026", "2026-12-29", "UTC").untilDay).toBe("2026-12-29");
    expect(yearWindow("2025", "2026-12-29", "UTC").untilDay).toBe("2025-12-31");
  });

  it("shades any use, and the peak the darkest", () => {
    expect([0, 0.001, 50, 100].map((value) => heatLevel(value, 100))).toEqual([0, 1, 4, 5]);
    expect(heatLevel(0, 0)).toBe(0);
  });
});

describe("requests", () => {
  it("leaves failed requests out of the speed but not the counts", () => {
    const failed = request(2, { failure: "overloaded", durationMs: 9_000 });
    const totals = sumRequests([request(1), failed]);
    expect(totals).toMatchObject({ requests: 2, failed: 1, averageMs: 5_000, tokensPerSecond: 50 });
    expect(totals).toMatchObject({ inputTokens: 200, cachedTokens: 140, lastAtMs: 2 });
  });

  it("knows no cost when nothing has a price", () => {
    expect(sumRequests([request(1, { costUsd: null })]).costUsd).toBeNull();
    expect(sumRequests([]).costUsd).toBe(0);
  });

  it("groups the busiest first and skips requests without a key", () => {
    const requests = [
      request(1, { endpoint: "a" }),
      request(2, { endpoint: "b" }),
      request(3, { endpoint: "b" }),
      request(4),
    ];
    expect(groupRequests(requests, ({ endpoint }) => endpoint).map(({ key }) => key)).toEqual([
      "b",
      "a",
    ]);
  });

  it("puts a request that finished after the range was picked in the last step", () => {
    const sinceMs = 1_000_000;
    const { points, minutes } = requestSeries(
      [request(sinceMs), request(sinceMs + 25 * 3_600_000)],
      24,
      sinceMs,
    );
    expect([points.length, minutes]).toEqual([48, 30]);
    expect([points[0]?.output, points.at(-1)?.output]).toEqual([50, 50]);
  });
});

describe("money", () => {
  it("converts for display and never shows a small cost as free", () => {
    expect(formatMoney(2, "CNY", "en-US")).toBe("¥14.00");
    expect(formatMoney(0.001, "USD", "en-US")).toBe("<$0.01");
  });
});
