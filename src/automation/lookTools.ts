/**
 * Look (read-only) tools: what the user is looking at, any frame as text or
 * as a picture, and the project's videos, skeleton, frames and tracks. They
 * never change anything, not even the user's view.
 */
import { useAppStore } from "@/stores/appStore";
import { useQcStore } from "@/stores/qcStore";
import type { Labels, LabeledFrame } from "@/types";
import { AutomationError } from "./errors";
import { describeInstance, instanceId } from "./instances";
import { describeBox } from "./boxes";
import { listQcFlags, requireLabels } from "./qcFlags";
import {
  AUTO_LEVELS,
  DEFAULT_MAX_EDGE,
  ENHANCE_MODES,
  MAX_CANDIDATES,
  MAX_CROPS,
  renderFrame,
  type Enhance,
  type FrameRender,
  type LevelsArg,
  type RenderFrameOptions,
  type RenderOverlay,
  type RenderStyle,
} from "./render";
import { textResult, type JsonSchema, type Tool } from "./registry";
import type { BBox } from "./coords";
import { bytesToBase64 } from "./bytes";
import { MAX_REFERENCE_FRAMES, protocolFor, useLabelingProtocolStore } from "@/stores/labelingProtocolStore";

const round1 = (v: number) => Math.round(v * 10) / 10;

export const VIDEO_ARG: JsonSchema = {
  type: "integer",
  minimum: 0,
  description: "Video index (from list_videos). Default: the video on screen.",
};
export const FRAME_ARG: JsonSchema = {
  type: "integer",
  minimum: 0,
  description: "Frame index (0-based). Default: the frame on screen.",
};
const LIMIT: JsonSchema = { type: "integer", minimum: 1, maximum: 500, description: "Most items to return (default 100)." };
const CURSOR: JsonSchema = { type: "string", description: "next_cursor from the previous page." };

/** One page of a list: `limit` items after `cursor` (an offset), and the next cursor. */
export function page<T>(all: T[], args: Record<string, unknown>, def = 100) {
  const limit = (args.limit as number | undefined) ?? def;
  const offset = args.cursor === undefined ? 0 : Number(args.cursor);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new AutomationError("BAD_INPUT", `cursor "${String(args.cursor)}" isn't one this tool returned.`);
  }
  const items = all.slice(offset, offset + limit);
  const next = offset + items.length;
  return { total: all.length, items, next_cursor: next < all.length ? String(next) : null };
}

/** The video and frame a tool means: the arguments, or what's on screen. */
export function resolveFrame(labels: Labels, args: Record<string, unknown>) {
  const app = useAppStore.getState();
  const onScreen = app.video ? labels.videos.indexOf(app.video) : -1;
  const videoIdx = (args.video as number | undefined) ?? onScreen;
  if (videoIdx < 0) throw new AutomationError("BAD_INPUT", "No video is on screen; pass video (see list_videos).");
  const video = labels.videos[videoIdx];
  if (!video) throw new AutomationError("BAD_INPUT", `No video ${videoIdx}; the project has ${labels.videos.length}.`);
  const frameIdx = (args.frame as number | undefined) ?? (videoIdx === onScreen ? app.frameIdx : 0);
  const frames = video.shape?.[0];
  if (typeof frames === "number" && frames > 0 && frameIdx >= frames) {
    throw new AutomationError("BAD_INPUT", `Video ${videoIdx} has frames 0–${frames - 1}; there is no frame ${frameIdx}.`);
  }
  return { videoIdx, video, frameIdx };
}

const isSuggested = (labels: Labels, videoIdx: number, frameIdx: number) =>
  (labels.suggestions ?? []).some((s) => s.frameIdx === frameIdx && labels.videos.indexOf(s.video) === videoIdx);

/** Open QC flags per frame ("v:f" → count), when Label QC has run on this project. */
function qcFlagsByFrame(labels: Labels): Map<string, number> | null {
  const qc = useQcStore.getState();
  if (qc.labels !== labels || qc.state !== "done") return null;
  const m = new Map<string, number>();
  for (const f of listQcFlags()) m.set(`${f.videoIdx}:${f.frameIdx}`, (m.get(`${f.videoIdx}:${f.frameIdx}`) ?? 0) + 1);
  return m;
}

