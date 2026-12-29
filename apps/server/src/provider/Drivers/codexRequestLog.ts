import {
  EMPTY_TOTALS,
  parseTimestampMs,
  type UsageRequestLog,
  type UsageRequestLogFormat,
  type UsageRequestRecord,
} from "@t3tools/provider-core/server/usage";

const PROTOCOL = "openai-responses";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Codex logs when usage arrives, not when a request starts, so a request runs from the last thing
 * sent to the model: the turn's start, the user's message, a tool's output, or the request before.
 */
function makeCodexRequestLog(): UsageRequestLog {
  const requests: UsageRequestRecord[] = [];
  let startedAtMs: number | undefined;
  let endpoint = "";
  let effort = "";
  let model = "";
  let sessionId = "";

  const details = () => ({
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(endpoint.length === 0 ? {} : { endpoint }),
    ...(effort.length === 0 ? {} : { effort }),
    protocol: PROTOCOL,
  });

  return {
    line(parsed, records) {
      if (typeof parsed !== "object" || parsed === null) return;
      const entry = parsed as Record<string, unknown>;
      const payload = entry["payload"];
      const timestampMs = parseTimestampMs(entry["timestamp"]);
      if (typeof payload !== "object" || payload === null || timestampMs === null) return;
      const data = payload as Record<string, unknown>;
      const kind = text(data["type"]);

      if (records.length > 0) {
        for (const record of records) requests.push({ record, ...details() });
        startedAtMs = timestampMs;
        return;
      }
      if (entry["type"] === "session_meta") {
        // Copied parent metadata follows the session's own.
        if (sessionId.length > 0) return;
        sessionId = text(data["id"]) || text(data["session_id"]);
        endpoint = text(data["model_provider"]);
        return;
      }
      if (entry["type"] === "turn_context") {
        model = text(data["model"]) || model;
        effort = text(data["effort"]);
        startedAtMs = timestampMs;
        return;
      }
      if (entry["type"] === "event_msg" && kind === "error") {
        if (model.length === 0) return;
        requests.push({
          record: {
            provider: "codex",
            timestampMs,
            model,
            sessionId,
            totals: EMPTY_TOTALS,
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: null,
          },
          ...details(),
          failure: text(data["message"]),
        });
        startedAtMs = timestampMs;
        return;
      }
      if (kind === "user_message" || kind === "task_started" || kind.endsWith("_output")) {
        startedAtMs = timestampMs;
      }
    },
    finish: () => requests,
  };
}

export const codexRequestLog: UsageRequestLogFormat = {
  markers: ['_output"', '"user_message"', '"task_started"', '"type":"error"'],
  make: makeCodexRequestLog,
};
