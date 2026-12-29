/* oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs/promises and node:zlib for fast directory walking and multi-frame Zstandard decompression of DeepSeek Harness session logs. */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { isDeepSeekHarnessAcpInstance, type UsageTokenTotals } from "@t3tools/contracts/usage";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AcpRegistrySettings } from "../settings.ts";
import { readDeepSeekRequests } from "./deepseekRequests.ts";

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAGIC_MAX = 0x184d2a5f;

const SESSION_FILE_PATTERN = /^session(?:\.v(\d+))?\.jsonl(?:\.(zstd|zst))?$/i;

const DEEPSEEK_CACHE_FILE_NAME = "usage-deepseek-cache-v1.json";
const DEEPSEEK_CACHE_VERSION = 1 as const;
const PERSIST_DEBOUNCE_MS = 2_000;
const MAX_WALK_DEPTH = 4;

export interface ZstdFrameRange {
  readonly start: number;
  readonly end: number;
  readonly skippable?: boolean;
}

export interface ZstdFrameScan {
  readonly frames: readonly ZstdFrameRange[];
  readonly tornStart?: number;
  readonly corruptOffset?: number;
}

/**
 * Scan frame boundaries in a concatenated multi-frame Zstandard stream.
 * DeepSeek Harness appends each session event batch as an independent Zstd frame;
 * Node's one-shot `zstdDecompressSync` only decodes the first frame unless split.
 */
export function scanZstdFrames(buffer: Buffer): ZstdFrameScan {
  const frames: ZstdFrameRange[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if (magic >= ZSTD_SKIPPABLE_MAGIC_MIN && magic <= ZSTD_SKIPPABLE_MAGIC_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const frameSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + frameSize;
      if (end > buffer.length) return { frames, tornStart: start };
      frames.push({ start, end, skippable: true });
      offset = end;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      return { frames, corruptOffset: start };
    }
    offset += 4;

    if (offset >= buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      return { frames, corruptOffset: offset - 1 };
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        return { frames, corruptOffset: offset - 3 };
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }

  return { frames };
}

export function decompressDeepSeekZstd(buffer: Buffer): {
  readonly text: string;
  readonly hadError: boolean;
} {
  if (buffer.length === 0) return { text: "", hadError: false };
  const scanned = scanZstdFrames(buffer);
  let hadError = scanned.corruptOffset !== undefined;
  const chunks: Buffer[] = [];

  for (const frame of scanned.frames) {
    if (frame.skippable) continue;
    try {
      chunks.push(NodeZlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)));
    } catch {
      hadError = true;
    }
  }

  return {
    text: chunks.length === 0 ? "" : Buffer.concat(chunks).toString("utf8"),
    hadError,
  };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export function asTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  return parseTimestampMs(value);
}

export function extractUsageObject(
  type: string,
  data: Record<string, unknown>,
): Record<string, unknown> | null {
  if (type === "assistant/message") {
    const direct = asRecord(data["usage"]);
    if (direct !== null) return direct;
  }
  const stream = data["stream"];
  if (!Array.isArray(stream)) return null;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const chunk = asRecord(stream[index]);
    if (chunk?.["type"] === "usage") {
      const chunkUsage = asRecord(chunk["usage"]);
      if (chunkUsage !== null) return chunkUsage;
    }
  }
  return null;
}

/**
 * Parse DeepSeek Harness JSONL into UsageRecords (`inputTokens` is already uncached;
 * same-(turn, step) settlements replace unless `llm/retry-started` closed the slot).
 */