export const getViewTool: Tool = {
  name: "get_view",
  level: "look",
  description:
    "What the user is looking at right now: the video and frame on screen, the selected instance (id, as get_frame gives it), the part of the frame in view (frame pixels), the zoom mode, the clip selected on the seekbar, and which panels are open. Use it when the user says \"this frame\" or \"this one\".",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Get the user's view", readOnlyHint: true, openWorldHint: false },
  async handler() {
    const app = useAppStore.getState();
    const labels = requireLabels();
    const videoIdx = app.video ? labels.videos.indexOf(app.video) : null;
    const lf = app.video ? labels.find({ video: app.video, frameIdx: app.frameIdx })[0] : undefined;
    const selected = lf && app.instance && lf.instances.includes(app.instance) && videoIdx !== null
      ? instanceId(videoIdx, lf, app.instance)
      : null;
    const r = app.visibleSceneRect;
    return textResult({
      video: videoIdx,
      frame: app.frameIdx,
      selected_instance: selected,
      visible_rect: r ? r.map(round1) : null,
      zoom: app.actualSize ? "actual size" : app.followSelection ? "follow selection" : app.fit ? "fit" : "custom",
      seekbar_selection: app.frameRange ? { start: app.frameRange[0], end: app.frameRange[1] } : null,
      open_panels: app.sidebarCollapsed ? [] : app.sidebarOpenPanels,
      label_qc_review_open: useQcStore.getState().reviewOpen,
      playing: app.isPlaying,
    });
  },
};

export const getFrameTool: Tool = {
  name: "get_frame",
  level: "look",
  description:
    "One frame as text: every instance on it (user labels and predictions) with its id, track, score and node positions by name in FRAME PIXELS (origin top-left; null = not placed; visible false = marked not visible), plus its bounding boxes (id, box [x1, y1, x2, y2] in frame pixels, rotation, category, user or predicted, the instance id it is linked to; boxes in the ignore category mark regions a detector should ignore), and whether the frame is a negative (no-animal) frame, on the suggestions list, and how many open Label QC flags it has. Defaults to the frame on screen. Cheaper than render_frame; use render_frame when you need to see the image.",
  inputSchema: {
    type: "object",
    properties: { video: VIDEO_ARG, frame: FRAME_ARG },
    additionalProperties: false,
  },
  annotations: { title: "Get a frame's labels", readOnlyHint: true, openWorldHint: false },
  async handler(args) {
    const labels = requireLabels();
    const { videoIdx, video, frameIdx } = resolveFrame(labels, args);
    const lf: LabeledFrame | undefined = labels.find({ video, frameIdx })[0];
    const qc = qcFlagsByFrame(labels);
    return textResult({
      video: videoIdx,
      frame: frameIdx,
      negative: lf?.isNegative ?? false,
      suggested: isSuggested(labels, videoIdx, frameIdx),
      qc_flags: qc ? (qc.get(`${videoIdx}:${frameIdx}`) ?? 0) : "Label QC not run",
      instances: lf ? lf.instances.map((i) => describeInstance(videoIdx, lf, i)) : [],
      boxes: lf ? lf.bboxes.map((b) => describeBox(labels, videoIdx, lf, b)) : [],
    });
  },
};

