/// <reference lib="webworker" />
/**
 * SAM3 (Segment Anything 3) in a Web Worker, through Transformers.js, so the
 * model download, the image encoder and the mask decoder never block the
 * canvas. Same model and calls as the vibes `sam3-segmenter` app.
 *
 * Protocol (see `samClient.ts`):
 * - in  `{ type: "segment", id, frameKey, image, box }`: segment `box` on
 *   `image` (an ImageData of the displayed frame). The frame's image
 *   embedding is cached by `frameKey`, so more boxes on the same frame skip
 *   the encoder, the slow step.
 * - out `{ type: "progress", loaded, total, file }` while downloading,
 *   `{ type: "ready" }` once loaded, `{ type: "result", id, mask,
 *   height, width, score }`, or `{ type: "error", id, message }`.
 */
import { AutoProcessor, RawImage, Sam3TrackerModel, Tensor, env } from "@huggingface/transformers";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import {
  SAM_MODEL_ID,
  SAM_NO_WEBGPU,
  bestMaskIndex,
  boxToModel,
  extractMask,
  samFailureMessage,
  unpackSize,
  type SamBox,
} from "./samMask";
/** Vision encoder precision: q4 is the smallest download (~350 MB) the vibes app found usable. */
const ENCODER_DTYPE = "q4";
/** Frames whose embeddings are kept (each is a few MB). */
const EMBEDDING_CACHE_MAX = 3;

// Only fetch from the Hugging Face hub: a local `/models/...` probe hits the
// app's own server, which answers with index.html.
env.allowLocalModels = false;
// The ONNX runtime comes from this app's own bundle, not from jsdelivr (the
// Transformers.js default): no third-party script runs in the app, and the
// desktop app's content security policy allows it. Same version as the one
// Transformers.js pins (package.json).
if (env.backends.onnx.wasm) env.backends.onnx.wasm.wasmPaths = { mjs: ortMjsUrl, wasm: ortWasmUrl };

/** What the SAM processor returns for an image. */
interface Processed {
  pixel_values: Tensor;
  original_sizes: unknown;
  reshaped_input_sizes: unknown;
}
/** The SAM processor's calls used here (the generic `Processor` type lacks them). */
interface SamProcessor {
  (image: RawImage): Promise<Processed>;
  post_process_masks(masks: Tensor, originalSizes: unknown, reshapedSizes: unknown): Promise<Tensor[] | Tensor>;
}
interface Embedded {
  embeddings: Record<string, Tensor>;
  processed: Processed;
}

let loading: Promise<{ model: Sam3TrackerModel; processor: SamProcessor }> | null = null;
const embeddings = new Map<string, Promise<Embedded>>();

const post = (msg: unknown, transfer: Transferable[] = []) =>
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);

function load() {
  if (loading) return loading;
  // Bytes per file, summed into one bar for the caller.
  const files = new Map<string, { loaded: number; total: number }>();
  const progress_callback = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
    if (p.status !== "progress" || !p.file) return;
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    post({ type: "progress", loaded, total, file: p.file.split("/").pop() });
  };
  loading = (async () => {
    // WebGPU only, checked before anything downloads: on the CPU (WASM) one
    // frame takes minutes.
    const gpu = (self.navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    const adapter = gpu ? await gpu.requestAdapter().catch(() => null) : null;
    if (!adapter) throw new Error(SAM_NO_WEBGPU);
    const model = (await Sam3TrackerModel.from_pretrained(SAM_MODEL_ID, {
      dtype: { vision_encoder: ENCODER_DTYPE, prompt_encoder_mask_decoder: "fp32" },
      device: "webgpu",
      progress_callback,
    })) as Sam3TrackerModel;
    const processor = (await AutoProcessor.from_pretrained(SAM_MODEL_ID, {})) as unknown as SamProcessor;
    post({ type: "ready" });
    return { model, processor };
  })();
  // A failed load can be retried.
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

async function embed(frameKey: string, image: ImageData): Promise<Embedded> {
  const cached = embeddings.get(frameKey);
  if (cached) return cached;
  const job = (async () => {
    const { model, processor } = await load();
    const raw = new RawImage(image.data, image.width, image.height, 4);
    const processed = await processor(raw);
    const emb = await model.get_image_embeddings(processed);
    return { embeddings: emb, processed };
  })();
  embeddings.set(frameKey, job);
  job.catch(() => embeddings.delete(frameKey));
  while (embeddings.size > EMBEDDING_CACHE_MAX) {
    embeddings.delete(embeddings.keys().next().value as string);
  }
  return job;
}

async function segment(frameKey: string, image: ImageData, box: SamBox) {
  let model: Sam3TrackerModel;
  let processor: SamProcessor;
  try {
    ({ model, processor } = await load());
  } catch (err) {
    throw new Error(samFailureMessage("load", err));
  }
  try {
    return await run(model, processor, frameKey, image, box);
  } catch (err) {
    throw new Error(samFailureMessage("run", err));
  }
}

async function run(model: Sam3TrackerModel, processor: SamProcessor, frameKey: string, image: ImageData, box: SamBox) {
  const { embeddings: emb, processed } = await embed(frameKey, image);
  const original = unpackSize(processed.original_sizes);
  const reshaped = unpackSize(processed.reshaped_input_sizes);
  const output = await model({
    ...emb,
    input_boxes: new Tensor("float32", boxToModel(box, original, reshaped), [1, 1, 4]),
  });
  const masks = await processor.post_process_masks(
    output.pred_masks,
    processed.original_sizes,
    processed.reshaped_input_sizes,
  );
  const tensor = Array.isArray(masks) ? masks[0] : masks;
  const scores = output.iou_scores?.data as ArrayLike<number> | undefined;
  const best = bestMaskIndex(scores);
  const { mask, height, width } = extractMask(tensor.data, tensor.dims, best);
  return { mask, height, width, score: scores ? Number(scores[best]) : Number.NaN };
}

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data as { type: string; id: number; frameKey: string; image: ImageData; box: SamBox };
  if (msg.type !== "segment") return;
  try {
    const r = await segment(msg.frameKey, msg.image, msg.box);
    post({ type: "result", id: msg.id, ...r }, [r.mask.buffer]);
  } catch (err) {
    post({ type: "error", id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};
