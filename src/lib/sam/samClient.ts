/**
 * Main-thread side of SAM: one lazily started worker (`sam.worker.ts`), a
 * promise per request, and a toast for the one-time model download.
 */
import { toast } from "@/lib/notify";
import type { SamBox, SamMaskResult } from "./samMask";

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (r: SamMaskResult) => void; reject: (e: Error) => void }>();
/** Whether the model has finished loading in the worker. */
let ready = false;

const MODEL_TOAST = "sam-model";

function mb(bytes: number): string {
  return `${Math.round(bytes / 1e6)} MB`;
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./sam.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e: MessageEvent) => {
    const msg = e.data as
      | { type: "progress"; loaded: number; total: number }
      | { type: "ready"; device: string }
      | ({ type: "result"; id: number } & SamMaskResult)
      | { type: "error"; id: number; message: string };
    if (msg.type === "progress") {
      const pct = msg.total > 0 ? Math.floor((100 * msg.loaded) / msg.total) : 0;
      toast.loading(`Loading the SAM model: ${pct}% (${mb(msg.loaded)} of ${mb(msg.total)}). The first time downloads it.`, {
        id: MODEL_TOAST,
      });
    } else if (msg.type === "ready") {
      ready = true;
      toast.success(
        msg.device === "webgpu" ? "SAM is ready." : "SAM is ready (no WebGPU here, so it runs on the CPU and is slower).",
        { id: MODEL_TOAST },
      );
    } else if (msg.type === "result" || msg.type === "error") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.type === "result") {
        p.resolve({ mask: msg.mask, height: msg.height, width: msg.width, score: msg.score });
      } else {
        if (!ready) toast.dismiss(MODEL_TOAST);
        p.reject(new Error(msg.message));
      }
    }
  };
  worker.onerror = (e) => {
    const err = new Error(e.message || "The SAM worker failed to start.");
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    toast.dismiss(MODEL_TOAST);
    worker?.terminate();
    worker = null;
    ready = false;
  };
  return worker;
}

/**
 * Segment `box` (frame pixels) on `image` with SAM. `frameKey` names the
 * frame: requests with the same key reuse its image embedding.
 */
export function segmentWithSam(frameKey: string, image: ImageData, box: SamBox): Promise<SamMaskResult> {
  const w = getWorker();
  if (!ready) toast.loading("Loading SAM…", { id: MODEL_TOAST });
  const id = nextId++;
  return new Promise<SamMaskResult>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ type: "segment", id, frameKey, image, box }, [image.data.buffer]);
  });
}

const videoIds = new WeakMap<object, number>();
let nextVideoId = 1;

/** A key for one frame of one video, for the worker's embedding cache. */
export function samFrameKey(video: object, frameIdx: number, width: number, height: number): string {
  let id = videoIds.get(video);
  if (id === undefined) {
    id = nextVideoId++;
    videoIds.set(video, id);
  }
  return `${id}:${frameIdx}:${width}x${height}`;
}
