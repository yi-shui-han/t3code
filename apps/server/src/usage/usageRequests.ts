/* oxlint-disable effecttsgo/node-builtin-import -- Streams transcripts line by line, as in usageTranscriptReader.ts. */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeReadline from "node:readline";
import * as NodeZlib from "node:zlib";

import type { UsageRequest } from "@t3tools/contracts/usage";
import type {
  TranscriptUsageFormat,
  UsageRequestLog,
  UsageRequestLogFormat,
  UsageRequestRecord,
} from "@t3tools/provider-core/server/usage";

import { mergeUsageCopies } from "./usageAggregation.ts";
import type { PricedUsageWithSavings } from "./usagePricing.ts";

/** Longer than any real request: the machine slept, or the turn waited for the user. */
const MAX_REQUEST_DURATION_MS = 60 * 60 * 1000;

/** The log of a transcript that says nothing about its requests beyond their tokens. */
function makeUntimedRequestLog(): UsageRequestLog {
  const requests: UsageRequestRecord[] = [];
  const indexByKey = new Map<string, number>();
  return {
    line(_parsed, records) {
      for (const record of records) {
        const index = record.dedupeKey === null ? undefined : indexByKey.get(record.dedupeKey);
        const held = index === undefined ? undefined : requests[index];
        if (index !== undefined && held !== undefined) {
          requests[index] = { record: mergeUsageCopies(held.record, record) };
          continue;
        }
        if (record.dedupeKey !== null) indexByKey.set(record.dedupeKey, requests.length);
        requests.push({ record });
      }
    },
    finish: () => requests,
  };
}

async function parseTranscript(
  filePath: string,
  format: TranscriptUsageFormat<unknown>,
  requestLog: UsageRequestLogFormat | undefined,
): Promise<readonly UsageRequestRecord[]> {
  const file = NodeFS.createReadStream(filePath);
  const input = filePath.endsWith(".zst") ? file.pipe(NodeZlib.createZstdDecompress()) : file;
  // A pipe does not forward the source's error, which would otherwise be thrown globally.
  file.on("error", (error) => input.destroy(error));
  const log = requestLog?.make() ?? makeUntimedRequestLog();
  const state = format.state?.initial();
  const markers = requestLog?.markers ?? [];
  try {
    for await (const line of NodeReadline.createInterface({ input, crlfDelay: Infinity })) {
      const hasUsage = format.usageMarkers.some((marker) => line.includes(marker));
      if (!hasUsage && !markers.some((marker) => line.includes(marker))) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      log.line(parsed, hasUsage ? format.parseProjected(parsed, state) : []);
    }
  } catch {
    // A transcript moved or cut off while it is read keeps what came before.
  } finally {
    file.destroy();
  }
  return log.finish();
}

interface CachedRequests {
  readonly size: number;
  readonly mtimeMs: number;
  readonly requests: readonly UsageRequestRecord[];
}

/** Reads the requests in transcripts, keeping parsed files in memory and nothing on disk. */
export function makeTranscriptRequestReader() {
  const cache = new Map<string, CachedRequests>();
  return {
    async read(
      filePath: string,
      format: TranscriptUsageFormat<unknown>,
      requestLog: UsageRequestLogFormat | undefined,
    ): Promise<readonly UsageRequestRecord[]> {
      const stat = await NodeFSP.stat(filePath).catch(() => null);
      if (stat === null) return [];
      const cached = cache.get(filePath);
      if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        return cached.requests;
      }
      const requests = await parseTranscript(filePath, format, requestLog);
      cache.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs, requests });
      return requests;
    },
    /** Forgets files the last read no longer needed. */
    keepOnly(filePaths: ReadonlySet<string>) {
      for (const filePath of cache.keys()) if (!filePaths.has(filePath)) cache.delete(filePath);
    },
  };
}

function requestKey({ record, failure }: UsageRequestRecord): string {
  const { totals } = record;
  return record.dedupeKey !== null
    ? `${record.provider}\0${record.dedupeKey}\0${failure === undefined}`
    : [
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        totals.uncachedInputTokens,
        totals.cachedInputTokens,
        totals.outputTokens,
        failure ?? "",
      ].join("\0");
}

/** The newest `limit` requests since `sinceMs`, newest first; forks and moved files repeat some. */
export function selectRequests(
  requests: Iterable<UsageRequestRecord>,
  sinceMs: number,
  limit: number,
): { readonly requests: readonly UsageRequestRecord[]; readonly truncated: boolean } {
  const byKey = new Map<string, UsageRequestRecord>();
  for (const request of requests) {
    if (request.record.timestampMs < sinceMs) continue;
    const key = requestKey(request);
    if (!byKey.has(key)) byKey.set(key, request);
  }
  const sorted = [...byKey.values()].toSorted(
    (left, right) => right.record.timestampMs - left.record.timestampMs,
  );
  return { requests: sorted.slice(0, limit), truncated: sorted.length > limit };
}

export function toUsageRequest(
  request: UsageRequestRecord,
  model: string,
  priced: PricedUsageWithSavings,
): UsageRequest {
  const { record, startedAtMs, firstTokenMs, endpoint, effort, protocol, failure } = request;
  const durationMs = startedAtMs === undefined ? 0 : record.timestampMs - startedAtMs;
  const timed = durationMs > 0 && durationMs <= MAX_REQUEST_DURATION_MS;
  return {
    atMs: record.timestampMs,
    provider: record.provider,
    model,
    totals: record.totals,
    costUsd: priced.costSource === "unpriced" ? null : priced.costUsd,
    ...(timed ? { durationMs } : {}),
    ...(timed && firstTokenMs !== undefined && firstTokenMs <= durationMs ? { firstTokenMs } : {}),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(effort === undefined ? {} : { effort }),
    ...(protocol === undefined ? {} : { protocol }),
    ...(failure === undefined ? {} : { failure: failure.slice(0, 300) }),
  };
}