export const renderFrameTool: Tool = {
  name: "render_frame",
  level: "look",
  description:
    `A picture of any frame with its poses drawn and node names on. Whole frame by default; pass instance (an id from get_frame) to crop and enlarge around it with others dimmed, crop [x1, y1, x2, y2] in frame pixels to see exactly that rectangle, enlarged up to 12x, or crops (up to ${MAX_CROPS} rectangles) to get one such picture per rectangle in a single call. To place nodes precisely, the quick routine is: one call with crops for the whole body and a tight box around the head, points with your candidate positions, and enhance or levels for a dark or washed-out animal; check each reticle against the pixels and the returned distances, adjust and repeat if needed, then save with add_instance. grid draws rulers in frame pixels. Returns a render_id, scale (picture pixels per frame pixel), origin and frame_rect (the frame-pixel rectangle shown: frame = origin + picture / scale), and (with instance) its nodes IN THIS PICTURE'S PIXELS; with crops, one image per rectangle in order, then pictures: [{render_id, width, height, scale, origin, frame_rect, enhance or levels when set}, ...] in the same order. Pass a render_id to add_instance, set_nodes, propose_instance, propose_boxes, add_box, set_box or to a later render_frame's points to give positions in that picture's pixels instead. boxes true draws the frame's bounding boxes in their category's color (predicted ones dashed), each labeled b<number> (its place in get_frame's boxes) and its category. The user's view doesn't move.`,
  inputSchema: {
    type: "object",
    properties: {
      video: VIDEO_ARG,
      frame: FRAME_ARG,
      instance: { type: "string", description: "Instance id from get_frame to focus on." },
      crop: {
        type: "array",
        items: { type: "number" },
        minItems: 4,
        maxItems: 4,
        description:
          "[x1, y1, x2, y2] in frame pixels: show exactly this rectangle (kept inside the frame; under 16 pixels a side, grown about its centre), enlarged to fill max_edge, at most 12x. Ignored with instance.",
      },
      crops: {
        type: "array",
        items: {
          type: ["array", "object"],
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
          properties: {
            rect: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 },
            levels: { type: ["array", "string"], items: { type: "integer", minimum: 0, maximum: 255 }, minItems: 2, maxItems: 2 },
            enhance: { type: "string", enum: [...ENHANCE_MODES, "none"] },
          },
          required: ["rect"],
          additionalProperties: false,
        },
        minItems: 1,
        maxItems: MAX_CROPS,
        description:
          `1 to ${MAX_CROPS} rectangles [x1, y1, x2, y2] in frame pixels, each shown like crop as its own picture (same overlay, enhance or levels, grid, style, points and max_edge), e.g. the whole animal and a close-up of its head. An item can instead be {"rect": [x1, y1, x2, y2], "levels": [lo, hi]} (or "levels": "dark" etc.) or {"rect": ..., "enhance": "..."} to give that picture its own brightness ("none" = plain); the same rect may come twice, e.g. plain and stretched. Not with crop or instance.`,
      },
      overlay: {
        type: "string",
        enum: ["both", "labels", "predictions", "none"],
        description: "Which poses to draw (default both).",
      },
      enhance: {
        type: "string",
        enum: [...ENHANCE_MODES],
        description:
          'Brighten the video before drawing on it, so detail inside a dark (or washed-out) animal shows. "shadows" lifts dark tones gently and keeps the picture natural; "local" evens out contrast region by region, good for scenes with both dark and bright parts (can add speckle and a halo around a black animal); "equalize" spreads the brightness levels of the whole region shown (strongest, noisy). When you know which tones matter, levels is usually better. Not with levels. Default: none.',
      },
      levels: {
        type: ["array", "string"],
        items: { type: "integer", minimum: 0, maximum: 255 },
        minItems: 2,
        maxItems: 2,
        description:
          `[lo, hi], whole numbers 0-255 with lo < hi: brightness lo and below becomes black, hi and above white, linear in between. Reach for this when you know which tones matter: [0, 70] spreads the darkest tones of a black animal over the full range, so ears, paws and outline separate. Or one of ${AUTO_LEVELS.map((m) => `"${m}"`).join(", ")} to have the range picked from the tones of each picture shown, which works whatever the exposure: "dark" spreads the darker tones and lets the rest go white (a dark animal on a lighter floor), "bright" spreads the brighter tones and lets the rest go black (a pale animal), "auto" spreads all of them. The result reports the [lo, hi] used, so you can adjust it with numbers. Not with enhance.`,
      },
      grid: {
        type: "boolean",
        description: "Draw faint lines at round frame-pixel positions, numbered along the top and left edges, so positions read straight off in frame pixels.",
      },
      style: {
        type: "string",
        enum: ["pose", "precise"],
        description:
          '"pose" (default): skeletons with edges. "precise": each node as a reticle (four short ticks pointing at it, nothing drawn on the point itself) with its name set off to the side, no edges, so you can check a placed node against the pixels under it.',
      },
      points: {
        type: ["object", "array"],
        description:
          `Candidate positions to draw WITHOUT saving anything: node name → [x, y] in frame pixels (or, with render_id, in that picture's pixels). Drawn like style "precise", with thin lines along skeleton edges so a flipped pose shows. The result also has distances: frame pixels between each pair of given nodes joined by a skeleton edge or a left/right symmetry pair (e.g. "left_ear - right_ear"), so proportions can be checked without arithmetic. E.g. {"nose": [212.5, 98]}. An array of 1 to ${MAX_CANDIDATES} such objects draws one candidate animal each, each in its own colour; distances is then an array in the same order.`,
        additionalProperties: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
        items: { type: "object", additionalProperties: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } },
        minItems: 1,
        maxItems: MAX_CANDIDATES,
      },
      point_names: {
        type: "boolean",
        description: "Write node names beside the points' reticles (default true); false for crowded pictures.",
      },
      point_edges: {
        type: "boolean",
        description: "Draw lines between points joined by a skeleton edge (default true).",
      },
      render_id: {
        type: "string",
        description: "A render_id of an earlier picture of this frame: points are in that picture's pixels.",
      },
      boxes: {
        type: "boolean",
        description: "Draw the frame's bounding boxes, each with its number and category (default false).",
      },
      max_edge: {
        type: "integer",
        minimum: 256,
        maximum: 1568,
        description: `Longest side of each picture in pixels (default ${DEFAULT_MAX_EDGE}).`,
      },
    },
    additionalProperties: false,
  },
  annotations: { title: "Render a frame", readOnlyHint: true, openWorldHint: false },
  async handler(args) {
    const labels = requireLabels();
    const { videoIdx, frameIdx } = resolveFrame(labels, args);
    const { pictures, distances } = await renderFrame(videoIdx, frameIdx, {
      instanceId: args.instance as string | undefined,
      crop: (args.crop as BBox | undefined) ?? null,
      crops: args.crops as RenderFrameOptions["crops"],
      overlay: args.overlay as RenderOverlay | undefined,
      maxEdge: args.max_edge as number | undefined,
      enhance: args.enhance as Enhance | undefined,
      levels: args.levels as LevelsArg | undefined,
      grid: args.grid as boolean | undefined,
      style: args.style as RenderStyle | undefined,
      points: args.points as RenderFrameOptions["points"],
      pointsRenderId: args.render_id as string | undefined,
      pointNames: args.point_names as boolean | undefined,
      pointEdges: args.point_edges as boolean | undefined,
      boxes: args.boxes as boolean | undefined,
    });
    const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    const geometry = (r: FrameRender) => ({
      width: r.width,
      height: r.height,
      // Full precision: at 12x, 3 decimals put a node a few hundredths of a pixel off.
      scale: round6(r.transform.scale),
      // Frame pixels of the picture's top-left corner.
      origin: [r.transform.originX + r.transform.offsetX, r.transform.originY + r.transform.offsetY],
      frame_rect: r.frameRect.map(round2),
      // Which brightness setting it was drawn with, so pictures of one rectangle can be told apart.
      enhance: r.enhance,
      levels: r.levels,
    });
    const info =
      args.crops === undefined
        ? {
            render_id: pictures[0].renderId,
            video: videoIdx,
            frame: frameIdx,
            instance: pictures[0].instanceId,
            ...geometry(pictures[0]),
            nodes: pictures[0].instanceId ? pictures[0].nodes : undefined,
            distances: distances ?? undefined,
          }
        : {
            video: videoIdx,
            frame: frameIdx,
            pictures: pictures.map((r) => ({ render_id: r.renderId, ...geometry(r) })),
            distances: distances ?? undefined,
          };
    return {
      content: [
        ...pictures.map((r) => ({ type: "image" as const, data: bytesToBase64(r.png), mimeType: "image/png" })),
        { type: "text", text: JSON.stringify(info, null, 2) },
      ],
    };
  },
};

