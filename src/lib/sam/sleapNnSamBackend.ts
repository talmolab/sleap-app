/**
 * SAM through sleap-nn on this computer (desktop): the backend the SAM queue
 * (samQueue.ts) uses for a batch of boxes.
 *
 * One sleap-nn process per batch:
 * 1. a small job .slp with just the frames that have boxes, each box named
 *    after its place in the batch (frames of a video embedded in the project
 *    are embedded, as box inference does; other videos stay references);
 * 2. `sleap-nn predict --mask_backend sam3-onnx --sam_prompt_mode boxes`
 *    (platform/samArgs.ts): SAM3 from its ungated ONNX files, so no Hugging Face
 *    sign-in. Each mask comes back named after its box;
 * 3. each mask goes back to its box (samQueue delivers it).
 *
 * The job's box names exist only in the temp files, never in the project.
 * Only one sleap-nn process runs at a time (the desktop keeps one handle), so a
 * batch refuses to start while inference or training is running.
 */
import { BoundingBox, LabeledFrame, Labels, loadSlp, saveSlpToBytes, type Video } from "@talmolab/sleap-io.js";
import { buildSamArgs } from "@/platform/samArgs";
import { seedEmbedPairs } from "@/lib/boxInference";
import type { SamBackend, SamRequest, SamResult } from "./samQueue";

/** Prefix of the job's box names; the rest is the request's index. */
export const SAM_JOB_NAME = "sleap-app-sam:";

/** What the backend needs from the desktop (stand-ins in tests). */
export interface SleapNnSamDeps {
  /** Run `sleap-nn` with `args`, passing each output line; resolves to success. */
  run(args: string[], onLine: (line: string) => void): Promise<boolean>;
  /** A path in the temp folder for `name`. */
  tempPath(name: string): Promise<string>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  remove(path: string): Promise<void>;
  /** Why sleap-nn can't run now (inference or training is running), or null. */
  busy(): string | null;
}

/** The job file: each request's box on its frame, named `SAM_JOB_NAME + index`. */
export function buildSamJobLabels(requests: readonly SamRequest[]): Labels {
  const videos: Video[] = [];
  const frames = new Map<string, LabeledFrame>();
  requests.forEach((r, i) => {
    if (!videos.includes(r.video)) videos.push(r.video);
    const key = `${videos.indexOf(r.video)}:${r.frameIdx}`;
    let lf = frames.get(key);
    if (!lf) {
      lf = new LabeledFrame({ video: r.video, frameIdx: r.frameIdx });
      frames.set(key, lf);
    }
    const [x1, y1, x2, y2] = r.extent;
    lf.bboxes.push(BoundingBox.fromXyxy(x1, y1, x2, y2, { name: `${SAM_JOB_NAME}${i}`, category: r.category }));
  });
  return new Labels({ videos, skeletons: [], labeledFrames: [...frames.values()] });
}

/** The masks of sleap-nn's output, by request index. */
export function samResultsFromOutput(out: Labels): Map<number, SamResult> {
  const results = new Map<number, SamResult>();
  for (const lf of out.labeledFrames) {
    for (const m of lf.masks) {
      if (!m.name?.startsWith(SAM_JOB_NAME)) continue;
      const i = Number(m.name.slice(SAM_JOB_NAME.length));
      if (!Number.isInteger(i) || i < 0) continue;
      // sleap-nn writes full-frame masks (identity scale); anything else isn't ours to place.
      if (Math.abs(m.scale[0] - 1) > 1e-6 || Math.abs(m.scale[1] - 1) > 1e-6) continue;
      const score = "score" in m && typeof m.score === "number" ? m.score : Number.NaN;
      results.set(i, {
        mask: Uint8Array.from(m.data),
        height: m.height,
        width: m.width,
        score,
        offset: [m.offset[0], m.offset[1]],
      });
    }
  }
  return results;
}

/** A plain message for a failed sleap-nn run, from its last output lines. */
export function samJobFailure(lines: readonly string[]): string {
  const text = lines.join("\n");
  if (/sam3-onnx/.test(text) && /(invalid choice|is not one of|No such option|Invalid value)/i.test(text)) {
    return "SAM needs a newer sleap-nn: this one has no SAM3 ONNX backend (--mask_backend sam3-onnx). Update sleap-nn in the Environment panel.";
  }
  if (/No module named ['"]?(onnxruntime|huggingface_hub)/.test(text) || /requires 'onnxruntime'/.test(text)) {
    return "SAM needs sleap-nn's sam3-onnx extra (onnxruntime): install sleap-nn with [sam3-onnx].";
  }
  const last = [...lines].reverse().find((l) => l.trim() && !/^\s*(\d+%|[|│╭╰─])/.test(l));
  return `sleap-nn couldn't segment the boxes${last ? `: ${last.trim()}` : "."}`;
}

/** The SAM backend that runs sleap-nn on this computer. */
export function sleapNnSamBackend(deps: SleapNnSamDeps): SamBackend {
  return {
    label: "sleap-nn on this computer",
    needsImage: false,
    async run(requests, onResult) {
      if (requests.length === 0) return;
      const busy = deps.busy();
      if (busy) throw new Error(busy);
      const ts = Date.now();
      const input = await deps.tempPath(`sleap_sam_input_${ts}.slp`);
      const output = await deps.tempPath(`sleap_sam_output_${ts}.slp`);
      const tail: string[] = [];
      try {
        const job = buildSamJobLabels(requests);
        await deps.writeFile(input, await saveSlpToBytes(job, { embed: seedEmbedPairs(job) }));
        const ok = await deps.run(buildSamArgs({ inputPath: input, outputPath: output }), (line) => {
          tail.push(line);
          if (tail.length > 60) tail.shift();
        });
        if (!ok) throw new Error(samJobFailure(tail));
        const out = await loadSlp(await deps.readFile(output), {
          openVideos: false,
          h5: { filenameHint: "sleap_sam_output.slp" },
          format3: "edit",
        });
        const results = samResultsFromOutput(out);
        requests.forEach((_, i) => onResult(i, results.get(i) ?? null));
      } finally {
        await deps.remove(input).catch(() => {});
        await deps.remove(output).catch(() => {});
      }
    },
  };
}

/** The desktop's real dependencies (Tauri). */
export function desktopSleapNnSamDeps(): SleapNnSamDeps {
  return {
    async run(args, onLine) {
      const { runPythonCommand } = await import("@/platform/backend");
      return runPythonCommand(
        "sleap-nn",
        args,
        (e) => {
          if (e.event === "stdout" || e.event === "stderr") onLine(e.data.line);
        },
        "inference",
      );
    },
    async tempPath(name) {
      const { tempDir, join } = await import("@tauri-apps/api/path");
      return join(await tempDir(), name);
    },
    async writeFile(path, bytes) {
      const { writeFile } = await import("@tauri-apps/plugin-fs");
      await writeFile(path, bytes);
    },
    async readFile(path) {
      const { readFile } = await import("@tauri-apps/plugin-fs");
      return readFile(path);
    },
    async remove(path) {
      const { remove } = await import("@tauri-apps/plugin-fs");
      await remove(path);
    },
    busy: samSleapNnBusy,
  };
}

let busyCheck: () => string | null = () => null;

/** Why sleap-nn can't run a SAM batch now (set up by the app: inference / training running). */
export function samSleapNnBusy(): string | null {
  return busyCheck();
}

/** Set the busy check (the app wires the inference and training stores; tests a stand-in). */
export function setSamSleapNnBusyCheck(check: () => string | null): void {
  busyCheck = check;
}
