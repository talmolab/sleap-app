/**
 * A quick look at a `.slp` file on this computer, for the file browser's
 * preview pane (desktop only). The native side (`src-tauri/src/slp_preview.rs`)
 * indexes the file with the reader behind the Explorer / Finder previews and
 * slices out one frame, so a multi-gigabyte package is never read whole and
 * the file is never opened in the app.
 */
import { invoke } from "@tauri-apps/api/core";
import { sleapCmd } from "./sleapPlugin";

export interface SlpPreviewSkeleton {
  name: string;
  nodes: string[];
  edges: [number, number][];
  symmetries: [number, number][];
}

export interface SlpPreviewVideo {
  index: number;
  filename: string;
  display_name: string;
  embedded: boolean;
  embedded_frame_count: number;
  width: number | null;
  height: number | null;
  frame_count: number | null;
  labeled_frame_count: number;
}

export interface SlpPreviewFrameEntry {
  row_idx: number | null;
  video_idx: number;
  frame_idx: number;
  instance_count: number;
  has_embedded_image: boolean;
  has_preview_image: boolean;
  is_negative: boolean;
}

export interface SlpPreviewSummary {
  filename: string;
  file_size_bytes: number;
  sleap_version: string;
  is_pkg: boolean;
  skeletons: SlpPreviewSkeleton[];
  tracks: string[];
  videos: SlpPreviewVideo[];
  counts: {
    labeled_frames: number;
    instances: number;
    user_instances: number;
    predicted_instances: number;
    tracks: number;
    videos: number;
    embedded_videos: number;
    suggestions: number;
  };
  /** Frames that can be shown, capped for a very large file. */
  preview_frames: SlpPreviewFrameEntry[];
  /** How the labeled frames spread over the videos, in 48 bins. */
  timeline_bins: number[];
}

export interface SlpPreview {
  summary: SlpPreviewSummary;
  /** Index into `summary.preview_frames` of the frame to show first. */
  bestFrame: number | null;
}

export interface SlpFramePoint {
  x: number;
  y: number;
  visible: boolean;
}

export interface SlpFrameInstance {
  is_predicted: boolean;
  skeleton_idx: number;
  track_idx: number | null;
  points: SlpFramePoint[];
}

export interface SlpFrameImage {
  /** `encoded`: a PNG or JPEG file. `raw`: `width * height * channels` bytes. */
  kind: "encoded" | "raw";
  /** Base64. */
  data: string;
  width: number;
  height: number;
  channels: number;
  isBgr: boolean;
  /** The video's own frame size, when the picture is a reduced preview. */
  origWidth: number;
  origHeight: number;
  isPreview: boolean;
}

export interface SlpFrame {
  poses: {
    video_idx: number;
    frame_idx: number;
    width: number | null;
    height: number | null;
    instances: SlpFrameInstance[];
  } | null;
  image: SlpFrameImage | null;
}

/** What is in the `.slp` file at `path` (a native path). */
export function slpPreview(path: string): Promise<SlpPreview> {
  return invoke<SlpPreview>(sleapCmd("slp_preview"), { path });
}

/** The picture and poses of preview frame `index` of the file at `path`. */
export function slpPreviewFrame(path: string, index: number): Promise<SlpFrame> {
  return invoke<SlpFrame>(sleapCmd("slp_preview_frame"), { path, index });
}

/** The colors instances are drawn in, by track (or by order): SLEAP's own ten. */
export const PREVIEW_PALETTE = [
  "#1f78b5",
  "#ff800d",
  "#2ba12b",
  "#d62629",
  "#9466bd",
  "#8c574a",
  "#e378c2",
  "#17bfcf",
  "#bdbd21",
  "#adc7e8",
];

/** The part of a frame to draw: its size, and where it starts in the frame's own coordinates. */
export interface FrameExtent {
  width: number;
  height: number;
  x: number;
  y: number;
}

/**
 * The area to lay the poses out in: the video's frame, else the picture's,
 * else a box around the points with a margin (a file whose video is elsewhere
 * and never recorded its size), so the poses sit in the middle and not in a
 * corner of a frame whose size is a guess.
 */
export function frameExtent(frame: SlpFrame): FrameExtent {
  const img = frame.image;
  if (img && img.origWidth > 0 && img.origHeight > 0) return { width: img.origWidth, height: img.origHeight, x: 0, y: 0 };
  if (frame.poses?.width && frame.poses.height) return { width: frame.poses.width, height: frame.poses.height, x: 0, y: 0 };
  if (img && img.width > 0 && img.height > 0) return { width: img.width, height: img.height, x: 0, y: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const inst of frame.poses?.instances ?? []) {
    for (const p of inst.points) {
      if (!p.visible || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  if (!Number.isFinite(minX)) return { width: 1, height: 1, x: 0, y: 0 };
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  // A margin all round, and never a sliver: at least 16:10 either way.
  const pad = Math.max(w, h) * 0.15;
  const width = Math.ceil(Math.max(w + 2 * pad, (h + 2 * pad) * 0.625));
  const height = Math.ceil(Math.max(h + 2 * pad, (w + 2 * pad) * 0.625));
  return { width, height, x: (minX + maxX) / 2 - width / 2, y: (minY + maxY) / 2 - height / 2 };
}