export const listVideosTool: Tool = {
  name: "list_videos",
  level: "look",
  description: "The project's videos: index, file, size, frame count, and how many frames have labels or predictions.",
  inputSchema: { type: "object", properties: { limit: LIMIT, cursor: CURSOR }, additionalProperties: false },
  annotations: { title: "List videos", readOnlyHint: true, openWorldHint: false },
  async handler(args) {
    const labels = requireLabels();
    const app = useAppStore.getState();
    const counts = labels.videos.map(() => ({ labeled: 0, user: 0, predicted: 0 }));
    for (const lf of labels.labeledFrames) {
      const c = counts[labels.videos.indexOf(lf.video)];
      if (!c) continue;
      const u = lf.userInstances.length;
      if (u > 0) c.labeled++;
      c.user += u;
      c.predicted += lf.predictedInstances.length;
    }
    const all = labels.videos.map((v, i) => ({
      video: i,
      file: v.filename,
      frames: v.shape?.[0] ?? null,
      height: v.shape?.[1] ?? null,
      width: v.shape?.[2] ?? null,
      labeled_frames: counts[i].labeled,
      user_instances: counts[i].user,
      predicted_instances: counts[i].predicted,
      on_screen: v === app.video,
    }));
    const p = page(all, args);
    return textResult({ total: p.total, videos: p.items, next_cursor: p.next_cursor });
  },
};