export function parseDeepSeekSessionJsonl(
  content: string,
  fallbackSessionId: string,
): readonly UsageRecord[] {
  let sessionId = fallbackSessionId;
  let activeModel = "";
  let lastSlot: { readonly turn: number; readonly step: number; readonly index: number } | null =
    null;
  const attemptCounts = new Map<string, number>();
  const records: UsageRecord[] = [];

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line[0] !== "{") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const event = asRecord(parsed);
    if (event === null) continue;
    const type = asNonEmptyString(event["type"]);
    if (type.length === 0) continue;

    if (type === "session") {
      const headerId = asNonEmptyString(event["id"]);
      if (headerId.length > 0) sessionId = headerId;
      continue;
    }

    const data = asRecord(event["data"]);
    if (data === null) continue;

    if (type === "request/header") {
      const header = asRecord(data["header"]);
      const config = asRecord(header?.["config"]);
      const model = asNonEmptyString(config?.["model"]);
      if (model.length > 0) activeModel = model;
      continue;
    }

    if (type === "llm/retry-started") {
      const turn = asNonNegativeInt(data["turn"]);
      const step = asNonNegativeInt(data["step"]);
      if (turn !== null && step !== null && lastSlot?.turn === turn && lastSlot.step === step) {
        lastSlot = null;
      }
      continue;
    }

    if (type !== "assistant/message" && type !== "assistant/attempt") continue;

    const usage = extractUsageObject(type, data);
    if (usage === null) continue;

    const timestampMs = asTimestampMs(event["time"]);
    if (timestampMs === null) continue;

    const message = asRecord(data["message"]);
    const source = asRecord(message?.["source"]);
    const model = asNonEmptyString(source?.["model"]) || activeModel;
    if (model.length === 0) continue;

    const outputTokens = tokenCount(usage["outputTokens"]);
    const totals: UsageTokenTotals = {
      uncachedInputTokens: tokenCount(usage["inputTokens"]),
      cachedInputTokens: tokenCount(usage["cacheReadTokens"]),
      cacheCreationTokens: tokenCount(usage["cacheWriteTokens"]),
      outputTokens,
      reasoningTokens: Math.min(outputTokens, tokenCount(usage["reasoningTokens"])),
    };
    if (totalTokens(totals) === 0) continue;

    const turn = asNonNegativeInt(data["turn"]);
    const step = asNonNegativeInt(data["step"]);
    const seq = asNonNegativeInt(event["seq"]);
    const messageId = asNonEmptyString(message?.["id"]);

    const replacesPrevious =
      turn !== null &&
      step !== null &&
      lastSlot !== null &&
      lastSlot.turn === turn &&
      lastSlot.step === step;

    let attemptOrdinal = 1;
    if (turn !== null && step !== null) {
      const slotKey = `${turn}:${step}`;
      if (replacesPrevious) {
        attemptOrdinal = attemptCounts.get(slotKey) ?? 1;
      } else {
        attemptOrdinal = (attemptCounts.get(slotKey) ?? 0) + 1;
        attemptCounts.set(slotKey, attemptOrdinal);
      }
    }

    const dedupeKey =
      messageId.length > 0
        ? `deepseek:${sessionId}:${messageId}`
        : turn !== null && step !== null
          ? `deepseek:${sessionId}:${turn}:${step}:${attemptOrdinal}`
          : seq !== null
            ? `deepseek:${sessionId}:seq:${seq}`
            : null;

    const record: UsageRecord = {
      provider: "deepseek",
      timestampMs,
      model,
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey,
    };

    if (replacesPrevious && lastSlot !== null) {
      records[lastSlot.index] = record;
    } else {
      records.push(record);
      lastSlot = turn !== null && step !== null ? { turn, step, index: records.length - 1 } : null;
    }
  }

  return records;
}

interface SessionFileCandidate {
  readonly path: string;
  readonly dir: string;
  readonly version: number;
  readonly compressed: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly fallbackSessionId: string;
}

function isPreferredCandidate(
  candidate: SessionFileCandidate,
  current: SessionFileCandidate,
): boolean {
  if (candidate.version !== current.version) return candidate.version > current.version;
  if (candidate.mtimeMs !== current.mtimeMs) return candidate.mtimeMs > current.mtimeMs;
  if (candidate.compressed !== current.compressed) return candidate.compressed;
  return candidate.path.localeCompare(current.path) < 0;
}

