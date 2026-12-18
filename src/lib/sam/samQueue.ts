/**
 * The queue of boxes waiting for SAM masks, as in micro-sam: draw boxes on as
 * many frames as you like, then Segment sends them all; the masks land on their
 * own frames as predicted masks while you keep drawing, and the AI labeling
 * panel's Segmentation mode reviews them.
 *
 * - A box drawn with SAM on is **queued** (tagged "queued" on the canvas).
 *   With "Segment as I draw" on it is sent right away instead.
 * - {@link runSamQueue} sends every queued box as one **batch** ("segmenting…").
 *   Batches run one after another; boxes drawn meanwhile queue for the next.
 * - The **backend** does the work: sleap-nn on this computer (desktop; one
 *   process per batch, SAM3 from its no-sign-in ONNX files) or the in-app
 *   WebGPU worker (the browser; needs the frame's pixels, copied when the box
 *   is drawn). {@link setSamBackend} swaps it (tests use a stand-in).
 *
 * Just before a batch is sent, and again when each result comes back, the box
 * is looked up on its frame: deleted (or the project closed) drops it; moved
 * or resized is sent with its new extent (re-queued if it moved while SAM
 * worked); otherwise SegmentBoxWithSAM adds the mask, one undo step on that
 * frame.
 */
import { create } from "zustand";
import { PredictedSegmentationMask, type BoundingBox, type LabeledFrame, type SegmentationMask, type Video } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { SegmentBoxWithSAM } from "@/commands/maskCommands";
import { toast } from "@/lib/notify";
import { useAppStore } from "@/stores/appStore";
import { segmentWithSam } from "./samClient";
import { isSamMaskEdited } from "./samEdits";
import { SAM_NO_WEBGPU, clampBox, type SamBox, type SamMaskResult } from "./samMask";

/** One box for a backend, on one frame. */
export interface SamRequest {
  video: Video;
  frameIdx: number;
  /** The box in source (video) coordinates. */
  extent: [number, number, number, number];
  /** Names the frame; requests with the same key may reuse its encoding. */
  frameKey: string;
  /** The frame as displayed, for backends that need pixels (WebGPU); else null. */
  image: ImageData | null;
  /** Source position of `image`'s top-left (a cropped video's origin). */
  offset: [number, number];
  /** The box's category, for the mask. */
  category: string;
}

/** A mask for one request: a binary raster on a grid whose top-left is `offset` (source coordinates). */
export interface SamResult extends SamMaskResult {
  offset: [number, number];
}

/** Something that segments boxes: sleap-nn, the WebGPU worker, or a stand-in. */
export interface SamBackend {
  /** Where SAM runs, for the panel ("sleap-nn on this computer"). */
  label: string;
  /** Whether requests need the frame's pixels (copied when the box is drawn). */
  needsImage: boolean;
  /**
   * Segment `requests`, calling `onResult(i, result)` as each one is done
   * (`null`: no mask). Rejects if the batch can't run at all; the boxes not
   * answered by then are dropped.
   */
  run(requests: readonly SamRequest[], onResult: (i: number, result: SamResult | null) => void): Promise<void>;
}

/** The in-app WebGPU worker: one box at a time on the frame's copied pixels. */
export const webGpuSamBackend: SamBackend = {
  label: "this app (WebGPU)",
  needsImage: true,
  async run(requests, onResult) {
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i];
      const region = r.image ? regionOf(r.extent, r.offset, r.image) : null;
      if (!r.image || !region) {
        onResult(i, null);
        continue;
      }
      const m = await segmentWithSam(r.frameKey, r.image, region);
      onResult(i, { ...m, offset: r.offset });
    }
  },
};

/** A box waiting for (or being given) its mask. */
interface Job {
  box: BoundingBox;
  video: Video;
  frameIdx: number;
  /** The box's extent (source coordinates) when it was queued or sent. */
  extent: [number, number, number, number];
  frameKey: string;
  image: ImageData | null;
  offset: [number, number];
  /** The box's earlier SAM mask, which the new one replaces (the box was moved or resized). */
  replace?: SegmentationMask;
}

/** One box in the queue, for the panel's table. */
export interface SamQueueItem {
  box: BoundingBox;
  video: Video;
  frameIdx: number;
  /** Waiting for Segment, or sent (segmenting or waiting behind another batch). */
  state: "queued" | "segmenting";
}

