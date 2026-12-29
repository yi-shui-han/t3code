// oxlint-disable effecttsgo/node-builtin-import -- Reads conversation stores with node:sqlite, as in antigravityUsageReader.ts.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  EMPTY_TOTALS,
  type UsageRecord,
  type UsageRequestRecord,
} from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  antigravityModelName,
  bytesAt,
  fields,
  nested,
  numberAt,
  textAt,
  timestamp,
} from "./antigravityUsageReader.ts";

// Field numbers come from the message definitions embedded in the public agy binary:
// exa.cortex_pb.CortexStepGeneratorMetadata, ChatModelMetadata, RetryInfo and ModelUsageStats.
const GENERATION = { chatModel: 1, stepIndices: 2 } as const;
const CHAT_MODEL = {
  model: 3,
  usage: 4,
  timeToFirstToken: 11,
  streamingDuration: 12,
  attempts: 17,
  responseModel: 19,
  displayName: 21,
} as const;
const ATTEMPT = { usage: 2, error: 3 } as const;
const USAGE = { apiProvider: 6, tokens: [2, 3, 4, 5, 9, 10], ids: [11, 12, 7] } as const;

const GENERATION_FIELDS: ReadonlySet<number> = new Set(Object.values(GENERATION));
const CHAT_MODEL_FIELDS: ReadonlySet<number> = new Set(Object.values(CHAT_MODEL));
const STEP_CREATED_AT_FIELDS: ReadonlySet<number> = new Set([1]);

/** The step type of a failed attempt; it carries the time the attempt itself lacks. */
const ERROR_STEP_TYPE = 17;

/** exa.codeium_common_pb.APIProvider. */
const PROTOCOLS: Record<number, string> = {
  3: "google-vertex",
  24: "google-gemini",
  26: "anthropic-vertex",
  30: "google-evergreen",
  31: "openai-vertex",
  32: "openai-responses-vertex",
};

const PAGE_ROWS = 16;

type Fields = ReturnType<typeof fields>;

/** What a store says about a request besides its usage. */
interface RequestDetails extends Omit<UsageRequestRecord, "record" | "startedAtMs"> {
  readonly durationMs?: number;
}

interface StoreRequests {
  /** By the same keys usage records are deduplicated with. */
  readonly details: ReadonlyMap<string, RequestDetails>;
  /** Attempts that failed before using any tokens, which the usage scan leaves out. */
  readonly failures: readonly UsageRequestRecord[];
}

interface Generation {
  readonly idx: number;
  readonly modelId: number;
  readonly model: string;
  readonly displayName: string;
  readonly firstStep: number | undefined;
  readonly usage: Fields;
  readonly timing: Pick<RequestDetails, "durationMs" | "firstTokenMs">;
  readonly attempts: readonly { readonly usage: Fields; readonly error: string }[];
}

function readDurationMs(value: Fields): number {
  return numberAt(value, 1) * 1000 + Math.floor(numberAt(value, 2) / 1_000_000);
}

/** The first value of a repeated integer field, packed or not. */
function firstInteger(value: Fields, key: number): number | undefined {
  const entry = value.get(key)?.[0];
  if (!(entry instanceof Uint8Array)) return typeof entry === "number" ? entry : undefined;
  let result = 0;
  for (const [index, byte] of entry.entries()) {
    result += (byte & 127) * 128 ** index;
    if (byte < 128) return result;
  }
  return undefined;
}

function parseGeneration(idx: number, data: Uint8Array): Generation {
  const root = fields(data, GENERATION_FIELDS);
  const chat = nested(root, GENERATION.chatModel, CHAT_MODEL_FIELDS);
  const firstTokenMs = readDurationMs(nested(chat, CHAT_MODEL.timeToFirstToken));
  const streamingMs = readDurationMs(nested(chat, CHAT_MODEL.streamingDuration));
  return {
    idx,
    modelId: numberAt(chat, CHAT_MODEL.model),
    model: antigravityModelName(textAt(chat, CHAT_MODEL.responseModel)),
    displayName: textAt(chat, CHAT_MODEL.displayName),
    firstStep: firstInteger(root, GENERATION.stepIndices),
    usage: nested(chat, CHAT_MODEL.usage),
    // Streaming starts at the first token, so a request lasts for both.
    timing: firstTokenMs > 0 ? { durationMs: firstTokenMs + streamingMs, firstTokenMs } : {},
    attempts: (chat.get(CHAT_MODEL.attempts) ?? []).flatMap((attempt) => {
      if (!(attempt instanceof Uint8Array)) return [];
      const parsed = fields(attempt);
      return [{ usage: nested(parsed, ATTEMPT.usage), error: textAt(parsed, ATTEMPT.error) }];
    }),
  };
}

