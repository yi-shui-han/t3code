// oxlint-disable-next-line effecttsgo/node-builtin-import -- Session logs are Zstandard frames read whole, as in deepseekUsage.ts.
import * as NodeFSP from "node:fs/promises";

import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import {
  EMPTY_TOTALS,
  tokenCount,
  totalTokens,
  type UsageRequestRecord,
} from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";

import {
  asNonEmptyString,
  asNonNegativeInt,
  asRecord,
  asTimestampMs,
  decompressDeepSeekZstd,
  extractUsageObject,
  listDeepSeekSessionFiles,
} from "./deepseekUsage.ts";

function readTotals(type: string, data: Record<string, unknown>): UsageTokenTotals {
  const usage = extractUsageObject(type, data);
  if (usage === null) return EMPTY_TOTALS;
  const outputTokens = tokenCount(usage["outputTokens"]);
  return {
    uncachedInputTokens: tokenCount(usage["inputTokens"]),
    cachedInputTokens: tokenCount(usage["cacheReadTokens"]),
    cacheCreationTokens: tokenCount(usage["cacheWriteTokens"]),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(usage["reasoningTokens"])),
  };
}

function failureOf(value: unknown): string {
  const failure = asRecord(value);
  return [asNonEmptyString(failure?.["code"]), asNonEmptyString(failure?.["message"])]
    .filter(Boolean)
    .join(": ");
}

/**
 * Every model request of one DeepSeek Harness session. An attempt that did not finish is written
 * without its outcome: the retry or the end of the turn that follows says whether it failed.
 */
export function parseDeepSeekRequests(
  content: string,
  fallbackSessionId: string,
): readonly UsageRequestRecord[] {
  const requests: UsageRequestRecord[] = [];
  let sessionId = fallbackSessionId;
  let model = "";
  let endpoint = "";
  let effort = "";
  let startedAtMs: number | undefined;
  let unfinished: UsageRequestRecord | null = null;
  let answered = true;

  const request = (
    timestampMs: number,
    totals: UsageTokenTotals,
    dedupeKey: string | null,
  ): UsageRequestRecord => ({
    record: {
      provider: "deepseek",
      timestampMs,
      model,
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey,
    },
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(endpoint.length === 0 ? {} : { endpoint }),
    ...(effort.length === 0 ? {} : { effort }),
  });
  const fail = (timestampMs: number, seq: number | null, failure: string) => {
    if (model.length === 0) return;
    requests.push({
      ...(unfinished ?? request(timestampMs, EMPTY_TOTALS, `${sessionId}:${seq ?? timestampMs}`)),
      failure,
    });
    unfinished = null;
    answered = true;
  };

  for (const line of content.split("\n")) {
    if (line[0] !== "{") continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (event === null) continue;
    const type = asNonEmptyString(event["type"]);
    if (type === "session") {
      sessionId = asNonEmptyString(event["id"]) || sessionId;
      continue;
    }
    const data = asRecord(event["data"]);
    const timestampMs = asTimestampMs(event["time"]);
    if (data === null || timestampMs === null) continue;
    const seq = asNonNegativeInt(event["seq"]);

    if (type === "request/header") {
      const config = asRecord(asRecord(data["header"])?.["config"]);
      model = asNonEmptyString(config?.["model"]) || model;
      endpoint = asNonEmptyString(config?.["provider"]) || endpoint;
      effort = asNonEmptyString(config?.["reasoningEffort"]);
    } else if (type === "step/start") {
      startedAtMs = timestampMs;
      unfinished = null;
      answered = false;
    } else if (type === "llm/retry") {
      fail(timestampMs, seq, failureOf(data["failure"]));
    } else if (type === "llm/retry-started") {
      startedAtMs = timestampMs;
      unfinished = null;
      answered = false;
    } else if (type === "turn/end") {
      const reason = asRecord(data["reason"]);
      if (reason?.["kind"] === "error" && !answered) {
        fail(timestampMs, seq, failureOf(reason["error"]));
      } else if (unfinished !== null && totalTokens(unfinished.record.totals) > 0) {
        // Stopping a reply is not a failure, but its tokens were used.
        requests.push(unfinished);
      }
      unfinished = null;
      answered = true;
    } else if (type === "assistant/message" || type === "assistant/attempt") {
      const message = asRecord(data["message"]);
      const source = asRecord(message?.["source"]);
      model = asNonEmptyString(source?.["model"]) || model;
      endpoint = asNonEmptyString(source?.["provider"]) || endpoint;
      if (model.length === 0) continue;
      const protocol = asNonEmptyString(
        asRecord(asRecord(source?.["replayState"])?.["response"])?.["api"],
      );
      const stream: unknown = data["stream"];
      const firstChunkAtMs = asTimestampMs(
        asRecord(Array.isArray(stream) ? stream[0] : null)?.["time"],
      );
      const parsed: UsageRequestRecord = {
        ...request(
          timestampMs,
          readTotals(type, data),
          `${sessionId}:${asNonEmptyString(message?.["id"]) || (seq ?? timestampMs)}`,
        ),
        ...(protocol.length === 0 ? {} : { protocol }),
        ...(firstChunkAtMs === null || startedAtMs === undefined || firstChunkAtMs < startedAtMs
          ? {}
          : { firstTokenMs: firstChunkAtMs - startedAtMs }),
      };
      if (type === "assistant/attempt") {
        unfinished = parsed;
        continue;
      }
      requests.push(parsed);
      unfinished = null;
      answered = true;
    }
  }
  return requests;
}

interface CachedRequests {
  readonly size: number;
  readonly mtimeMs: number;
  readonly requests: readonly UsageRequestRecord[];
}

const requestsByPath = new Map<string, CachedRequests>();

/** Requests of the sessions under `roots` written since `sinceMs`, kept only in memory. */
export const readDeepSeekRequests = Effect.fn("deepseekRequests.read")(function* (
  roots: Iterable<string>,
  sinceMs: number,
) {
  const requests: UsageRequestRecord[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const { files } = yield* Effect.promise(() => listDeepSeekSessionFiles(root));
    for (const file of files) {
      if (file.mtimeMs < sinceMs) continue;
      seen.add(file.path);
      let cached = requestsByPath.get(file.path);
      if (cached?.size !== file.size || cached.mtimeMs !== file.mtimeMs) {
        // A session being written or removed right now is read on the next refresh.
        const buffer = yield* Effect.promise(() =>
          NodeFSP.readFile(file.path).catch((): Buffer | null => null),
        );
        if (buffer === null) continue;
        const content = file.compressed
          ? decompressDeepSeekZstd(buffer).text
          : buffer.toString("utf8");
        cached = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          requests: parseDeepSeekRequests(content, file.fallbackSessionId),
        };
        requestsByPath.set(file.path, cached);
      }
      for (const request of cached.requests) requests.push(request);
    }
  }
  for (const path of requestsByPath.keys()) if (!seen.has(path)) requestsByPath.delete(path);
  return requests;
});
