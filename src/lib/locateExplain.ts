/**
 * What the Locate window says about a candidate file and about the path
 * change that choosing it implies: the evidence that it is the right file,
 * and where the project's other missing videos land under the same change.
 *
 * Pure: no filesystem, no UI. The window probes the filesystem and the video
 * itself and passes what it found in.
 */
import { applyPrefixSwap, computePrefixSwap, type VideoPrefixSwap } from "./videoPrefixSwaps";

const slashes = (p: string) => p.replace(/\\/g, "/");

function nameOf(path: string): string {
  const p = slashes(path);
  return p.slice(p.lastIndexOf("/") + 1);
}

function stemOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

/** The folder names leading to a file, nearest first, lowercased. */
function foldersOf(path: string): string[] {
  return slashes(path).split("/").filter(Boolean).slice(0, -1).reverse().map((p) => p.toLowerCase());
}

/**
 * The folders two paths share at their END, nearest last, in `located`'s
 * spelling: `videos` and `run1` for `/a/run1/videos/x.mp4` and
 * `D:\b\run1\videos\x.mp4`. Empty when the files' own folders differ.
 */
export function sharedFolders(stored: string, located: string): string[] {
  const a = foldersOf(stored);
  const b = foldersOf(located);
  const names = slashes(located).split("/").filter(Boolean).slice(0, -1).reverse();
  const out: string[] = [];
  for (let i = 0; i < a.length && i < b.length && a[i] === b[i]; i++) out.unshift(names[i]);
  return out;
}

/** A path change, with the part of the path it leaves alone. */
export interface PathChange extends VideoPrefixSwap {
  /** What follows the prefix in both paths, `/`-separated (`run1/videos/x.mp4`). */
  tail: string;
}

/**
 * How `stored` became `located`: the leading part that changed and the tail
 * that didn't. Null when the file names differ (a rename tells nothing about
 * where the other videos went) or the paths are the same.
 */
export function pathChangeBetween(stored: string, located: string): PathChange | null {
  const swap = computePrefixSwap(stored, located);
  if (!swap) return null;
  const tail = slashes(stored).slice(swap.oldPrefix.length).replace(/^\/+/, "");
  return { ...swap, tail };
}

/** Where one stored path lands under a path change, or null when the change doesn't apply to it. */
export interface SwapOutcome {
  stored: string;
  candidate: string | null;
}

/** Where each of `storedPaths` lands under `swap`. */
export function applySwapToAll(swap: VideoPrefixSwap, storedPaths: readonly string[]): SwapOutcome[] {
  return storedPaths.map((stored) => ({
    stored,
    candidate: applyPrefixSwap(stored, swap.oldPrefix, swap.newPrefix),
  }));
}

/** A folder or file under the new prefix. */
export interface SwapTreeNode {
  /** One name, or several joined by `/` where folders hold nothing else. */
  name: string;
  children: SwapTreeNode[];
  /** Set on a file: the stored path it stands for. */
  stored?: string;
}

/**
 * The stored paths a change applies to, as the tree they form under the new
 * prefix: folders, then files, by name. A folder with one folder in it and
 * nothing else is shown as one row (`run1/videos`), so a deep path doesn't
 * push the files off the edge.
 */