const hasTokens = (usage: Fields) => USAGE.tokens.some((key) => numberAt(usage, key) > 0);

const usageKeys = (usage: Fields) =>
  USAGE.ids.flatMap((key) => {
    const id = textAt(usage, key);
    return id ? [`antigravity:${key}:${id}`] : [];
  });

const EFFORT =
  /^(.+?)[\s-]*\(?\b((?:x|extra[\s-])?high|medium|(?:extra[\s-])?low|minimal|max)\)?$/i;

/** Splits "Gemini 4 Neon (XHigh)" or "gemini-3.8-flash-high" into its model and effort. */
function splitEffort(name: string): { readonly model: string; readonly effort: string } {
  const match = EFFORT.exec(name);
  if (match === null) return { model: name, effort: "" };
  const effort = match[2]!.toLowerCase().replace(/^extra[\s-]high$/, "xhigh");
  return { model: match[1]!, effort: effort.replace(/\s/, "-") };
}

/** Joins each generation with the error steps its failed attempts left behind. */
function storeRequests(
  sessionId: string,
  generations: readonly Generation[],
  errorSteps: readonly { readonly idx: number; readonly atMs: number }[],
): StoreRequests {
  const details = new Map<string, RequestDetails>();
  const failures: UsageRequestRecord[] = [];
  // A failed request often records neither the model's name nor its API, so both come from the
  // requests of the same model that were answered.
  const models = new Map<number, string>();
  const apiProviders = new Map<number, number>();
  for (const { modelId, model, usage } of generations) {
    if (model) models.set(modelId, model);
    const apiProvider = numberAt(usage, USAGE.apiProvider);
    if (apiProvider > 0) apiProviders.set(modelId, apiProvider);
  }

  let nextError = 0;
  for (const [position, generation] of generations.entries()) {
    const { usage, attempts, firstStep } = generation;
    const named = splitEffort(generation.displayName);
    const effort = named.effort || splitEffort(generation.model).effort;
    const model =
      generation.model || models.get(generation.modelId) || antigravityModelName(named.model);
    const describe = (attempt: Fields): RequestDetails => {
      const protocol =
        PROTOCOLS[
          numberAt(attempt, USAGE.apiProvider) || (apiProviders.get(generation.modelId) ?? 0)
        ];
      return {
        ...(effort ? { effort } : {}),
        ...(protocol === undefined ? {} : { protocol }),
      };
    };
    for (const key of usageKeys(usage)) {
      details.set(key, { ...describe(usage), ...generation.timing });
    }

    // The errors of a request that then succeeded come before its first step. The errors of one
    // that did not come before the next request that got an answer.
    const answeredBy =
      attempts.at(-1)?.error === ""
        ? generation
        : generations.slice(position + 1).find((next) => next.firstStep !== undefined);
    const limit = answeredBy?.firstStep ?? Number.POSITIVE_INFINITY;
    for (const [attemptIndex, attempt] of attempts.entries()) {
      if (attempt.error === "") continue;
      const step = errorSteps[nextError];
      const failedAtMs = step !== undefined && step.idx < limit ? step.atMs : undefined;
      if (failedAtMs !== undefined) nextError += 1;
      if (hasTokens(attempt.usage)) {
        for (const key of usageKeys(attempt.usage)) {
          const known = details.get(key) ?? describe(attempt.usage);
          details.set(key, { ...known, failure: attempt.error });
        }
      } else if (failedAtMs !== undefined && model) {
        failures.push({
          record: {
            provider: "antigravity",
            timestampMs: failedAtMs,
            model,
            sessionId,
            totals: EMPTY_TOTALS,
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: `antigravity:${sessionId}:failed:${generation.idx}:${attemptIndex}`,
          },
          ...describe(attempt.usage),
          failure: attempt.error,
        });
      }
    }
    // Error steps that match no attempt must not shift the times of later failures.
    if (firstStep !== undefined) {
      while ((errorSteps[nextError]?.idx ?? Number.POSITIVE_INFINITY) < firstStep) nextError += 1;
    }
  }
  return { details, failures };
}

