/**
 * Pure per-instance visibility logic (no React/canvas deps). Single source of
 * truth shared by the Instances panel (which shows and sets the per-instance
 * toggles), the View panel, View menu and Preferences (which set the two
 * view-wide choices) and the overlay renderer (which applies them). Per-instance
 * state is keyed by instance OBJECT identity, matching PyQt SLEAP's `id(instance)`.
 *
 * Two view-wide choices decide what is drawn, both computed at draw time from
 * the current selection (nothing is written back into the per-instance state,
 * so turning a choice off always undoes it):
 *
 *  - Show only the selected instance (`showOnlySelectedInstance`): every other
 *    instance on the frame is hidden.
 *  - Show non-visible nodes (`showNonVisibleNodes`, Shift+V) for all instances
 *    or for the selected instance only (`nonVisibleNodesScope`).
 *
 * The per-instance toggles in the Instances panel (show / solo / show inv) are
 * overrides on top of those, kept until the frame changes.
 *
 * These replace PyQt SLEAP's four "label QC display modes" (persisted here as
 * `qcDisplayMode` before); see `migrateDisplayMode` for how a saved mode maps.
 */
import type { Instance } from "@/types";

/** Whose non-visible nodes are drawn while Show Non-Visible Nodes is on. */
export type NonVisibleNodesScope = "all" | "selected";

/** (label, scope) pairs: the View panel, View menu and Preferences all build
 *  their choice from this one array so they cannot drift. */
export const NON_VISIBLE_SCOPE_CHOICES: ReadonlyArray<readonly [string, NonVisibleNodesScope]> = [
  ["All instances", "all"],
  ["Selected instance only", "selected"],
] as const;

export const NON_VISIBLE_SCOPES: readonly NonVisibleNodesScope[] = NON_VISIBLE_SCOPE_CHOICES.map(([, v]) => v);

/** The subset of store state the visibility predicates read. */
export interface VisibilitySlice {
  showInstances: boolean;
  hiddenInstances: Set<Instance>;
  viewOnlyInstance: Instance | null;
  showNonVisibleOverride: Map<Instance, boolean>;
  /** Draw only `focusInstance` (View ▸ Show Only Selected Instance). */
  showOnlySelectedInstance?: boolean;
  /** Whose non-visible nodes Show Non-Visible Nodes draws. Default "all". */
  nonVisibleNodesScope?: NonVisibleNodesScope;
  /** The instance the two "selected" choices act on (see `focusedInstance`).
   *  Left out for instances of other frames, which the choices don't touch. */
  focusInstance?: Instance | null;
}

/**
 * The instance the "selected" choices act on: the selected instance when it is
 * on this frame, else the frame's first instance, so "Show only the selected
 * instance" never blanks the canvas before anything is selected (selection is
 * cleared on every frame change). Null on an empty frame.
 */
export function focusedInstance(selected: Instance | null, instances: readonly Instance[]): Instance | null {
  if (selected && instances.includes(selected)) return selected;
  return instances[0] ?? null;
}

/** Is the instance drawn at all? Global Hide wins; then "only the selected
 *  instance"; then the per-instance solo; then the per-instance hidden set. */
export function instanceVisible(s: VisibilitySlice, instance: Instance): boolean {
  if (!s.showInstances) return false;
  if (s.showOnlySelectedInstance && s.focusInstance) return instance === s.focusInstance;
  if (s.viewOnlyInstance) return instance === s.viewOnlyInstance;
  return !s.hiddenInstances.has(instance);
}

/** Does Show Non-Visible Nodes (with its scope) cover this instance, before
 *  any per-instance override? */
export function nonVisibleNodesDefault(
  s: Pick<VisibilitySlice, "nonVisibleNodesScope" | "focusInstance">,
  instance: Instance,
  showNonVisibleNodes: boolean,
): boolean {
  if (!showNonVisibleNodes) return false;
  if (s.nonVisibleNodesScope === "selected") return instance === s.focusInstance;
  return true;
}

/** Are the instance's non-visible nodes drawn? The per-instance "show inv"
 *  override beats Show Non-Visible Nodes and its scope. */
export function instanceShowsNonVisible(
  s: Pick<VisibilitySlice, "showNonVisibleOverride" | "nonVisibleNodesScope" | "focusInstance">,
  instance: Instance,
  showNonVisibleNodes: boolean,
): boolean {
  const v = s.showNonVisibleOverride.get(instance);
  return v === undefined ? nonVisibleNodesDefault(s, instance, showNonVisibleNodes) : v;
}

/** How many of these instances' nodes are non-visible but still placed, i.e.
 *  what Show Non-Visible Nodes can draw. A node with no position (NaN) is never
 *  drawn, so it isn't counted. */
export function countPlacedNonVisibleNodes(instances: readonly Instance[]): number {
  let n = 0;
  for (const inst of instances) {
    for (const p of inst.points) {
      if (!p.visible && Number.isFinite(p.xy[0]) && Number.isFinite(p.xy[1])) n++;
    }
  }
  return n;
}

/** The three persisted display preferences these choices live in. */
export interface DisplayChoices {
  showOnlySelectedInstance: boolean;
  nonVisibleNodesScope: NonVisibleNodesScope;
  showNonVisibleNodes: boolean;
}

/**
 * Read the display choices from saved preferences, migrating the old
 * `qcDisplayMode` (PyQt SLEAP's four label-QC display modes) when it is all
 * that was saved:
 *
 *  - "manual"                      → nothing changes
 *  - "selected_only"               → show only the selected instance
 *  - "all_visible_only"            → Show Non-Visible Nodes off
 *  - "all_plus_selected_invisible" → non-visible nodes of the selected instance only
 *
 * Once the new keys are saved they win and the old one is ignored. Values that
 * aren't valid (hand edits, a newer build) fall back to `current`.
 */
export function migrateDisplayMode(
  persisted: Partial<DisplayChoices> & { qcDisplayMode?: unknown },
  current: DisplayChoices,
): DisplayChoices {
  const out: DisplayChoices = {
    showOnlySelectedInstance:
      typeof persisted.showOnlySelectedInstance === "boolean"
        ? persisted.showOnlySelectedInstance
        : current.showOnlySelectedInstance,
    nonVisibleNodesScope: NON_VISIBLE_SCOPES.includes(persisted.nonVisibleNodesScope as NonVisibleNodesScope)
      ? (persisted.nonVisibleNodesScope as NonVisibleNodesScope)
      : current.nonVisibleNodesScope,
    showNonVisibleNodes:
      typeof persisted.showNonVisibleNodes === "boolean"
        ? persisted.showNonVisibleNodes
        : current.showNonVisibleNodes,
  };
  const alreadyMigrated =
    persisted.showOnlySelectedInstance !== undefined || persisted.nonVisibleNodesScope !== undefined;
  if (alreadyMigrated) return out;
  switch (persisted.qcDisplayMode) {
    case "selected_only":
      out.showOnlySelectedInstance = true;
      break;
    case "all_visible_only":
      out.showNonVisibleNodes = false;
      break;
    case "all_plus_selected_invisible":
      out.nonVisibleNodesScope = "selected";
      break;
  }
  return out;
}