export async function listDeepSeekSessionFiles(rootDir: string): Promise<{
  readonly files: readonly SessionFileCandidate[];
  readonly missing: boolean;
  readonly hadError: boolean;
}> {
  let rootStat;
  try {
    rootStat = await NodeFSP.stat(rootDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { files: [], missing: true, hadError: false };
    }
    return { files: [], missing: false, hadError: true };
  }
  if (!rootStat.isDirectory()) {
    return { files: [], missing: true, hadError: false };
  }

  let hadError = false;
  const bestByDir = new Map<string, SessionFileCandidate>();

  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      hadError = true;
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) {
          await walk(fullPath, depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const match = SESSION_FILE_PATTERN.exec(entry.name);
      if (match === null) continue;

      let fileStat;
      try {
        fileStat = await NodeFSP.stat(fullPath);
      } catch {
        hadError = true;
        continue;
      }

      const candidate: SessionFileCandidate = {
        path: fullPath,
        dir,
        version: match[1] === undefined ? 0 : Number.parseInt(match[1], 10),
        compressed: match[2] !== undefined,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        fallbackSessionId: NodePath.basename(dir),
      };
      const existing = bestByDir.get(dir);
      if (existing === undefined || isPreferredCandidate(candidate, existing)) {
        bestByDir.set(dir, candidate);
      }
    }
  };

  await walk(rootDir, 0);

  const files = [...bestByDir.values()].toSorted((left, right) =>
    left.path.localeCompare(right.path),
  );
  return { files, missing: false, hadError };
}

interface CachedFileEntry {
  readonly size: number;
  readonly mtimeMs: number;
  readonly records: readonly UsageRecord[];
}

interface CachedRootScan {
  readonly scannedAtMs: number;
  readonly coveredSinceMs: number;
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly hadError: boolean;
}

const fileSnapshotCache = new Map<string, CachedFileEntry>();
const rootScanCache = new Map<string, CachedRootScan>();
const loadedStateDirs = new Set<string>();
const persistStateByDir = new Map<
  string,
  {
    dirty: boolean;
    lock: Semaphore.Semaphore;
    debounceFiber: Fiber.Fiber<void> | undefined;
    pendingPersists: Set<Fiber.Fiber<void>>;
    write: Effect.Effect<void> | undefined;
  }
>();

const decodeCacheFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

const CachedUsageRecordSchema = Schema.Struct({
  timestampMs: Schema.Number,
  model: Schema.String,
  sessionId: Schema.String,
  totals: Schema.Struct({
    uncachedInputTokens: Schema.Number,
    cachedInputTokens: Schema.Number,
    cacheCreationTokens: Schema.Number,
    outputTokens: Schema.Number,
    reasoningTokens: Schema.Number,
  }),
  dedupeKey: Schema.NullOr(Schema.String),
});

const CachedFileEntrySchema = Schema.Struct({
  size: Schema.Number,
  mtimeMs: Schema.Number,
  records: Schema.Array(CachedUsageRecordSchema),
});

const DiskCacheSchema = Schema.Struct({
  version: Schema.Literal(DEEPSEEK_CACHE_VERSION),
  files: Schema.Record(Schema.String, CachedFileEntrySchema),
});

const decodeDiskCache = Schema.decodeUnknownOption(DiskCacheSchema);
const encodeDiskCache = Schema.encodeSync(Schema.fromJsonString(DiskCacheSchema));

function getPersistState(stateDir: string) {
  let state = persistStateByDir.get(stateDir);
  if (state === undefined) {
    state = {
      dirty: false,
      lock: Semaphore.makeUnsafe(1),
      debounceFiber: undefined,
      pendingPersists: new Set(),
      write: undefined,
    };
    persistStateByDir.set(stateDir, state);
  }
  return state;
}

