/**
 * Vector ROI edit commands (#155): polygons and polylines drawn with the
 * polygon tool, as in the vibes `labelroi` app, stored as sleap-io `ROI`s.
 *
 * An ROI is addressed by a {@link RoiKey}: a **static** ROI (the project's
 * `staticRois`: tied to a video, shown on every frame of it — labelroi's
 * model) or a ROI on the **current frame** (`LabeledFrame.rois`), by index.
 *
 * Each command is one undo step:
 * - a frame ROI edit takes the usual single-frame snapshot (which keeps
 *   `LabeledFrame.rois`), and is a frame-level edit for the incremental
 *   autosave (whose journal records frame ROIs);
 * - a static ROI edit lives outside every frame, so its step carries a side
 *   effect that puts the static ROI list back, and it is recorded under the
 *   name `EditStaticRoi`, which the autosave treats as structural (a full
 *   save), since the frame journal can't hold it.
 *
 * Geometry is in source (full-frame) coordinates. An edit always assigns a
 * NEW geometry object: undo snapshots share the old one.
 */
import {
  LabeledFrame,
  PredictedROI,
  UserROI,
  UserSegmentationMask,
  rasterizeGeometry,
  type Geometry,
  type Instance,
  type Labels,
  type ROI,
  type Track,
  type Video,
} from "@talmolab/sleap-io.js";
import { toast } from "@/lib/notify";
import { UpdateTopic } from "../types";
import type { Command } from "./types";
import type { CommandContext } from "./CommandContext";
import { frameHasContent } from "@/lib/frameLabeling";
import { isEmptyRaster } from "@/lib/maskPolygon";
import { mapGeometry, parseRoiKey } from "@/lib/roiGeometry";
import { isAutoRoiName, nextInstanceName } from "@/lib/maskInstances";

const TOPICS = [UpdateTopic.Frame, UpdateTopic.Instance];

/** Undo-step name for any static ROI edit: not frame-level, so a full autosave. */
export const STATIC_ROI_STEP = "EditStaticRoi";

/** The project's static ROI list, live (sleap-io's `staticRois` getter returns a copy). */
export function staticRoiList(labels: Labels): ROI[] {
  return (labels as unknown as { _staticRois: ROI[] })._staticRois;
}

/** Static ROIs shown on `video` (tied to it, or to no video), with their list index. */
export function staticRoisFor(labels: Labels | null, video: Video | null): { roi: ROI; index: number }[] {
  if (!labels) return [];
  const out: { roi: ROI; index: number }[] = [];
  staticRoiList(labels).forEach((roi, index) => {
    if (!roi.video || roi.video === video) out.push({ roi, index });
  });
  return out;
}

/** The current frame, created on demand when `create` is set. */
function currentFrame(ctx: CommandContext, create = false): LabeledFrame | null {
  const { labels, video, frameIdx } = ctx.state;
  if (!labels || !video) return null;
  const found = labels.find({ video, frameIdx })[0];
  if (found || !create) return found ?? null;
  const lf = new LabeledFrame({ video, frameIdx });
  labels.append(lf);
  return lf;
}

/** Refresh the canvas and mark the project edited. */
function refresh(ctx: CommandContext): void {
  const lf = currentFrame(ctx);
  ctx.state.setLabeledFrame(lf && frameHasContent(lf) ? lf : null);
  ctx.state.bumpOverlayVersion();
  ctx.state.markChanged();
}

/** A copy keeping the class and every own field (geometry shared: edits replace it). */
function cloneRoi(roi: ROI): ROI {
  return Object.assign(Object.create(Object.getPrototypeOf(roi)), roi) as ROI;
}

/** Put the static ROI list back to `saved` (copied, so the step can run again). */
function restoreStatic(ctx: CommandContext, saved: ROI[]): void {
  const labels = ctx.state.labels;
  if (!labels) return;
  const list = staticRoiList(labels);
  list.splice(0, list.length, ...saved.map(cloneRoi));
  ctx.state.set("selectedRoiKey", null);
  ctx.state.set("hoveredRoiKey", null);
  refresh(ctx);
}

/**
 * Run `mutate` as one undo step. Returns whether it changed anything (no
 * step is recorded when it didn't). `isStatic`: the edit changes the static
 * ROI list, so the step restores that list too and autosaves in full.
 */
