// oxlint-disable-next-line effecttsgo/node-builtin-import -- Writes transcript fixtures for a reader that takes paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Same fixtures.
import * as NodePath from "node:path";

import type { TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { claudeRequestLog } from "../provider/Drivers/claudeRequestLog.ts";
import { claudeUsageFormat } from "../provider/Drivers/claudeUsage.ts";
import { codexRequestLog } from "../provider/Drivers/codexRequestLog.ts";
import { codexUsageFormat } from "../provider/Drivers/codexUsage.ts";
import { makeTranscriptRequestReader, selectRequests, toUsageRequest } from "./usageRequests.ts";

let dir = "";
beforeAll(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-requests-"));
});
afterAll(() => NodeFSP.rm(dir, { recursive: true, force: true }));

const at = (seconds: number) => `2026-12-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
const ms = (seconds: number) => Date.parse(at(seconds));

async function read(
  name: string,
  lines: readonly object[],
  format: TranscriptUsageFormat<unknown>,
  log: Parameters<ReturnType<typeof makeTranscriptRequestReader>["read"]>[2],
) {
  const file = NodePath.join(dir, name);
  await NodeFSP.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return makeTranscriptRequestReader().read(file, format, log);
}

describe("Claude Code requests", () => {
  const block = (seconds: number, output: number) => ({
    type: "assistant",
    timestamp: at(seconds),
    sessionId: "s",
    requestId: "r1",
    effort: "high",
    message: { id: "m1", model: "claude-x", usage: { input_tokens: 5, output_tokens: output } },
  });

  it("joins a message's blocks and starts it at the input before it", async () => {
    const requests = await read(
      "claude.jsonl",
      [
        { type: "user", timestamp: at(1) },
        block(4, 10),
        { type: "user", timestamp: at(5) },
        block(6, 80),
      ],
      claudeUsageFormat as TranscriptUsageFormat<unknown>,
      claudeRequestLog,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ startedAtMs: ms(1), effort: "high" });
    expect(requests[0]?.record.timestampMs).toBe(ms(6));
    expect(requests[0]?.record.totals.outputTokens).toBe(80);
  });

  it("reports API errors as failed requests", async () => {
    const requests = await read(
      "claude-error.jsonl",
      [
        { type: "user", timestamp: at(1) },
        block(2, 10),
        { type: "user", timestamp: at(3) },
        {
          type: "assistant",
          timestamp: at(4),
          isApiErrorMessage: true,
          apiErrorStatus: 529,
          error: "overloaded",
          message: { model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } },
        },
      ],
      claudeUsageFormat as TranscriptUsageFormat<unknown>,
      claudeRequestLog,
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ failure: "529 overloaded", startedAtMs: ms(3) });
    expect(requests[1]?.record.model).toBe("claude-x");
  });
});

describe("Codex requests", () => {
  const tokens = (seconds: number, input: number, total: number) => ({
    type: "event_msg",
    timestamp: at(seconds),
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: input, output_tokens: 10 },
        total_token_usage: { input_tokens: total, output_tokens: 10 * (total / input) },
      },
    },
  });

  it("starts each request at the turn or the tool output before it", async () => {
    const requests = await read(
      "codex.jsonl",
      [
        {
          type: "session_meta",
          timestamp: at(0),
          payload: { id: "c", model_provider: "example" },
        },
        {
          type: "turn_context",
          timestamp: at(1),
          payload: { model: "gpt-x", effort: "medium", turn_id: "t" },
        },
        tokens(4, 100, 100),
        {
          type: "response_item",
          timestamp: at(9),
          payload: { type: "function_call_output", output: "" },
        },
        tokens(11, 100, 200),
      ],
      codexUsageFormat as TranscriptUsageFormat<unknown>,
      codexRequestLog,
    );
    expect(requests.map(({ startedAtMs }) => startedAtMs)).toEqual([ms(1), ms(9)]);
    expect(requests[0]).toMatchObject({ endpoint: "example", effort: "medium" });
  });
});

describe("selecting requests", () => {
  const request = (seconds: number, dedupeKey: string | null, failure?: string) => ({
    record: {
      provider: "claude" as const,
      timestampMs: ms(seconds),
      model: "m",
      sessionId: "s",
      totals: {
        uncachedInputTokens: 1,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard" as const,
      dedupeKey,
    },
    startedAtMs: ms(seconds) - 2 * 60 * 60 * 1000,
    ...(failure === undefined ? {} : { failure }),
  });

  it("keeps the newest, counts a forked request once and drops the rest", () => {
    const { requests, truncated } = selectRequests(
      [request(1, "old"), request(5, "a"), request(5, "a"), request(7, "b"), request(9, "c")],
      ms(2),
      2,
    );
    expect(requests.map(({ record }) => record.dedupeKey)).toEqual(["c", "b"]);
    expect(truncated).toBe(true);
  });

  it("leaves out an impossible duration and an unknown price", () => {
    const row = toUsageRequest(request(5, "a"), "m", {
      costUsd: 0,
      costSource: "unpriced",
      categoryCostUsd: null,
      speedPremiumUsd: 0,
      cacheSavingsUsd: null,
    });
    expect(row.costUsd).toBeNull();
    expect(row).not.toHaveProperty("durationMs");
  });
});
