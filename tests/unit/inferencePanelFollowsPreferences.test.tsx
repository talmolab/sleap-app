/**
 * The Inference panel follows its saved settings (appStore
 * `inferenceSettings`) while it's open. It used to read them once on mount
 * and save its whole state back on every change, so Reset Preferences or a
 * change in Preferences ▸ Compute was overwritten by the open panel. Also:
 * the panel starts on the backend Preferences ▸ Compute ▸ Run jobs on picks.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { InferenceConfig } from "@/stores/inferenceStore";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => "cpu",
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));

let InferencePanel: typeof import("@/components/panels/InferencePanel").InferencePanel;
let useInferenceStore: typeof import("@/stores/inferenceStore").useInferenceStore;
let useEnvironmentStore: typeof import("@/stores/environmentStore").useEnvironmentStore;
let useAppStore: typeof import("@/stores/appStore").useAppStore;
let useConnectStore: typeof import("@/stores/connectStore").useConnectStore;
let usePreferencesStore: typeof import("@/stores/preferencesStore").usePreferencesStore;
let confirmAndResetAll: typeof import("@/lib/settings/reset").confirmAndResetAll;
let useConfirmStore: typeof import("@/stores/confirmStore").useConfirmStore;

const startInference = vi.fn(async (_config: InferenceConfig) => {});

beforeAll(async () => {
  ({ InferencePanel } = await import("@/components/panels/InferencePanel"));
  ({ useInferenceStore } = await import("@/stores/inferenceStore"));
  ({ useEnvironmentStore } = await import("@/stores/environmentStore"));
  ({ useAppStore } = await import("@/stores/appStore"));
  ({ useConnectStore } = await import("@/stores/connectStore"));
  ({ usePreferencesStore } = await import("@/stores/preferencesStore"));
  ({ confirmAndResetAll } = await import("@/lib/settings/reset"));
  ({ useConfirmStore } = await import("@/stores/confirmStore"));
});

beforeEach(() => {
  startInference.mockClear();
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  useInferenceStore.setState({ status: "idle", startInference } as never);
  useEnvironmentStore.setState({ tools: [{ name: "sleap-nn" }], detectionStatus: "done" } as never);
});

afterEach(() => cleanup());

/** Track only needs no model, so Run is enabled without one. */
async function run(): Promise<InferenceConfig> {
  startInference.mockClear();
  fireEvent.click(screen.getByRole("button", { name: /Run Inference/ }));
  await waitFor(() => expect(startInference).toHaveBeenCalledTimes(1));
  return startInference.mock.calls[0][0] as unknown as InferenceConfig;
}

describe("Inference panel and its saved settings", () => {
  it("shows a change made in Preferences, and keeps it", async () => {
    useAppStore.getState().set("inferenceSettings", { device: "cpu", batchSize: 8 });
    render(<InferencePanel />);
    expect(screen.getByText("CPU")).toBeTruthy();

    await act(() => usePreferencesStore.getState().applySetting("compute.inferenceDevice", "mps"));
    await waitFor(() => expect(screen.getByText("MPS (Apple Silicon)")).toBeTruthy());
    expect(useAppStore.getState().inferenceSettings?.device).toBe("mps");
    expect(useAppStore.getState().inferenceSettings?.batchSize).toBe(8);
    fireEvent.click(screen.getByLabelText("Track only"));
    expect((await run()).device).toBe("mps");
  });

  it("doesn't undo Reset Preferences", async () => {
    useAppStore.getState().set("inferenceSettings", { batchSize: 16, peakThreshold: 0.5 });
    render(<InferencePanel />);
    fireEvent.click(screen.getByLabelText("Track only"));
    expect((await run()).batchSize).toBe(16);

    const reset = confirmAndResetAll();
    await waitFor(() => expect(useConfirmStore.getState().request).not.toBeNull());
    act(() => useConfirmStore.getState().respond(true));
    expect(await reset).toBe(true);

    await waitFor(() => expect(useAppStore.getState().inferenceSettings?.batchSize).toBe(4));
    expect(useAppStore.getState().inferenceSettings?.peakThreshold).toBe(0.2);
    const config = await run();
    expect(config.batchSize).toBe(4);
    expect(config.peakThreshold).toBe(0.2);
  });
});

describe("Run jobs on", () => {
  beforeEach(() => {
    useConnectStore.setState({
      connectionStatus: "disconnected",
      selectedWorkerId: "w1",
      pairedWorkers: [{ nodeId: "w1", label: "GPU Box", addrs: [], pairedAt: "2024-01-01T00:00:00.000Z" }],
    } as never);
  });

  // The Backend picker is in the (collapsed) Remote section.
  it("starts on this computer by default", () => {
    render(<InferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: "Remote" }));
    expect(screen.getByText("Local (this machine)")).toBeTruthy();
  });

  it("starts on the last used worker when preferred", () => {
    useAppStore.getState().set("runJobsOn", "worker");
    render(<InferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: "Remote" }));
    expect(screen.getByText("GPU Box")).toBeTruthy();
  });
});
