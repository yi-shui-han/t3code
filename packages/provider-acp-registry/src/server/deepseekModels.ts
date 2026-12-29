import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parseDocument } from "yaml";

const MODELS_ENTRY_ID = "llm-pi-ai";
/** Later profiles win. The desktop app is where models are usually edited. */
const MODEL_PROFILES = ["acp", "web", "desktop"] as const;

type Fields = Readonly<Record<string, unknown>>;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function asFields(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

/** The launcher's own arguments when this starts DeepSeek Harness's ACP profile, else null. */
export function deepSeekAcpLauncherArgs(
  commandPath: string,
  spawn: Pick<AcpSessionRuntime.AcpSpawnInput, "command" | "args">,
): readonly string[] | null {
  const executable = (commandPath || spawn.command).split(/[\\/]/u).at(-1) ?? "";
  const isDeepSeekHarness =
    /^dsh(?:\.cmd|\.exe)?$/iu.test(executable) ||
    /deepseek/iu.test(executable) ||
    spawn.args.some((arg) => /dsh-desktop-host/iu.test(arg));
  if (!isDeepSeekHarness) return null;
  const separator = spawn.args.indexOf("--");
  const args = separator === -1 ? spawn.args : spawn.args.slice(0, separator);
  const usesAcpProfile =
    args[0] === "acp" ||
    args.includes("--profile=acp") ||
    args.some((arg, index) => arg === "--profile" && args[index + 1] === "acp");
  return usesAcpProfile ? args : null;
}

/** The custom model providers in a profile's `cordis.patch.yml`, or null when it sets none. */
export function readProfileModels(content: string): Fields | null {
  const document = parseDocument(content, { logLevel: "silent" });
  // A warning is a `!!js` expression, which only DeepSeek Harness can evaluate.
  if (document.errors.length > 0 || document.warnings.length > 0) return null;
  const entries: unknown = document.toJS();
  if (!Array.isArray(entries)) return null;
  const entry = entries
    .map(asFields)
    .findLast((candidate) => candidate?.["id"] === MODELS_ENTRY_ID);
  return asFields(asFields(entry?.["config"])?.["providers"]);
}

function mergeModels(base: unknown, next: unknown): readonly unknown[] {
  const models = new Map<unknown, unknown>();
  for (const list of [base, next]) {
    if (!Array.isArray(list)) continue;
    for (const model of list) models.set(asFields(model)?.["id"] ?? model, model);
  }
  return [...models.values()];
}

/** Every provider and model of the profiles; a later profile's settings win. */
export function mergeProfileModels(profiles: readonly Fields[]): Fields {
  const merged = new Map<string, Fields>();
  for (const providers of profiles) {
    for (const [id, value] of Object.entries(providers)) {
      const provider = asFields(value);
      if (provider === null) continue;
      const held = merged.get(id);
      merged.set(id, {
        ...held,
        ...provider,
        models: mergeModels(held?.["models"], provider["models"]),
      });
    }
  }
  return Object.fromEntries(merged);
}

/**
 * Gives DeepSeek Harness's ACP profile the models set up in its desktop app and web server. They
 * go in as a launch overlay, so no profile is changed and a model added there shows up here on the
 * next provider refresh.
 */
export const withDeepSeekModels = Effect.fn("deepseekModels.withDeepSeekModels")(function* (
  commandPath: string,
  spawn: AcpSessionRuntime.AcpSpawnInput,
) {
  const launcherArgs = deepSeekAcpLauncherArgs(commandPath, spawn);
  if (launcherArgs === null) return spawn;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const home = path.resolve(
    expandHomePath(
      spawn.env?.["DSH_HOME"]?.trim() || path.join(homeDirectory, ".dsh"),
      homeDirectory,
    ),
  );
  const profiles = yield* Effect.forEach(MODEL_PROFILES, (name) =>
    fs.readFileString(path.join(home, "profiles", name, "cordis.patch.yml")).pipe(
      Effect.map((content) => ({ name, providers: readProfileModels(content) })),
      Effect.orElseSucceed(() => ({ name, providers: null })),
    ),
  );
  const found = profiles.flatMap(({ name, providers }) =>
    providers === null ? [] : [{ name, providers }],
  );
  // The ACP profile's own models need no overlay.
  if (!found.some(({ name }) => name !== "acp")) return spawn;

  // Beside the profiles, because a provider can hold its key inline.
  const overlayPath = path.join(home, "cache", "t3-code-models.json");
  const contents = yield* encodeJson([
    {
      id: MODELS_ENTRY_ID,
      config: { providers: mergeProfileModels(found.map(({ providers }) => providers)) },
    },
  ]);
  const current = yield* fs.readFileString(overlayPath).pipe(Effect.orElseSucceed(() => null));
  if (current !== contents) {
    yield* writeFileStringAtomically({ filePath: overlayPath, contents });
    yield* fs.chmod(overlayPath, 0o600);
  }
  return {
    ...spawn,
    args: [...launcherArgs, "--patch", overlayPath, ...spawn.args.slice(launcherArgs.length)],
  };
});
