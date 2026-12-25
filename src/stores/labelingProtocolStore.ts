/**
 * The labeling protocol: a plain-language description of each keypoint
 * ("tail_base: where the fur ends and the tail starts") and notes on how to
 * label ("estimate hidden paws; leave out-of-frame points unplaced"). AI agents
 * read it before labeling (get_skeleton), so every chat, in every app, places
 * a keypoint by the same definition; people see it in the Skeleton panel.
 *
 * Kept in SLEAP's own settings on this computer, per skeleton — not in the
 * `.slp` — so every project with that skeleton shares it. The key is the
 * skeleton's name plus its node set (`skeletonSettingsKey`, as the per-skeleton
 * inference settings use). A skeleton with no exact entry borrows the
 * descriptions of an entry with the same name that describes at least one of
 * its nodes, for the nodes it still has, so adding or removing a node doesn't
 * lose the rest; the next save writes them under the new key.
 *
 * Also kept here: whether AI agents may study the user's own labeled frames as
 * examples of how they place keypoints (`shareExamples`, the AI labeling
 * panel's checkbox). get_skeleton lists a few such frames when it is on.
 *
 * Saved like the other preferences (crossWindowStorage): every window follows,
 * and on desktop it is mirrored into ~/.sleap/app/preferences.json.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import { skeletonSettingsKey } from "@/lib/multiSkeletonInference";
import type { Skeleton } from "@/types";

/** Longest description of one node, and of the notes. */
export const MAX_DESCRIPTION = 500;
export const MAX_NOTES = 2000;
/** How many of the user's labeled frames get_skeleton offers as examples. */
export const MAX_REFERENCE_FRAMES = 5;
/** Skeletons whose protocol is kept (most recent last), so storage can't grow without end. */
const MAX_SKELETONS = 200;

export interface SkeletonProtocol {
  /** Node name → description. */
  nodes: Record<string, string>;
  /** How to label with this skeleton (occlusion rules and the like). */
  notes: string;
}

type SkeletonLike = Pick<Skeleton, "name" | "nodeNames">;

interface LabelingProtocolState {
  /** By skeletonSettingsKey. */
  bySkeleton: Record<string, SkeletonProtocol>;
  /**
   * Set descriptions for `skeleton`: those listed replace its nodes'
   * descriptions ("" removes one; nodes not listed keep theirs); `notes`, when
   * given, replace the notes.
   */
  update: (skeleton: SkeletonLike, descriptions: Record<string, string>, notes?: string) => void;
  /** Forget the skeleton's protocol. */
  clear: (skeleton: SkeletonLike) => void;
  /** AI agents may look at the user's labeled frames as examples (get_skeleton's reference_frames). */
  shareExamples: boolean;
  setShareExamples: (on: boolean) => void;
}

const EMPTY: SkeletonProtocol = Object.freeze({ nodes: Object.freeze({}) as Record<string, string>, notes: "" });

const nameOfKey = (key: string) => key.slice(0, key.lastIndexOf("|"));

/** The skeleton's protocol, from a stored map (see the module comment for the fallback). */
export function protocolIn(bySkeleton: Record<string, SkeletonProtocol>, skeleton: SkeletonLike): SkeletonProtocol {
  const key = skeletonSettingsKey(skeleton);
  const exact = bySkeleton[key];
  const name = nameOfKey(key);
  // Same name, other node set: the most recently saved one that describes one of
  // these nodes (a common name like "skeleton" alone says nothing about the animal).
  const borrowed =
    exact ??
    Object.entries(bySkeleton)
      .reverse()
      .find(([k, p]) => nameOfKey(k) === name && skeleton.nodeNames.some((n) => p.nodes[n]))?.[1];
  if (!borrowed) return EMPTY;
  const nodes: Record<string, string> = {};
  for (const n of skeleton.nodeNames) if (borrowed.nodes[n]) nodes[n] = borrowed.nodes[n];
  return { nodes, notes: borrowed.notes };
}

export function hasProtocol(p: SkeletonProtocol): boolean {
  return p.notes.trim() !== "" || Object.keys(p.nodes).length > 0;
}