export const getSkeletonTool: Tool = {
  name: "get_skeleton",
  level: "look",
  description:
    "The skeleton(s): node names in order, edges and left/right symmetry pairs, by node name, plus each skeleton's labeling protocol when it has one: descriptions (node name → where that keypoint goes) and labeling_notes. Follow them when placing nodes. reference_frames: frames the user labeled, to study as examples of how they place each node before labeling (render_frame shows their labels, get_frame their positions); empty when they have none or chose not to share them, and then label from the descriptions alone.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Get the skeleton", readOnlyHint: true, openWorldHint: false },
  async handler() {
    const labels = requireLabels();
    return textResult({
      skeletons: labels.skeletons.map((s, i) => ({
        skeleton: i,
        name: s.name ?? null,
        nodes: s.nodeNames,
        edges: s.edgeIndices.map(([a, b]) => [s.nodeNames[a], s.nodeNames[b]]),
        symmetries: s.symmetryNames,
        descriptions: protocolFor(s).nodes,
        labeling_notes: protocolFor(s).notes || null,
      })),
      reference_frames: useLabelingProtocolStore.getState().shareExamples ? referenceFrames(labels) : [],
    });
  },
};

/**
 * Up to `max` frames with user labels, spread evenly over all of them (in
 * video then frame order), so the examples cover the videos and the poses
 * the user labeled rather than one stretch of one video.
 */
export function referenceFrames(labels: Labels, max = MAX_REFERENCE_FRAMES): { video: number; frame: number; user: number }[] {
  const all = labels.labeledFrames
    .filter((lf) => lf.userInstances.length > 0)
    .map((lf) => ({ video: labels.videos.indexOf(lf.video), frame: lf.frameIdx, user: lf.userInstances.length }))
    .filter((f) => f.video >= 0)
    .sort((a, b) => a.video - b.video || a.frame - b.frame);
  if (all.length <= max) return all;
  return Array.from({ length: max }, (_, i) => all[Math.floor(((i + 0.5) * all.length) / max)]);
}

const FILTERS = ["labeled", "user", "predicted", "suggested", "negative", "qc", "boxes"] as const;
type FrameFilter = (typeof FILTERS)[number];

