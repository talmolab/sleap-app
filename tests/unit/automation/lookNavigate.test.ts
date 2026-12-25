// Why: AI agents read the project through the Look tools and move the user's view with Navigate ones; both must say
// exactly what is there, keep ids stable, and stay off unless the user turned their level on.
import { describe, it, expect, beforeEach, afterEach } from "../../bun-test";
import { SuggestionFrame, Track } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useQcStore } from "@/stores/qcStore";
import { useProposalStore } from "@/stores/proposalStore";
import { setQcReviewedBackend, memoryBackend } from "@/lib/qcReviewed";
import { registry, TOOLS } from "@/automation/tools";
import { findInstance } from "@/automation/instances";
import { enabledLevels, LEVELS } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { loadFixtureWithOneInstance, anomalyAt } from "../helpers/automationFixture";

let project: ReturnType<typeof loadFixtureWithOneInstance>;

const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content.find((c) => c.type === "text")!.text!);

async function code(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    return (e as AutomationError).code;
  }
  return null;
}

const seedQc = () =>
  useQcStore.setState({
    labels: project.labels,
    state: "done",
    findings: [],
    anomaly: { instances: [anomalyAt(20, 1, 0.9)], featureNames: [], gmmThreshold: 0.95 },
    threshold: 0.7,
    rescored: new Map(),
  });

beforeEach(async () => {
  setQcReviewedBackend(memoryBackend());
  useQcStore.getState().reset();
  useProposalStore.getState().clear();
  project = loadFixtureWithOneInstance();
  await Promise.resolve();
});

afterEach(() => {
  for (const el of document.querySelectorAll("[data-test-dialog]")) el.remove();
});

describe("Look tools", () => {
  it("get_frame lists every instance with an id, its nodes by name in frame pixels, and the frame's flags", async () => {
    seedQc();
    const out = json(await registry.call("get_frame", { video: 0, frame: 20 }));
    expect(out).toMatchObject({ video: 0, frame: 20, negative: false, suggested: false, qc_flags: 1 });
    expect(out.instances).toHaveLength(2);
    expect(out.instances[1].id).toMatch(/^v0:f20:i1:[0-9a-f]{6}$/);
    expect(out.instances[1]).toMatchObject({ kind: "user", track: null, nodes: { nose: { x: 300, y: 100, visible: true } } });
    // Defaults to the frame on screen.
    expect(json(await registry.call("get_frame", {})).frame).toBe(10);
    expect(await code(() => registry.call("get_frame", { video: 0, frame: 100 }))).toBe("BAD_INPUT");
  });

  // Why: an id must keep pointing at the same animal when others on the frame come and go, and stop once it changes.
  it("instance ids survive other instances being removed, not the pose changing", async () => {
    const id = json(await registry.call("get_frame", { frame: 20 })).instances[1].id;
    const lf = project.labels.find({ video: project.video, frameIdx: 20 })[0];
    const target = lf.instances[1];
    lf.instances.splice(0, 1);
    const found = findInstance(project.labels, id);
    expect(found.instance).toBe(target);
    expect(found.id).toMatch(/^v0:f20:i0:/);
    target.points[0].xy = [1, 1];
    expect(() => findInstance(project.labels, id)).toThrow(/any more/);
    expect(() => findInstance(project.labels, "nope")).toThrow(/not an instance id/);
  });

  it("get_view says what the user is looking at", async () => {
    const out = json(await registry.call("get_view", {}));
    expect(out).toMatchObject({ video: 0, frame: 10, seekbar_selection: null });
    expect(out.selected_instance).toMatch(/^v0:f10:i0:/);
  });

  it("list_frames filters and pages", async () => {
    const page1 = json(await registry.call("list_frames", { limit: 1 }));
    expect(page1).toMatchObject({ filter: "labeled", total: 2, next_cursor: "1" });
    expect(page1.frames).toEqual([{ video: 0, frame: 10, user: 1, predicted: 0 }]);
    const page2 = json(await registry.call("list_frames", { limit: 1, cursor: page1.next_cursor }));
    expect(page2.frames[0].frame).toBe(20);
    expect(page2.next_cursor).toBeNull();

    expect(await code(() => registry.call("list_frames", { filter: "qc" }))).toBe("NO_QC_RUN");
    seedQc();
    expect(json(await registry.call("list_frames", { filter: "qc" })).frames.map((f: { frame: number }) => f.frame)).toEqual([20]);

    project.labels.find({ video: project.video, frameIdx: 10 })[0].isNegative = true;
    expect(json(await registry.call("list_frames", { filter: "negative" })).total).toBe(1);
    project.labels.suggestions = [new SuggestionFrame({ video: project.video, frameIdx: 55 })];
    expect(json(await registry.call("list_frames", { filter: "suggested" })).frames).toEqual([
      { video: 0, frame: 55, user: 0, predicted: 0 },
    ]);
    expect(json(await registry.call("get_frame", { frame: 55 })).suggested).toBe(true);
  });

  it("list_videos, get_skeleton and list_tracks describe the project", async () => {
    const vids = json(await registry.call("list_videos", {}));
    expect(vids.videos[0]).toMatchObject({ video: 0, file: "clip.mp4", frames: 100, labeled_frames: 2, user_instances: 3, on_screen: true });
    const sk = json(await registry.call("get_skeleton", {}));
    expect(sk.skeletons[0]).toMatchObject({ nodes: ["nose", "head", "tail"], edges: [["nose", "head"], ["head", "tail"]] });
    const a = new Track("mouse-a");
    project.labels.tracks.push(a);
    project.labels.find({ video: project.video, frameIdx: 10 })[0].instances[0].track = a;
    project.labels.find({ video: project.video, frameIdx: 20 })[0].instances[0].track = a;
    const tr = json(await registry.call("list_tracks", {}));
    expect(tr.tracks).toEqual([{ name: "mouse-a", user_instances: 2, predicted_instances: 0, spans: [{ video: 0, first: 10, last: 20 }] }]);
  });

  it("render_frame checks its arguments before drawing", async () => {
    expect(await code(() => registry.call("render_frame", { video: 3 }))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("render_frame", { frame: 20, instance: "v0:f20:i0:000000" }))).toBe("UNKNOWN_INSTANCE");
    const id = json(await registry.call("get_frame", { frame: 20 })).instances[0].id;
    expect(await code(() => registry.call("render_frame", { frame: 10, instance: id }))).toBe("BAD_INPUT");
  });
});

