/* oxlint-disable effecttsgo/node-builtin-import -- Compresses test Zstandard fixtures via node:zlib and writes temp files. */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import {
  clearDeepSeekUsageCaches,
  decompressDeepSeekZstd,
  deepSeekUsageReader,
  parseDeepSeekSessionJsonl,
  readDeepSeekUsageDir,
  scanZstdFrames,
} from "./deepseekUsage.ts";

const decodeAcpSettings = Schema.decodeSync(AcpRegistrySettings);

function zstdFrame(lines: readonly object[]): Buffer {
  const payload = Buffer.from(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return NodeZlib.zstdCompressSync(payload, {
    params: { [NodeZlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

describe("deepseekUsage", () => {
  afterEach(() => {
    clearDeepSeekUsageCaches();
  });

  it("scans and decompresses concatenated multi-frame Zstandard streams and tolerates a torn final frame", () => {
    const frame1 = zstdFrame([{ type: "session", version: 4, id: "sess-1" }]);
    const frame2 = zstdFrame([
      {
        type: "assistant/message",
        seq: 2,
        time: 1_796_550_124_805,
        data: {
          turn: 1,
          step: 1,
          message: { id: "m-1", source: { model: "deepseek-flash" } },
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 },
        },
      },
    ]);
    const tornTail = frame2.subarray(0, Math.max(4, Math.floor(frame2.length / 2)));
    const combined = Buffer.concat([frame1, frame2, tornTail]);

    const scan = scanZstdFrames(combined);
    expect(scan.frames).toHaveLength(2);
    expect(scan.tornStart).toBe(frame1.length + frame2.length);
    expect(scan.corruptOffset).toBeUndefined();

    const decompressed = decompressDeepSeekZstd(combined);
    expect(decompressed.hadError).toBe(false);
    const records = parseDeepSeekSessionJsonl(decompressed.text, "fallback");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "deepseek",
      sessionId: "sess-1",
      model: "deepseek-flash",
      timestampMs: 1_796_550_124_805,
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 50,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 0,
      },
      dedupeKey: "deepseek:sess-1:m-1",
    });
  });

  it("handles fallback model, stream usage chunks, same-step replacement, and retry accounting", () => {
    const jsonl = [
      JSON.stringify({ type: "session", version: 4, id: "sess-retry" }),
      JSON.stringify({
        type: "request/header",
        time: 1_796_550_100_000,
        data: { header: { config: { provider: "custom-gpt", model: "gpt-6.2-sol" } } },
      }),
      // First attempt for turn 1, step 1
      JSON.stringify({
        type: "assistant/attempt",
        seq: 10,
        time: 1_796_550_101_000,
        data: {
          turn: 1,
          step: 1,
          stream: [
            {
              type: "usage",
              usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 100 },
            },
          ],
        },
      }),
      // Final settlement for same (turn 1, step 1) without retry replaces the attempt above
      JSON.stringify({
        type: "assistant/message",
        seq: 11,
        time: 1_796_550_102_000,
        data: {
          turn: 1,
          step: 1,
          message: { id: "msg-final-1", source: { model: "gpt-6.2-sol" } },
          usage: {
            inputTokens: 250,
            outputTokens: 40,
            cacheReadTokens: 120,
            cacheWriteTokens: 30,
            reasoningTokens: 15,
          },
        },
      }),
      // Explicit retry closes the replacement slot so the retried call adds to totals
      JSON.stringify({
        type: "llm/retry-started",
        seq: 12,
        time: 1_796_550_103_000,
        data: { turn: 1, step: 1 },
      }),
      JSON.stringify({
        type: "assistant/attempt",
        seq: 13,
        time: 1_796_550_104_000,
        data: {
          turn: 1,
          step: 1,
          stream: [
            {
              type: "usage",
              usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 0 },
            },
          ],
        },
      }),
    ].join("\n");

    const records = parseDeepSeekSessionJsonl(jsonl, "fallback");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      model: "gpt-6.2-sol",
      totals: {
        uncachedInputTokens: 250,
        cachedInputTokens: 120,
        cacheCreationTokens: 30,
        outputTokens: 40,
        reasoningTokens: 15,
      },
      dedupeKey: "deepseek:sess-retry:msg-final-1",
    });
    expect(records[1]).toMatchObject({
      model: "gpt-6.2-sol",
      totals: {
        uncachedInputTokens: 300,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
      },
      dedupeKey: "deepseek:sess-retry:1:1:2",
    });
  });

  it("matches DeepSeek Harness ACP instances and excludes unrelated ACP agents", () => {
    expect(
      deepSeekUsageReader.matchesInstance?.({
        instanceId: ProviderInstanceId.make("acpRegistry_deepseek_harness"),
        displayName: "DeepSeek Harness",
        config: decodeAcpSettings({
          source: "local",
          commandPath: "F:\\software\\deepseek\\DeepSeek Harness.exe",
          commandArgs: [
            "--expose-internals",
            "F:\\software\\deepseek\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js",
            "--profile",
            "acp",
          ],
        }),
        environment: {},
        configured: true,
      }),
    ).toBe(true);

    expect(
      deepSeekUsageReader.matchesInstance?.({
        instanceId: ProviderInstanceId.make("acpRegistry_custom"),
        config: decodeAcpSettings({ source: "local", commandPath: "/usr/local/bin/dsh" }),
        environment: {},
        configured: true,
      }),
    ).toBe(true);

    expect(
      deepSeekUsageReader.matchesInstance?.({
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        displayName: "Devin",
        config: decodeAcpSettings({ source: "registry", agentId: "devin" }),
        environment: {},
        configured: true,
      }),
    ).toBe(false);
  });

  it.effect("prefers session.v4.jsonl.zstd over legacy session.jsonl.zstd and persists cache", () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-dsh-usage-")),
      );
      try {
        const dshHome = NodePath.join(tempRoot, ".dsh");
        const stateDir = NodePath.join(tempRoot, "state");
        const sessionDir = NodePath.join(dshHome, "sessions", "--F-AI--", "session-abc");
        yield* Effect.promise(() => NodeFSP.mkdir(sessionDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        const timestampMs = Date.parse("2026-08-02T12:00:00Z");
        const legacyFrame = zstdFrame([
          { type: "session", version: 2, id: "session-abc" },
          {
            type: "assistant/message",
            seq: 1,
            time: timestampMs,
            data: {
              turn: 1,
              step: 1,
              message: { id: "legacy-msg", source: { model: "deepseek-flash" } },
              usage: { inputTokens: 999, outputTokens: 999 },
            },
          },
        ]);
        const v4Frame = Buffer.concat([
          zstdFrame([{ type: "session", version: 4, id: "session-abc" }]),
          zstdFrame([
            {
              type: "assistant/message",
              seq: 2,
              time: timestampMs,
              data: {
                turn: 1,
                step: 1,
                message: { id: "v4-msg", source: { model: "claude-opus-5-5" } },
                usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 4500 },
              },
            },
          ]),
        ]);

        const legacyPath = NodePath.join(sessionDir, "session.jsonl.zstd");
        const v4Path = NodePath.join(sessionDir, "session.v4.jsonl.zstd");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(legacyPath, legacyFrame);
          await NodeFSP.writeFile(v4Path, v4Frame);
          await NodeFSP.utimes(legacyPath, timestampMs / 1000, timestampMs / 1000);
          await NodeFSP.utimes(v4Path, timestampMs / 1000, timestampMs / 1000);
        });

        const result = yield* readDeepSeekUsageDir(
          NodePath.join(dshHome, "sessions"),
          timestampMs - 3_600_000,
          0,
          { stateDir },
        );
        expect(result.missing).toBe(false);
        expect(result.hadError).toBe(false);
        expect(result.files).toHaveLength(1);
        expect(result.files[0]?.path).toContain("session.v4.jsonl.zstd");
        expect(result.files[0]?.records).toHaveLength(1);
        expect(result.files[0]?.records[0]).toMatchObject({
          provider: "deepseek",
          model: "claude-opus-5-5",
          totals: {
            uncachedInputTokens: 1200,
            cachedInputTokens: 4500,
            outputTokens: 300,
          },
        });

        // Flush cache to disk, clear in-memory caches, and verify fromMemory reload
        if (deepSeekUsageReader.kind === "scan" && deepSeekUsageReader.awaitPersisted) {
          yield* deepSeekUsageReader.awaitPersisted(stateDir);
        }
        clearDeepSeekUsageCaches();

        if (deepSeekUsageReader.kind !== "scan") {
          throw new Error("Expected scan reader");
        }
        const fromDisk = yield* deepSeekUsageReader.scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("acpRegistry_deepseek_harness"),
              displayName: "DeepSeek Harness",
              config: decodeAcpSettings({ source: "local", commandPath: "dsh" }),
              environment: { DSH_HOME: dshHome },
              configured: true,
            },
          ],
          settings: {} as never,
          windowStartMs: timestampMs - 3_600_000,
          retentionCutoffMs: 0,
          awaitRefresh: false,
          fromMemory: true,
          stateDir,
        });
        expect(fromDisk).toHaveLength(1);
        expect(fromDisk[0]?.refreshing).toBe(true);
        expect(fromDisk[0]?.files?.[0]?.records).toHaveLength(1);
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.HomeDirectory, NodeOS.homedir()),
        ),
      ),
    ),
  );
});
