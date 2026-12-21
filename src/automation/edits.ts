/**
 * Label edits an AI app makes, as data: the Edit tools apply them at once,
 * and the Suggest tools store them as a "change" proposal the user accepts.
 * Either way a list of edits is checked as a whole first (every instance id
 * must still point at the pose the AI app saw), then applied as ONE undo step
 * labeled "<AI app>: <reason>".
 *
 * Positions are frame pixels, by node name; null = mark the node not visible.
 * (A tool given a render_id turns picture pixels into frame pixels before an
 * edit gets here: see editInFramePixels in render.ts.)
 *
 * Boxes (add_box, set_box, delete_boxes) are [x1, y1, x2, y2] in frame
 * pixels, addressed by box id (boxes.ts); a new box is made as the Box tool
 * makes one (lib/bboxCreate.ts). A box's category must be in the project's
 * list, or added by an earlier add_box_category edit.
 */
import { Instance, LabeledFrame, PredictedInstance, SuggestionFrame, Track, type BoundingBox, type Skeleton } from "@talmolab/sleap-io.js";
import type { Labels, Video } from "@/types";
import { UpdateTopic } from "@/types";
import type { Command } from "@/commands/types";
import type { CommandContext } from "@/commands/CommandContext";
import { repairBboxLinks } from "@/lib/bboxLinks";
import { enclosedInstance, ensureCategory, makeUserBbox } from "@/lib/bboxCreate";
import { MIN_BBOX_SIZE } from "@/lib/bboxEditing";
import { projectCategories } from "@/lib/boxCategories";
import { frameHasContent } from "@/lib/frameLabeling";
import { clonePredictedPoints, fillMissingPredictedNodes } from "@/lib/instancePlacement";
import { undoLabel } from "@/stores/proposalStore";
import { useAppStore } from "@/stores/appStore";
import { skeletonLabel } from "@/lib/multiSkeletonInference";
import { AutomationError } from "./errors";
import { findInstance, type InstanceTarget } from "./instances";
import { findBox, type BoxTarget } from "./boxes";
import { requireLabels } from "./qcFlags";

export type NodePositions = Record<string, [number, number] | null>;

export type EditOp =
  | { op: "set_nodes"; instance: string; nodes: NodePositions }
  | {
      op: "add_instance";
      video: number;
      frame: number;
      nodes: NodePositions;
      track?: string | null;
      skeleton?: string;
      /** Placed nodes that aren't visible in the image (a best guess): placed, but marked not visible. */
      hidden?: string[];
    }
  | { op: "delete_instances"; instances: string[] }
  | { op: "set_track"; instance: string; track: string | null }
  | { op: "swap_tracks"; a: string; b: string }
  | { op: "accept_predictions"; instances: string[] }
  | { op: "mark_negative"; video: number; frame: number; negative: boolean }
  | { op: "add_suggestions"; video: number; frames: number[] }
  | {
      op: "add_box";
      video: number;
      frame: number;
      /** [x1, y1, x2, y2] in frame pixels (any order). */
      box: BoxCorners;
      /** A category in the project's list (or one an earlier edit adds); "" or none = no category. */
      category?: string;
      /** The pose it belongs to (an instance id on the same frame); null = none; left out = the one pose it encloses, as the Box tool links. */
      instance?: string | null;
    }
  | { op: "set_box"; box: string; corners?: BoxCorners; category?: string; instance?: string | null }
  | { op: "delete_boxes"; boxes: string[] }
  | { op: "add_box_category"; name: string; color?: string };

/** A box's corners, [x1, y1, x2, y2] in frame pixels. */
export type BoxCorners = [number, number, number, number];

/** Longest box category name a tool may make. */
export const MAX_CATEGORY_NAME = 60;

/**
 * The skeleton a new instance gets: the one `name`d (as get_session lists
 * them), else the active skeleton (what Add Instance in the app uses), else
 * the project's only/first skeleton.
 */