const loadDiskCacheForStateDir = Effect.fn("deepseekUsage.loadDiskCache")(function* (
  stateDir: string,
) {
  if (loadedStateDirs.has(stateDir)) return;
  loadedStateDirs.add(stateDir);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(stateDir, DEEPSEEK_CACHE_FILE_NAME);
  const raw = yield* fileSystem
    .readFileString(cachePath)
    .pipe(Effect.catchCause(() => Effect.succeed(null)));
  if (raw === null) return;
  const parsed = yield* decodeCacheFile(raw).pipe(Effect.catchCause(() => Effect.succeed(null)));
  if (parsed === null) return;
  const decoded = decodeDiskCache(parsed);
  if (decoded._tag === "None") return;

  for (const [filePath, entry] of Object.entries(decoded.value.files)) {
    if (fileSnapshotCache.has(filePath)) continue;
    fileSnapshotCache.set(filePath, {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      records: entry.records.map((record) => ({
        provider: "deepseek",
        timestampMs: record.timestampMs,
        model: record.model,
        sessionId: record.sessionId,
        totals: record.totals,
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: record.dedupeKey,
      })),
    });
  }
});

const schedulePersistForStateDir = Effect.fn("deepseekUsage.schedulePersist")(function* (
  stateDir: string,
  retentionCutoffMs: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const state = getPersistState(stateDir);
  const cachePath = path.join(stateDir, DEEPSEEK_CACHE_FILE_NAME);

  const persistNow = Effect.gen(function* () {
    if (!state.dirty) return;
    state.dirty = false;
    const files: Record<
      string,
      {
        readonly size: number;
        readonly mtimeMs: number;
        readonly records: readonly {
          readonly timestampMs: number;
          readonly model: string;
          readonly sessionId: string;
          readonly totals: UsageTokenTotals;
          readonly dedupeKey: string | null;
        }[];
      }
    > = {};
    for (const [filePath, entry] of fileSnapshotCache) {
      if (retentionCutoffMs > 0 && entry.mtimeMs < retentionCutoffMs) continue;
      files[filePath] = {
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        records: entry.records.map((record) => ({
          timestampMs: record.timestampMs,
          model: record.model,
          sessionId: record.sessionId,
          totals: record.totals,
          dedupeKey: record.dedupeKey,
        })),
      };
    }
    const contents = encodeDiskCache({ version: DEEPSEEK_CACHE_VERSION, files });
    yield* writeFileStringAtomically({ filePath: cachePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() =>
        Effect.sync(() => {
          state.dirty = true;
        }),
      ),
    );
  }).pipe(state.lock.withPermit);

  state.write = persistNow;
  state.dirty = true;
  if (state.debounceFiber !== undefined) return;

  const trackPersist = (effect: Effect.Effect<void>) =>
    Effect.forkDetach(effect).pipe(
      Effect.map((fiber) => {
        state.pendingPersists.add(fiber);
        fiber.addObserver(() => state.pendingPersists.delete(fiber));
        return fiber;
      }),
    );

  state.debounceFiber = yield* Effect.forkDetach(
    Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.debounceFiber = undefined;
        }),
      ),
      Effect.andThen(trackPersist(persistNow)),
      Effect.asVoid,
    ),
  );
});

const awaitDeepSeekUsageCachePersisted = (stateDir: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const state = persistStateByDir.get(stateDir);
    if (state === undefined) return Effect.void;
    const waiting = state.debounceFiber;
    state.debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...state.pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          state.dirty && state.write !== undefined ? state.write : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });

export function clearDeepSeekUsageCaches(): void {
  fileSnapshotCache.clear();
  rootScanCache.clear();
  loadedStateDirs.clear();
  persistStateByDir.clear();
}

export interface DeepSeekUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly hadError: boolean;
}

