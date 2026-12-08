/**
 * Preferences ▸ Updates & environment: the interpreter row looks for Python
 * itself and says what it found, and the channel rows can't be changed while
 * an install that uses them is running.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, act } from "@testing-library/react";

(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: async () => null };

const realBackend = { ...(await import("@/platform/backend")) };
// A Python that can't be run at all: the check itself fails.
vi.mock("@/platform/backend", () => ({
  ...realBackend,
  checkPython: async () => {
    throw new Error("could not start");
  },
}));

const { useEnvironmentStore } = await import("@/stores/environmentStore");
const { useAppStore } = await import("@/stores/appStore");
const { usePreferencesStore } = await import("@/stores/preferencesStore");
const { getSetting } = await import("@/lib/settings/registry");
const { PreferencesWindow } = await import("@/components/preferences/PreferencesWindow");

const env = () => useEnvironmentStore.getState();
const prefs = () => usePreferencesStore.getState();
const row = (id: string) => document.querySelector(`[data-setting-id="${id}"]`) as HTMLElement;
const python = (path: string) => ({ key: path, path, version: "3.12.1", source: "system" as const });

let refresh: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  refresh = vi.fn(async () => {});
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getInitialState(),
    refresh: refresh as never,
    selectPython: async (path: string) => {
      useEnvironmentStore.setState({ selectedPythonPath: path, pythonCheck: null });
    },
  });
  usePreferencesStore.setState({ open: false, history: [], toast: null, flash: null, saveError: null, query: "", changedOnly: false, appUpdateInstalling: false });
});
afterEach(() => cleanup());

function openUpdates() {
  act(() => prefs().openPreferences({ page: "updates" }));
  return render(<PreferencesWindow />);
}

describe("Python interpreter", () => {
  it("shows its row and looks for Python before anything else has", () => {
    openUpdates();
    expect(row("updates.python")).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("doesn't look again when Python is already known", () => {
    useEnvironmentStore.setState({ detectionStatus: "done", interpreters: [python("/a/python")] });
    openUpdates();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("says what it found as that changes", () => {
    useEnvironmentStore.setState({ detectionStatus: "checking" });
    openUpdates();
    const text = () => row("updates.python").textContent;
    expect(text()).toContain("Looking for Python…");
    act(() => useEnvironmentStore.setState({ detectionStatus: "done" }));
    expect(text()).toContain("No Python found.");
    act(() => useEnvironmentStore.setState({ interpreters: [python("/a/python"), python("/b/python")] }));
    expect(text()).not.toContain("No Python found.");
    // A chosen Python that doesn't run, until another is chosen.
    act(() =>
      useEnvironmentStore.setState({
        selectedPythonPath: "/a/python",
        pythonCheck: { path: "/a/python", version: null, sleapNnVersion: null },
      }),
    );
    expect(text()).toContain("didn't run");
    act(() => useEnvironmentStore.setState({ selectedPythonPath: "/b/python" }));
    expect(text()).not.toContain("didn't run");
  });

  it("says so when the chosen Python can't be checked", async () => {
    useEnvironmentStore.setState({
      detectionStatus: "done",
      interpreters: [python("/a/python")],
      selectPython: useEnvironmentStore.getInitialState().selectPython,
    });
    openUpdates();
    await act(() => prefs().applySetting("updates.python", "/a/python").then(() => {}));
    expect(row("updates.python").textContent).toContain("didn't run");
  });

  it("goes back to uv's choice when the first pick is undone", async () => {
    useEnvironmentStore.setState({ detectionStatus: "done", interpreters: [python("/a/python")] });
    await prefs().applySetting("updates.python", "/a/python");
    expect(env().selectedPythonPath).toBe("/a/python");
    await prefs().undo();
    expect(env().selectedPythonPath).toBeNull();
  });
});

describe("channel rows during an install", () => {
  it("locks the sleap-nn channel while packages are being installed", async () => {
    useEnvironmentStore.setState({ detectionStatus: "done", installStatus: "installing" });
    openUpdates();
    const channel = env().sleapNnChannel;
    expect(screen.getByRole("combobox", { name: "sleap-nn channel" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Update channel" })).not.toBeDisabled();
    expect(await prefs().applySetting("updates.sleapNnChannel", channel === "stable" ? "prerelease" : "stable")).toMatch(/install is running/);
    expect(env().sleapNnChannel).toBe(channel);
    act(() => useEnvironmentStore.setState({ installStatus: "done" }));
    expect(screen.getByRole("combobox", { name: "sleap-nn channel" })).not.toBeDisabled();
  });

  it("locks the app's channel while an app update is being installed", async () => {
    useEnvironmentStore.setState({ detectionStatus: "done" });
    usePreferencesStore.setState({ appUpdateInstalling: true });
    openUpdates();
    expect(screen.getByRole("combobox", { name: "Update channel" })).toBeDisabled();
    await prefs().applySetting("updates.appChannel", "dev");
    expect(useAppStore.getState().updateChannel).not.toBe("dev");
  });

  it("doesn't undo or reset a locked channel", async () => {
    useEnvironmentStore.setState({ detectionStatus: "done" });
    const other = getSetting("updates.sleapNnChannel")!.default === "stable" ? "prerelease" : "stable";
    await prefs().applySetting("updates.sleapNnChannel", other);
    useEnvironmentStore.setState({ installStatus: "installing" });
    await prefs().undo();
    expect(env().sleapNnChannel).toBe(other);
    expect(prefs().history).toHaveLength(1);
    await prefs().applyMany([{ id: "updates.sleapNnChannel", value: getSetting("updates.sleapNnChannel")!.default }], "Reset");
    expect(env().sleapNnChannel).toBe(other);
  });
});

describe("step sizes", () => {
  it("names the keys the user has for them", () => {
    useAppStore.setState({ shortcutOverrides: { "frame next medium step": ["$mod+KeyU"], "frame prev medium step": ["$mod+KeyI"] } } as never);
    act(() => prefs().openPreferences({ page: "navigation" }));
    render(<PreferencesWindow />);
    const text = row("navigation.mediumStepSize").textContent!;
    expect(text).toMatch(/I.* and .*U/);
    expect(text).not.toContain("Left");
  });

  it("says when there are none", () => {
    useAppStore.setState({ shortcutOverrides: { "frame next medium step": [], "frame prev medium step": [] } });
    act(() => prefs().openPreferences({ page: "navigation" }));
    render(<PreferencesWindow />);
    expect(row("navigation.mediumStepSize").textContent).toContain("Frames per jump. No shortcut keys are set for it.");
  });
});
