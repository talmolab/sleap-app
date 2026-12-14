/**
 * How close an AI app's poses are to the user's labels on the same frames
 * (the accuracy test, accuracyTestStore.ts). Pure: poses in, report out.
 *
 * The measure is the one the VLM-labeling paper uses (arXiv 2612.13460),
 * PCK: the share of labeled nodes the AI app placed within 10% of the
 * animal's size of the user's position. The paper's size is nose-to-tail-base
 * length; that needs to know which nodes those are, so here the size is the
 * diagonal of the box around the animal's labeled (visible) nodes, which works
 * for any skeleton.
 *
 * Each frame's AI poses are matched to its labeled animals greedily, closest
 * first (mean distance over shared nodes, in units of the animal's size). A
 * labeled node the matched pose didn't place, or a labeled animal no pose
 * matched, counts as a miss.
 */

export type Xy = [number, number];

export interface LabeledAnimal {
  /** Node name → position; only visible, placed nodes. */
  nodes: Record<string, Xy>;
}

export interface AiPose {
  /** Node name → position (null = said not visible). */
  nodes: Record<string, Xy | null>;
  /** Node name → how sure it was (0–1). */
  confidence?: Record<string, number>;
}

export interface FrameToScore {
  labeled: LabeledAnimal[];
  /** null = the AI app sent nothing for this frame. */
  ai: AiPose[] | null;
}

export interface NodeAccuracy {
  node: string;
  /** Labeled (visible) nodes scored. */
  scored: number;
  /** Placed within the cutoff. */
  hits: number;
  /** Not placed by the AI app (or its animal not found). */
  notPlaced: number;
  /** Median distance, in frame pixels, over the nodes it placed (null: none placed). */
  medianErrorPx: number | null;
}

export interface AccuracyReport {
  /** The cutoff, as a fraction of the animal's size. */
  cutoff: number;
  framesScored: number;
  framesWithoutAnswer: number;
  animals: { labeled: number; found: number; extra: number };
  overall: { scored: number; hits: number; pck: number | null; medianErrorPx: number | null };
  byNode: NodeAccuracy[];
  /** Nodes it placed that the user marked not visible (or didn't label). */
  placedButNotLabeled: number;
  /** Split by its confidence, when it gave any. */
  confidence: {
    threshold: number;
    sure: { scored: number; hits: number; pck: number | null };
    unsure: { scored: number; hits: number; pck: number | null };
  } | null;
}

export const DEFAULT_CUTOFF = 0.1;

const dist = (a: Xy, b: Xy) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** The animal's size: the diagonal of the box around its labeled nodes (0 with fewer than two). */
export function animalSize(a: LabeledAnimal): number {
  const pts = Object.values(a.nodes);
  if (pts.length < 2) return 0;
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
}

function median(v: number[]): number | null {
  if (v.length === 0) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Labeled animal i ↔ AI pose j, closest first; each used at most once. */
export function matchPoses(labeled: LabeledAnimal[], ai: AiPose[]): Array<[number, number]> {
  const pairs: Array<{ i: number; j: number; cost: number }> = [];
  labeled.forEach((a, i) => {
    const size = animalSize(a);
    if (size <= 0) return;
    ai.forEach((p, j) => {
      const d: number[] = [];
      for (const [name, xy] of Object.entries(a.nodes)) {
        const q = p.nodes[name];
        if (q) d.push(dist(xy, q));
      }
      if (d.length > 0) pairs.push({ i, j, cost: d.reduce((s, x) => s + x, 0) / d.length / size });
    });
  });
  pairs.sort((x, y) => x.cost - y.cost);
  const usedI = new Set<number>();
  const usedJ = new Set<number>();
  const out: Array<[number, number]> = [];
  for (const { i, j } of pairs) {
    if (usedI.has(i) || usedJ.has(j)) continue;
    usedI.add(i);
    usedJ.add(j);
    out.push([i, j]);
  }
  return out;
}

const pck = (hits: number, scored: number) => (scored > 0 ? hits / scored : null);

export function scoreAccuracy(
  frames: FrameToScore[],
  nodeOrder: string[],
  opts: { cutoff?: number; sureThreshold?: number } = {},
): AccuracyReport {
  const cutoff = opts.cutoff ?? DEFAULT_CUTOFF;
  const threshold = opts.sureThreshold ?? 0.7;
  const per = new Map<string, { scored: number; hits: number; notPlaced: number; errors: number[] }>();
  const node = (n: string) => {
    let r = per.get(n);
    if (!r) per.set(n, (r = { scored: 0, hits: 0, notPlaced: 0, errors: [] }));
    return r;
  };
  for (const n of nodeOrder) node(n);
  const sure = { scored: 0, hits: 0 };
  const unsure = { scored: 0, hits: 0 };
  let anyConfidence = false;
  let framesScored = 0;
  let framesWithoutAnswer = 0;
  let labeledCount = 0;
  let found = 0;
  let extra = 0;
  let placedButNotLabeled = 0;

  for (const f of frames) {
    const animals = f.labeled.filter((a) => animalSize(a) > 0);
    if (animals.length === 0) continue;
    if (f.ai === null) {
      framesWithoutAnswer++;
      continue;
    }
    framesScored++;
    labeledCount += animals.length;
    const matches = new Map(matchPoses(animals, f.ai));
    found += matches.size;
    extra += f.ai.length - matches.size;
    animals.forEach((a, i) => {
      const size = animalSize(a);
      const j = matches.get(i);
      const p = j === undefined ? null : f.ai![j];
      for (const [name, xy] of Object.entries(a.nodes)) {
        const r = node(name);
        r.scored++;
        const q = p?.nodes[name];
        if (!q) {
          r.notPlaced++;
          continue;
        }
        const e = dist(xy, q);
        r.errors.push(e);
        const hit = e <= cutoff * size;
        if (hit) r.hits++;
        const c = p?.confidence?.[name];
        if (typeof c === "number") {
          anyConfidence = true;
          const bucket = c >= threshold ? sure : unsure;
          bucket.scored++;
          if (hit) bucket.hits++;
        }
      }
      if (p) {
        for (const [name, q] of Object.entries(p.nodes)) if (q && !(name in a.nodes)) placedButNotLabeled++;
      }
    });
  }

  const byNode: NodeAccuracy[] = [...per.entries()].map(([n, r]) => ({
    node: n,
    scored: r.scored,
    hits: r.hits,
    notPlaced: r.notPlaced,
    medianErrorPx: median(r.errors),
  }));
  const scored = byNode.reduce((s, r) => s + r.scored, 0);
  const hits = byNode.reduce((s, r) => s + r.hits, 0);
  return {
    cutoff,
    framesScored,
    framesWithoutAnswer,
    animals: { labeled: labeledCount, found, extra },
    overall: { scored, hits, pck: pck(hits, scored), medianErrorPx: median([...per.values()].flatMap((r) => r.errors)) },
    byNode,
    placedButNotLabeled,
    confidence: anyConfidence
      ? {
          threshold,
          sure: { ...sure, pck: pck(sure.hits, sure.scored) },
          unsure: { ...unsure, pck: pck(unsure.hits, unsure.scored) },
        }
      : null,
  };
}