export const useLabelingProtocolStore = create<LabelingProtocolState>()(
  persist(
    (set, get) => ({
      bySkeleton: {},
      update: (skeleton, descriptions, notes) => {
        const current = protocolIn(get().bySkeleton, skeleton);
        const nodes = { ...current.nodes };
        for (const [node, text] of Object.entries(descriptions)) {
          const t = text.trim().slice(0, MAX_DESCRIPTION);
          if (t) nodes[node] = t;
          else delete nodes[node];
        }
        const next: SkeletonProtocol = { nodes, notes: notes === undefined ? current.notes : notes.trim().slice(0, MAX_NOTES) };
        const key = skeletonSettingsKey(skeleton);
        set((s) => {
          const rest = { ...s.bySkeleton };
          delete rest[key];
          // This skeleton becomes the most recent; the oldest beyond the cap go.
          const all = hasProtocol(next) ? { ...rest, [key]: next } : rest;
          const keys = Object.keys(all);
          for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SKELETONS))) delete all[k];
          return { bySkeleton: all };
        });
      },
      clear: (skeleton) =>
        set((s) => {
          const name = nameOfKey(skeletonSettingsKey(skeleton));
          // The borrowed entries too, or clearing would show them again.
          const all = Object.fromEntries(Object.entries(s.bySkeleton).filter(([k]) => nameOfKey(k) !== name));
          return { bySkeleton: all };
        }),
      shareExamples: true,
      setShareExamples: (on) => set({ shareExamples: on }),
    }),
    {
      name: "sleap-app-labeling-protocol",
      version: 1,
      storage: crossWindowStorage<Pick<LabelingProtocolState, "bySkeleton" | "shareExamples">>(),
      partialize: (s) => ({ bySkeleton: s.bySkeleton, shareExamples: s.shareExamples }),
      merge: (persisted, current) => {
        const saved = persisted as Partial<LabelingProtocolState> | undefined;
        const raw = saved?.bySkeleton;
        const bySkeleton: Record<string, SkeletonProtocol> = {};
        if (raw && typeof raw === "object") {
          for (const [k, v] of Object.entries(raw)) {
            if (!v || typeof v !== "object" || typeof (v as SkeletonProtocol).nodes !== "object") continue;
            const nodes = Object.fromEntries(
              Object.entries((v as SkeletonProtocol).nodes ?? {}).filter(([, t]) => typeof t === "string" && t.trim()),
            ) as Record<string, string>;
            const notes = typeof (v as SkeletonProtocol).notes === "string" ? (v as SkeletonProtocol).notes : "";
            if (Object.keys(nodes).length > 0 || notes.trim()) bySkeleton[k] = { nodes, notes };
          }
        }
        const shareExamples = typeof saved?.shareExamples === "boolean" ? saved.shareExamples : current.shareExamples;
        return { ...current, bySkeleton, shareExamples };
      },
    },
  ),
);

followOtherWindows(useLabelingProtocolStore);

const cell = (t: string) => t.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();

/**
 * The protocol as a Markdown document: a heading, the notes, then a table of
 * every node (in skeleton order) with its description ("—" when it has none).
 */
export function protocolMarkdown(skeleton: SkeletonLike, protocol: SkeletonProtocol): string {
  const title = skeleton.name?.trim() || "skeleton";
  const lines = [`# Labeling protocol: ${title}`, ""];
  if (protocol.notes.trim()) lines.push(protocol.notes.trim(), "");
  lines.push("| Keypoint | Where it goes |", "|---|---|");
  for (const n of skeleton.nodeNames) lines.push(`| ${cell(n)} | ${protocol.nodes[n] ? cell(protocol.nodes[n]) : "—"} |`);
  return lines.join("\n") + "\n";
}

/** The skeleton's protocol now. */
export function protocolFor(skeleton: SkeletonLike): SkeletonProtocol {
  return protocolIn(useLabelingProtocolStore.getState().bySkeleton, skeleton);
}

/** The skeleton's protocol, kept current (for components). */
export function useSkeletonProtocol(skeleton: SkeletonLike | null | undefined): SkeletonProtocol {
  const bySkeleton = useLabelingProtocolStore((s) => s.bySkeleton);
  return skeleton ? protocolIn(bySkeleton, skeleton) : EMPTY;
}
