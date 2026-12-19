/**
 * The desktop app's own update never closes SLEAP on its own: Update only
 * downloads, the update installs when SLEAP quits (src-tauri's
 * update_channels.rs), and only Restart now installs while it's open.
 * The startup check announces or downloads per the "Auto-update"
 * preference, once per version.
 */
import { describe, it, expect, vi, beforeEach } from "../bun-test";
import { createElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const calls: string[] = [];
let checkResult: { version: string } | null = null;
const toasts: { kind: string; title: string; action?: { label: string; onClick: () => void } }[] = [];
let confirmAnswer = true;
let downloadedReady: string | null = null;

vi.mock("@/platform/index", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.1.0" }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: { onProgress?: { onmessage?: (p: unknown) => void }; expectedVersion?: string }) => {
    calls.push(cmd.replace("plugin:sleap|", ""));
    if (cmd.endsWith("download_update")) {
      args?.onProgress?.onmessage?.({ downloaded: 42, total: 100 });
      return args?.expectedVersion;
    }
    if (cmd.endsWith("downloaded_update")) return downloadedReady;
    return undefined;
  },
  Channel: class {
    onmessage?: (p: unknown) => void;
  },
}));
vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: async () => {
    calls.push("relaunch");
  },
}));
vi.mock("@/lib/updateCheckCache", () => ({
  checkUpdateCached: async () => checkResult,
}));
vi.mock("@/lib/managedWorkerStop", () => ({
  stopServingBeforeAppRestart: async () => true,
}));
vi.mock("@/stores/confirmStore", () => ({
  confirmDialog: async () => confirmAnswer,
}));
const record =
  (kind: string) =>
  (title: string, opts?: { action?: { label: string; onClick: () => void } }) => {
    toasts.push({ kind, title, action: opts?.action });
  };
vi.mock("@/lib/notify", () => ({
  toast: Object.assign(record("default"), {
    info: record("info"),
    error: record("error"),
    success: record("success"),
    warning: record("warning"),
  }),
}));

const { appUpdateStartupAction, useAppUpdateStore } = await import("@/stores/appUpdateStore");
const { useAppStore } = await import("@/stores/appStore");
const { usePreferencesStore } = await import("@/stores/preferencesStore");

beforeEach(() => {
  calls.length = 0;
  toasts.length = 0;
  checkResult = null;
  confirmAnswer = true;
  downloadedReady = null;
  useAppStore.setState(useAppStore.getInitialState());
  useAppUpdateStore.setState({ downloading: null, progress: null, ready: null });
  usePreferencesStore.setState({ appUpdateInstalling: false });
});

describe("appUpdateStartupAction", () => {
  const act = (
    mode: "notify" | "onQuit",
    available: string | null,
    lastNotified: string | null = null,
    ready: string | null = null,
  ) => appUpdateStartupAction({ mode, available, lastNotified, ready });

  it("does nothing when nothing newer is out", () => {
    expect(act("notify", null)).toBe("none");
    expect(act("onQuit", null)).toBe("none");
  });

  it("announces a new version once when set to let you know", () => {
    expect(act("notify", "1.2.0")).toBe("toast");
    expect(act("notify", "1.2.0", "1.2.0")).toBe("none");
    expect(act("notify", "1.3.0", "1.2.0")).toBe("toast");
  });

  it("downloads every session when set to install on quit, announced or not", () => {
    expect(act("onQuit", "1.2.0")).toBe("download");
    expect(act("onQuit", "1.2.0", "1.2.0")).toBe("download");
  });

  it("leaves a version that's already downloaded alone", () => {
    expect(act("onQuit", "1.2.0", null, "1.2.0")).toBe("none");
    expect(act("notify", "1.2.0", null, "1.2.0")).toBe("none");
  });
});

describe("downloading", () => {
  it("downloads without installing or restarting", async () => {
    await useAppUpdateStore.getState().download({
      channel: "stable",
      branch: "main",
      version: "1.2.0",
      allowDowngrade: true,
    });
    expect(calls).toEqual(["download_update"]);
    expect(useAppUpdateStore.getState().ready).toBe("1.2.0");
    expect(useAppUpdateStore.getState().downloading).toBeNull();
  });

  it("Restart now installs, then relaunches", async () => {
    useAppUpdateStore.setState({ ready: "1.2.0" });
    expect(await useAppUpdateStore.getState().restartNow()).toBe(true);
    expect(calls).toEqual(["install_downloaded_update", "relaunch"]);
  });

  it("Restart now asks about unsaved changes and installs nothing if you say no", async () => {
    useAppUpdateStore.setState({ ready: "1.2.0" });
    useAppStore.setState({ hasChanges: true });
    confirmAnswer = false;
    expect(await useAppUpdateStore.getState().restartNow()).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("startup check", () => {
  it("lets you know once per version and downloads only when asked", async () => {
    checkResult = { version: "1.2.0" };
    await useAppUpdateStore.getState().checkAndNotify();
    await useAppUpdateStore.getState().checkAndNotify();
    const notices = toasts.filter((t) => t.title === "SLEAP v1.2.0 is available");
    expect(notices).toHaveLength(1);
    expect(calls).not.toContain("download_update");

    notices[0].action!.onClick();
    await waitFor(() =>
      expect(toasts.map((t) => t.title)).toContain("SLEAP v1.2.0 will be installed when you quit."),
    );
    expect(calls).toContain("download_update");
    expect(calls).not.toContain("install_downloaded_update");
    expect(calls).not.toContain("relaunch");
  });

  it("downloads in the background when set to install on quit, and says so after each download", async () => {
    useAppStore.setState({ appInstallMode: "onQuit" });
    checkResult = { version: "1.2.0" };
    await useAppUpdateStore.getState().checkAndNotify();
    expect(calls.filter((c) => c === "download_update")).toHaveLength(1);
    expect(toasts.map((t) => t.title)).toEqual(["SLEAP v1.2.0 will be installed when you quit."]);
    expect(toasts[0].action?.label).toBe("Restart now");

    // Next session (after a crash, say): downloads again, since the download
    // only lasts until quit, and says so again.
    useAppUpdateStore.setState({ ready: null });
    await useAppUpdateStore.getState().checkAndNotify();
    expect(calls.filter((c) => c === "download_update")).toHaveLength(2);
    expect(toasts).toHaveLength(2);
    expect(calls).not.toContain("install_downloaded_update");
    expect(calls).not.toContain("relaunch");
  });
});

describe("Environment panel", () => {
  it("shows a downloaded update as ready to install on quit, with Restart now", async () => {
    // Downloaded earlier, e.g. by the startup check or another window.
    downloadedReady = "1.2.0";
    const { AppUpdateSection } = await import("@/components/panels/EnvironmentPanel");
    const { baseElement } = render(createElement(AppUpdateSection));
    await waitFor(() => expect(baseElement.textContent).toContain("v1.2.0 ready"));
    fireEvent.click(screen.getByTitle("Show SLEAP details"));
    expect(baseElement.textContent).toContain("It installs when you quit SLEAP.");
    expect(screen.getByRole("button", { name: /Restart now/ })).toBeInTheDocument();
    // Showing it installs nothing.
    expect(calls).not.toContain("install_downloaded_update");
    expect(calls).not.toContain("relaunch");
  });
});
