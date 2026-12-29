import { describe, expect, it } from "vite-plus/test";

import { parseDeepSeekRequests } from "./deepseekRequests.ts";

const T0 = 1_790_000_000_000;

function session(...events: readonly (readonly [type: string, at: number, data: object])[]) {
  return [
    JSON.stringify({ type: "session", id: "session-1" }),
    JSON.stringify({
      type: "request/header",
      seq: 1,
      time: T0,
      data: { header: { config: { provider: "example", model: "m", reasoningEffort: "high" } } },
    }),
    ...events.map(([type, at, data], index) =>
      JSON.stringify({ type, seq: index + 2, time: T0 + at, data }),
    ),
  ].join("\n");
}

const answer = (id: string, firstChunkAt: number) => ({
  turn: 1,
  step: 1,
  message: { id, source: { replayState: { response: { api: "anthropic-messages" } } } },
  usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 50 },
  stream: [{ type: "chunk", time: T0 + firstChunkAt }],
});

describe("parseDeepSeekRequests", () => {
  it("times a request from its step to its answer", () => {
    const [request, ...rest] = parseDeepSeekRequests(
      session(["step/start", 1_000, {}], ["assistant/message", 6_000, answer("a", 2_500)]),
      "fallback",
    );
    expect(rest).toEqual([]);
    expect(request).toMatchObject({
      startedAtMs: T0 + 1_000,
      firstTokenMs: 1_500,
      endpoint: "example",
      effort: "high",
      protocol: "anthropic-messages",
      record: { timestampMs: T0 + 6_000, sessionId: "session-1", model: "m" },
    });
    expect(request?.record.totals).toMatchObject({ cachedInputTokens: 90, outputTokens: 50 });
    expect(request).not.toHaveProperty("failure");
  });

  it("counts a retried attempt as failed and times the retry by itself", () => {
    const requests = parseDeepSeekRequests(
      session(
        ["step/start", 0, {}],
        ["assistant/attempt", 900, { stream: [] }],
        ["llm/retry", 1_000, { failure: { code: "overloaded", message: "Try again" } }],
        ["llm/retry-started", 5_000, {}],
        ["assistant/message", 7_000, answer("b", 5_400)],
      ),
      "fallback",
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ failure: "overloaded: Try again" });
    expect(requests[0]?.record.timestampMs).toBe(T0 + 900);
    expect(requests[1]).toMatchObject({ startedAtMs: T0 + 5_000, firstTokenMs: 400 });
  });

  it("reports the error that ended a turn once, and nothing for a stopped reply", () => {
    const error = { reason: { kind: "error", error: { code: "auth", message: "No key" } } };
    expect(
      parseDeepSeekRequests(
        session(["step/start", 0, {}], ["turn/end", 100, error], ["turn/end", 200, error]),
        "fallback",
      ).map((request) => request.failure),
    ).toEqual(["auth: No key"]);
    expect(
      parseDeepSeekRequests(
        session(
          ["step/start", 0, {}],
          ["assistant/attempt", 50, { stream: [] }],
          ["turn/end", 100, { reason: { kind: "aborted" } }],
        ),
        "fallback",
      ),
    ).toEqual([]);
  });
});