/** What the queue is doing, for the canvas tags and the panel. A new object on every change. */
export interface SamQueueState {
  /** Every box queued or sent, in order (queued ones last). */
  items: readonly SamQueueItem[];
  /** Boxes waiting for Segment. */
  queued: ReadonlySet<BoundingBox>;
  /** Boxes in the batch being segmented or waiting to be. */
  running: ReadonlySet<BoundingBox>;
  /** Boxes queued or running (the canvas tags both). */
  pending: ReadonlySet<BoundingBox>;
  /** The batch being segmented: how many boxes, on how many frames, since when. */
  batch: { boxes: number; frames: number; startedAt: number; backend: string } | null;
  /** Batches sent but not started yet (behind the running one). */
  waitingBatches: number;
  /** Why the last batch failed, if it did. */
  lastError: string | null;
}

const empty = (): SamQueueState => ({
  items: [],
  queued: new Set(),
  running: new Set(),
  pending: new Set(),
  batch: null,
  waitingBatches: 0,
  lastError: null,
});

export const useSamQueueStore = create<SamQueueState>(empty);

let backend: SamBackend = webGpuSamBackend;
const queued: Job[] = [];
const batches: Job[][] = [];
let draining: Promise<void> | null = null;
/** Bumped by a reset, so a batch still running from before can't touch the new queue. */
let generation = 0;

/** The backend in use. */
export function samBackend(): SamBackend {
  return backend;
}

/** Replace the backend (sleap-nn on desktop, or a stand-in in tests). */
export function setSamBackend(next: SamBackend): void {
  backend = next;
}

const extentOf = (b: BoundingBox): [number, number, number, number] => [b.x1, b.y1, b.x2, b.y2];
const sameExtent = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6);

function publish(patch: Partial<SamQueueState> = {}): void {
  const running = new Set<BoundingBox>();
  const items: SamQueueItem[] = [];
  for (const b of batches) {
    for (const j of b) {
      running.add(j.box);
      items.push({ box: j.box, video: j.video, frameIdx: j.frameIdx, state: "segmenting" });
    }
  }
  for (const j of queued) items.push({ box: j.box, video: j.video, frameIdx: j.frameIdx, state: "queued" });
  const queuedSet = new Set(queued.map((j) => j.box));
  const pending = new Set([...queuedSet, ...running]);
  useSamQueueStore.setState({ items, queued: queuedSet, running, pending, waitingBatches: Math.max(0, batches.length - 1), ...patch });
}

/** Boxes that got a SAM mask this session, so "add all boxes" doesn't send them again. */
const segmented = new WeakSet<BoundingBox>();

/** Whether `box` already got a SAM mask (this session). */
export function wasSegmented(box: BoundingBox): boolean {
  return segmented.has(box);
}

/** The mask SAM made for each box (this session), so moving the box can redo it. */
const maskOfBox = new WeakMap<BoundingBox, SegmentationMask>();

/**
 * The SAM mask `box` got on `lf`, while it still waits for review: still on the
 * frame, still a prediction, and not corrected with the brush or eraser. Null
 * once it was accepted, deleted or edited, since redoing it would throw away
 * the user's work.
 */
export function reviewableSamMaskOf(box: BoundingBox, lf: LabeledFrame): SegmentationMask | null {
  const mask = maskOfBox.get(box);
  if (!mask || !(mask instanceof PredictedSegmentationMask) || !lf.masks.includes(mask) || isSamMaskEdited(mask)) return null;
  return mask;
}

/** Take a queued box out of the queue (the box itself stays). Returns whether it was queued. */
export function removeFromSamQueue(box: BoundingBox): boolean {
  const i = queued.findIndex((j) => j.box === box);
  if (i < 0) return false;
  queued.splice(i, 1);
  publish();
  return true;
}

/**
 * The queued boxes (not yet sent) with no category, so picking a category
 * after drawing them gives it to them, and to their masks.
 */
export function uncategorizedQueuedBoxes(): BoundingBox[] {
  return queued.map((j) => j.box).filter((b) => !(b.category ?? "").trim());
}

/** The box as a region of `image` (its pixels); null when off the image. */
function regionOf(extent: readonly number[], offset: readonly number[], image: { width: number; height: number }): SamBox | null {
  const [ox, oy] = offset;
  const [x1, y1, x2, y2] = extent;
  return clampBox([x1 - ox, y1 - oy, x2 - ox, y2 - oy], image.width, image.height);
}

/**
 * Queue `box` for a mask. `image` is the box's frame as displayed (its top-left
 * at `offset` in source coordinates), or null when the backend reads frames
 * itself; `frameKey` names that frame. With "Segment as I draw" on, the box
 * is sent at once. Returns false (with a note) if the box is outside the image.
 */
export function enqueueSamBox(
  box: BoundingBox,
  where: {
    video: Video;
    frameIdx: number;
    frameKey: string;
    image: ImageData | null;
    offset: [number, number];
    replace?: SegmentationMask;
  },
): boolean {
  if (useSamQueueStore.getState().pending.has(box)) return true;
  const job: Job = { box, extent: extentOf(box), ...where };
  if (job.image && !regionOf(job.extent, job.offset, job.image)) {
    toast.info("That box is outside the frame.");
    return false;
  }
  queued.push(job);
  publish();
  if (useAppStore.getState().samAutoRun) runSamQueue();
  return true;
}