function step(
  ctx: CommandContext,
  name: string,
  label: string,
  isStatic: boolean,
  mutate: () => boolean,
): boolean {
  const labels = ctx.state.labels;
  if (!labels) return false;
  const snapshot = ctx.takeSnapshot(isStatic ? STATIC_ROI_STEP : name);
  snapshot.label = label;
  const before = isStatic ? staticRoiList(labels).map(cloneRoi) : null;
  if (!mutate()) return false;
  if (before) {
    const after = staticRoiList(labels).map(cloneRoi);
    snapshot.sideEffect = {
      undo: () => restoreStatic(ctx, before),
      redo: () => restoreStatic(ctx, after),
    };
  }
  ctx.pushUndoSnapshot(snapshot);
  refresh(ctx);
  return true;
}

/** The ROI a key names: its list, index and object. */
function resolve(ctx: CommandContext, key: unknown) {
  const ref = parseRoiKey(typeof key === "string" ? key : null);
  const labels = ctx.state.labels;
  if (!ref || !labels) return null;
  const list = ref.static ? staticRoiList(labels) : currentFrame(ctx)?.rois;
  const roi = list?.[ref.index];
  return list && roi ? { ...ref, list, roi } : null;
}

/** A user ROI copy of a predicted one (editing or accepting a prediction). */
function toUser(roi: ROI): ROI {
  if (!(roi instanceof PredictedROI)) return roi;
  const user = new UserROI({
    geometry: roi.geometry,
    name: roi.name,
    category: roi.category,
    source: roi.source,
    video: roi.video,
    track: roi.track,
    trackingScore: roi.trackingScore,
    instance: roi.instance,
  });
  user._instanceIdx = roi._instanceIdx;
  return user;
}

/** A geometry param the editor can store (a GeoJSON-style object with a known type). */
function geometryParam(raw: unknown): Geometry | null {
  const g = raw as { type?: unknown } | null;
  const ok = ["Point", "MultiPoint", "LineString", "Polygon", "MultiPolygon", "GeometryCollection"];
  return g && typeof g === "object" && ok.includes(g.type as string) ? (raw as Geometry) : null;
}

/**
 * Add a user ROI. As in labelroi, each shape is its own ROI and nothing is
 * left selected, so the next one is new too.
 *
 * Params: `geometry` (source coordinates), `static` (true: a static ROI on
 * the current video, shown on every frame; else on the current frame),
 * optional `name` (default "ROI N"), `category`, `instance` (frame ROIs only;
 * its track is used unless `track` is given), `track`.
 */
export const AddRoi: Command = {
  name: "AddRoi",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const geometry = geometryParam(params?.geometry);
    const { labels, video } = ctx.state;
    if (!geometry || !labels || !video) return;
    const isStatic = params?.static === true;
    const instance = isStatic ? null : ((params?.instance as Instance | null | undefined) ?? null);
    const track = (params?.track as Track | null | undefined) ?? instance?.track ?? null;
    const shown = staticRoisFor(labels, video).length + (currentFrame(ctx)?.rois.length ?? 0);
    const name = typeof params?.name === "string" && params.name.trim() ? params.name.trim() : `ROI ${shown + 1}`;
    const roi = new UserROI({
      geometry,
      name,
      category: typeof params?.category === "string" ? params.category : "",
      source: "polygon tool",
      video: isStatic ? video : null,
      track,
      instance,
    });
    step(ctx, "AddRoi", "Add ROI", isStatic, () => {
      if (isStatic) {
        staticRoiList(labels).push(roi);
      } else {
        const lf = currentFrame(ctx, true);
        if (!lf) return false;
        lf.rois.push(roi);
      }
      ctx.state.set("selectedRoiKey", null);
      ctx.state.set("selectedMaskIdx", null);
      return true;
    });
  },
};

/**
 * Replace an ROI's geometry (a vertex moved or removed). Params: `key`,
 * `geometry`. Editing a predicted ROI replaces it with a user ROI, as editing
 * a predicted pose does.
 */
export const SetRoiGeometry: Command = {
  name: "SetRoiGeometry",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.key);
    const geometry = geometryParam(params?.geometry);
    if (!t || !geometry) return;
    step(ctx, "SetRoiGeometry", "Edit ROI", t.static, () => {
      const target = toUser(t.roi);
      target.geometry = geometry;
      t.list[t.index] = target;
      return true;
    });
  },
};

