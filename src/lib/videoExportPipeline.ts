/**
 * Rendered labeled-clip export — mediabunny/WebCodecs pipeline.
 *
 * The browser/Tauri-only half of clip export: the real MP4 encoder (mediabunny
 * {@link CanvasSource} → {@link Output}(Mp4) → {@link BufferTarget}), the
 * `video.getFrame` decode adapter, and the live `canEncodeVideo` capability
 * probe. Kept separate from `videoExport.ts` (the pure core) and lazy-loaded by
 * the Export-Clip dialog so mediabunny (a sizeable WebCodecs wrapper) stays out
 * of the app-startup bundle. None of this runs under the bun/happy-dom test
 * runner — it's verified manually / via tauri-pilot.
 */

import {
  canEncodeVideo,
  CanvasSource,
  Output,
  Mp4OutputFormat,
  BufferTarget,
  BufferSource,
  Input,
  MP4,
  VideoSampleSink,
  type VideoCodec,
} from "mediabunny";
import type { Video } from "@/types";
import type { RenderedInstance } from "@/canvas/SkeletonRenderer";
import { clearFullRangeTag, isWebKitEncoder } from "@/lib/h264RangeTag";
import { frameToCanvas } from "@/lib/frameCanvas";
import { withOpenVideo } from "@/lib/resolveVideos";
import {
  CLIP_EXPORT_CODEC,
  clipEncoderLatencyMode,
  type ClipDrawContext,
  type ClipEncoder,
  type ClipExportDeps,
  type OutputDimensions,
  type CanEncodeVideoProbe,
} from "@/lib/videoExport";
import {
  CLIP_H264_PROFILES,
  clipCodecString,
  clipEncoderSettings,
  type ClipEncodeOptions,
  type ClipEncoderSettings,
  type ClipH264Profile,
} from "@/lib/clipEncode";

/**
 * The live `canEncodeVideo` probe, adapted to the {@link CanEncodeVideoProbe}
 * signature (codec typed as `string`; we only ever pass {@link CLIP_EXPORT_CODEC}).
 */
export const clipEncodeProbe: CanEncodeVideoProbe = (codec, options) =>
  canEncodeVideo(codec as VideoCodec, options);

/**
 * Wire the real browser/WebCodecs implementations of {@link ClipExportDeps}:
 * an `HTMLCanvasElement` sized to the output, a mediabunny {@link CanvasSource}
 * → {@link Output}(Mp4) → {@link BufferTarget} encoder, and the injected decode
 * + overlay lookups. Browser/Tauri only (needs the DOM + WebCodecs).
 */
export function buildClipExportPipeline(params: {
  output: OutputDimensions;
  fps: number;
  video: Video;
  decodeFrame: (frameIdx: number) => Promise<CanvasImageSource | null>;
  overlayForFrame: (frameIdx: number) => RenderedInstance[];
  renderUnderlay?: ClipExportDeps["renderUnderlay"];
  /** Profile/level, rate control, key frames and encoder choice ({@link clipEncoderSettings}). */
  encode: ClipEncoderSettings;
}): ClipExportDeps {
  const canvas = document.createElement("canvas");
  canvas.width = params.output.width;
  canvas.height = params.output.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create a 2D canvas context for export.");

  const { codec, bitrate, bitrateMode, quantizer, keyFrameInterval, hardwareAcceleration } =
    params.encode;
  const qp = bitrateMode === "quantizer" && quantizer !== null;
  const source = new CanvasSource(canvas, {
    codec: CLIP_EXPORT_CODEC,
    // Profile and level (`avc1.PPCCLL`); mediabunny would always pick High.
    fullCodecString: codec,
    bitrate,
    // mediabunny only knows VBR/CBR: switch WebCodecs to per-frame QP in the
    // encoder config it builds, and pass the QP with each frame below.
    bitrateMode: qp ? undefined : (bitrateMode as "variable" | "constant"),
    onEncoderConfig: qp
      ? (config) => {
          config.bitrateMode = "quantizer";
        }
      : undefined,
    keyFrameInterval,
    hardwareAcceleration,
    // WebKit's H.264 encoder hangs in "quality" mode (see clipEncoderLatencyMode).
    latencyMode: clipEncoderLatencyMode(isWebKitEncoder(navigator.userAgent)),
  });
  const frameOptions: VideoEncoderEncodeOptions | undefined = qp
    ? { avc: { quantizer } }
    : undefined;
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });
  output.addVideoTrack(source, { frameRate: params.fps });

  const encoder: ClipEncoder = {
    async start() {
      await output.start();
    },
    async addFrame(timestamp, duration) {
      await source.add(timestamp, duration, frameOptions);
    },
    async finalize() {
      await output.finalize();
      const buffer = (output.target as BufferTarget).buffer;
      if (!buffer) throw new Error("Encoder produced no output.");
      const bytes = new Uint8Array(buffer);
      // WebKit's encoder tags its limited-range output full range, so every
      // reader decodes it washed out; fix the tag (see h264RangeTag.ts).
      return isWebKitEncoder(navigator.userAgent)
        ? (clearFullRangeTag(bytes) ?? bytes)
        : bytes;
    },
    async cancel() {
      try {
        await output.cancel();
      } catch {
        // best-effort
      }
    },
  };

  return {
    decodeFrame: params.decodeFrame,
    overlayForFrame: params.overlayForFrame,
    renderUnderlay: params.renderUnderlay,
    ctx: ctx as unknown as ClipDrawContext,
    encoder,
  };
}

