/**
 * App-side guard for the fast in-place label save (`saveLabelsInPlace`).
 *
 * The in-place path patches ONLY the five label tables (frames, instances,
 * points, pred_points, negative_frames) plus the `/metadata` attr. Its io gate,
 * `checkInPlaceWritable`, also proves tracks, suggestions, videos and metadata
 * are unchanged, but by design it does NOT look at anything else the full
 * writer writes, and its contract says the app must keep such edits off the
 * in-place path. Without this guard a box drawn or moved on an already-labeled
 * frame passed the gate (the label tables were unchanged), the save reported
 * success, and the box never reached disk.
 *
 * What the in-place path leaves stale on disk, and so what this guard covers:
 *  - every per-frame annotation list (`bboxes`, `centroids`, `masks`, `rois`,
 *    `labelImages`, and any list a newer sleap-io.js adds) and the static ROIs;
 *  - the instance links inside them: the file stores an annotation's `instance`
 *    as a GLOBAL instance index, so adding or deleting an instance earlier in
 *    the project re-points every later box/centroid/mask link on disk even when
 *    no annotation was touched;
 *  - detection identity/category links and embeddings (`/identity/links`,
 *    `/categories/links`, `/embeddings`), keyed by the same global indices, and
 *    `identities_json`;
 *  - recording sessions (`sessions_json` + `/session_data`), which reference
 *    labeled frames and instances by index.
 *
 * The signal is a content fingerprint of all of that, taken when the file is
 * read from disk and after each successful save, and compared at save time.
 * Unlike a "dirty" flag set by each annotation command, it cannot miss a write
 * site: a direct canvas edit, a cascade (deleting an instance that a box links
 * to), undo/redo, crash-recovery replay, or a pose edit that only shifts
 * instance indices all change the fingerprint. And unlike refusing in-place
 * whenever a project has any annotations, it keeps the fast path for pose edits
 * on large projects full of predicted boxes or centroids, which is where the
 * multi-GB re-copy hurts most.
 *
 * Safe by default: with no recorded baseline for these labels at this path
 * (a restored draft, a project created in-app, a file loaded by a path that
 * doesn't record one) the guard refuses, and the save takes the full re-save.
 */
import type { Labels } from "@talmolab/sleap-io.js";

/** Annotation-instance fields the instances table does not store. */
const INSTANCE_LINK_FIELDS = [
  "identity",
  "identityScore",
  "identityEmbedding",
  "category",
  "categoryScore",
  "categoryEmbedding",
] as const;

/** Nesting depth beyond which plain objects/arrays are compared by reference. */
const MAX_DEPTH = 4;

// ---------------------------------------------------------------------------
// Stable per-object ids, for values compared by reference (typed-array
// payloads, Maps, embeddings, links between annotations). Payloads are never
// edited in place in this app (the undo snapshots rely on the same invariant;
// see `cloneObject` in CommandContext.ts), so a changed payload is a new object.
// ---------------------------------------------------------------------------
const refIds = new WeakMap<object, number>();
let nextRefId = 1;
function refId(o: object): number {
  let id = refIds.get(o);
  if (id === undefined) {
    id = nextRefId++;
    refIds.set(o, id);
  }
  return id;
}

/** Two-lane 32-bit streaming hash (cyrb53-style mixing), 64 bits of state. */
class Hasher {
  private h1 = 0xdeadbeef;
  private h2 = 0x41c6ce57;
  private readonly f64 = new Float64Array(1);
  private readonly u32 = new Uint32Array(this.f64.buffer);

  word(w: number): void {
    this.h1 = Math.imul(this.h1 ^ w, 2654435761);
    this.h2 = Math.imul(this.h2 ^ w, 1597334677);
  }

  num(n: number): void {
    this.f64[0] = n;
    this.word(this.u32[0]);
    this.word(this.u32[1]);
  }

  str(s: string): void {
    this.word(s.length);
    for (let i = 0; i < s.length; i++) this.word(s.charCodeAt(i));
  }

  digest(): string {
    let h1 = this.h1;
    let h2 = this.h2;
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  }
}