/** Delete an ROI. Params: `key`. (The frame is kept, so the deletion is journaled.) */
export const DeleteRoi: Command = {
  name: "DeleteRoi",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.key);
    if (!t) return;
    step(ctx, "DeleteRoi", "Delete ROI", t.static, () => {
      t.list.splice(t.index, 1);
      ctx.state.set("selectedRoiKey", null);
      ctx.state.set("hoveredRoiKey", null);
      return true;
    });
  },
};

/**
 * Set an ROI's name, category, track or linked instance. Params: `key`, and
 * any of `name`, `category` (strings), `track` (Track | null), `instance`
 * (Instance | null; frame ROIs only). Linking an instance also takes its
 * track unless `track` is given.
 */
export const SetRoiProps: Command = {
  name: "SetRoiProps",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.key);
    if (!t || !params) return;
    step(ctx, "SetRoiProps", "Edit ROI", t.static, () => {
      const roi = t.roi;
      if (typeof params.name === "string") roi.name = params.name.trim();
      if (typeof params.category === "string") roi.category = params.category.trim();
      if ("instance" in params && !t.static) {
        roi.instance = (params.instance as Instance | null) ?? null;
        if (roi.instance && !("track" in params)) roi.track = roi.instance.track ?? null;
      }
      if ("track" in params) roi.track = (params.track as Track | null) ?? null;
      return true;
    });
  },
};

/** Accept a predicted ROI: it becomes a user ROI in place. Params: `key`. */
export const AcceptRoi: Command = {
  name: "AcceptRoi",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.key);
    if (!t || !(t.roi instanceof PredictedROI)) return;
    step(ctx, "AcceptRoi", "Accept ROI", t.static, () => {
      t.list[t.index] = toUser(t.roi);
      return true;
    });
  },
};

/** Whether an ROI's geometry encloses area (so it can become a mask). */
export function roiHasArea(roi: ROI): boolean {
  const t = roi.geometry.type;
  return t === "Polygon" || t === "MultiPolygon" || t === "GeometryCollection";
}

/**
 * Turn an ROI into a user segmentation mask on the current frame: its shape
 * filled into the displayed frame's pixel grid, keeping its category, track
 * and linked instance, and its name unless that's the automatic "ROI N" (then
 * the category's next instance, e.g. "spout 2"). A frame ROI is replaced by the mask; a static
 * ROI stays (it covers every frame) and the mask is added to this frame.
 *
 * Params: `key`, `height` / `width` (the displayed frame), optional `offset`
 * (source position of the grid's top-left, e.g. a crop's origin).
 */
export const RoiToMask: Command = {
  name: "RoiToMask",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.key);
    const height = Math.round(Number(params?.height));
    const width = Math.round(Number(params?.width));
    if (!t || !(height > 0) || !(width > 0)) return;
    if (!roiHasArea(t.roi)) {
      toast.info("Only polygons can become masks; a polyline encloses no area.");
      return;
    }
    const off = params?.offset as [number, number] | undefined;
    const offset: [number, number] =
      off && Number.isFinite(off[0]) && Number.isFinite(off[1]) ? [off[0], off[1]] : [0, 0];
    const raster = rasterizeGeometry(
      mapGeometry(t.roi.geometry, (x, y) => [x - offset[0], y - offset[1]]),
      height,
      width,
    );
    if (isEmptyRaster(raster)) {
      toast.info("That ROI covers no pixel of this frame.");
      return;
    }
    // The mask goes on this frame either way, so this is a frame-level step.
    step(ctx, "RoiToMask", "Convert ROI to Mask", false, () => {
      const lf = currentFrame(ctx, true);
      if (!lf) return false;
      const roi = t.roi;
      const instance = !t.static && roi.instance && lf.instances.includes(roi.instance) ? roi.instance : null;
      // An automatic "ROI 3" becomes the category's next instance on this
      // frame ("spout 2"), as masks drawn with that category are named; a name
      // typed by hand ("arena") is kept.
      const name =
        roi.category && isAutoRoiName(roi.name) ? nextInstanceName(lf.masks, roi.category) : roi.name;
      lf.masks.push(
        UserSegmentationMask.fromArray(raster, height, width, {
          offset,
          name,
          category: roi.category,
          track: roi.track,
          instance,
          source: "roi",
        }),
      );
      if (!t.static) lf.rois.splice(t.index, 1);
      ctx.state.set("selectedRoiKey", null);
      ctx.state.set("hoveredRoiKey", null);
      ctx.state.set("selectedMaskIdx", lf.masks.length - 1);
      return true;
    });
  },
};