/**
 * Whether this environment's H.264 encoder takes a per-frame quantizer
 * (WebCodecs `bitrateMode: "quantizer"`) for a clip this size with this
 * hardware preference and codec string ({@link clipCodecString}). Chromium /
 * WebView2 does on its hardware path and not in software (OpenH264); any error
 * counts as no.
 */
export async function probeClipQpSupport(
  output: OutputDimensions,
  fps: number,
  hardwareAcceleration: ClipEncoderSettings["hardwareAcceleration"],
  codec: string = clipCodecString("high", 51)
): Promise<boolean> {
  return isEncoderConfigSupported({
    codec,
    width: output.width,
    height: output.height,
    framerate: fps,
    bitrateMode: "quantizer",
    hardwareAcceleration,
    avc: { format: "avc" },
  });
}

/**
 * Which H.264 profiles this environment's encoder accepts for a clip this
 * size, frame rate, level and hardware preference. Any error counts as no.
 */
export async function probeClipProfileSupport(
  output: OutputDimensions,
  fps: number,
  hardwareAcceleration: ClipEncoderSettings["hardwareAcceleration"],
  level: number
): Promise<Record<ClipH264Profile, boolean>> {
  const entries = await Promise.all(
    CLIP_H264_PROFILES.map(async (profile) => {
      const ok = await isEncoderConfigSupported({
        codec: clipCodecString(profile, level),
        width: output.width,
        height: output.height,
        framerate: fps,
        hardwareAcceleration,
        avc: { format: "avc" },
      });
      return [profile, ok] as const;
    })
  );
  return Object.fromEntries(entries) as Record<ClipH264Profile, boolean>;
}

/** What this environment's encoder can do for one clip, and the settings it gets. */
export interface ResolvedClipEncoder {
  settings: ClipEncoderSettings;
  /** Whether the encoder takes a constant quantizer here. */
  qpSupported: boolean;
  /** Which profiles the encoder accepts here. */
  profiles: Record<ClipH264Profile, boolean>;
}

/**
 * Probe the encoder for one clip and resolve the options against it: the
 * chosen profile if the encoder accepts it (else the first one it does), and a
 * constant quantizer if it takes one (else the bitrate that QP needs).
 */
export async function resolveClipEncoder(
  options: ClipEncodeOptions,
  output: OutputDimensions,
  fps: number
): Promise<ResolvedClipEncoder> {
  const { level } = clipEncoderSettings(options, output, fps, false);
  const profiles = await probeClipProfileSupport(output, fps, options.hardwareAcceleration, level);
  const profile = profiles[options.profile]
    ? options.profile
    : (CLIP_H264_PROFILES.find((p) => profiles[p]) ?? options.profile);
  const qpSupported = await probeClipQpSupport(
    output,
    fps,
    options.hardwareAcceleration,
    clipCodecString(profile, level)
  );
  return {
    settings: clipEncoderSettings(options, output, fps, qpSupported, profile),
    qpSupported,
    profiles,
  };
}

async function isEncoderConfigSupported(config: VideoEncoderConfig): Promise<boolean> {
  if (typeof VideoEncoder === "undefined") return false;
  try {
    const res = await VideoEncoder.isConfigSupported(config);
    return res.supported === true;
  } catch {
    return false;
  }
}

/**
 * Decode the LAST frame of an encoded clip (the bytes {@link runClipExport}
 * returned) to a bitmap: the Render Clip preview's "Encoded" view, which
 * shows the frame as the clip will play it, artifacts included.
 */
export async function decodeLastClipFrame(bytes: Uint8Array): Promise<ImageBitmap | null> {
  const input = new Input({ source: new BufferSource(bytes), formats: [MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return null;
    const sink = new VideoSampleSink(track);
    const end = await track.computeDuration();
    // The sample showing at the very end of the clip is its last frame.
    const sample = await sink.getSample(Math.max(0, end - 1e-6));
    if (!sample) return null;
    try {
      const frame = sample.toVideoFrame();
      try {
        return await createImageBitmap(frame);
      } finally {
        frame.close();
      }
    } finally {
      sample.close();
    }
  } finally {
    input.dispose();
  }
}

/**
 * Decode whatever a video backend yields for a frame into an `OffscreenCanvas`
 * (a valid `CanvasImageSource` for `drawImage`). Browser/Tauri only. Returns
 * null when the frame can't be decoded (rendered as background), or throws
 * instead when `opts.required` is set.
 *
 * The read is pinned by default. The mp4/AVI backends keep only the newest
 * unpinned read, and the viewer keeps reading frames behind the export dialog
 * while playback runs, so an unpinned export read would come back null and the
 * clip would get a background-only frame. The interactive clip preview passes
 * `pinned: false`: only its newest frame matters.
 */
export async function decodeExportFrame(
  video: Video,
  frameIdx: number,
  opts: { pinned?: boolean; required?: boolean } = {}
): Promise<OffscreenCanvas | null> {
  const pinned = opts.pinned ?? true;
  const canvas = await withOpenVideo(video, async () =>
    frameToCanvas(await video.getFrame(frameIdx, { prefetch: false, pinned }), video.shape)
  );
  if (!canvas && opts.required) {
    throw new Error(`Couldn't decode frame ${frameIdx} of the video.`);
  }
  return canvas;
}
