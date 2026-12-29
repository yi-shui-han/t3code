import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  deepSeekAcpLauncherArgs,
  mergeProfileModels,
  readProfileModels,
  withDeepSeekModels,
} from "./deepseekModels.ts";

const profile = (provider: string, ...models: readonly string[]) => `
- id: llm-pi-ai
  config:
    providers:
      ${provider}:
        api: openai-completions
        models:
${models.map((id) => `          - id: ${id}`).join("\n")}
`;

describe("DeepSeek Harness models", () => {
  it("recognizes only launches of the ACP profile", () => {
    assert.deepEqual(deepSeekAcpLauncherArgs("dsh", { command: "dsh", args: ["acp"] }), ["acp"]);
    assert.deepEqual(
      deepSeekAcpLauncherArgs("", { command: "/bin/dsh", args: ["--profile", "acp", "--", "x"] }),
      ["--profile", "acp"],
    );
    assert.isNull(deepSeekAcpLauncherArgs("dsh", { command: "dsh", args: ["web"] }));
    assert.isNull(deepSeekAcpLauncherArgs("other", { command: "other", args: ["acp"] }));
  });

  it("skips a profile only DeepSeek Harness can evaluate", () => {
    assert.isNull(readProfileModels("- id: llm-pi-ai\n  config: !!js foo()\n"));
    assert.isNull(readProfileModels("- id: something-else\n"));
  });

  it("keeps every model and lets the later profile win", () => {
    const merged = mergeProfileModels([
      { a: { baseURL: "old", models: [{ id: "one", name: "old" }, { id: "two" }] } },
      { a: { baseURL: "new", models: [{ id: "one", name: "new" }] }, b: { models: [] } },
    ]);
    assert.deepEqual(merged, {
      a: { baseURL: "new", models: [{ id: "one", name: "new" }, { id: "two" }] },
      b: { models: [] },
    });
  });

  it.effect("adds desktop models as an overlay and leaves the profiles alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const write = (name: string, content: string) =>
        fs
          .makeDirectory(path.join(home, "profiles", name), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(path.join(home, "profiles", name, "cordis.patch.yml"), content),
            ),
          );
      const spawn = {
        command: "dsh",
        args: ["--profile", "acp", "--", "rest"],
        env: { DSH_HOME: home },
      };

      yield* write("acp", profile("mine", "one"));
      assert.deepEqual(yield* withDeepSeekModels("dsh", spawn), spawn);

      yield* write("desktop", profile("mine", "two"));
      const { args } = yield* withDeepSeekModels("dsh", spawn);
      const overlay = path.join(home, "cache", "t3-code-models.json");
      assert.deepEqual(args, ["--profile", "acp", "--patch", overlay, "--", "rest"]);
      const providers = readProfileModels(yield* fs.readFileString(overlay));
      assert.deepEqual(providers, {
        mine: { api: "openai-completions", models: [{ id: "one" }, { id: "two" }] },
      });
      assert.equal(
        yield* fs.readFileString(path.join(home, "profiles", "acp", "cordis.patch.yml")),
        profile("mine", "one"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