export const readDeepSeekUsageDir = Effect.fn("deepseekUsage.readDir")(function* (
  sessionsDir: string,
  windowStartMs: number,
  retentionCutoffMs: number,
  options?: { readonly stateDir?: string },
): Effect.fn.Return<DeepSeekUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const {
    files: candidates,
    missing,
    hadError: walkError,
  } = yield* Effect.promise(() => listDeepSeekSessionFiles(sessionsDir));
  if (missing && !walkError) {
    const nowMs = yield* Clock.currentTimeMillis;
    rootScanCache.set(sessionsDir, {
      scannedAtMs: nowMs,
      coveredSinceMs: windowStartMs,
      files: [],
      missing: true,
      hadError: false,
    });
    return { files: [], missing: true, hadError: false };
  }

  let hadError = walkError;
  let cacheChanged = false;
  const parsedFiles: Array<{ readonly path: string; readonly records: readonly UsageRecord[] }> =
    [];

  for (const candidate of candidates) {
    if (candidate.mtimeMs < windowStartMs) {
      continue;
    }

    const cached = fileSnapshotCache.get(candidate.path);
    if (
      cached !== undefined &&
      cached.size === candidate.size &&
      cached.mtimeMs === candidate.mtimeMs
    ) {
      const inWindow = cached.records.filter((record) => record.timestampMs >= windowStartMs);
      if (inWindow.length > 0) {
        parsedFiles.push({ path: candidate.path, records: inWindow });
      }
      continue;
    }

    const readResult = yield* Effect.promise(async () => {
      try {
        const buffer = await NodeFSP.readFile(candidate.path);
        if (candidate.compressed) {
          const decompressed = decompressDeepSeekZstd(buffer);
          return {
            text: decompressed.text,
            hadError: decompressed.hadError,
            failed: false,
          };
        }
        return {
          text: buffer.toString("utf8"),
          hadError: false,
          failed: false,
        };
      } catch {
        return { text: "", hadError: true, failed: true };
      }
    });

    if (readResult.hadError) hadError = true;
    if (readResult.failed) continue;

    const records = parseDeepSeekSessionJsonl(readResult.text, candidate.fallbackSessionId);
    if (!readResult.hadError) {
      fileSnapshotCache.set(candidate.path, {
        size: candidate.size,
        mtimeMs: candidate.mtimeMs,
        records,
      });
      cacheChanged = true;
    }

    const inWindow = records.filter((record) => record.timestampMs >= windowStartMs);
    if (inWindow.length > 0) {
      parsedFiles.push({ path: candidate.path, records: inWindow });
    }
  }

  const nowMs = yield* Clock.currentTimeMillis;
  if (!hadError) {
    rootScanCache.set(sessionsDir, {
      scannedAtMs: nowMs,
      coveredSinceMs: windowStartMs,
      files: parsedFiles,
      missing: false,
      hadError: false,
    });
  }

  if (cacheChanged && options?.stateDir !== undefined) {
    yield* schedulePersistForStateDir(options.stateDir, retentionCutoffMs);
  }

  return { files: parsedFiles, missing: false, hadError };
});

const resolveDeepSeekSessionsDirs = Effect.fn("deepseekUsage.resolveSessionsDirs")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const configured = environment["DSH_HOME"]?.trim();
  const baseDir =
    configured && configured.length > 0 ? configured : path.join(homeDirectory, ".dsh");
  const resolved = path.resolve(expandHomePath(baseDir, homeDirectory), "sessions");
  const canonical = yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  return [canonical] as const;
});

