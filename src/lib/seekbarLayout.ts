/**
 * Pure layout math for the seekbar (Seekbar.tsx): which rows the bar has and
 * how tall each one is, whether the header graph shows, and the per-track
 * occupancy runs the tracks band draws. Kept out of the component so it is
 * unit-tested without a canvas.
 */

/** The ruler strip along the top of the bar (frame numbers). */
export const SEEKBAR_RULER_PX = 16;

/**
 * The flag row under the ruler: suggestion flags and the marked-frame
 * bookmark hang down into it. Only there when the video has either.
 */
export const SEEKBAR_FLAG_ROW_PX = 8;

/**
 * The marks row: the labeled-frame ticks, with a little room above and below.
 * Always there (even empty) so the bar keeps a comfortable scrub target.
 */
export const SEEKBAR_MARK_ROW_PX = 16;

/** A labeled-frame tick's height, centred in the marks row. */
export const SEEKBAR_MARK_PX = 10;

/** Vertical padding of the seekbar's grid row around the bar (both edges). */
export const SEEKBAR_ROW_PAD_PX = 6;

/** Where each of the bar's rows sits, in CSS px from the bar's top edge. */
export interface SeekbarBarLayout {
  /** Total canvas height. */
  height: number;
  /** Top of the flag row (the flags start here), or null when it's collapsed. */
  flagTop: number | null;
  /** Top edge of a labeled-frame tick. */
  markTop: number;
  /** Height of the bar's grid row (canvas plus padding). */
  rowHeight: number;
}

/**
 * Lay the bar out from what it has to show. The flag row exists only when the
 * video has a suggestion or a marked frame; without it the ticks sit right
 * under the ruler, so a video with labels but no suggestions doesn't carry an
 * empty band between the frame numbers and the ticks.
 */
export function seekbarBarLayout(opts: { hasFlags: boolean }): SeekbarBarLayout {
  const flagTop = opts.hasFlags ? SEEKBAR_RULER_PX : null;
  const marksRowTop = SEEKBAR_RULER_PX + (opts.hasFlags ? SEEKBAR_FLAG_ROW_PX : 0);
  const height = marksRowTop + SEEKBAR_MARK_ROW_PX;
  return {
    height,
    flagTop,
    markTop: marksRowTop + (SEEKBAR_MARK_ROW_PX - SEEKBAR_MARK_PX) / 2,
    rowHeight: height + 2 * SEEKBAR_ROW_PAD_PX,
  };
}

/**
 * Whether the header graph row (instance counts and the other statistics)
 * shows: when the user hasn't turned it off, and the video has labeled data to
 * graph. A new project with an empty video gets no blank graph row.
 */
export function showSeekbarHeaderRow(opts: {
  enabled: boolean;
  hasLabeledFrames: boolean;
}): boolean {
  return opts.enabled && opts.hasLabeledFrames;
}

/**
 * Collapse a track's occupied frame indices into inclusive [start, end] runs of
 * consecutive frames, so the tracks band draws one rectangle per run instead of
 * one per frame — a tracked video is mostly long runs, so a redraw (on every
 * resize) stays cheap however many frames it has. Order of the input doesn't
 * matter; duplicates are merged.
 */
export function occupancyRuns(frames: readonly number[]): Array<[number, number]> {
  if (frames.length === 0) return [];
  const sorted = [...frames].sort((a, b) => a - b);
  const runs: Array<[number, number]> = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const f = sorted[i];
    if (f <= end + 1) {
      if (f > end) end = f;
    } else {
      runs.push([start, end]);
      start = f;
      end = f;
    }
  }
  runs.push([start, end]);
  return runs;
}

/**
 * Size a canvas's backing store to its CSS box at the device pixel ratio and
 * return a context already scaled to CSS px. Only reallocates when the pixel
 * size actually changes; the transform is set (not accumulated) either way.
 */
export function sizeCanvasToCss(
  canvas: HTMLCanvasElement,
  cssWidth: number,
  cssHeight: number,
  dpr: number,
): CanvasRenderingContext2D | null {
  const pw = Math.max(0, Math.round(cssWidth * dpr));
  const ph = Math.max(0, Math.round(cssHeight * dpr));
  if (canvas.width !== pw) canvas.width = pw;
  if (canvas.height !== ph) canvas.height = ph;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

/**
 * Which optional seekbar rows are showing: the header graph row and the bar's
 * flag row. They change the seekbar's height, which resizes the frame view
 * above it — mid-labeling, that rescales the image and moves the point the
 * next click lands on. So they are re-decided only when the user navigates
 * (another frame or video), never on an edit, and once a row shows for a video
 * it stays for that video (deleting the last instance or suggestion doesn't
 * pull it away again).
 */
export interface SeekbarRows {
  /** The video these were decided for. */
  video: unknown;
  /** The video has labeled frames to graph. */
  header: boolean;
  /** The video has suggestions or a marked frame. */
  flags: boolean;
}

/**
 * The rows after a navigation, given what the video has now. Returns `prev`
 * itself when nothing changes, so a React state update bails out.
 */
export function nextSeekbarRows(
  prev: SeekbarRows | null,
  now: { video: unknown; hasLabeledFrames: boolean; hasFlags: boolean },
): SeekbarRows {
  const same = prev !== null && prev.video === now.video;
  const header = now.hasLabeledFrames || (same && prev.header);
  const flags = now.hasFlags || (same && prev.flags);
  if (same && header === prev.header && flags === prev.flags) return prev;
  return { video: now.video, header, flags };
}