class AntigravityStoreReadError extends Schema.TaggedError<AntigravityStoreReadError>()(
  "AntigravityStoreReadError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

const trySync = <A>(evaluate: () => A) =>
  Effect.try({
    try: evaluate,
    catch: (cause) => new AntigravityStoreReadError({ cause }),
  });

const readStore = Effect.fn("antigravityRequests.readStore")(function* (path: string) {
  return yield* Effect.acquireUseRelease(
    trySync(() => new NodeSqlite.DatabaseSync(path, { readOnly: true, allowExtension: false })),
    (db) =>
      Effect.gen(function* () {
        yield* trySync(() => db.exec("PRAGMA busy_timeout = 100"));
        const generations: Generation[] = [];
        let lastRow = -1;
        let count = PAGE_ROWS;
        while (count === PAGE_ROWS) {
          count = yield* trySync(() => {
            const rows = db
              .prepare(
                "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
              )
              .all(lastRow, PAGE_ROWS);
            for (const { row_id: rowId, idx, data } of rows) {
              lastRow = Number(rowId);
              if (!(data instanceof Uint8Array)) continue;
              try {
                generations.push(parseGeneration(Number(idx), data));
              } catch {
                // One request that cannot be decoded does not hide the rest.
              }
            }
            return rows.length;
          });
          yield* Effect.yieldNow;
        }
        // Older stores have no step types, so their failed attempts have no known time.
        const errorSteps = yield* trySync(() =>
          db
            .prepare("SELECT idx, metadata FROM steps WHERE step_type = ? ORDER BY idx")
            .all(ERROR_STEP_TYPE)
            .flatMap(({ idx, metadata }) => {
              if (!(metadata instanceof Uint8Array)) return [];
              const createdAt = bytesAt(fields(metadata, STEP_CREATED_AT_FIELDS), 1);
              const atMs = createdAt === undefined ? null : timestamp(fields(createdAt));
              return atMs === null ? [] : [{ idx: Number(idx), atMs }];
            }),
        ).pipe(Effect.orElseSucceed((): { idx: number; atMs: number }[] => []));
        return storeRequests(
          NodePath.basename(path, ".db"),
          generations.toSorted((left, right) => left.idx - right.idx),
          errorSteps,
        );
      }),
    (db) => Effect.sync(() => db.close()),
  );
});

/** Identifies the content of a store and its write-ahead log, which holds the newest rows. */
async function statStore(path: string) {
  const [store, wal] = await Promise.all([
    NodeFSP.stat(path).catch(() => null),
    NodeFSP.stat(`${path}-wal`).catch(() => null),
  ]);
  if (store === null) return null;
  // Reading a store leaves an empty log behind, which holds nothing new.
  const log = wal !== null && wal.size > 0 ? wal : null;
  return {
    mtimeMs: Math.max(store.mtimeMs, log?.mtimeMs ?? 0),
    fingerprint: `${store.size}:${store.mtimeMs}/${log === null ? "-" : `${log.size}:${log.mtimeMs}`}`,
  };
}

interface CachedStore {
  readonly fingerprint: string;
  readonly requests: StoreRequests;
}

const storesByPath = new Map<string, CachedStore>();

/**
 * Adds times, effort, protocol and failures to the usage read from these stores. The details stay
 * in memory; a store that was deleted or cannot be read keeps its requests without them.
 */
export const readAntigravityRequests = Effect.fn("antigravityRequests.read")(function* (
  files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[],
  sinceMs: number,
) {
  const details = new Map<string, RequestDetails>();
  const requests: UsageRequestRecord[] = [];
  const seen = new Set<string>();
  for (const { path } of files) {
    const stat = yield* Effect.promise(() => statStore(path));
    if (stat === null || stat.mtimeMs < sinceMs) continue;
    seen.add(path);
    let stored = storesByPath.get(path);
    if (stored?.fingerprint !== stat.fingerprint) {
      const read = yield* readStore(path).pipe(Effect.orElseSucceed(() => null));
      if (read === null) continue;
      stored = { fingerprint: stat.fingerprint, requests: read };
      storesByPath.set(path, stored);
    }
    for (const [key, value] of stored.requests.details) details.set(key, value);
    for (const failure of stored.requests.failures) requests.push(failure);
  }
  for (const path of storesByPath.keys()) if (!seen.has(path)) storesByPath.delete(path);

  // Only once every store is read: usage copied between stores counts in just one of them.
  for (const { records } of files) {
    for (const record of records) {
      const found = record.dedupeKey === null ? undefined : details.get(record.dedupeKey);
      const { durationMs, ...rest } = found ?? {};
      requests.push({
        record,
        ...(durationMs === undefined ? {} : { startedAtMs: record.timestampMs - durationMs }),
        ...rest,
      });
    }
  }
  return requests;
});
