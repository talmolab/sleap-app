/**
 * Installs run one at a time. Two `uv` commands at once fight over uv's lock
 * and the shared install log, and updating uv under a running tool install
 * breaks that install, so a second request (another Update, or Update all)
 * waits its turn and the panel says so.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProcessEvent, UvTool } from "@/platform/backend";

(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: async () => null,
};

/** Every backend install started, in order, each finished by the test. */
const started: { what: string; finish: (ok?: boolean) => void }[] = [];
function pending(what: string, onEvent: (e: ProcessEvent) => void) {
  return new Promise<void>((resolve) => {
    started.push({
      what,
      finish: (ok = true) => {
        onEvent({ event: "finished", data: { success: ok, code: ok ? 0 : 1 } } as ProcessEvent);
        resolve();
      },
    });
  });
}

const realBackend = { ...(await import("@/platform/backend")) };
vi.mock("@/platform/backend", () => ({
  ...realBackend,
  detectGpu: async () => "cpu",
  updateUv: (onEvent: (e: ProcessEvent) => void) => pending("uv", onEvent),
  detectSleapNnExtras: async () => ({ onnx: false, tensorrt: false, backbones: false, pythonVersion: "3.12.7", sleapIoVersion: null, tensorrtSupported: false, error: null }),
  // sleap-nn and sleap-connect update through `uv tool install` (with their specs).
  installUvTool: (pkg: string, _py: unknown, _force: boolean, onEvent: (e: ProcessEvent) => void) =>
    pending(pkg.match(/^sleap-(nn|connect)/)?.[0] ?? pkg, onEvent),
  upgradeUvTool: (pkg: string, onEvent: (e: ProcessEvent) => void) => pending(pkg, onEvent),
}));
vi.mock("@/platform/index", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.2.0-7" }));
vi.mock("@/lib/updateCheckCache", () => ({ checkUpdateCached: async () => null }));

const { useEnvironmentStore } = await import("@/stores/environmentStore");
const { EnvironmentPanel } = await import("@/components/panels/EnvironmentPanel");

const env = () => useEnvironmentStore.getState();
const tool = (name: string, over: Partial<UvTool> = {}): UvTool => ({
  name,
  version: name === "sleap-nn" ? "0.4.0a3" : "0.1.0a3",
  commands: [name],
  updateAvailable: false,
  latestVersion: null,
  commit: null,
  ...over,
});
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  started.length = 0;
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getInitialState(),
    refresh: async () => {},
    detectAccelerator: async () => {},
    detectExtras: async () => {},
    detectionStatus: "done",
    uv: { available: true, version: "0.11.8", path: "uv", pythonDir: null, updateAvailable: true, latestVersion: "0.11.9", selfUpdateSupported: true },
    sleapNnChannel: "prerelease",
    pypiVersions: { sleapNn: ["0.3.5", "0.4.0a3", "0.4.0a4"], sleapIo: [], error: null },
    tools: [
      tool("sleap-nn", { updateAvailable: true, latestVersion: "0.4.0a4" }),
      tool("sleap-connect", { updateAvailable: true, latestVersion: "0.1.0a4" }),
    ],
  });
});
afterEach(() => cleanup());

describe("install queue", () => {
  it("runs one install at a time, in the order asked, and skips a repeat that still waits", async () => {
    const a = env().doUpdateUv();
    const b = env().doUpgradeTool("sleap-nn");
    void env().doUpgradeTool("sleap-nn"); // asked twice while waiting: once
    await flush();
    expect(started.map((s) => s.what)).toEqual(["uv"]);
    expect(env().installRunning).toBe("uv");
    expect(env().installQueue.map((q) => q.component)).toEqual(["sleap-nn"]);

    await act(async () => {
      started[0].finish();
      await a;
    });
    await flush();
    expect(started.map((s) => s.what)).toEqual(["uv", "sleap-nn"]);
    expect(env().installQueue).toEqual([]);

    await act(async () => {
      started[1].finish();
      await b;
    });
    expect(env().installRunning).toBeNull();
    expect(started).toHaveLength(2);
  });

  it("Update all starts every known update; the rows say which one runs and which wait", async () => {
    render(<EnvironmentPanel />);
    await flush();
    const all = screen.getByTestId("update-all");
    expect(all.textContent).toContain("Update all (3)");
    await act(async () => {
      fireEvent.click(all);
    });
    await flush();
    // uv first, so the tools install with the new uv.
    expect(started.map((s) => s.what)).toEqual(["uv"]);
    expect(screen.getByTestId("uv-section").textContent).toContain("Updating...");
    expect(screen.getByTestId("sleap-nn-section").textContent).toContain("Waiting");
    expect(screen.getByTestId("sleap-connect-section").textContent).toContain("Waiting");
    // Nothing left to start: the button goes away rather than queue them twice.
    expect(screen.queryByTestId("update-all")).toBeNull();

    for (let i = 0; i < 3; i++) {
      await act(async () => {
        started[i].finish();
      });
      await flush();
    }
    expect(started.map((s) => s.what)).toEqual(["uv", "sleap-nn", "sleap-connect"]);
  });
});
