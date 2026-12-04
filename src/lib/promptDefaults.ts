/**
 * Remembered answers to prompts, and export defaults: their values and
 * defaults, with no store access so the app store can import them.
 *
 * - A prompt that can remember its answer ("Always do this") keeps "ask" until
 *   the user ticks that box, then the chosen answer. Preferences ▸ Files &
 *   export shows and changes it, and General ▸ "Show dismissed tips and prompts
 *   again" puts every one back to "ask".
 * - Export dialogs open on the last choice made in them (as the frame image
 *   format already did) and store it when they export.
 *
 * The store fields live in `appStore` (persisted with the other preferences);
 * the registry rows are in `lib/settings/pages/files.ts`; `lib/settings/remember.ts`
 * saves an answer and says so.
 */

import type { SlpVersion } from "@talmolab/sleap-io.js";
import type { ExportPackageLevel } from "@/commands/exportPackageCommands";
import type { UnlabeledAs } from "@/lib/slpFormatStatus";
import type { ClipQuality } from "@/lib/videoExport";

/** Converting a legacy-codec video so it plays (desktop). */
export type LegacyVideoAnswer = "ask" | "always" | "never";
/** How an SLP format 3.0 file opens. `keep` is Edit (the read option's name). */
export type SlpFormat3OpenAnswer = "ask" | "keep" | "view";
/** A different .slp dropped onto a window that has a project open (desktop). */
export type SlpDropAnswer = "ask" | "merge" | "newWindow";

export const LEGACY_VIDEO_ANSWERS: readonly LegacyVideoAnswer[] = ["ask", "always", "never"];
export const SLP_FORMAT3_OPEN_ANSWERS: readonly SlpFormat3OpenAnswer[] = ["ask", "keep", "view"];
export const SLP_DROP_ANSWERS: readonly SlpDropAnswer[] = ["ask", "merge", "newWindow"];

export const SLP_VERSIONS: readonly SlpVersion[] = ["auto", "v3", "v2"];
export const UNLABELED_AS: readonly UnlabeledAs[] = ["absent", "error"];
export const PACKAGE_LEVELS: readonly ExportPackageLevel[] = ["user", "training", "full"];
export const CLIP_QUALITIES: readonly ClipQuality[] = ["low", "medium", "high", "very-high"];

/** The store fields that hold a remembered answer, and their registry rows. */
export const REMEMBERED_ANSWER_KEYS = ["legacyVideoConvert", "slpFormat3OpenAs", "slpDropOnProject"] as const;
export type RememberedAnswerKey = (typeof REMEMBERED_ANSWER_KEYS)[number];

export const REMEMBERED_ANSWER_SETTING: Record<RememberedAnswerKey, string> = {
  legacyVideoConvert: "files.legacyVideoConvert",
  slpFormat3OpenAs: "files.slpFormat3OpenAs",
  slpDropOnProject: "files.slpDropOnProject",
};

/** What each remembered prompt is, for "Show dismissed tips and prompts again". */
export const REMEMBERED_ANSWER_NAME: Record<RememberedAnswerKey, string> = {
  legacyVideoConvert: "converting legacy-codec videos",
  slpFormat3OpenAs: "opening SLP 3.0 files",
  slpDropOnProject: "dropping a project onto an open one",
};

/** `value` if it is one of `allowed`, else `fallback` (hand-edited or older saved values). */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}
