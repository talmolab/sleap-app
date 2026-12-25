/**
 * Navigate tools (off until the user turns on "Navigate"): they move the
 * user's view — go to a frame, select and zoom to an instance, toggle what is
 * drawn, open a panel, run Label QC, open a recent project. None changes a label. They refuse while
 * the user is in the middle of something (a dialog, a drag, placing nodes,
 * building a skeleton, loading).
 */
import { useAppStore } from "@/stores/appStore";
import { openRecentProject, sameRecentPath } from "@/lib/recentProjects";
import { openQcReview, useQcStore } from "@/stores/qcStore";
import { AutomationError } from "./errors";
import { findInstance } from "./instances";
import { listQcFlags, requireLabels } from "./qcFlags";
import { FRAME_ARG, resolveFrame, VIDEO_ARG } from "./lookTools";
import { textResult, type Tool } from "./registry";

/** Throws BUSY when moving the view now would get in the user's way. */
export function requireIdleView(): void {
  const app = useAppStore.getState();
  const busy = (why: string) =>
    new AutomationError("BUSY", `The user is ${why} in SLEAP, so the view can't move now. Try again in a moment, or ask them.`);
  if (app.isLoading) throw busy("waiting for something to load");
  if (app.skeletonBuildMode) throw busy("building the skeleton");
  if (app.isScrubbing || app.windowDragActive) throw busy("dragging");
  if (app.labelingMode === "place" && app.placementNodeIdx !== null) throw busy("placing nodes");
  if (typeof document !== "undefined" && document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"]')) {
    throw busy("in a dialog");
  }
}

/** Show `videoIdx`/`frameIdx`. */
function showFrame(videoIdx: number, frameIdx: number): void {
  const app = useAppStore.getState();
  const video = requireLabels().videos[videoIdx];
  if (app.video !== video) app.setVideo(video);
  useAppStore.getState().setFrameIdx(frameIdx);
}

const where = () => {
  const app = useAppStore.getState();
  const labels = requireLabels();
  return { video: app.video ? labels.videos.indexOf(app.video) : null, frame: app.frameIdx };
};

export const goToFrameTool: Tool = {
  name: "go_to_frame",
  level: "navigate",
  description: "Show a frame to the user (moves their view; stops playback). Use it to point the user at something you found.",
  inputSchema: {
    type: "object",
    properties: { video: VIDEO_ARG, frame: { ...FRAME_ARG, description: "Frame index (0-based)." } },
    required: ["frame"],
    additionalProperties: false,
  },
  annotations: { title: "Go to a frame", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args) {
    const labels = requireLabels();
    const { videoIdx, frameIdx } = resolveFrame(labels, args);
    requireIdleView();
    showFrame(videoIdx, frameIdx);
    return textResult({ now_showing: where() });
  },
};

export const selectInstanceTool: Tool = {
  name: "select_instance",
  level: "navigate",
  description: "Go to an instance's frame and select it (and zoom to it unless zoom is false), so the user sees what you mean.",
  inputSchema: {
    type: "object",
    properties: {
      instance: { type: "string", description: "Instance id from get_frame." },
      zoom: { type: "boolean", description: "Zoom to it (default true)." },
    },
    required: ["instance"],
    additionalProperties: false,
  },
  annotations: { title: "Select an instance", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args) {
    const t = findInstance(requireLabels(), args.instance as string);
    requireIdleView();
    showFrame(t.videoIdx, t.frameIdx);
    const app = useAppStore.getState();
    app.setInstance(t.instance);
    if (args.zoom !== false) app.set("fitSelection", true);
    return textResult({ selected: t.id, now_showing: where() });
  },
};

export const zoomToTool: Tool = {
  name: "zoom_to",
  level: "navigate",
  description: "Zoom the user's view: to an instance (by id; selects it), or with no instance back out to the whole frame.",
  inputSchema: {
    type: "object",
    properties: { instance: { type: "string", description: "Instance id from get_frame. Omit to show the whole frame." } },
    additionalProperties: false,
  },
  annotations: { title: "Zoom the view", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args) {
    requireLabels();
    if (args.instance === undefined) {
      requireIdleView();
      const app = useAppStore.getState();
      app.setZoomMode("fit", true);
      app.resetView();
      return textResult({ zoom: "whole frame", now_showing: where() });
    }
    return selectInstanceTool.handler({ instance: args.instance, zoom: true }, {});
  },
};

/** set_overlay's switches → the View menu's settings. */
const OVERLAYS = {
  instances: "showInstances",
  node_labels: "showLabels",
  edges: "showEdges",
  boxes: "showPoseBboxes",
  non_visible_nodes: "showNonVisibleNodes",
  color_predicted: "colorPredicted",
} as const;

export const setOverlayTool: Tool = {
  name: "set_overlay",
  level: "navigate",
  description:
    "Turn View settings on or off for the user: instances (all poses), node_labels (node names), edges, boxes (boxes around poses), non_visible_nodes (nodes marked not visible), color_predicted (predictions in their own color). Only the ones you pass change.",
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(Object.keys(OVERLAYS).map((k) => [k, { type: "boolean" }])),
    additionalProperties: false,
  },
  annotations: { title: "Set view overlays", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args) {
    const app = useAppStore.getState();
    for (const [arg, key] of Object.entries(OVERLAYS)) {
      if (typeof args[arg] === "boolean") app.set(key, args[arg] as boolean);
    }
    const now = useAppStore.getState();
    return textResult(Object.fromEntries(Object.entries(OVERLAYS).map(([arg, key]) => [arg, now[key]])));
  },
};