export function swapTree(swap: VideoPrefixSwap, storedPaths: readonly string[]): SwapTreeNode[] {
  interface Raw {
    name: string;
    children: Map<string, Raw>;
    stored?: string;
  }
  const root: Raw = { name: "", children: new Map() };
  const old = slashes(swap.oldPrefix);
  for (const stored of storedPaths) {
    if (applyPrefixSwap(stored, swap.oldPrefix, swap.newPrefix) === null) continue;
    const parts = slashes(stored).slice(old.length).split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let node = root;
    parts.forEach((part, i) => {
      const key = part.toLowerCase();
      let next = node.children.get(key);
      if (!next) {
        next = { name: part, children: new Map() };
        node.children.set(key, next);
      }
      if (i === parts.length - 1) next.stored = stored;
      node = next;
    });
  }
  const build = (raw: Raw): SwapTreeNode => {
    let name = raw.name;
    let at = raw;
    // Fold a chain of lone folders into one row.
    while (at.stored === undefined && at.children.size === 1) {
      const only = [...at.children.values()][0];
      if (only.stored !== undefined) break;
      name = `${name}/${only.name}`;
      at = only;
    }
    const children = [...at.children.values()].map(build).sort((a, b) => {
      const af = a.stored === undefined ? 0 : 1;
      const bf = b.stored === undefined ? 0 : 1;
      return af - bf || a.name.localeCompare(b.name, undefined, { numeric: true });
    });
    return { name, children, stored: at.stored };
  };
  return [...root.children.values()].map(build).sort((a, b) => {
    const af = a.stored === undefined ? 0 : 1;
    const bf = b.stored === undefined ? 0 : 1;
    return af - bf || a.name.localeCompare(b.name, undefined, { numeric: true });
  });
}

/** What a look inside a candidate video found. */
export interface VideoFacts {
  frames?: number;
  width?: number;
  height?: number;
}

/** One piece of evidence about a candidate file. */
export interface MatchSignal {
  id: "name" | "frames" | "size" | "folders" | "siblings" | "remembered";
  /** `good`: speaks for the file. `bad`: speaks against it. `neutral`: no weight either way. */
  tone: "good" | "bad" | "neutral";
  text: string;
}

/**
 * How sure the evidence makes it, in words (a number would claim a precision
 * nothing here has):
 * - `same`: the name and what could be checked of the video agree.
 * - `likely`: the name agrees and nothing disagrees, but the video itself
 *   was not (or could not be) checked.
 * - `unsure`: nothing ties the file to the one wanted but the user's choice.
 * - `different`: the video's length or frame size is not the project's.
 */
export type Verdict = "same" | "likely" | "unsure" | "different";

export const VERDICT_LABELS: Record<Verdict, string> = {
  same: "Looks like the same video",
  likely: "Probably the same video",
  unsure: "Can't tell if this is the same video",
  different: "Looks like a different video",
};

export interface MatchInput {
  /** The stored path of the video being located. */
  stored: string;
  /** The candidate file's path. */
  candidate: string;
  /** What the project stores of the video. */
  expected?: VideoFacts;
  /** What the candidate turned out to hold; absent while unknown. */
  found?: VideoFacts;
  /** Of the project's other missing videos, how many the same path change finds. */
  siblings?: { found: number; total: number };
  /** The candidate is where a path change saved on this computer points. */
  remembered?: VideoPrefixSwap;
}

const n = (x: number) => x.toLocaleString();

/**
 * The evidence for and against `candidate` being the video stored as
 * `stored`, most telling first, and what it adds up to.
 */
