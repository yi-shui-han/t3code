// oxlint-disable effecttsgo/node-builtin-import -- Builds throwaway conversation stores with node:sqlite.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readAntigravityRequests } from "./antigravityRequests.ts";
import { antigravityRateModel, readAntigravityUsage } from "./antigravityUsageReader.ts";

const T0 = 1_780_000_000_000;

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  do {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    bytes.push(byte + (rest > 0 ? 128 : 0));
  } while (rest > 0);
  return bytes;
}
const int = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const bytes = (field: number, value: readonly number[]) => [
  ...varint(field * 8 + 2),
  ...varint(value.length),
  ...value,
];
const text = (field: number, value: string) => bytes(field, [...Buffer.from(value)]);
const time = (ms: number) => [...int(1, Math.floor(ms / 1000)), ...int(2, (ms % 1000) * 1_000_000)];

const NEON = 1532;
const FLASH = 1319;

const usage = (id: string, output = 40, provider = 24, model = NEON) => [
  ...int(1, model),
  ...int(2, 100),
  ...int(3, output),
  ...int(6, provider),
  ...text(11, id),
];
const NO_USAGE = int(1, NEON);

interface Attempt {
  readonly usage: readonly number[];
  readonly error?: string;
}

const generation = (input: {
  readonly steps: readonly number[];
  readonly usage: readonly number[];
  readonly attempts: readonly Attempt[];
  readonly model?: number;
  readonly display?: string;
  readonly response?: string;
  readonly firstTokenMs?: number;
  readonly streamingMs?: number;
}) => [
  ...bytes(1, [
    ...int(3, input.model ?? NEON),
    ...bytes(4, input.usage),
    ...bytes(11, time(input.firstTokenMs ?? 0)),
    ...bytes(12, time(input.streamingMs ?? 0)),
    ...input.attempts.flatMap((attempt) =>
      bytes(17, [
        ...bytes(2, attempt.usage),
        ...(attempt.error === undefined ? [] : text(3, attempt.error)),
      ]),
    ),
    ...(input.response === undefined ? [] : text(19, input.response)),
    ...text(21, input.display ?? "Gemini 4 Neon (XHigh)"),
  ]),
  ...(input.steps.length === 0 ? [] : bytes(2, input.steps.flatMap(varint))),
];

const answerStep = (startedAtMs: number, endedAtMs: number, used: readonly number[]) => [
  ...bytes(1, time(startedAtMs)),
  ...bytes(8, time(endedAtMs)),
  ...bytes(9, used),
];

type Step = readonly [idx: number, type: number, metadata: readonly number[]];

function writeStore(
  file: string,
  generations: readonly (readonly number[])[],
  steps: readonly Step[],
) {
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec(
    "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)",
  );
  for (const [idx, data] of generations.entries()) {
    db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(idx, new Uint8Array(data));
  }
  for (const [idx, type, metadata] of steps) {
    db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(idx, type, new Uint8Array(metadata));
  }
  db.close();
}

const tempDir = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "antigravity-requests-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
);

const readRequests = Effect.fn("readRequests")(function* (dir: string, sinceMs = 0) {
  const { files, errors } = yield* readAntigravityUsage(dir, sinceMs);
  assert.deepStrictEqual(errors, []);
  const requests = yield* readAntigravityRequests(files, sinceMs);
  return requests.toSorted((left, right) => left.record.timestampMs - right.record.timestampMs);
});

