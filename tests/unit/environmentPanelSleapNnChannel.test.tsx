/**
 * Component tests for the EnvironmentPanel's rows: each shows a version and
 * ONE status (an Update/Switch/Install button, or "up to date"), with the
 * channel, version-derived Pre-release badges, the target preview before
 * install, sleap-io and Reinstall in its details.
 */

import { describe, it, expect, vi, beforeEach } from "../bun-test";
import { render, screen, fireEvent, act } from "@testing-library/react";

const expand = (name: string) => fireEvent.click(screen.getByTitle(`Show ${name} details`));
import type { PyPiPackageVersions, SleapNnExtras, UvTool } from "@/platform/backend";

vi.mock("@/platform/index", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.2.0-alpha.0" }));
vi.mock("@/lib/updateCheckCache", () => ({ checkUpdateCached: async () => null }));

const PYPI: PyPiPackageVersions = {
  sleapNn: ["0.3.5", "0.4.0a0"],
  sleapIo: ["0.9.6", "0.10.0a0"],
  error: null,
};

function makeTool(overrides: Partial<UvTool> = {}): UvTool {
  return {
    name: "sleap-nn",
    version: "0.4.0a0",
    commands: ["sleap-nn"],
    updateAvailable: false,
    latestVersion: "0.4.0a0",
    ...overrides,
  };
}

function makeExtras(overrides: Partial<SleapNnExtras> = {}): SleapNnExtras {
  return {
    onnx: false,
    tensorrt: false,
    backbones: false,
    pythonVersion: "3.12.7",
    sleapIoVersion: "0.10.0a0",
    tensorrtSupported: false,
    error: null,
    ...overrides,
  };
}

describe("EnvironmentPanel sleap-nn channel toggle, badges, and sleap-io row", () => {
  let switchCalls: number;
  let upgradeCalls: string[];

  beforeEach(async () => {
    switchCalls = 0;
    upgradeCalls = [];
    const { useEnvironmentStore } = await import("@/stores/environmentStore");
    act(() => {
      useEnvironmentStore.setState({
        uv: {
          available: true,
          version: "0.13.9",
          path: "/usr/local/bin/uv",
          pythonDir: null,
          updateAvailable: false,
          latestVersion: "0.13.9",
          selfUpdateSupported: true,
        },
        detectionStatus: "done",
        detectionError: null,
        tools: [],
        rawTools: [],
        interpreters: [],
        downloadable: [],
        sleapNnChannel: "prerelease",
        sleapNnChannelExplicitlySet: false,
        pypiVersions: PYPI,
        pypiVersionsStatus: "done",
        accelerator: null,
        acceleratorStatus: "idle",
        extras: null,
        extrasStatus: "idle",
        installStatus: "idle",
        installLog: [],
        installTarget: null,
        refresh: async () => {},
        doSwitchSleapNnChannel: async () => {
          switchCalls += 1;
        },
        doUpgradeTool: async (pkg: string) => {
          upgradeCalls.push(pkg);
        },
      });
    });
  });

  it("shows the target pre-release or stable version before sleap-nn is installed", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");

    const { baseElement } = render(<EnvironmentPanel />);
    expect(screen.getByTestId("sleap-nn-section").textContent).toContain("Not installed");
    expect(screen.getByTitle(/Install sleap-nn v0.4.0a0/)).toBeInTheDocument();
    expand("sleap-nn");
    expect(baseElement.textContent).toContain(
      "Will install v0.4.0a0 (pre-release) + sleap-io v0.10.0a0"
    );
    expect(screen.getByTestId("sleap-nn-channel").getAttribute("data-value")).toBe("prerelease");

    act(() => {
      useEnvironmentStore.getState().setSleapNnChannel("stable");
    });
    expect(baseElement.textContent).toContain("Will install v0.3.5 (stable)");
    expect(screen.getByTestId("sleap-nn-channel").getAttribute("data-value")).toBe("stable");
  });

  it("keeps the Pre-release badge on an installed alpha when switching the channel to Stable and offers Switch", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");

    const nn = makeTool();
    act(() => {
      useEnvironmentStore.setState({
        tools: [nn],
        rawTools: [nn],
        extras: makeExtras(),
        extrasStatus: "done",
      });
    });

    const { baseElement } = render(<EnvironmentPanel />);
    expand("sleap-nn");
    expect(baseElement.textContent).toContain("v0.4.0a0");
    expect(baseElement.textContent).toContain("v0.10.0a0");
    // Both sleap-nn and sleap-io show version-derived Pre-release badges
    expect(screen.getAllByText("Pre-release").length).toBeGreaterThanOrEqual(2);

    // Switch the channel preference to Stable — installed version is still 0.4.0a0
    act(() => {
      useEnvironmentStore.getState().setSleapNnChannel("stable");
    });

    expect(baseElement.textContent).toContain("v0.4.0a0");
    expect(screen.getAllByText("Pre-release").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("sleap-nn-section").textContent).toContain("↓ v0.3.5");

    const switchBtn = screen.getByRole("button", { name: /^Switch$/i });
    fireEvent.click(switchBtn);
    expect(switchCalls).toBe(1);
    // A switch is not an update: Update all leaves it alone.
    expect(screen.queryByTestId("update-all")).toBeNull();
  });

  it("surfaces a newer companion sleap-io release and unlocks the sleap-nn Update button", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");

    const nn = makeTool();
    act(() => {
      useEnvironmentStore.setState({
        tools: [nn],
        rawTools: [nn],
        extras: makeExtras({ sleapIoVersion: "0.10.0a0" }),
        extrasStatus: "done",
        pypiVersions: {
          sleapNn: ["0.3.5", "0.4.0a0"],
          sleapIo: ["0.9.6", "0.10.0a0", "0.10.0a1"],
          error: null,
        },
      });
    });

    const { baseElement } = render(<EnvironmentPanel />);
    expect(screen.getByTestId("sleap-nn-section").textContent).toContain("↑ sleap-io v0.10.0a1");
    expand("sleap-nn");
    expect(baseElement.textContent).toContain("v0.10.0a0");
    expect(baseElement.textContent).toContain("↑ v0.10.0a1");

    const updateBtn = screen.getByTitle("Upgrade sleap-io to v0.10.0a1");
    expect(updateBtn).not.toBeDisabled();
    fireEvent.click(updateBtn);
    expect(upgradeCalls).toEqual(["sleap-nn"]);
  });

  it("shows Update or up to date, never both, the same way for every tool", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");
    const connect = makeTool({ name: "sleap-connect", version: "0.1.0a3", latestVersion: "0.1.0a3", commands: ["sleap-connect"] });
    act(() => {
      useEnvironmentStore.setState({ tools: [makeTool(), connect], rawTools: [makeTool(), connect] });
    });

    const { unmount } = render(<EnvironmentPanel />);
    // uv, sleap-nn and sleap-connect are all current: a badge each, no Update anywhere.
    expect(screen.getAllByText("up to date").length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
    expect(screen.queryByTestId("update-all")).toBeNull();
    // Reinstall is in the details of both uv tools; it isn't an update.
    expect(screen.queryAllByRole("button", { name: /Reinstall/ })).toHaveLength(0);
    expand("sleap-nn");
    expand("sleap-connect");
    expect(screen.getAllByRole("button", { name: /Reinstall/ })).toHaveLength(2);
    // The worker's guide is a visible link, not only a tooltip.
    expect(screen.getByTestId("sleap-connect-section").textContent).toContain("Docs");
    unmount();

    act(() => {
      useEnvironmentStore.setState({
        uv: { ...useEnvironmentStore.getState().uv!, updateAvailable: true, latestVersion: "0.14.0" },
        tools: [makeTool(), { ...connect, updateAvailable: true, latestVersion: "0.1.1" }],
      });
    });
    render(<EnvironmentPanel />);
    expect(screen.getByText("↑ v0.14.0")).toBeInTheDocument();
    expect(screen.getByText("↑ v0.1.1")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Update$/ })).toHaveLength(2);
    // The rows with an Update button don't also say "up to date".
    expect(screen.getByTestId("uv-section").textContent).not.toContain("up to date");
    expect(screen.getByTestId("update-all").textContent).toContain("Update all (2)");
    expect(screen.getByTitle("Update to v0.14.0")).not.toBeDisabled();
    fireEvent.click(screen.getByTitle("Upgrade to v0.1.1"));
    expect(upgradeCalls).toEqual(["sleap-connect"]);
  });

  it("says a check that couldn't run, and keeps Update, instead of looking current", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");
    // `uv tool list --outdated` timed out: every tool's flag is left null.
    const connect = makeTool({ name: "sleap-connect", version: "0.1.0a3", latestVersion: null, updateAvailable: null, commands: ["sleap-connect"] });
    act(() => {
      useEnvironmentStore.setState({
        uv: { ...useEnvironmentStore.getState().uv!, updateAvailable: null, latestVersion: null, selfUpdateSupported: null },
        tools: [makeTool(), connect],
        rawTools: [makeTool(), connect],
      });
    });
    render(<EnvironmentPanel />);
    // uv and sleap-connect: Update still offered, and not counted as known updates.
    expect(screen.getByTitle("Update uv to latest version")).not.toBeDisabled();
    expect(screen.queryByTestId("update-all")).toBeNull();
    expand("uv");
    expand("sleap-connect");
    expect(screen.getAllByText("couldn't check")).toHaveLength(2);
    fireEvent.click(screen.getByTitle("Upgrade to latest version"));
    expect(upgradeCalls).toEqual(["sleap-connect"]);
  });

  it("tells a package-manager uv how to update instead of offering an Update that can't work", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");
    // What parse_self_update_dry_run returns when `uv self update` refuses.
    act(() => {
      useEnvironmentStore.setState({
        uv: { ...useEnvironmentStore.getState().uv!, updateAvailable: null, latestVersion: null, selfUpdateSupported: false },
      });
    });
    const { baseElement } = render(<EnvironmentPanel />);
    expect(screen.getByText("package manager").getAttribute("title")).toContain("brew upgrade uv");
    expect(screen.queryByTitle(/Update uv/)).toBeNull();
    expand("uv");
    expect(baseElement.textContent).toContain("Update it with brew upgrade uv");
    expect(screen.queryByText("couldn't check")).toBeNull();
  });

  it("says a sleap-nn that fails to import won't start, and offers Reinstall", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    const { useEnvironmentStore } = await import("@/stores/environmentStore");
    const nn = makeTool({ updateAvailable: true, latestVersion: "0.4.0a1" });
    const reinstalls: string[] = [];
    act(() => {
      useEnvironmentStore.setState({
        tools: [nn],
        rawTools: [nn],
        acceleratorStatus: "done",
        // A wheel built from a source archive without its subpackages.
        accelerator: {
          accelerator: null,
          gpuCount: 0,
          gpus: [],
          torchVersion: null,
          cudaVersion: null,
          driverVersion: null,
          driverCompatible: null,
          driverMinRequired: null,
          os: "windows",
          error: "ModuleNotFoundError: No module named 'sleap_nn.data'",
        },
        doReinstallTool: async (pkg: string) => {
          reinstalls.push(pkg);
        },
      });
    });
    const { baseElement } = render(<EnvironmentPanel />);
    const row = screen.getByTestId("sleap-nn-section");
    expect(row.textContent).toContain("won't start");
    // Reinstall, not Update: it's the environment that is broken, not out of date.
    expect(screen.queryByTitle("Upgrade to v0.4.0a1")).toBeNull();
    expect(screen.queryByTestId("update-all")).toBeNull();
    expand("sleap-nn");
    expect(baseElement.textContent).toContain("sleap-nn won't start");
    expect(baseElement.textContent).toContain("No module named 'sleap_nn.data'");
    fireEvent.click(screen.getByTitle(/fails to start/));
    expect(reinstalls).toEqual(["sleap-nn"]);
  });
});
