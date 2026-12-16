/**
 * Models ▸ Library: what the table says about each model folder, the set
 * "Run Inference" sends, the dialog itself on a fake disk, and the
 * Library / Train / Run tabs.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { DiscoveredModel } from "@/lib/modelDiscovery";
import { modelHeadLabel, modelKindLabel, modelMatches, modelUsedAs, pipelineSetFor } from "@/lib/models/library";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/path", () => ({
  dirname: async (p: string) => p.slice(0, p.lastIndexOf("/")),
  join: async (...parts: string[]) => parts.join("/"),
}));

const cfg = (head: string, run: string) =>
  `model_config:\n  head_configs:\n    ${head}:\n      confmaps: {}\ntrainer_config:\n  run_name: "${run}"\n`;
const FILES: Record<string, string> = {
  "/p/models/c1/training_config.yaml": cfg("centroid", "241210_100000.centroid"),
  "/p/models/ci1/training_config.yaml": cfg("centered_instance", "241210_110000.centered_instance"),
  "/p/models/ci_new/training_config.yaml": cfg("centered_instance", "241211_090000.centered_instance"),
};
const DIRS: Record<string, { name: string; isDirectory: boolean }[]> = {
  "/p": [{ name: "models", isDirectory: true }],
  "/p/models": [
    { name: "c1", isDirectory: true },
    { name: "ci1", isDirectory: true },
    { name: "ci_new", isDirectory: true },
  ],
  "/p/models/c1": [{ name: "training_config.yaml", isDirectory: false }, { name: "best.ckpt", isDirectory: false }],
  "/p/models/ci1": [{ name: "training_config.yaml", isDirectory: false }, { name: "best.ckpt", isDirectory: false }],
  // Stopped before its first validation: resumable, not runnable.
  "/p/models/ci_new": [{ name: "training_config.yaml", isDirectory: false }, { name: "last.ckpt", isDirectory: false }],
};
const MTIMES: Record<string, number> = { "/p/models/c1": 1000, "/p/models/ci1": 2000, "/p/models/ci_new": 3000 };
vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: async (p: string) => {
    if (!DIRS[p]) throw new Error(`ENOENT ${p}`);
    return DIRS[p];
  },
  readTextFile: async (p: string) => {
    if (FILES[p] === undefined) throw new Error(`ENOENT ${p}`);
    return FILES[p];
  },
  exists: async (p: string) => p in FILES || p in DIRS,
  stat: async (p: string) => ({ mtime: new Date(MTIMES[p] ?? 0) }),
}));

const model = (over: Partial<DiscoveredModel>): DiscoveredModel => ({
  path: "/m/x",
  headKey: "centroid",
  runName: null,
  mtimeMs: 0,
  checkpointFile: "best.ckpt",
  kind: "trained",
  runnable: true,
  ...over,
});

describe("library helpers", () => {
  it("names a model's kind and head, box crops included", () => {
    expect(modelKindLabel({ kind: "exported" })).toBe("Export");
    expect(modelKindLabel({ kind: "legacy" })).toBe("SLEAP 1.x");
    expect(modelKindLabel({})).toBe("Checkpoint");
    expect(modelHeadLabel({ headKey: "centered_instance", cropMode: "bbox" })).toBe("Centered Instance (box crops)");
    expect(modelHeadLabel({ headKey: "bbox_detr" })).toBe("Box Detector (DETR)");
  });

  it("lists the pipelines a model is a stage of", () => {
    expect(modelUsedAs({ headKey: "centroid" })).toEqual(["Top-Down, stage 1", "Top-Down + ID, stage 1", "Centroid Only"]);
    expect(modelUsedAs({ headKey: "bbox_ssd" })).toEqual([
      "Box Detector",
      "Top-Down (Box Crops), stage 1",
      "Top-Down + ID (Box Crops), stage 1",
    ]);
  });

  it("pairs a stage with the newest runnable model for the other stage", () => {
    const c = model({ path: "/m/c", headKey: "centroid", mtimeMs: 1 });
    const ciOld = model({ path: "/m/ci_old", headKey: "centered_instance", cropMode: "fixed", mtimeMs: 2 });
    const ciNew = model({ path: "/m/ci_new", headKey: "centered_instance", cropMode: "fixed", mtimeMs: 3 });
    const ciLast = model({ path: "/m/ci_last", headKey: "centered_instance", cropMode: "fixed", mtimeMs: 4, runnable: false });
    expect(pipelineSetFor(c, [c, ciOld, ciNew, ciLast])).toEqual({ pipeline: "top-down", paths: ["/m/c", "/m/ci_new"] });
    expect(pipelineSetFor(ciOld, [c, ciOld, ciNew])).toEqual({ pipeline: "top-down", paths: ["/m/c", "/m/ci_old"] });
    // A lone centroid runs as Centroid Only; a model sleap-nn can't load doesn't run.
    expect(pipelineSetFor(c, [c])).toEqual({ pipeline: "centroid", paths: ["/m/c"] });
    expect(pipelineSetFor(ciLast, [c, ciLast])).toBeNull();
    // A plain (fixed-crop) centered-instance model needs a centroid model to run.
    expect(pipelineSetFor(ciOld, [ciOld])).toBeNull();
  });

  it("searches run names, paths and heads", () => {
    const m = model({ path: "/m/250101.centroid", runName: "250101.centroid" });
    expect(modelMatches(m, "")).toBe(true);
    expect(modelMatches(m, "CENTROID")).toBe(true);
    expect(modelMatches(m, "bottom")).toBe(false);
  });
});

let ModelLibraryDialog: typeof import("@/components/models/ModelLibraryDialog").ModelLibraryDialog;
let ModelsWindowTabs: typeof import("@/components/models/ModelsWindowTabs").ModelsWindowTabs;
let useAppStore: typeof import("@/stores/appStore").useAppStore;

beforeAll(async () => {
  ({ ModelLibraryDialog } = await import("@/components/models/ModelLibraryDialog"));
  ({ ModelsWindowTabs } = await import("@/components/models/ModelsWindowTabs"));
  ({ useAppStore } = await import("@/stores/appStore"));
});
beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
});
afterEach(() => cleanup());

describe("Library dialog", () => {
  it("lists the models next to the project, with what each can do", async () => {
    useAppStore.setState({ projectPath: "/p/project.slp", modelLibraryOpen: true } as never);
    render(<ModelLibraryDialog />);
    const table = await screen.findByTestId("model-library-table");
    const rows = within(table).getAllByRole("row").slice(1);
    // Newest first.
    expect(rows.map((r) => r.querySelector("td")?.textContent)).toEqual([
      "241211_090000.centered_instance",
      "241210_110000.centered_instance",
      "241210_100000.centroid",
    ]);
    expect(rows[0].textContent).toContain("No best.ckpt yet");
    // The newest, last.ckpt-only run is selected first: it can't be run.
    expect(screen.getByRole("button", { name: "Run Inference" })).toBeDisabled();
  });

  it("Run Inference sends the model and its pipeline partner to the Inference panel", async () => {
    useAppStore.setState({ projectPath: "/p/project.slp", modelLibraryOpen: true } as never);
    render(<ModelLibraryDialog />);
    const table = await screen.findByTestId("model-library-table");
    fireEvent.click(within(table).getByText("241210_100000.centroid"));
    const run = screen.getByRole("button", { name: "Run Inference" });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    expect(useAppStore.getState().inferenceModelsRequest).toEqual({
      pipeline: "top-down",
      paths: ["/p/models/c1", "/p/models/ci1"],
    });
    expect(useAppStore.getState().modelLibraryOpen).toBe(false);
  });
});

describe("Models window tabs", () => {
  it("switches to Train through the Training panel, closing the current tab", () => {
    const onLeave = vi.fn();
    render(<ModelsWindowTabs active="library" onLeave={onLeave} />);
    expect(screen.getByRole("tab", { name: "Library" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Train" }));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().configDialogRequest).toBe("training");
  });

  it("switches to the Library", () => {
    render(<ModelsWindowTabs active="run" onLeave={() => {}} />);
    fireEvent.click(screen.getByRole("tab", { name: "Library" }));
    expect(useAppStore.getState().modelLibraryOpen).toBe(true);
  });
});