/**
 * Send every queued box to the backend as one batch (behind any running one).
 * Returns how many boxes were sent.
 */
export function runSamQueue(): number {
  if (queued.length === 0) return 0;
  const batch = queued.splice(0, queued.length);
  batches.push(batch);
  publish({ lastError: null });
  void drain();
  return batch.length;
}

/** Drop the queued boxes (not ones already sent). */
export function clearSamQueue(): void {
  queued.length = 0;
  publish();
}

/** Resolves once every sent batch is done. */
export function samQueueIdle(): Promise<void> {
  return draining ?? Promise.resolve();
}

/** Forget everything (another project opened, or tests). */
export function resetSamQueue(): void {
  generation++;
  queued.length = 0;
  batches.length = 0;
  draining = null;
  useSamQueueStore.setState(empty());
}

function drain(): Promise<void> {
  const gen = generation;
  draining ??= (async () => {
    try {
      while (gen === generation && batches.length > 0) {
        const batch = batches[0];
        await runBatch(batch, gen);
        if (gen !== generation) return;
        batches.shift();
        publish({ batch: null });
      }
    } finally {
      if (gen === generation) draining = null;
    }
  })();
  return draining;
}

/** The frame a job's box is on, and the box (the same object, or a copy undo restored). */
function locate(job: Job): { lf: LabeledFrame; box: BoundingBox } | null {
  const { labels } = useAppStore.getState();
  const lf = labels?.videos.includes(job.video) ? (labels.find({ video: job.video, frameIdx: job.frameIdx })[0] ?? null) : null;
  if (!lf) return null;
  if (lf.bboxes.includes(job.box)) return { lf, box: job.box };
  const copy = lf.bboxes.find((b) => sameExtent(extentOf(b), job.extent));
  return copy ? { lf, box: copy } : null;
}

async function runBatch(batch: Job[], gen: number): Promise<void> {
  // Boxes deleted since they were queued are dropped; moved ones go with their new extent.
  const live: Job[] = [];
  for (const job of batch) {
    const at = locate(job);
    if (!at) continue;
    live.push({ ...job, box: at.box, extent: extentOf(at.box) });
  }
  batch.length = 0;
  batch.push(...live);
  publish();
  if (live.length === 0) return;
  const frames = new Set(live.map((j) => `${useAppStore.getState().labels?.videos.indexOf(j.video)}:${j.frameIdx}`)).size;
  publish({ batch: { boxes: live.length, frames, startedAt: Date.now(), backend: backend.label } });
  const answered = new Set<number>();
  const requests: SamRequest[] = live.map((j) => ({
    video: j.video,
    frameIdx: j.frameIdx,
    extent: j.extent,
    frameKey: j.frameKey,
    image: j.image,
    offset: j.offset,
    category: j.box.category ?? "",
  }));
  try {
    await backend.run(requests, (i, result) => {
      if (gen !== generation || answered.has(i) || !live[i]) return;
      answered.add(i);
      // Answered: no longer "segmenting…".
      const at = batch.indexOf(live[i]);
      if (at >= 0) batch.splice(at, 1);
      publish();
      void deliver(live[i], result);
    });
  } catch (err) {
    if (gen !== generation) return;
    const message = err instanceof Error ? err.message : String(err);
    publish({ lastError: message });
    toast.error(message.startsWith("SAM ") ? message : `SAM failed: ${message}`);
    // Without WebGPU every box would fail the same way: stop asking for it.
    if (message === SAM_NO_WEBGPU) {
      clearSamQueue();
      useAppStore.getState().set("samForBoxes", false);
    }
  }
}

async function deliver(job: Job, r: SamResult | null): Promise<void> {
  const at = locate(job);
  if (!at || !r) return;
  if (at.box === job.box && !sameExtent(extentOf(at.box), job.extent)) {
    // Moved or resized while SAM worked: queue it again with its new extent.
    queued.push({ ...job, extent: extentOf(at.box) });
    publish();
    return;
  }
  const before = new Set(at.lf.masks);
  await commandContext.execute(SegmentBoxWithSAM, {
    box: at.box,
    video: job.video,
    frameIdx: job.frameIdx,
    raster: r.mask,
    height: r.height,
    width: r.width,
    offset: r.offset,
    score: r.score,
    replace: job.replace,
  });
  segmented.add(at.box);
  const made = at.lf.masks.find((m) => !before.has(m));
  if (made) maskOfBox.set(at.box, made);
}