export function skeletonForNewInstance(labels: Labels, name: string | undefined, what: string): Skeleton {
  if (name !== undefined) {
    const found = labels.skeletons.find((sk) => skeletonLabel(sk, labels.skeletons) === name);
    if (!found) {
      const names = labels.skeletons.map((sk) => skeletonLabel(sk, labels.skeletons)).join(", ");
      throw new AutomationError("BAD_INPUT", `${what}: no skeleton named "${name}" (skeletons: ${names || "none"}).`);
    }
    return found;
  }
  const active = useAppStore.getState().skeleton;
  if (active && labels.skeletons.includes(active)) return active;
  const first = labels.skeletons[0];
  if (!first) throw new AutomationError("BAD_INPUT", "The project has no skeleton.");
  return first;
}

/** Most edits one call (or one proposal) may carry. */
export const MAX_EDITS = 200;

/** JSON Schema pieces the edit and propose tools share. */
export const NODES_SCHEMA = {
  type: "object",
  description:
    'Node name → [x, y] in FRAME PIXELS (as get_frame reports them; in the picture\'s pixels when render_id is given), or null to mark the node not visible. Only nodes listed change. Example: {"nose": [212.5, 98], "tail": null}.',
  additionalProperties: { type: ["array", "null"], items: { type: "number" }, minItems: 2, maxItems: 2 },
} as const;
export const INSTANCE_ID = { type: "string", description: "Instance id from get_frame." } as const;

/** Longest track name a tool may make. */
export const MAX_TRACK_NAME = 100;

const ID_VIDEO = /^v(\d+):/;

/** `op` with each video number it uses (its own, or in its instance ids) put through `at`. */
function mapVideos(op: EditOp, at: (videoIdx: number) => number): EditOp {
  const id = (s: string) => s.replace(ID_VIDEO, (_, n: string) => `v${at(Number(n))}:`);
  switch (op.op) {
    case "set_nodes":
    case "set_track":
      return { ...op, instance: id(op.instance) };
    case "delete_instances":
    case "accept_predictions":
      return { ...op, instances: op.instances.map(id) };
    case "swap_tracks":
      return { ...op, a: id(op.a), b: id(op.b) };
    case "add_instance":
    case "mark_negative":
    case "add_suggestions":
      return { ...op, video: at(op.video) };
    case "add_box":
      return { ...op, video: at(op.video), ...(typeof op.instance === "string" ? { instance: id(op.instance) } : {}) };
    case "set_box":
      return { ...op, box: id(op.box), ...(typeof op.instance === "string" ? { instance: id(op.instance) } : {}) };
    case "delete_boxes":
      return { ...op, boxes: op.boxes.map(id) };
    case "add_box_category":
      return op;
  }
}

/** The videos `ops` name by number, as the project numbers them now. */
export function editVideos(labels: Labels, ops: EditOp[]): Map<number, Video> {
  const out = new Map<number, Video>();
  for (const op of ops) {
    mapVideos(op, (i) => {
      const v = labels.videos[i];
      if (v) out.set(i, v);
      return i;
    });
  }
  return out;
}

/**
 * Edits made when the project numbered its videos as `videos`, with today's
 * numbers: adding, removing or reordering videos must not move an edit to
 * another video. Throws OUTDATED if one of them is gone.
 */
export function renumberEdits(labels: Labels, ops: EditOp[], videos: ReadonlyMap<number, Video>): EditOp[] {
  return ops.map((op) =>
    mapVideos(op, (i) => {
      const v = videos.get(i);
      const now = v ? labels.videos.indexOf(v) : -1;
      if (now < 0) throw new AutomationError("OUTDATED", `Video ${i} is no longer in the project.`);
      return now;
    }),
  );
}

interface Where {
  videoIdx: number;
  frameIdx: number;
}

