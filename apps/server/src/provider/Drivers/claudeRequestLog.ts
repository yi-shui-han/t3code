import {
  EMPTY_TOTALS,
  parseTimestampMs,
  type UsageRecord,
  type UsageRequestLog,
  type UsageRequestLogFormat,
  type UsageRequestRecord,
} from "@t3tools/provider-core/server/usage";

import { mergeUsageCopies } from "../../usage/usageAggregation.ts";

const PROTOCOL = "anthropic-messages";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function failureOf(entry: Record<string, unknown>): string {
  const error = entry["error"];
  const nested =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const status = entry["apiErrorStatus"] ?? nested["status"];
  const reason = text(entry["apiErrorType"]) || text(error) || text(nested["type"]);
  return [typeof status === "number" ? String(status) : "", reason].filter(Boolean).join(" ");
}

/**
 * Claude Code writes one line per content block and no request start, so a request runs from the
 * last user or tool-result line before its first block to its last block.
 */
function makeClaudeRequestLog(): UsageRequestLog {
  const requests: UsageRequestRecord[] = [];
  const indexByKey = new Map<string, number>();
  let inputAtMs: number | undefined;
  let model = "";
  let effort = "";

  const fail = (entry: Record<string, unknown>, timestampMs: number) => {
    const failed = text(entry["requestedModel"]) || model;
    if (failed.length === 0) return;
    requests.push({
      record: {
        provider: "claude",
        timestampMs,
        model: failed,
        sessionId: text(entry["sessionId"]),
        totals: EMPTY_TOTALS,
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: text(entry["uuid"]) || null,
      },
      ...(inputAtMs === undefined ? {} : { startedAtMs: inputAtMs }),
      ...(effort.length === 0 ? {} : { effort }),
      protocol: PROTOCOL,
      failure: failureOf(entry),
    });
  };

  const add = (record: UsageRecord) => {
    const key = record.dedupeKey;
    const index = key === null ? undefined : indexByKey.get(key);
    const held = index === undefined ? undefined : requests[index];
    if (index !== undefined && held !== undefined) {
      const merged = mergeUsageCopies(held.record, record);
      requests[index] = {
        ...held,
        record: {
          ...merged,
          timestampMs: Math.max(held.record.timestampMs, record.timestampMs),
        },
      };
      return;
    }
    if (key !== null) indexByKey.set(key, requests.length);
    // An advisor call runs inside its executor's request, so its own time is unknown.
    const timed = key === null || !key.includes(":advisor:");
    requests.push({
      record,
      ...(timed && inputAtMs !== undefined ? { startedAtMs: inputAtMs } : {}),
      ...(timed && effort.length > 0 ? { effort } : {}),
      protocol: PROTOCOL,
    });
  };

  return {
    line(parsed, records) {
      if (typeof parsed !== "object" || parsed === null) return;
      const entry = parsed as Record<string, unknown>;
      const timestampMs = parseTimestampMs(entry["timestamp"]);
      if (timestampMs === null) return;
      if (entry["type"] === "user") {
        inputAtMs = timestampMs;
        return;
      }
      if (entry["type"] === "system") {
        if (entry["subtype"] !== "api_error") return;
        fail(entry, timestampMs);
        // Claude Code retries by itself; the next attempt starts here.
        inputAtMs = timestampMs;
        return;
      }
      if (entry["type"] !== "assistant") return;
      if (entry["isApiErrorMessage"] === true) {
        fail(entry, timestampMs);
        return;
      }
      effort = text(entry["effort"]);
      for (const record of records) add(record);
      model = records[0]?.model ?? model;
    },
    finish: () => requests,
  };
}

export const claudeRequestLog: UsageRequestLogFormat = {
  markers: ['"type":"user"', '"api_error"', '"isApiErrorMessage":true'],
  make: makeClaudeRequestLog,
};