export function matchEvidence(input: MatchInput): { signals: MatchSignal[]; verdict: Verdict } {
  const { stored, candidate, expected, found, siblings, remembered } = input;
  const signals: MatchSignal[] = [];

  const wanted = nameOf(stored);
  const name = nameOf(candidate);
  let nameTone: MatchSignal["tone"];
  if (name.toLowerCase() === wanted.toLowerCase()) {
    nameTone = "good";
    signals.push({ id: "name", tone: "good", text: "Same file name" });
  } else if (stemOf(name).toLowerCase() === stemOf(wanted).toLowerCase()) {
    nameTone = "neutral";
    signals.push({ id: "name", tone: "neutral", text: `Same name in another format (${wanted.slice(stemOf(wanted).length) || "no extension"} in the project)` });
  } else {
    nameTone = "bad";
    signals.push({ id: "name", tone: "bad", text: `Different name (the project has ${wanted})` });
  }

  let checked = 0;
  let disagreed = 0;
  if (expected?.frames && found?.frames) {
    checked++;
    if (expected.frames === found.frames) {
      signals.push({ id: "frames", tone: "good", text: `${n(found.frames)} frames, as in the project` });
    } else {
      disagreed++;
      signals.push({
        id: "frames",
        tone: "bad",
        text: `${n(found.frames)} frames (the project has ${n(expected.frames)})`,
      });
    }
  }
  if (expected?.width && expected.height && found?.width && found.height) {
    checked++;
    if (expected.width === found.width && expected.height === found.height) {
      signals.push({ id: "size", tone: "good", text: `${found.width} × ${found.height}, as in the project` });
    } else {
      disagreed++;
      signals.push({
        id: "size",
        tone: "bad",
        text: `${found.width} × ${found.height} (the project has ${expected.width} × ${expected.height})`,
      });
    }
  }

  const shared = sharedFolders(stored, candidate);
  if (shared.length > 0) {
    signals.push({
      id: "folders",
      tone: "good",
      text:
        shared.length === 1
          ? `In a folder of the same name (${shared[0]})`
          : `Same last ${shared.length} folders (${shared.join("/")})`,
    });
  }
  if (siblings && siblings.total > 0) {
    signals.push(
      siblings.found > 0
        ? {
            id: "siblings",
            tone: "good",
            text:
              siblings.found === siblings.total
                ? `The same path fix finds ${siblings.total === 1 ? "the other missing video" : `all ${siblings.total} other missing videos`}`
                : `The same path fix finds ${siblings.found} of ${siblings.total} other missing videos`,
          }
        : {
            id: "siblings",
            tone: "neutral",
            text: `The same path fix finds none of the ${siblings.total} other missing video${siblings.total === 1 ? "" : "s"}`,
          },
    );
  }
  if (remembered) {
    signals.push({
      id: "remembered",
      tone: "good",
      text: `Where a path fix remembered on this computer points (${remembered.oldPrefix || "relative paths"} → ${remembered.newPrefix})`,
    });
  }

  let verdict: Verdict;
  if (disagreed > 0) verdict = "different";
  else if (checked > 0 && nameTone !== "bad") verdict = "same";
  else if (checked > 0) verdict = "likely"; // another name, but the same length and size
  else if (nameTone === "good") verdict = "likely";
  else if (nameTone === "neutral") verdict = shared.length > 0 || (siblings?.found ?? 0) > 0 ? "likely" : "unsure";
  else verdict = "unsure";
  return { signals, verdict };
}

const SUMMARY_WORDS: Partial<Record<MatchSignal["id"], string>> = {
  name: "name",
  frames: "length",
  size: "frame size",
  folders: "folder names",
};

/**
 * What agrees with the project, in one sentence ("Same name, length and frame
 * size as in the project."), or null when nothing does. The short form of the
 * evidence: what speaks against a file is said in full beside it.
 */
export function evidenceSummary(signals: readonly MatchSignal[]): string | null {
  const words = signals.flatMap((s) => (s.tone === "good" && SUMMARY_WORDS[s.id] ? [SUMMARY_WORDS[s.id]!] : []));
  if (words.length === 0) return null;
  const list = words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  return `Same ${list} as in the project.`;
}

/**
 * A path in two parts: what exists of it, and what is missing from there on.
 * `existing` is the deepest folder of `path` found on disk (in any spelling of
 * the separators), or null when not even its root answers.
 */
export function splitAtBreak(path: string, existing: string | null): { found: string; missing: string } {
  if (!existing) return { found: "", missing: path };
  const e = slashes(existing).replace(/\/+$/, "");
  const p = slashes(path);
  if (p.toLowerCase() !== e.toLowerCase() && !p.toLowerCase().startsWith(`${e.toLowerCase()}/`)) {
    return { found: "", missing: path };
  }
  return { found: path.slice(0, e.length), missing: path.slice(e.length) };
}