/** Sidebar panels an AI agent may open (Debug stays out of reach). */
const PANELS = ["videos", "skeleton", "instances", "view", "suggestions", "frames", "qc", "inference", "training", "environment", "notifications", "connect"];

export const openPanelTool: Tool = {
  name: "open_panel",
  level: "navigate",
  description:
    "Show the user a sidebar panel (videos, skeleton, instances, view, suggestions, frames, qc = Label QC, inference, training, environment, notifications, connect), the Label QC Review window (label_qc_review; needs a Label QC run), or the Model Metrics dialog (model_metrics). Opening changes nothing.",
  inputSchema: {
    type: "object",
    properties: { panel: { type: "string", enum: [...PANELS, "label_qc_review", "model_metrics"] } },
    required: ["panel"],
    additionalProperties: false,
  },
  annotations: { title: "Open a panel", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args) {
    requireIdleView();
    const panel = args.panel as string;
    const app = useAppStore.getState();
    if (panel === "label_qc_review") {
      requireLabels();
      if (!openQcReview()) {
        throw new AutomationError("NO_QC_RUN", "There is nothing to review: run Label QC first (run_label_qc), or it flagged nothing.");
      }
    } else if (panel === "model_metrics") {
      app.setModelMetricsDialogOpen(true);
    } else {
      app.openPanel(panel);
    }
    return textResult({ opened: panel });
  },
};

/** Recent Projects, newest first, as AI agents see them. */
export function recentProjectsView() {
  const app = useAppStore.getState();
  return [...app.recentProjects]
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    .map((r) => ({ path: r.path, name: r.name, open_here: !!app.projectPath && sameRecentPath(r.path, app.projectPath) }));
}

export const listRecentProjectsTool: Tool = {
  name: "list_recent_projects",
  level: "look",
  description:
    "The user's Recent Projects (File ▸ Open Recent), newest first: path, name, and whether it's the project open in this window. open_project can open any of them.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "List recent projects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler() {
    return textResult({ recent_projects: recentProjectsView() });
  },
};

export const openProjectTool: Tool = {
  name: "open_project",
  level: "navigate",
  description:
    "Open one of the user's Recent Projects (path from list_recent_projects). Only Recent Projects can be opened; for any other file, ask the user to open it (File ▸ Open). If this window already has a project, it opens in a new SLEAP window and nothing here is closed; AI agents keep seeing this window until the user clicks \"Use this window\" in the new one.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "A path exactly as list_recent_projects gives it." } },
    required: ["path"],
    additionalProperties: false,
  },
  annotations: { title: "Open a recent project", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args) {
    const path = String(args.path ?? "");
    const app = useAppStore.getState();
    const recent = app.recentProjects.find((r) => sameRecentPath(r.path, path));
    if (!recent) {
      throw new AutomationError(
        "NOT_RECENT",
        "That isn't in the user's Recent Projects (see list_recent_projects). Ask the user to open it with File ▸ Open.",
      );
    }
    if (app.projectPath && sameRecentPath(app.projectPath, recent.path)) {
      return textResult({ opened: recent.path, where: "already open in this window" });
    }
    requireIdleView();
    const hadProject = !!app.labels;
    const ok = await openRecentProject(recent.path);
    if (!ok) throw new AutomationError("OPEN_FAILED", `SLEAP couldn't open ${recent.name}; the user sees why in SLEAP.`);
    return textResult(
      hadProject
        ? {
            opened: recent.path,
            where: "a new SLEAP window",
            note: 'AI agents still see this window. Ask the user to click "Use this window" (the robot badge in the new window\'s status bar) if you need the new one.',
          }
        : { opened: recent.path, where: "this window" },
    );
  },
};

/** Longest a run_label_qc call waits before answering "still running". */
export const QC_WAIT_MS = 40_000;

export const runLabelQcTool: Tool = {
  name: "run_label_qc",
  level: "navigate",
  description:
    "Run Label QC with the user's current settings (as Analyze → Label Quality Check does): it scores the labels and flags poses that look wrong. Changes no labels. Returns how many flags are open; then use list_qc_flags.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Run Label QC", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler() {
    const labels = requireLabels();
    const qc = useQcStore.getState();
    if (qc.labels === labels && qc.state === "running") {
      throw new AutomationError("QC_RUNNING", "Label QC is already running. Call list_qc_flags in a moment.");
    }
    const run = qc.run(labels);
    const timedOut = await Promise.race([
      run.then(() => false),
      new Promise<boolean>((r) => setTimeout(() => r(true), QC_WAIT_MS)),
    ]);
    const after = useQcStore.getState();
    if (timedOut || after.state === "running") {
      return textResult({ state: "running", message: "Label QC is still running. Call list_qc_flags in a minute." });
    }
    if (after.labels !== labels || after.state !== "done") {
      throw new AutomationError("BAD_INPUT", "Label QC couldn't run on this project (SLEAP showed the user why).");
    }
    return textResult({ state: "done", open_flags: listQcFlags().length });
  },
};

export const NAVIGATE_TOOLS: Tool[] = [
  goToFrameTool,
  selectInstanceTool,
  zoomToTool,
  setOverlayTool,
  openPanelTool,
  runLabelQcTool,
  listRecentProjectsTool,
  openProjectTool,
];