/** What an edit list will do, checked against the project now. */
export interface EditPlan {
  /** One line per edit, for the user and the AI app. */
  summary: string[];
  /** Frames it touches, in order. */
  frames: Where[];
  /** Whether it adds suggestions, so its undo step records the suggestions list. */
  changesSuggestions: boolean;
  /** Run it (inside the undo step). */
  apply(labels: Labels): void;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function videoAt(labels: Labels, videoIdx: number, frameIdx: number): Video {
  const video = labels.videos[videoIdx];
  if (!video) throw new AutomationError("BAD_INPUT", `No video ${videoIdx}; the project has ${labels.videos.length}.`);
  const n = video.shape?.[0];
  if (!Number.isInteger(frameIdx) || frameIdx < 0 || (typeof n === "number" && n > 0 && frameIdx >= n)) {
    throw new AutomationError("BAD_INPUT", `Video ${videoIdx} has frames 0–${(n ?? 1) - 1}; there is no frame ${frameIdx}.`);
  }
  return video;
}

/** Node name → index, checking names and positions. */
function nodeIndices(names: string[], nodes: NodePositions, what: string): Array<[number, [number, number] | null]> {
  const out: Array<[number, [number, number] | null]> = [];
  for (const [name, v] of Object.entries(nodes)) {
    const i = names.indexOf(name);
    if (i < 0) throw new AutomationError("BAD_INPUT", `${what}: no node "${name}". Nodes: ${names.join(", ")}.`);
    if (v !== null && !(Array.isArray(v) && v.length === 2 && finite(v[0]) && finite(v[1]))) {
      throw new AutomationError("BAD_INPUT", `${what}: "${name}" should be [x, y] or null.`);
    }
    out.push([i, v]);
  }
  return out;
}

function writeNodes(inst: Instance, edits: Array<[number, [number, number] | null]>): void {
  for (const [i, v] of edits) {
    const p = inst.points[i];
    if (!p) continue;
    if (v === null) {
      p.visible = false;
      continue;
    }
    p.xy = [v[0], v[1]];
    p.visible = true;
    p.complete = true;
  }
}

const userTarget = (t: InstanceTarget, what: string) => {
  if (t.predicted) {
    throw new AutomationError(
      "BAD_INPUT",
      `${what}: ${t.id} is a prediction. Turn it into a label with accept_predictions first (or propose_correction).`,
    );
  }
  return t;
};

/** The frame for (video, frame), made if there is none (inside the undo step). */
function frameFor(labels: Labels, video: Video, frameIdx: number): LabeledFrame {
  const lf = labels.find({ video, frameIdx })[0];
  if (lf) return lf;
  const made = new LabeledFrame({ video, frameIdx });
  labels.append(made);
  return made;
}

/** [x1, y1, x2, y2] checked: finite, with some width and height (a box can't be a line). */
function boxRect(v: unknown, what: string): { x1: number; y1: number; x2: number; y2: number } {
  if (!(Array.isArray(v) && v.length === 4 && v.every(finite))) {
    throw new AutomationError("BAD_INPUT", `${what}: a box is [x1, y1, x2, y2] in frame pixels.`);
  }
  const [a, b, c, d] = v as number[];
  const r = { x1: Math.min(a, c), y1: Math.min(b, d), x2: Math.max(a, c), y2: Math.max(b, d) };
  if (r.x2 - r.x1 < MIN_BBOX_SIZE || r.y2 - r.y1 < MIN_BBOX_SIZE) {
    throw new AutomationError("BAD_INPUT", `${what}: the box [${v.join(", ")}] is under ${MIN_BBOX_SIZE} pixels wide or high.`);
  }
  return r;
}

function trackNamed(labels: Labels, name: string): Track {
  const t = labels.tracks.find((x) => x.name === name);
  if (t) return t;
  const made = new Track(name);
  labels.tracks.push(made);
  return made;
}

/**
 * Check `ops` and return what they'll do. Throws (BAD_INPUT /
 * UNKNOWN_INSTANCE) without changing anything if any edit can't be applied, so
 * a list is all or nothing. Instance ids are the project's now; whether a frame
 * has instances or is negative is judged as the edits before it leave it.
 */
export function planEdits(labels: Labels, ops: EditOp[]): EditPlan {
  if (ops.length === 0) throw new AutomationError("BAD_INPUT", "No edits given.");
  if (ops.length > MAX_EDITS) throw new AutomationError("BAD_INPUT", `At most ${MAX_EDITS} edits at once.`);
  const steps: Array<(labels: Labels) => void> = [];
  const summary: string[] = [];
  const frames: Where[] = [];
  let changesSuggestions = false;
  const touched = new Set<Instance>();
  const touchedBoxes = new Set<BoundingBox>();
  const touchBox = (t: BoxTarget, what: string) => {
    if (touchedBoxes.has(t.box)) throw new AutomationError("BAD_INPUT", `${what}: box ${t.id} is used by two edits in one call; combine them.`);
    touchedBoxes.add(t.box);
    frames.push({ videoIdx: t.videoIdx, frameIdx: t.frameIdx });
  };
  // The box categories as the edits so far leave them.
  const categories = new Set(projectCategories(labels));
  const checkCategory = (name: string | undefined, what: string) => {
    const c = (name ?? "").trim();
    if (c && !categories.has(c)) {
      const list = [...categories];
      throw new AutomationError(
        "BAD_INPUT",
        `${what}: no box category "${c}". Categories: ${list.length ? list.join(", ") : "none yet"}. Use one of them, or propose a new category (propose_boxes new_categories).`,
      );
    }
    return c;
  };
  /** An instance id a box links to, which must be on the box's frame. */
  const linkTarget = (id: string, videoIdx: number, frameIdx: number, what: string) => {
    const t = findInstance(labels, id);
    if (t.videoIdx !== videoIdx || t.frameIdx !== frameIdx) {
      throw new AutomationError("BAD_INPUT", `${what}: instance ${t.id} is on video ${t.videoIdx} frame ${t.frameIdx}, not the box's frame.`);
    }
    return t;
  };
  const touch = (t: InstanceTarget, what: string) => {
    if (touched.has(t.instance)) {
      throw new AutomationError("BAD_INPUT", `${what}: ${t.id} is used by two edits in one call; combine them.`);
    }
    touched.add(t.instance);
    frames.push({ videoIdx: t.videoIdx, frameIdx: t.frameIdx });
  };

  // What the edits so far leave on each frame they change.
  const after = new Map<Video, Map<number, { instances: number; negative: boolean }>>();
  const frameAfter = (video: Video, frameIdx: number) => {
    let byFrame = after.get(video);
    if (!byFrame) after.set(video, (byFrame = new Map()));
    let f = byFrame.get(frameIdx);
    if (!f) {
      const lf = labels.find({ video, frameIdx })[0];
      byFrame.set(frameIdx, (f = { instances: lf?.instances.length ?? 0, negative: lf?.isNegative ?? false }));
    }
    return f;
  };

  ops.forEach((op, n) => {
    const what = `edit ${n + 1} (${op.op})`;
    switch (op.op) {
      case "set_nodes": {
        const t = userTarget(findInstance(labels, op.instance), what);
        const edits = nodeIndices(t.instance.skeleton.nodeNames, op.nodes, what);
        if (edits.length === 0) throw new AutomationError("BAD_INPUT", `${what}: no nodes given.`);
        touch(t, what);
        steps.push(() => writeNodes(t.instance, edits));
        summary.push(`Move ${edits.length} node(s) of ${t.id}`);
        break;
      }
      case "add_instance": {
        const video = videoAt(labels, op.video, op.frame);
        const skeleton = skeletonForNewInstance(labels, op.skeleton, what);
        const edits = nodeIndices(skeleton.nodeNames, op.nodes, what);
        if (!edits.some(([, v]) => v !== null)) throw new AutomationError("BAD_INPUT", `${what}: place at least one node.`);
        const there = frameAfter(video, op.frame);
        if (there.negative) {
          throw new AutomationError("BAD_INPUT", `${what}: frame ${op.frame} is marked negative (no animals). Unmark it first.`);
        }
        there.instances++;
        frames.push({ videoIdx: op.video, frameIdx: op.frame });
        const trackName = op.track ?? null;
        steps.push((l) => {
          const lf = frameFor(l, video, op.frame);
          const inst = new Instance({
            skeleton,
            points: skeleton.nodeNames.map(() => ({ xy: [NaN, NaN] as [number, number], visible: false, complete: false })),
            track: trackName ? trackNamed(l, trackName) : null,
          });
          writeNodes(inst, edits);
          // Hidden: the position is kept, but marked not visible (training leaves it out).
          for (const name of op.hidden ?? []) {
            const p = inst.points[skeleton.nodeNames.indexOf(name)];
            if (p && Number.isFinite(p.xy[0])) p.visible = false;
          }
          lf.instances.push(inst);
        });
        summary.push(`Add an instance (${edits.length} node(s)) on video ${op.video} frame ${op.frame}${trackName ? ` as ${trackName}` : ""}`);
        break;
      }
      case "delete_instances": {
        const targets = op.instances.map((id) => findInstance(labels, id));
        if (targets.length === 0) throw new AutomationError("BAD_INPUT", `${what}: no instances given.`);
        for (const t of targets) {
          touch(t, what);
          frameAfter(t.video, t.frameIdx).instances--;
        }
        steps.push((l) => {
          for (const t of targets) {
            const i = t.lf.instances.indexOf(t.instance);
            if (i >= 0) t.lf.instances.splice(i, 1);
            repairBboxLinks(t.lf);
            if (!frameHasContent(t.lf)) {
              const at = l.labeledFrames.indexOf(t.lf);
              if (at >= 0) l.labeledFrames.splice(at, 1);
            }
          }
        });
        const preds = targets.filter((t) => t.predicted).length;
        summary.push(`Delete ${targets.length - preds} label(s) and ${preds} prediction(s)`);
        break;
      }
      case "set_track": {
        const t = findInstance(labels, op.instance);
        touch(t, what);
        const name = op.track;
        steps.push((l) => {
          t.instance.track = name ? trackNamed(l, name) : null;
        });
        summary.push(name ? `Set ${t.id}'s track to ${name}` : `Clear ${t.id}'s track`);
        break;
      }
      case "swap_tracks": {
        const a = findInstance(labels, op.a);
        const b = findInstance(labels, op.b);
        if (a.lf !== b.lf) throw new AutomationError("BAD_INPUT", `${what}: ${a.id} and ${b.id} are on different frames.`);
        touch(a, what);
        touch(b, what);
        steps.push(() => {
          const ta = a.instance.track ?? null;
          a.instance.track = b.instance.track ?? null;
          b.instance.track = ta;
        });
        summary.push(`Swap the tracks of ${a.id} and ${b.id}`);
        break;
      }
      case "accept_predictions": {
        const targets = op.instances.map((id) => findInstance(labels, id));
        if (targets.length === 0) throw new AutomationError("BAD_INPUT", `${what}: no predictions given.`);
        for (const t of targets) {
          if (!t.predicted) throw new AutomationError("BAD_INPUT", `${what}: ${t.id} is already a user label.`);
          touch(t, what);
        }
        steps.push(() => {
          for (const t of targets) {
            const pred = t.instance as PredictedInstance;
            const i = t.lf.instances.indexOf(pred);
            if (i < 0) continue;
            const user = new Instance({
              skeleton: pred.skeleton,
              points: clonePredictedPoints(pred.points),
              track: pred.track,
              fromPredicted: pred,
            });
            fillMissingPredictedNodes(user);
            t.lf.instances.splice(i, 1, user);
            repairBboxLinks(t.lf);
          }
        });
        summary.push(`Accept ${targets.length} prediction(s) as labels`);
        break;
      }
      case "mark_negative": {
        const video = videoAt(labels, op.video, op.frame);
        const there = frameAfter(video, op.frame);
        if (op.negative && there.instances > 0) {
          throw new AutomationError(
            "BAD_INPUT",
            `${what}: frame ${op.frame} has ${there.instances} instance(s). Delete them first (a negative frame has no animals).`,
          );
        }
        there.negative = op.negative;
        frames.push({ videoIdx: op.video, frameIdx: op.frame });
        steps.push((l) => {
          const f = op.negative ? frameFor(l, video, op.frame) : l.find({ video, frameIdx: op.frame })[0];
          if (!f) return;
          f.isNegative = op.negative;
          if (!frameHasContent(f)) {
            const at = l.labeledFrames.indexOf(f);
            if (at >= 0) l.labeledFrames.splice(at, 1);
          }
        });
        summary.push(`${op.negative ? "Mark" : "Unmark"} video ${op.video} frame ${op.frame} as negative`);
        break;
      }
      case "add_suggestions": {
        const video = labels.videos[op.video];
        if (!video) throw new AutomationError("BAD_INPUT", `No video ${op.video}.`);
        for (const f of op.frames) videoAt(labels, op.video, f);
        const have = new Set(labels.suggestions.filter((s) => s.video === video).map((s) => s.frameIdx));
        const add = [...new Set(op.frames)].filter((f) => !have.has(f)).sort((x, y) => x - y);
        for (const f of add) frames.push({ videoIdx: op.video, frameIdx: f });
        if (add.length > 0) changesSuggestions = true;
        steps.push((l) => {
          l.suggestions = [...l.suggestions, ...add.map((f) => new SuggestionFrame({ video, frameIdx: f, group: "AI" }))];
        });
        summary.push(`Add ${add.length} frame(s) of video ${op.video} to the suggestions list`);
        break;
      }
      case "add_box_category": {
        const name = (op.name ?? "").trim();
        if (!name || name.length > MAX_CATEGORY_NAME) {
          throw new AutomationError("BAD_INPUT", `${what}: a category name is 1 to ${MAX_CATEGORY_NAME} characters.`);
        }
        if (categories.has(name)) throw new AutomationError("BAD_INPUT", `${what}: the project already has the category "${name}".`);
        if (op.color !== undefined && !/^#[0-9a-f]{6}$/i.test(op.color)) {
          throw new AutomationError("BAD_INPUT", `${what}: color is "#rrggbb".`);
        }
        categories.add(name);
        steps.push((l) => void ensureCategory(l, name, op.color));
        summary.push(`Add the box category "${name}"`);
        break;
      }
      case "add_box": {
        const video = videoAt(labels, op.video, op.frame);
        const rect = boxRect(op.box, what);
        const category = checkCategory(op.category, what);
        const link = typeof op.instance === "string" ? linkTarget(op.instance, op.video, op.frame, what) : null;
        const there = frameAfter(video, op.frame);
        if (there.negative) {
          throw new AutomationError("BAD_INPUT", `${what}: frame ${op.frame} is marked negative (no animals). Unmark it first.`);
        }
        frames.push({ videoIdx: op.video, frameIdx: op.frame });
        steps.push((l) => {
          const lf = frameFor(l, video, op.frame);
          // Left out: the one pose the box encloses, as a drawn box links (lib/bboxCreate.ts).
          const instance = link ? link.instance : op.instance === null ? null : enclosedInstance(lf.instances, rect);
          lf.bboxes.push(makeUserBbox({ ...rect, instance, category }));
        });
        const r = (v: number) => Math.round(v * 10) / 10;
        summary.push(
          `Add a box${category ? ` (${category})` : ""} [${[rect.x1, rect.y1, rect.x2, rect.y2].map(r).join(", ")}] on video ${op.video} frame ${op.frame}${link ? ` around ${link.id}` : ""}`,
        );
        break;
      }
      case "set_box": {
        const t = findBox(labels, op.box);
        if (t.box.isPredicted) {
          throw new AutomationError("BAD_INPUT", `${what}: ${t.id} is a predicted box. Accept it first (in SLEAP), or propose a new box.`);
        }
        if (op.corners === undefined && op.category === undefined && op.instance === undefined) {
          throw new AutomationError("BAD_INPUT", `${what}: give corners, category or instance to change.`);
        }
        const rect = op.corners !== undefined ? boxRect(op.corners, what) : null;
        const category = op.category !== undefined ? checkCategory(op.category, what) : undefined;
        const link = typeof op.instance === "string" ? linkTarget(op.instance, t.videoIdx, t.frameIdx, what) : null;
        touchBox(t, what);
        steps.push(() => {
          if (rect) Object.assign(t.box, rect);
          if (category !== undefined) t.box.category = category;
          if (op.instance !== undefined) {
            t.box.instance = link ? link.instance : null;
            if (link) t.box.track = link.instance.track ?? null;
          }
        });
        const parts = [rect && "move", category !== undefined && (category ? `set its category to ${category}` : "clear its category"), op.instance !== undefined && (link ? `link it to ${link.id}` : "unlink it")].filter(Boolean);
        summary.push(`Box ${t.id}: ${parts.join(", ")}`);
        break;
      }
      case "delete_boxes": {
        const targets = op.boxes.map((id) => findBox(labels, id));
        if (targets.length === 0) throw new AutomationError("BAD_INPUT", `${what}: no boxes given.`);
        for (const t of targets) touchBox(t, what);
        steps.push(() => {
          // The frame stays even if this was all it had, as Delete Box does (bboxCommands.ts).
          for (const t of targets) {
            const i = t.lf.bboxes.indexOf(t.box);
            if (i >= 0) t.lf.bboxes.splice(i, 1);
          }
        });
        const preds = targets.filter((t) => t.box.isPredicted).length;
        summary.push(`Delete ${targets.length - preds} box(es) and ${preds} predicted box(es)`);
        break;
      }
      default:
        throw new AutomationError("BAD_INPUT", `${what}: unknown edit.`);
    }
  });

  return {
    summary,
    frames,
    changesSuggestions,
    apply: (l) => {
      for (const s of steps) s(l);
    },
  };
}

/**
 * Runs a checked plan as one undo step. It snapshots only the frames the plan
 * touches (including ones it creates or removes), not the whole project, so
 * many small AI edits stay cheap on a big project.
 *
 * Params: plan: EditPlan, label: string
 */
export const ApplyAiEdits: Command = {
  name: "ApplyAiEdits",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance, UpdateTopic.Tracks, UpdateTopic.Suggestions],
  skipAutoSnapshot: true,
  execute(ctx: CommandContext, params?: Record<string, unknown>) {
    const { labels, video, frameIdx } = ctx.state;
    const plan = params?.plan as EditPlan | undefined;
    if (!labels || !plan) return;
    const snapshot = ctx.takeEditedFramesSnapshot(
      "ApplyAiEdits",
      plan.frames.map((f) => ({ video: labels.videos[f.videoIdx], frameIdx: f.frameIdx })),
      { suggestions: plan.changesSuggestions },
    );
    if (typeof params?.label === "string") snapshot.label = params.label;
    plan.apply(labels);
    labels.reindex();
    ctx.pushUndoSnapshot(snapshot);
    const cur = video ? (labels.find({ video, frameIdx })[0] ?? null) : null;
    ctx.state.setLabeledFrame(cur);
    if (ctx.state.instance && !cur?.instances.includes(ctx.state.instance)) ctx.state.setInstance(null);
    ctx.state.markChanged();
    ctx.state.bumpOverlayVersion();
  },
};

/**
 * Check and apply `ops` (or what `ops()` gives, asked right before applying) as
 * one undo step "<client>: <reason>". Returns what was done.
 */
export async function applyAiEdits(
  ops: EditOp[] | (() => EditOp[]),
  opts: { reason: string; client?: string; ctx?: CommandContext },
): Promise<EditPlan> {
  const labels = requireLabels();
  // Fail fast (before the import) on edits that can't apply.
  const now = typeof ops === "function" ? ops : () => ops;
  planEdits(labels, now());
  const cc = opts.ctx ?? (await import("@/commands/CommandContext")).commandContext;
  // Check again after the await: an edit may have landed meanwhile.
  if (useAppStore.getState().labels !== labels) throw new AutomationError("NO_PROJECT", "The project changed. Look again.");
  const fresh = planEdits(labels, now());
  await cc.execute(ApplyAiEdits, { plan: fresh, label: undoLabel(opts.reason, opts.client) });
  return fresh;
}
