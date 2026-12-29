// The calendar and request statistics follow the design of Nyro's statistics page
// (https://github.com/Link2Link/nyro, Apache-2.0; see LICENSE.nyro).
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageBucket,
  type UsageRequest,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { mergeUsage, type MergedUsage } from "@t3tools/shared/usageMerge";

export const CURRENCIES = ["USD", "CNY"] as const;
export type Currency = (typeof CURRENCIES)[number];
/** A fixed display rate, as in Nyro. Prices stay in USD. */
export const CNY_PER_USD = 7;

export function formatMoney(usd: number, currency: Currency, locale: string): string {
  const value = currency === "CNY" ? usd * CNY_PER_USD : usd;
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    maximumFractionDigits: 2,
  });
  return value > 0 && value < 0.01 ? `<${formatter.format(0.01)}` : formatter.format(value);
}

/** Merges the environments' buckets that `keep` accepts, counting shared folders once. */
export function mergeBuckets(
  environments: readonly EnvironmentUsageStatus[],
  keep: (bucket: UsageBucket) => boolean,
): MergedUsage {
  return mergeUsage(
    environments.flatMap(({ environmentId, label, summary }) =>
      summary === null
        ? []
        : [
            {
              environmentId,
              label,
              summary: { ...summary, buckets: summary.buckets.filter(keep) },
            },
          ],
    ),
    USAGE_CONTRACT_VERSION,
  );
}

export const modelKey = (entry: { readonly provider: string; readonly model: string }) =>
  `${entry.provider}:${entry.model}`;

/** `month` is `YYYY-MM`. */
export function shiftMonth(month: string, by: number): string {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + by);
  return date.toISOString().slice(0, 7);
}

/** The month's days in Monday-first weeks, with nulls around them. */
export function monthCells(month: string): readonly (string | null)[] {
  const first = new Date(`${month}-01T00:00:00Z`);
  const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const before = (first.getUTCDay() + 6) % 7;
  return Array.from({ length: Math.ceil((before + days) / 7) * 7 }, (_, index) => {
    const day = index - before + 1;
    return day < 1 || day > days ? null : `${month}-${String(day).padStart(2, "0")}`;
  });
}

export const HEAT_LEVELS = 5;

/** 0 for nothing, else 1 to 5. The square root keeps ordinary days apart beside one huge day. */
export function heatLevel(value: number, peak: number): number {
  return value > 0 && peak > 0
    ? Math.max(1, Math.ceil(Math.sqrt(Math.min(1, value / peak)) * HEAT_LEVELS))
    : 0;
}

/** A whole year, so moving between its months needs no new scan. */
export function yearWindow(year: string, today: string, timeZone: string): UsageSummaryInput {
  const end = `${year}-12-31`;
  return {
    sinceDay: UsageDay.make(`${year}-01-01`),
    untilDay: UsageDay.make(end < today ? end : today),
    timeZone,
    resolution: "day",
  };
}

export const REQUEST_RANGES = [6, 24, 72, 168, 720] as const;
export type RequestRange = (typeof REQUEST_RANGES)[number];
const BUCKET_MINUTES: Record<RequestRange, number> = {
  6: 15,
  24: 30,
  72: 120,
  168: 240,
  720: 1440,
};

export interface RequestTotals {
  readonly requests: number;
  readonly failed: number;
  readonly averageMs: number | null;
  /** Output tokens per second of request time, including the wait for the first token. */
  readonly tokensPerSecond: number | null;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  /** Null when nothing had a price. */
  readonly costUsd: number | null;
  readonly lastAtMs: number;
}

export const inputTokens = ({ totals }: UsageRequest) =>
  totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;

export function requestSpeed(request: UsageRequest): number | null {
  return request.durationMs === undefined ||
    request.failure !== undefined ||
    request.totals.outputTokens === 0
    ? null
    : request.totals.outputTokens / (request.durationMs / 1000);
}

export function sumRequests(requests: readonly UsageRequest[]): RequestTotals {
  let failed = 0;
  let timed = 0;
  let timedMs = 0;
  let speedMs = 0;
  let speedTokens = 0;
  let input = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  let priced = false;
  let lastAtMs = 0;
  for (const request of requests) {
    if (request.failure !== undefined) failed += 1;
    if (request.durationMs !== undefined) {
      timed += 1;
      timedMs += request.durationMs;
      if (requestSpeed(request) !== null) {
        speedMs += request.durationMs;
        speedTokens += request.totals.outputTokens;
      }
    }
    input += inputTokens(request);
    cached += request.totals.cachedInputTokens;
    output += request.totals.outputTokens;
    if (request.costUsd !== null) {
      cost += request.costUsd;
      priced = true;
    }
    lastAtMs = Math.max(lastAtMs, request.atMs);
  }
  return {
    requests: requests.length,
    failed,
    averageMs: timed === 0 ? null : timedMs / timed,
    tokensPerSecond: speedMs === 0 ? null : speedTokens / (speedMs / 1000),
    inputTokens: input,
    cachedTokens: cached,
    outputTokens: output,
    costUsd: priced || requests.length === 0 ? cost : null,
    lastAtMs,
  };
}

export interface RequestGroup {
  readonly key: string;
  readonly first: UsageRequest;
  readonly totals: RequestTotals;
}

/** Groups by `keyOf`, most requests first; requests without a key are left out. */
export function groupRequests(
  requests: readonly UsageRequest[],
  keyOf: (request: UsageRequest) => string | undefined,
): readonly RequestGroup[] {
  const groups = new Map<string, UsageRequest[]>();
  for (const request of requests) {
    const key = keyOf(request);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [request]);
    else group.push(request);
  }
  return [...groups]
    .map(([key, group]) => ({ key, first: group[0]!, totals: sumRequests(group) }))
    .toSorted(
      (left, right) =>
        right.totals.requests - left.totals.requests || left.key.localeCompare(right.key),
    );
}

export interface SeriesPoint {
  readonly atMs: number;
  readonly input: number;
  readonly cached: number;
  readonly output: number;
}

export function requestSeries(
  requests: readonly UsageRequest[],
  range: RequestRange,
  sinceMs: number,
): { readonly points: readonly SeriesPoint[]; readonly minutes: number } {
  const minutes = BUCKET_MINUTES[range];
  const stepMs = minutes * 60_000;
  const points = Array.from({ length: (range * 60) / minutes }, (_, index) => ({
    atMs: sinceMs + index * stepMs,
    input: 0,
    cached: 0,
    output: 0,
  }));
  for (const request of requests) {
    // What finished after the range was picked belongs to its last step.
    const index = Math.min(points.length - 1, Math.floor((request.atMs - sinceMs) / stepMs));
    const point = points[index];
    if (point === undefined) continue;
    point.input += inputTokens(request);
    point.cached += request.totals.cachedInputTokens;
    point.output += request.totals.outputTokens;
  }
  return { points, minutes };
}

export function formatDuration(ms: number, locale: string): string {
  const seconds = ms / 1000;
  const [value, unit, digits] =
    ms < 1000
      ? ([ms, "millisecond", 0] as const)
      : seconds < 60
        ? ([seconds, "second", seconds < 10 ? 2 : 1] as const)
        : ([seconds / 60, "minute", 1] as const);
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "narrow",
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatSpeed(tokensPerSecond: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: tokensPerSecond < 100 ? 1 : 0,
  }).format(tokensPerSecond);
}
