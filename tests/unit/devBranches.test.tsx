/**
 * The Dev channel's branches: sleap-nn and sleap-connect install the chosen
 * branch's newest commit, SLEAP's own update check asks for the chosen branch,
 * and Preferences offers the branches once a channel is Dev.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { UvTool } from "@/platform/backend";

const MAIN = "a".repeat(40);
const FEAT = "b".repeat(40);
const invoked: { cmd: string; args: Record<string, unknown> }[] = [];
let offline = false;

(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    invoked.push({ cmd, args });
    if (cmd !== "plugin:sleap|list_dev_branches") return null;
    if (offline) throw "no network";
    return [
      { name: "main", commit: MAIN },
      { name: "feat/x", commit: FEAT },
    ];
  },
};

const installs: { pkg: string; force: boolean; args: string[] }[] = [];
const realBackend = { ...(await import("@/platform/backend")) };
vi.mock("@/platform/backend", () => ({
  ...realBackend,
  detectGpu: async () => "cpu",
  detectSleapNnExtras: async () => ({ onnx: false, tensorrt: false, backbones: false, pythonVersion: "3.12.7", tensorrtSupported: false, error: null }),
  installUvTool: async (pkg: string, _python: string | null, force: boolean, _onEvent: unknown, args: string[] = []) => {
    installs.push({ pkg, force, args });
  },
}));

const { useEnvironmentStore } = await import("@/stores/environmentStore");
const { useAppStore } = await import("@/stores/appStore");
const { usePreferencesStore } = await import("@/stores/preferencesStore");
const { PreferencesWindow } = await import("@/components/preferences/PreferencesWindow");
const { EnvironmentPanel } = await import("@/components/panels/EnvironmentPanel");
const { checkUpdateCached } = await import("@/lib/updateCheckCache");
const { buildPreferencesFile, planImport } = await import("@/lib/settings/transfer");

const env = () => useEnvironmentStore.getState();
const toolNamed = (name: string) => env().tools.find((t) => t.name === name)!;
const row = (id: string) => document.querySelector(`[data-setting-id="${id}"]`);
const tool = (name: string, over: Partial<UvTool> = {}): UvTool => ({
  name,
  version: name === "sleap-nn" ? "0.4.0a3" : "0.1.0a2",
  commands: [name],
  updateAvailable: false,
  latestVersion: null,
  commit: null,
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  offline = false;
  invoked.length = 0;
  installs.length = 0;
  useAppStore.setState(useAppStore.getInitialState());
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getInitialState(),
    refresh: async () => {},
    detectionStatus: "done",
    uv: { available: true, version: "0.11.8", path: "uv", pythonDir: null, updateAvailable: false, latestVersion: null, selfUpdateSupported: true },
    pypiVersions: { sleapNn: ["0.3.5", "0.4.0a3"], sleapIo: ["0.9.6", "0.10.0a2"], error: null },
  });
  usePreferencesStore.setState({ open: false, history: [], toast: null, flash: null, saveError: null, query: "", changedOnly: false, appUpdateInstalling: false });
});
afterEach(() => cleanup());

describe("installing from a branch", () => {
  it("installs the newest commit of main unless another branch is chosen", async () => {
    env().setSleapNnChannel("dev");
    await env().doInstallTool("sleap-nn");
    // No `--with sleap-io`: the branch says which sleap-io it needs.
    expect(installs.pop()).toEqual({
      pkg: `sleap-nn[torch-cpu] @ https://github.com/talmolab/sleap-nn/archive/${MAIN}.zip`,
      force: false,
      args: ["--torch-backend=auto"],
    });
    env().setSleapNnBranch("feat/x");
    await env().doReinstallTool("sleap-nn");
    expect(installs.pop()!.pkg).toEndWith(`/sleap-nn/archive/${FEAT}.zip`);
  });

  it("keeps the two packages' channels apart", async () => {
    env().setSleapConnectChannel("dev");
    env().setSleapConnectBranch("feat/x");
    await env().doInstallTool("sleap-connect");
    expect(installs.pop()!.pkg).toBe(`sleap-connect @ https://github.com/talmolab/sleap-connect/archive/${FEAT}.zip`);
    await env().installSleapConnect();
    expect(installs.pop()!.pkg).toBe(`sleap-connect[nn] @ https://github.com/talmolab/sleap-connect/archive/${FEAT}.zip`);
    await env().doInstallTool("sleap-nn");
    expect(installs.pop()!.pkg).toBe("sleap-nn[torch-cpu]>=0.4.0a4,<0.5");
  });

  it("installs nothing when the branch is gone", async () => {
    env().setSleapNnChannel("dev");
    env().setSleapNnBranch("deleted");
    await env().doInstallTool("sleap-nn");
    expect(installs).toEqual([]);
    expect(env().installStatus).toBe("error");
    expect(env().installLog.join("\n")).toContain('sleap-nn has no branch named "deleted"');
  });
});

describe("updates on a branch", () => {
  it("offers one when the branch's newest commit isn't the one installed", async () => {
    useEnvironmentStore.setState({ rawTools: [tool("sleap-nn", { commit: MAIN }), tool("sleap-connect")] });
    env().setSleapNnChannel("dev");
    env().setSleapConnectChannel("dev");
    // Not known until the branches have been looked up.
    expect(toolNamed("sleap-nn").updateAvailable).toBeNull();
    await env().fetchDevBranches("sleap-nn");
    await env().fetchDevBranches("sleap-connect");
    expect(toolNamed("sleap-nn").updateAvailable).toBe(false);
    expect(toolNamed("sleap-connect").updateAvailable).toBe(true); // a release is installed
    env().setSleapNnBranch("feat/x");
    expect(toolNamed("sleap-nn").updateAvailable).toBe(true);
  });

  it("offers a way back to releases, even when the versions match, and forces the reinstall", async () => {
    // uv would otherwise keep the branch's code: its version satisfies the release's requirement.
    useEnvironmentStore.setState({
      rawTools: [tool("sleap-nn", { commit: FEAT }), tool("sleap-connect", { commit: FEAT })],
      tools: [tool("sleap-nn", { commit: FEAT }), tool("sleap-connect", { commit: FEAT })],
      detectAccelerator: async () => {},
      detectExtras: async () => {},
    });
    render(<EnvironmentPanel />);
    const buttons = screen.getAllByRole("button", { name: "Switch" });
    expect(buttons).toHaveLength(2);
    for (const b of buttons) {
      await act(async () => {
        fireEvent.click(b);
        await new Promise((r) => setTimeout(r, 0));
      });
      act(() => env().clearInstallLog());
    }
    expect(installs.map(({ pkg, force }) => ({ pkg, force }))).toEqual([
      { pkg: "sleap-nn[torch-cpu]>=0.4.0a4,<0.5", force: true },
      { pkg: "sleap-connect>=0.1.0a3", force: true },
    ]);
  });

  it("says when the branch's sleap-connect is too old for this SLEAP", () => {
    useEnvironmentStore.setState({ tools: [tool("sleap-connect", { version: "0.0.8", commit: MAIN })] });
    render(<EnvironmentPanel />);
    // Said on the row itself, and in words in its details.
    expect(screen.getByTestId("sleap-connect-section").textContent).toContain("too old");
    fireEvent.click(screen.getByTitle("Show sleap-connect details"));
    expect(document.body.textContent).toContain("needs sleap-connect 0.1.0a3 or newer");
  });

  it("checks SLEAP's own updates on the chosen branch, and only on Dev", async () => {
    await checkUpdateCached("dev", { branch: "feat/x" });
    await checkUpdateCached("dev", { branch: "main" });
    await checkUpdateCached("latest", { branch: "feat/x" });
    expect(invoked.filter((i) => i.cmd.endsWith("check_update")).map((i) => [i.args.channel, i.args.branch])).toEqual([
      ["dev", "feat/x"],
      ["dev", "main"],
      ["latest", null],
    ]);
  });
});

describe("Preferences ▸ Updates & environment", () => {
  const openUpdates = async () => {
    act(() => usePreferencesStore.getState().openPreferences({ page: "updates" }));
    await act(async () => void render(<PreferencesWindow />));
  };

  it("shows a branch row for each package on its Dev channel", async () => {
    await openUpdates();
    const ids = ["updates.appBranch", "updates.sleapNnBranch", "updates.sleapConnectBranch"];
    for (const id of ids) expect(row(id)).toBeNull();
    await act(async () => {
      useAppStore.getState().setUpdateChannel("dev");
      env().setSleapNnChannel("dev");
      env().setSleapConnectChannel("dev");
    });
    for (const id of ids) expect(row(id)!.textContent).toContain("main");
  });

  it("lists the branches, narrows them as you type, and saves the one picked", async () => {
    env().setSleapNnChannel("dev");
    await openUpdates();
    const trigger = screen.getByRole("combobox", { name: "sleap-nn branch" });
    await act(async () => {
      fireEvent.pointerDown(trigger); // a press ends the window's hold on focus as it opens
      fireEvent.click(trigger);
    });
    expect(screen.getByRole("button", { name: "main" })).toBeTruthy();
    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: "Search sleap-nn branch" }), { target: { value: "FEAT" } });
    });
    expect(screen.queryByRole("button", { name: "main" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "feat/x" })));
    expect(env().sleapNnBranch).toBe("feat/x");
    expect(JSON.parse(localStorage.getItem("sleap-app-environment")!).state.sleapNnBranch).toBe("feat/x");
  });

  it("says when the branches can't be listed, and keeps the choice", async () => {
    offline = true;
    useEnvironmentStore.setState({ sleapNnChannel: "dev", sleapNnBranch: "feat/x" });
    await openUpdates();
    expect(row("updates.sleapNnBranch")!.textContent).toContain("Couldn't list the branches: no network");
    expect(screen.getByRole("combobox", { name: "sleap-nn branch" }).textContent).toBe("feat/x");
  });

  it("imports a branch before the branches have been listed", () => {
    const file = buildPreferencesFile();
    file.stores["sleap-app-environment"].sleapNnBranch = "feat/x";
    const plan = planImport(JSON.stringify(file));
    expect(plan.skipped).toEqual([]);
    expect(plan.registry.map((c) => [c.def.id, c.value])).toEqual([["updates.sleapNnBranch", "feat/x"]]);
  });
});