export const listFramesTool: Tool = {
  name: "list_frames",
  level: "look",
  description:
    "Frames by kind, in video then frame order: labeled (any instance), user (user labels), predicted (predictions), suggested (on the suggestions list), negative (marked as having no animal), qc (with open Label QC flags), boxes (with user bounding boxes). Each with its counts of user and predicted instances, and of boxes when it has any. Paged.",
  inputSchema: {
    type: "object",
    properties: {
      filter: { type: "string", enum: [...FILTERS], description: "Which frames (default labeled)." },
      video: { type: "integer", minimum: 0, description: "Only this video." },
      limit: LIMIT,
      cursor: CURSOR,
    },
    additionalProperties: false,
  },
  annotations: { title: "List frames", readOnlyHint: true, openWorldHint: false },
  async handler(args) {
    const labels = requireLabels();
    const filter = (args.filter as FrameFilter | undefined) ?? "labeled";
    const onlyVideo = args.video as number | undefined;
    if (onlyVideo !== undefined && !labels.videos[onlyVideo]) {
      throw new AutomationError("BAD_INPUT", `No video ${onlyVideo}; the project has ${labels.videos.length}.`);
    }
    const byKey = new Map<string, LabeledFrame>();
    for (const lf of labels.labeledFrames) byKey.set(`${labels.videos.indexOf(lf.video)}:${lf.frameIdx}`, lf);
    let keys: Array<[number, number]>;
    if (filter === "suggested") {
      keys = (labels.suggestions ?? []).map((s) => [labels.videos.indexOf(s.video), s.frameIdx]);
    } else if (filter === "qc") {
      const qc = qcFlagsByFrame(labels);
      if (!qc) {
        throw new AutomationError("NO_QC_RUN", "Label QC hasn't been run. Ask the user to run Analyze → Label Quality Check.");
      }
      keys = [...qc.keys()].map((k) => k.split(":").map(Number) as [number, number]);
    } else {
      const keep = (lf: LabeledFrame) =>
        filter === "labeled"
          ? lf.instances.length > 0
          : filter === "user"
            ? lf.userInstances.length > 0
            : filter === "predicted"
              ? lf.predictedInstances.length > 0
              : filter === "boxes"
                ? lf.bboxes.some((b) => !b.isPredicted)
                : lf.isNegative;
      keys = labels.labeledFrames.filter(keep).map((lf) => [labels.videos.indexOf(lf.video), lf.frameIdx]);
    }
    const seen = new Set<string>();
    const rows = keys
      .filter(([v, f]) => v >= 0 && (onlyVideo === undefined || v === onlyVideo) && !seen.has(`${v}:${f}`) && !!seen.add(`${v}:${f}`))
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
      .map(([v, f]) => {
        const lf = byKey.get(`${v}:${f}`);
        const userBoxes = lf?.bboxes.filter((b) => !b.isPredicted).length ?? 0;
        const predictedBoxes = (lf?.bboxes.length ?? 0) - userBoxes;
        return {
          video: v,
          frame: f,
          user: lf?.userInstances.length ?? 0,
          predicted: lf?.predictedInstances.length ?? 0,
          ...(userBoxes ? { user_boxes: userBoxes } : {}),
          ...(predictedBoxes ? { predicted_boxes: predictedBoxes } : {}),
        };
      });
    const p = page(rows, args);
    return textResult({ filter, total: p.total, frames: p.items, next_cursor: p.next_cursor });
  },
};

export const listTracksTool: Tool = {
  name: "list_tracks",
  level: "look",
  description: "The tracks (animal identities): name, how many user and predicted instances carry it, and the first and last frame it appears on in each video.",
  inputSchema: { type: "object", properties: { limit: LIMIT, cursor: CURSOR }, additionalProperties: false },
  annotations: { title: "List tracks", readOnlyHint: true, openWorldHint: false },
  async handler(args) {
    const labels = requireLabels();
    const tracks = labels.tracks ?? [];
    const stats = new Map(tracks.map((t) => [t, { user: 0, predicted: 0, spans: new Map<number, [number, number]>() }]));
    for (const lf of labels.labeledFrames) {
      const v = labels.videos.indexOf(lf.video);
      for (const inst of lf.instances) {
        const st = inst.track ? stats.get(inst.track) : undefined;
        if (!st) continue;
        if (lf.userInstances.includes(inst)) st.user++;
        else st.predicted++;
        const span = st.spans.get(v);
        st.spans.set(v, span ? [Math.min(span[0], lf.frameIdx), Math.max(span[1], lf.frameIdx)] : [lf.frameIdx, lf.frameIdx]);
      }
    }
    const all = tracks.map((t) => {
      const st = stats.get(t)!;
      return {
        name: t.name,
        user_instances: st.user,
        predicted_instances: st.predicted,
        spans: [...st.spans].sort((a, b) => a[0] - b[0]).map(([video, [first, last]]) => ({ video, first, last })),
      };
    });
    const p = page(all, args);
    return textResult({ total: p.total, tracks: p.items, next_cursor: p.next_cursor });
  },
};

export const LOOK_TOOLS: Tool[] = [
  getViewTool,
  getFrameTool,
  renderFrameTool,
  listVideosTool,
  getSkeletonTool,
  listFramesTool,
  listTracksTool,
];