describe("Navigate tools", () => {
  it("go_to_frame and select_instance move the user's view", async () => {
    json(await registry.call("go_to_frame", { frame: 42 }));
    expect(useAppStore.getState().frameIdx).toBe(42);
    const id = json(await registry.call("get_frame", { frame: 20 })).instances[1].id;
    const out = json(await registry.call("select_instance", { instance: id }));
    expect(out.now_showing).toEqual({ video: 0, frame: 20 });
    const app = useAppStore.getState();
    expect(app.instance).toBe(project.labels.find({ video: project.video, frameIdx: 20 })[0].instances[1]);
    expect(app.fitSelection).toBe(true);
  });

  // Why: an AI agent must never yank the view while the user is in a dialog or placing nodes.
  it("refuses while the user is busy", async () => {
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("data-state", "open");
    dlg.setAttribute("data-test-dialog", "");
    document.body.appendChild(dlg);
    expect(await code(() => registry.call("go_to_frame", { frame: 42 }))).toBe("BUSY");
    dlg.remove();
    useAppStore.setState({ skeletonBuildMode: true });
    expect(await code(() => registry.call("go_to_frame", { frame: 42 }))).toBe("BUSY");
    expect(useAppStore.getState().frameIdx).toBe(10);
  });

  it("set_overlay, zoom_to and open_panel change only the view", async () => {
    const out = json(await registry.call("set_overlay", { node_labels: false, boxes: true }));
    expect(out).toMatchObject({ node_labels: false, boxes: true });
    expect(useAppStore.getState().showLabels).toBe(false);
    const before = useAppStore.getState().resetViewNonce;
    await registry.call("zoom_to", {});
    expect(useAppStore.getState().resetViewNonce).toBe(before + 1);
    await registry.call("open_panel", { panel: "qc" });
    expect(useAppStore.getState().sidebarOpenPanels).toContain("qc");
    expect(await code(() => registry.call("open_panel", { panel: "debug" }))).toBe("BAD_INPUT");
  });

  it("run_label_qc runs Label QC and reports the open flags", async () => {
    useQcStore.setState({
      run: async () => {
        seedQc();
      },
    });
    expect(json(await registry.call("run_label_qc", {}))).toEqual({ state: "done", open_flags: 1 });
  });
});

describe("recent projects", () => {
  // Why: hand-test: asked to open a file, the AI agent had no tool and fumbled for 25 s. It may open only
  // the user's Recent Projects (paths SLEAP already trusts), never an arbitrary path.
  it("lists Recent Projects newest first and opens only those", async () => {
    useAppStore.setState({
      projectPath: "/p/b.slp",
      recentProjects: [
        { path: "/p/a.slp", name: "a.slp", lastOpenedAt: 1 },
        { path: "/p/b.slp", name: "b.slp", lastOpenedAt: 2 },
      ],
    });
    expect(json(await registry.call("list_recent_projects", {})).recent_projects).toEqual([
      { path: "/p/b.slp", name: "b.slp", open_here: true },
      { path: "/p/a.slp", name: "a.slp", open_here: false },
    ]);
    expect(await code(() => registry.call("open_project", { path: "/etc/passwd" }))).toBe("NOT_RECENT");
    expect(json(await registry.call("open_project", { path: "/p/b.slp" })).where).toBe("already open in this window");
  });
});

describe("permission levels", () => {
  // Why: a level that's off must hide its tools and refuse calls to them.
  it("hides and refuses the tools of levels that are off", async () => {
    const levels = enabledLevels({ navigate: false });
    const names = registry.list(levels).map((t) => t.name);
    expect(names).toContain("get_frame");
    expect(names).toContain("propose_fix");
    expect(names).not.toContain("go_to_frame");
    expect(await code(() => registry.call("go_to_frame", { frame: 1 }, { levels }))).toBe("LEVEL_OFF");
    const off = await registry.callSafe("go_to_frame", { frame: 1 }, { levels });
    expect(off.content[0]).toMatchObject({ text: expect.stringContaining('needs "Navigate"') });
    expect(useAppStore.getState().frameIdx).toBe(10);
    expect(registry.list(enabledLevels({ suggest: false })).some((t) => t.name.startsWith("propose_"))).toBe(false);
    // Look can't be turned off.
    expect(enabledLevels({ look: false }).has("look")).toBe(true);
  });

  // Why: the settings list shows a level only once this build has its tools.
  it("marks exactly the levels that have tools as ready", () => {
    for (const l of LEVELS) expect(TOOLS.some((t) => t.level === l.id)).toBe(l.ready);
  });

  it("get_session tells the AI agent who it is and what it may do", async () => {
    const out = json(await registry.call("get_session", {}, { client: "Cursor", levels: enabledLevels({ edit: false, jobs: false }) }));
    expect(out.access).toEqual({ you_are: "Cursor", levels_on: ["Look", "Suggest", "Navigate"], levels_off: ["Edit", "Run jobs"] });
  });
});
