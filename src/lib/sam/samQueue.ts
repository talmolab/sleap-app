/**
 * The queue of boxes waiting for SAM masks. Drawing doesn't wait for SAM: a
 * box is queued with a copy of its frame's pixels (taken while the frame is on
 * screen), shows as pending, and its mask lands on its own frame when the
 * backend answers, wherever the user is by then.
 *
 * One backend drains the queue, one box at a time: today the in-app WebGPU
 * worker (`samClient.ts`); a sleap-nn batch backend can take its place via
 * {@link setSamBackend}.
 *
 * When a result comes back, the box is looked up on its frame again:
 * - deleted (or the project closed): the result is dropped;
 * - moved or resized meanwhile: it is segmented again with its new extent;
 * - otherwise SegmentBoxWithSAM adds the mask, one undo step on that frame.
 */
import { create } from "zustand";
import type { BoundingBox, LabeledFrame, Video } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { SegmentBoxWithSAM } from "@/commands/maskCommands";
import { toast } from "@/lib/notify";
import { useAppStore } from "@/stores/appStore";
import { segmentWithSam } from "./samClient";
import { SAM_NO_WEBGPU, clampBox, type SamBox, type SamMaskResult } from "./samMask";

/** One request to a backend: a box (frame pixels) on a frame's image. */
export interface SamRequest {
  /** Names the frame; requests with the same key may reuse its encoding. */
  frameKey: string;
  image: ImageData;
  box: SamBox;
}

/** Something that segments a box: the WebGPU worker, or later sleap-nn. */
export type SamBackend = (request: SamRequest) => Promise<SamMaskResult>;

/** A box waiting for its mask. */
interface Job {
  box: BoundingBox;
  video: Video;
  frameIdx: number;
  /** The box's extent (source coordinates) the request was made with. */
  extent: [number, number, number, number];
  frameKey: string;
  image: ImageData;
  /** Source position of the image's top-left (a cropped video's origin). */
  offset: [number, number];
}

/** Which boxes are waiting for a mask (a new Set on every change, for React). */
export const useSamQueueStore = create<{ pending: ReadonlySet<BoundingBox> }>(() => ({
  pending: new Set<BoundingBox>(),
}));

let backend: SamBackend = (r) => segmentWithSam(r.frameKey, r.image, r.box);
const jobs: Job[] = [];
let draining: Promise<void> | null = null;

/** Replace the backend (a sleap-nn one, or a stand-in in tests). */
export function setSamBackend(next: SamBackend): void {
  backend = next;
}

const extentOf = (b: BoundingBox): [number, number, number, number] => [b.x1, b.y1, b.x2, b.y2];
const sameExtent = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6);

function setPending(update: (s: Set<BoundingBox>) => void): void {
  const next = new Set(useSamQueueStore.getState().pending);
  update(next);
  useSamQueueStore.setState({ pending: next });
}

/**
 * Queue `box` for a mask. `image` is the box's frame as displayed (its
 * top-left at `offset` in source coordinates); `frameKey` names that frame.
 * Returns false (with a note) if the box is outside the image.
 */
export function enqueueSamBox(
  box: BoundingBox,
  where: { video: Video; frameIdx: number; frameKey: string; image: ImageData; offset: [number, number] },
): boolean {
  if (useSamQueueStore.getState().pending.has(box)) return true;
  const job: Job = { box, extent: extentOf(box), ...where };
  if (!regionOf(job)) {
    toast.info("That box is outside the frame.");
    return false;
  }
  jobs.push(job);
  setPending((s) => s.add(box));
  void drain();
  return true;
}

/** The box as a request region, in the image's pixels; null when off the image. */
function regionOf(job: Job): SamBox | null {
  const [ox, oy] = job.offset;
  const [x1, y1, x2, y2] = job.extent;
  return clampBox([x1 - ox, y1 - oy, x2 - ox, y2 - oy], job.image.width, job.image.height);
}

/** Resolves once the queue is empty and nothing is running. */
export function samQueueIdle(): Promise<void> {
  return draining ?? Promise.resolve();
}

/** Drop every waiting box (e.g. the backend can't run here). */
export function clearSamQueue(): void {
  jobs.length = 0;
  useSamQueueStore.setState({ pending: new Set() });
}

function drain(): Promise<void> {
  draining ??= (async () => {
    try {
      while (jobs.length > 0) await runJob(jobs.shift()!);
    } finally {
      draining = null;
    }
  })();
  return draining;
}

async function runJob(job: Job): Promise<void> {
  const region = regionOf(job);
  if (!region) return finish(job);
  let result: SamMaskResult;
  try {
    result = await backend({ frameKey: job.frameKey, image: job.image, box: region });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    toast.error(message.startsWith("SAM ") ? message : `SAM failed: ${message}`);
    finish(job);
    // Without WebGPU every waiting box would fail the same way: stop trying.
    if (message === SAM_NO_WEBGPU) {
      clearSamQueue();
      useAppStore.getState().set("samForBoxes", false);
    }
    return;
  }
  await deliver(job, result);
}

/** Find the box on its frame again: the same object, or (undo restores copies) one with the same extent. */
function findBox(lf: LabeledFrame, job: Job): BoundingBox | null {
  if (lf.bboxes.includes(job.box)) return job.box;
  return lf.bboxes.find((b) => sameExtent(extentOf(b), job.extent)) ?? null;
}

async function deliver(job: Job, r: SamMaskResult): Promise<void> {
  const { labels } = useAppStore.getState();
  const lf = labels?.videos.includes(job.video)
    ? (labels.find({ video: job.video, frameIdx: job.frameIdx })[0] ?? null)
    : null;
  const box = lf ? findBox(lf, job) : null;
  if (!lf || !box) return finish(job);
  if (box === job.box && !sameExtent(extentOf(box), job.extent)) {
    // Moved or resized while SAM worked: ask again with the new extent.
    jobs.unshift({ ...job, extent: extentOf(box) });
    return;
  }
  await commandContext.execute(SegmentBoxWithSAM, {
    box,
    video: job.video,
    frameIdx: job.frameIdx,
    raster: r.mask,
    height: r.height,
    width: r.width,
    offset: job.offset,
    score: r.score,
  });
  finish(job);
}

function finish(job: Job): void {
  setPending((s) => s.delete(job.box));
}
