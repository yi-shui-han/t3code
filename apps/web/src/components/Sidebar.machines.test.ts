import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { describe, expect, it } from "vite-plus/test";

import { moveSidebarMachine, orderSidebarMachines } from "./Sidebar.logic";

const [home, office, mac] = ["home", "office", "mac"].map((id) => EnvironmentId.make(id)) as [
  EnvironmentId,
  EnvironmentId,
  EnvironmentId,
];
const groups = [office, home, office, mac].map((environmentId) => ({ environmentId }));

describe("machine folders", () => {
  it("lists each computer with projects once, in the user's order first", () => {
    expect(orderSidebarMachines(groups, [home, office, mac], [])).toEqual([home, office, mac]);
    expect(orderSidebarMachines(groups, [home, office, mac], ["mac", "gone"])).toEqual([
      mac,
      home,
      office,
    ]);
    // A computer that is still connecting is not listed as known yet.
    expect(orderSidebarMachines(groups, [home], [])).toEqual([home, office, mac]);
  });

  it("moves a computer both ways and ignores one that left", () => {
    expect(moveSidebarMachine([home, office, mac], home, mac)).toEqual([office, mac, home]);
    expect(moveSidebarMachine([home, office, mac], mac, home)).toEqual([mac, home, office]);
    expect(moveSidebarMachine([home, office], mac, home)).toEqual([home, office]);
    expect(moveSidebarMachine([home, office], home, undefined)).toEqual([home, office]);
  });

  it("splits a shared repository by computer only while the folders show", () => {
    const mode = (boringSidebarEnabled: boolean, sidebarMachineFolders: boolean) =>
      selectProjectGroupingSettings({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled,
        sidebarMachineFolders,
      }).sidebarProjectGroupingMode;
    expect(mode(true, true)).toBe("separate");
    expect(mode(true, false)).toBe(DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode);
    expect(mode(false, true)).toBe(DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode);
  });
});
