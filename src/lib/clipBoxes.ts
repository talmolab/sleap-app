/**
 * Boxes in exported clips (Export Clips): each frame's bounding boxes, drawn
 * behind the poses in their box category's color with the category name
 * above them, as the live view's box captions. A box without a category is
 * colored as the live view colors it (by track, else one bright blue); ignore
 * regions are grey and say "(ignore)". Predicted boxes a label took over are
 * left out, as in the live view.
 */

import { PredictedBoundingBox, type LabeledFrame, type Labels, type Video } from "@talmolab/sleap-io.js";
import { bboxColor, buildRenderedBboxes, renderBboxes, type RenderedBbox } from "@/canvas/BboxRenderer";
import { categoryColor, hexToRgb, ignoreCategory } from "@/lib/boxCategories";
import { resolveColorTarget, type RGB } from "@/lib/colorPalettes";
import { toImageCoords } from "@/lib/cropTransform";
import { usedPredictedBoxes } from "@/lib/usedPredictions";
import type { ColorTarget } from "@/types";

export interface ClipBoxStyle {
  palette: string;
  colorBy: ColorTarget;
  /** Predicted boxes in their own colors (false: the predicted-node yellow). */
  colorPredicted: boolean;
  projectHasTracks: boolean;
  trackColorOverrides?: Record<string, string> | null;
}

/** A frame's boxes for a clip, in image coordinates. */
export function clipBoxesForFrame(
  labels: Labels,
  lf: LabeledFrame | undefined,
  video: Video,
  style: ClipBoxStyle,
): RenderedBbox[] {
  const boxes = lf?.bboxes ?? [];
  if (!lf || boxes.length === 0) return [];
  const ignore = ignoreCategory(labels);
  const colorTarget = resolveColorTarget(style.colorBy, style.projectHasTracks);
  const tracks = labels.tracks ?? [];
  const catColors = new Map<string, RGB | null>();
  const catColor = (name: string) => {
    if (!catColors.has(name)) catColors.set(name, hexToRgb(categoryColor(labels, name)));
    return catColors.get(name) ?? null;
  };
  return buildRenderedBboxes(boxes, {
    hidden: usedPredictedBoxes(lf),
    toImage: (x, y) => toImageCoords(video, x, y),
    ignoreCategory: ignore,
    colorFor: (box, index) => {
      const isIgnore = !!ignore && box.category === ignore;
      // A category's own color wins: the clip shows which kind each box is.
      const cat = !isIgnore && box.category ? catColor(box.category) : null;
      if (cat) return cat;
      return bboxColor({
        isIgnore,
        index,
        isPredicted: box instanceof PredictedBoundingBox,
        colorPredicted: style.colorPredicted,
        colorTarget,
        track: box.track ?? box.instance?.track ?? null,
        tracks,
        palette: style.palette,
        trackColorOverrides: style.trackColorOverrides,
      });
    },
  });
}

/**
 * Draw a clip frame's boxes, with their captions (category name, score). The
 * context is in source-pixel space (`zoom` 1), as the clip's overlay.
 */
export function renderClipBoxes(
  ctx: CanvasRenderingContext2D,
  boxes: readonly RenderedBbox[],
  opacity: number,
): void {
  renderBboxes(ctx, boxes, { zoom: 1, opacity, showLabels: true });
}
