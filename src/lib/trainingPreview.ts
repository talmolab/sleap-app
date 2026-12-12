/**
 * sleap-nn's training preview (0.4.0a3+, `trainer_config.save_preview`; #659):
 * `preview.jpg` (one training frame, at most 1024 px) next to the checkpoints,
 * with the ground truth (`preview.gt.json`, written when training starts) and
 * the model's predictions on it (`preview.pred.json`, after post-training
 * inference). Coordinates are in preview.jpg pixels. Pure.
 *
 * Schema (version 1): `{version, image: {width, height}, skeleton: {nodes,
 * edges}, instances: [{points: [[x, y] | null], point_scores, score, bbox:
 * [x1, y1, x2, y2], label}]}`, every field optional.
 */

export const PREVIEW_IMAGE = "preview.jpg";
export const PREVIEW_GT = "preview.gt.json";
export const PREVIEW_PRED = "preview.pred.json";

export interface PreviewInstance {
  points: ([number, number] | null)[];
  score: number | null;
  bbox: [number, number, number, number] | null;
  label: string | null;
}

export interface PreviewDocument {
  width: number | null;
  height: number | null;
  edges: [number, number][];
  instances: PreviewInstance[];
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Parse a `preview.*.json` document; tolerant of missing fields (every field is optional). */
export function parsePreviewDocument(raw: unknown): PreviewDocument {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const image = (o.image ?? {}) as Record<string, unknown>;
  const skeleton = (o.skeleton ?? {}) as Record<string, unknown>;
  const edges = Array.isArray(skeleton.edges)
    ? skeleton.edges.filter((e): e is [number, number] => Array.isArray(e) && e.length === 2 && finite(e[0]) && finite(e[1]))
    : [];
  const instances = (Array.isArray(o.instances) ? o.instances : []).map((raw): PreviewInstance => {
    const inst = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const points = Array.isArray(inst.points)
      ? inst.points.map((p) => (Array.isArray(p) && finite(p[0]) && finite(p[1]) ? ([p[0], p[1]] as [number, number]) : null))
      : [];
    const b = inst.bbox;
    const bbox = Array.isArray(b) && b.length === 4 && b.every(finite) ? (b as [number, number, number, number]) : null;
    return { points, score: finite(inst.score) ? inst.score : null, bbox, label: typeof inst.label === "string" ? inst.label : null };
  });
  return { width: finite(image.width) ? image.width : null, height: finite(image.height) ? image.height : null, edges, instances };
}