describe("readAntigravityRequests", () => {
  it("prices an extra-high effort name at its base model", () => {
    assert.strictEqual(antigravityRateModel("gemini-4-neon-xhigh"), "gemini-4-neon");
  });

  it.effect("reads each request's duration, first token, effort and protocol", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const neon = usage("a");
      const flash = usage("b", 40, 3, FLASH);
      writeStore(
        NodePath.join(dir, "session.db"),
        [
          generation({
            steps: [1, 2],
            usage: neon,
            attempts: [{ usage: neon }],
            response: "gemini-4-neon",
            firstTokenMs: 3050,
            streamingMs: 2456,
          }),
          generation({
            steps: [300],
            model: FLASH,
            usage: flash,
            attempts: [{ usage: flash }],
            response: "gemini-3.8-flash-medium",
            display: "Gemini 3.8 Flash",
            firstTokenMs: 1000,
          }),
        ],
        [
          [1, 15, answerStep(T0, T0 + 5506, neon)],
          [300, 15, answerStep(T0 + 10_000, T0 + 11_000, flash)],
        ],
      );
      const [first, second, ...rest] = yield* readRequests(dir);
      assert.deepStrictEqual(rest, []);
      assert.strictEqual(first?.record.model, "gemini-4-neon");
      assert.strictEqual(first?.record.totals.outputTokens, 40);
      assert.strictEqual(first?.startedAtMs, T0);
      assert.strictEqual(first?.firstTokenMs, 3050);
      assert.strictEqual(first?.effort, "xhigh");
      assert.strictEqual(first?.protocol, "google-gemini");
      assert.isUndefined(first?.failure);
      assert.strictEqual(second?.startedAtMs, T0 + 10_000);
      assert.strictEqual(second?.effort, "medium");
      assert.strictEqual(second?.protocol, "google-vertex");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("times each failed attempt by its error step, and keeps tokens a failure used", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const failed = { usage: NO_USAGE };
      const cut = usage("cut", 7);
      const retried = usage("retried");
      writeStore(
        NodePath.join(dir, "session.db"),
        [
          // Gave up without an answer.
          generation({
            steps: [],
            usage: NO_USAGE,
            attempts: [
              { ...failed, error: "HTTP 403" },
              { ...failed, error: "HTTP 403 again" },
            ],
          }),
          // Cut off after some tokens.
          generation({
            steps: [5],
            usage: cut,
            attempts: [{ usage: cut, error: "unexpected EOF" }],
            response: "gemini-4-neon",
            firstTokenMs: 500,
            streamingMs: 100,
          }),
          // Succeeded on the second attempt.
          generation({
            steps: [9],
            usage: retried,
            attempts: [{ ...failed, error: "HTTP 503" }, { usage: retried }],
            response: "gemini-4-neon",
            firstTokenMs: 200,
            streamingMs: 300,
          }),
        ],
        [
          [1, 17, bytes(1, time(T0 + 1000))],
          [2, 17, bytes(1, time(T0 + 2000))],
          [5, 15, answerStep(T0 + 3000, T0 + 3600, cut)],
          [6, 17, bytes(1, time(T0 + 3700))],
          [7, 17, bytes(1, time(T0 + 5000))],
          [9, 15, answerStep(T0 + 6000, T0 + 6500, retried)],
        ],
      );
      const requests = yield* readRequests(dir);
      assert.deepStrictEqual(
        requests.map(({ record, failure, startedAtMs }) => [
          record.timestampMs - T0,
          record.model,
          record.totals.outputTokens,
          failure,
          startedAtMs === undefined ? undefined : startedAtMs - T0,
        ]),
        [
          [1000, "gemini-4-neon", 0, "HTTP 403", undefined],
          [2000, "gemini-4-neon", 0, "HTTP 403 again", undefined],
          [3600, "gemini-4-neon", 7, "unexpected EOF", 3000],
          [5000, "gemini-4-neon", 0, "HTTP 503", undefined],
          [6500, "gemini-4-neon", 40, undefined, 6000],
        ],
      );
      assert.isTrue(requests.every(({ effort }) => effort === "xhigh"));
      assert.isTrue(requests.every(({ protocol }) => protocol === "google-gemini"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rereads a changed store and keeps a deleted one's usage without details", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const file = NodePath.join(dir, "session.db");
      const write = (streamingMs: number) => {
        const used = usage("a");
        writeStore(
          file,
          [
            generation({
              steps: [1],
              usage: used,
              attempts: [{ usage: used }],
              response: "gemini-4-neon",
              firstTokenMs: 1000,
              streamingMs,
            }),
          ],
          [[1, 15, answerStep(T0, T0 + 5000, used)]],
        );
      };
      write(1000);
      const { files } = yield* readAntigravityUsage(dir, 0);
      const started = (requests: Effect.Success<ReturnType<typeof readRequests>>) =>
        requests.map(({ startedAtMs }) => startedAtMs);
      assert.deepStrictEqual(started(yield* readAntigravityRequests(files, 0)), [T0 + 3000]);

      yield* Effect.promise(() => NodeFSP.rm(file));
      write(3000);
      const laterSeconds = T0 / 1000 + 60;
      yield* Effect.promise(() => NodeFSP.utimes(file, laterSeconds, laterSeconds));
      assert.deepStrictEqual(started(yield* readAntigravityRequests(files, 0)), [T0 + 1000]);

      yield* Effect.promise(() => NodeFSP.rm(file));
      const after = yield* readAntigravityRequests(files, 0);
      assert.deepStrictEqual(started(after), [undefined]);
      assert.strictEqual(after[0]?.record.totals.outputTokens, 40);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