// Value tags, so differently-typed values never hash alike.
const Tag = {
  Null: 1,
  Undef: 2,
  Num: 3,
  Str: 4,
  True: 5,
  False: 6,
  BigInt: 7,
  Array: 8,
  Typed: 9,
  Map: 10,
  Plain: 11,
  Ref: 12,
  Video: 13,
  Track: 14,
  Identity: 15,
  Skeleton: 16,
  Instance: 17,
  Object: 18,
  End: 19,
} as const;
type Tag = (typeof Tag)[keyof typeof Tag];

const isPlainObject = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/**
 * Hashes values the way the full writer resolves them: links to project-level
 * objects (video, track, identity, skeleton) by their index, links to an
 * instance by its GLOBAL instance index (the on-disk form), plain data by
 * value, and anything else by reference.
 */
class FingerprintWriter {
  readonly h = new Hasher();
  private readonly videos: Map<object, number>;
  private readonly tracks: Map<object, number>;
  private readonly identities: Map<object, number>;
  private readonly skeletons: Map<object, number>;
  private instances: Map<object, number> | null = null;

  constructor(private readonly labels: Labels) {
    const index = (list: readonly object[] | undefined) =>
      new Map((list ?? []).map((o, i) => [o, i] as const));
    this.videos = index(labels.videos);
    this.tracks = index(labels.tracks);
    this.identities = index(labels.identities);
    this.skeletons = index(labels.skeletons);
  }

  /** Global instance index, in the order the writer flattens instances. */
  instanceIndex(o: object): number | undefined {
    if (!this.instances) {
      this.instances = new Map();
      let i = 0;
      for (const lf of this.labels.labeledFrames) {
        for (const inst of lf.instances) this.instances.set(inst, i++);
      }
    }
    return this.instances.get(o);
  }

  value(v: unknown, depth: number): void {
    const h = this.h;
    if (v === null) return h.word(Tag.Null);
    switch (typeof v) {
      case "undefined":
        return h.word(Tag.Undef);
      case "number":
        h.word(Tag.Num);
        return h.num(v);
      case "string":
        h.word(Tag.Str);
        return h.str(v);
      case "boolean":
        return h.word(v ? Tag.True : Tag.False);
      case "bigint":
        h.word(Tag.BigInt);
        return h.str(v.toString());
      case "object":
        return this.object(v, depth);
      default:
        // functions/symbols are not data the writer serializes
        return h.word(Tag.Undef);
    }
  }

  private object(o: object, depth: number): void {
    const h = this.h;
    if (ArrayBuffer.isView(o)) {
      h.word(Tag.Typed);
      h.word(refId(o));
      return h.word(o.byteLength);
    }
    if (Array.isArray(o)) {
      if (depth >= MAX_DEPTH) {
        h.word(Tag.Ref);
        return h.word(refId(o));
      }
      h.word(Tag.Array);
      h.word(o.length);
      for (const item of o) this.value(item, depth + 1);
      return;
    }
    if (o instanceof Map) {
      h.word(Tag.Map);
      h.word(refId(o));
      return h.word(o.size);
    }
    let idx = this.videos.get(o);
    if (idx !== undefined) return this.indexed(Tag.Video, idx);
    idx = this.tracks.get(o);
    if (idx !== undefined) return this.indexed(Tag.Track, idx);
    idx = this.identities.get(o);
    if (idx !== undefined) return this.indexed(Tag.Identity, idx);
    idx = this.skeletons.get(o);
    if (idx !== undefined) return this.indexed(Tag.Skeleton, idx);
    if (isPlainObject(o)) {
      if (depth >= MAX_DEPTH) {
        h.word(Tag.Ref);
        return h.word(refId(o));
      }
      h.word(Tag.Plain);
      this.fields(o, depth + 1);
      return;
    }
    idx = this.instanceIndex(o);
    if (idx !== undefined) return this.indexed(Tag.Instance, idx);
    h.word(Tag.Ref);
    h.word(refId(o));
  }

  private indexed(tag: Tag, idx: number): void {
    this.h.word(tag);
    this.h.word(idx);
  }

  /** An object's own enumerable fields, keyed by name. */
  fields(o: object, depth: number): void {
    for (const [key, value] of Object.entries(o)) {
      this.h.str(key);
      this.value(value, depth);
    }
    this.h.word(Tag.End);
  }

  /** One annotation object (box, centroid, mask, ROI, label image, ...). */
  annotation(a: object): void {
    this.h.word(Tag.Object);
    this.h.str((a.constructor as { name?: string } | undefined)?.name ?? "");
    this.fields(a, 1);
  }
}