export type DeepSeekUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const deepSeekUsageReader: ProviderUsageReader<AcpRegistrySettings, DeepSeekUsageReaderEnv> =
  {
    kind: "scan",
    provider: "deepseek",
    matchesInstance: (instance) =>
      isDeepSeekHarnessAcpInstance({
        instanceId: instance.instanceId,
        displayName: instance.displayName,
        config: instance.config,
      }),
    awaitPersisted: awaitDeepSeekUsageCachePersisted,
    readRequests: Effect.fn("deepSeekUsageReader.readRequests")(function* ({ instances, sinceMs }) {
      const roots = yield* Effect.forEach(instances, ({ environment }) =>
        resolveDeepSeekSessionsDirs(environment),
      );
      return yield* readDeepSeekRequests(new Set(roots.flat()), sinceMs);
    }),
    scan: Effect.fn("deepSeekUsageReader.scan")(function* ({
      instances,
      windowStartMs,
      retentionCutoffMs,
      fromMemory,
      maxStaleMs,
      stateDir,
    }) {
      if (instances.length === 0) return [];
      if (stateDir !== undefined) yield* loadDiskCacheForStateDir(stateDir);
      const path = yield* Path.Path;
      const roots = new Set<string>();
      for (const instance of instances) {
        for (const root of yield* resolveDeepSeekSessionsDirs(instance.environment)) {
          roots.add(root);
        }
      }

      const filterFiles = (
        files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[],
      ) =>
        files
          .map((file) => ({
            path: file.path,
            records: file.records.filter((record) => record.timestampMs >= windowStartMs),
          }))
          .filter((file) => file.records.length > 0);

      const nowMs = yield* Clock.currentTimeMillis;

      return yield* Effect.forEach(
        roots,
        (dir) =>
          Effect.gen(function* () {
            const cachedRoot = rootScanCache.get(dir);
            if (
              maxStaleMs !== undefined &&
              maxStaleMs > 0 &&
              cachedRoot !== undefined &&
              cachedRoot.coveredSinceMs <= windowStartMs &&
              nowMs - cachedRoot.scannedAtMs <= maxStaleMs
            ) {
              return {
                dir,
                files:
                  cachedRoot.missing && !cachedRoot.hadError ? null : filterFiles(cachedRoot.files),
                status: cachedRoot.hadError ? ("partial" as const) : ("ok" as const),
                ...(cachedRoot.hadError
                  ? { message: "Some DeepSeek Harness history could not be read." }
                  : {}),
              };
            }

            if (fromMemory === true) {
              if (cachedRoot !== undefined && cachedRoot.coveredSinceMs <= windowStartMs) {
                const filtered =
                  cachedRoot.missing && !cachedRoot.hadError ? null : filterFiles(cachedRoot.files);
                return {
                  dir,
                  files: filtered,
                  status: cachedRoot.hadError ? ("partial" as const) : ("ok" as const),
                  ...(cachedRoot.hadError
                    ? { message: "Some DeepSeek Harness history could not be read." }
                    : {}),
                  ...(filtered !== null && filtered.length > 0
                    ? { refreshing: true as const }
                    : {}),
                };
              }

              const prefix = `${dir}${path.sep}`;
              const diskFiles: Array<{
                readonly path: string;
                readonly records: readonly UsageRecord[];
              }> = [];
              for (const [filePath, entry] of fileSnapshotCache) {
                if (!filePath.startsWith(prefix)) continue;
                const inWindow = entry.records.filter(
                  (record) => record.timestampMs >= windowStartMs,
                );
                if (inWindow.length > 0) {
                  diskFiles.push({ path: filePath, records: inWindow });
                }
              }
              if (diskFiles.length > 0) {
                diskFiles.sort((left, right) => left.path.localeCompare(right.path));
                return {
                  dir,
                  files: diskFiles,
                  status: "ok" as const,
                  refreshing: true as const,
                };
              }
            }

            const result = yield* readDeepSeekUsageDir(
              dir,
              windowStartMs,
              retentionCutoffMs,
              stateDir === undefined ? undefined : { stateDir },
            );
            return {
              dir,
              files: result.missing && !result.hadError ? null : result.files,
              status: result.hadError ? ("partial" as const) : ("ok" as const),
              ...(result.hadError
                ? { message: "Some DeepSeek Harness history could not be read." }
                : {}),
            };
          }),
        { concurrency: "unbounded" },
      );
    }),
  };