/**
 * Fingerprint of everything a full save writes that the in-place save does
 * not rewrite (see the module header). Equal fingerprints mean the in-place
 * path would leave those parts of the file exactly as they should be.
 */
export function outOfTableFingerprint(labels: Labels): string {
  const w = new FingerprintWriter(labels);
  const h = w.h;

  // Per-frame annotation lists, in the order the writer flattens them, keyed
  // by (video, frame) — every own array field but `instances`, so lists a
  // newer sleap-io.js adds are covered too.
  let globalInstance = 0;
  for (const lf of labels.labeledFrames) {
    let headerWritten = false;
    for (const [key, list] of Object.entries(lf)) {
      if (key === "instances" || !Array.isArray(list) || list.length === 0) continue;
      if (!headerWritten) {
        w.value(lf.video, 0);
        h.num(lf.frameIdx);
        headerWritten = true;
      }
      h.str(key);
      h.word(list.length);
      for (const a of list as unknown[]) {
        if (typeof a === "object" && a !== null) w.annotation(a);
        else w.value(a, 1);
      }
    }
    // Identity/category links and embeddings on instances, by global index.
    for (const inst of lf.instances) {
      const rec = inst as unknown as Record<string, unknown>;
      if (INSTANCE_LINK_FIELDS.some((f) => rec[f] != null && rec[f] !== "")) {
        h.word(Tag.Instance);
        h.word(globalInstance);
        for (const f of INSTANCE_LINK_FIELDS) w.value(rec[f], 1);
      }
      globalInstance++;
    }
  }

  // Static (whole-video) ROIs.
  h.str("staticRois");
  const staticRois = (labels.staticRois as readonly object[] | undefined) ?? [];
  h.word(staticRois.length);
  for (const roi of staticRois) w.annotation(roi);

  // identities_json.
  h.str("identities");
  const identities = (labels.identities as readonly object[] | undefined) ?? [];
  h.word(identities.length);
  for (const id of identities) {
    h.word(Tag.Object);
    w.fields(id, 1);
  }

  // Sessions reference labeled frames and instances by index: any structural
  // change (a frame or instance added, removed or replaced) must be a full save.
  const sessions = (labels.sessions as readonly object[] | undefined) ?? [];
  if (sessions.length > 0) {
    h.str("sessions");
    for (const s of sessions) h.word(refId(s));
    for (const lf of labels.labeledFrames) {
      h.word(refId(lf));
      h.word(lf.instances.length);
      for (const inst of lf.instances) h.word(refId(inst));
    }
  }

  return h.digest();
}

/** What is known to be on disk for a `Labels`, per path. */
interface OnDiskBaseline {
  path: string;
  fingerprint: string;
}

const baselines = new WeakMap<Labels, OnDiskBaseline>();

/** The in-place save only ever applies to embedded (`.pkg.slp`) projects. */
function hasEmbeddedImages(labels: Labels): boolean {
  return labels.videos.some((v) => v.hasEmbeddedImages);
}

/**
 * Remember that the file at `path` now holds exactly `labels`' out-of-table
 * state. Call right after reading the file (before any edit), and after a
 * successful save to `path`, passing the fingerprint taken BEFORE the write
 * began so an edit made during the save can never be recorded as saved.
 * Skipped for non-embedded projects, which never take the in-place path.
 */
export function recordOnDiskBaseline(
  labels: Labels,
  path: string,
  fingerprint?: string,
): void {
  if (!hasEmbeddedImages(labels)) return;
  baselines.set(labels, { path, fingerprint: fingerprint ?? outOfTableFingerprint(labels) });
}

/**
 * Why the in-place save must NOT be used for `labels` at `path`, or `null`
 * when nothing outside the label tables changed since the file was read or
 * last saved. `fingerprint` is `outOfTableFingerprint(labels)` if the caller
 * already computed it.
 */
export function inPlaceSaveBlocker(
  labels: Labels,
  path: string,
  fingerprint: string = outOfTableFingerprint(labels),
): string | null {
  const baseline = baselines.get(labels);
  if (!baseline) return "no on-disk baseline for these labels";
  if (baseline.path !== path) return "on-disk baseline is for a different file";
  if (baseline.fingerprint !== fingerprint) {
    return "annotations, identities or sessions changed (not covered by the in-place writer)";
  }
  return null;
}
