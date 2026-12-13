/**
 * The settings registry's types. One `SettingDef` per user setting describes
 * everything every surface needs to show it and change it:
 *
 *   - the Preferences window renders its row, details and docs link from it
 *   - search matches its label, description, menu path and aliases
 *   - Reset uses its default and `resettable`
 *   - the save tracker uses `get`/`set` and `persisted` to report what really
 *     happened after a change
 *
 * A setting does not own any state: `get`/`set`/`subscribe` point at the store
 * field that already holds it (see `adapters.ts`), so adding a setting here
 * never changes how or where it is saved.
 */

import type { ReactNode } from "react";

/** A page of the Preferences window. */
export type SettingsPageId =
  | "general"
  | "display"
  | "magnifier"
  | "navigation"
  | "labeling"
  | "shortcuts"
  | "files"
  | "compute"
  | "accounts"
  | "connect"
  | "updates"
  | "privacy"
  | "advanced";

export interface SettingsPage {
  id: SettingsPageId;
  title: string;
  /** One sentence at the top of the page. */
  intro: string;
  /** Docs path (and optional `#anchor`) of the page's guide, e.g. `guides/view`. */
  guide?: string;
  /** Link text for `guide`. */
  guideTitle?: string;
}

/**
 * When a change takes effect. Every value except `live` gets a badge on its
 * row; `restart` also feeds the "after restart" banner.
 */
export type ApplyKind =
  | "live"
  | "restart"
  | "nextRun"
  | "newProjects"
  | "nextUpdateCheck";

/** Where a setting's value is kept, shown in its details. */
export type SavedIn = "local" | "keychain" | "notSaved";

export interface SelectOption {
  value: string;
  label: string;
  /** Heading to list the option under. Options sharing one should be next to each other. */
  group?: string;
  /** A few words after the label in the list (e.g. "colorblind-safe"); not shown once chosen. */
  hint?: string;
  /** CSS colors drawn as a strip before the label (a palette's colors). */
  swatches?: string[];
  /** Draw `swatches` as one continuous gradient instead of separate blocks. */
  gradient?: boolean;
}

export type SettingControl =
  | { kind: "toggle" }
  | {
      kind: "select";
      /** Static options, or a function for options that depend on state (skeleton nodes, interpreters). */
      options: SelectOption[] | (() => SelectOption[]);
      /** The option shown while the saved value isn't one of `options` (a node this skeleton lacks). */
      fallback?: string;
      /** Show a box to narrow a long list. */
      search?: boolean;
    }
  | { kind: "slider"; min: number; max: number; step?: number; unit?: string }
  | { kind: "number"; min?: number; max?: number; unit?: string }
  | { kind: "text"; placeholder?: string; maxLength?: number }
  | {
      kind: "action";
      buttonLabel: string;
      run: () => void | Promise<void>;
    }
  | {
      /**
       * Content the standard controls don't cover, drawn full width under the
       * row's description: a list to manage (learned video path fixes), or an
       * editor too rich for one control (the keyboard shortcuts). Return an
       * element, e.g. `createElement(MyList)`, so it can use hooks. With
       * `get`/`set` it is a value setting (reset button, details, "Saved"
       * mark; the editor changes it through `applySetting`, so it's
       * undoable); without them it holds no single value.
       */
      kind: "custom";
      render: () => ReactNode;
    };

// Lists hold settings of many value types; `any` lets one array hold them all
// while each page's `appSetting(...)` still types its own get/set.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface SettingDef<T = any> {
  /** Stable id: `<page>.<name>`. Deep links, analytics and tests key on it. */
  id: string;
  page: SettingsPageId;
  /** Optional sub-heading inside the page. */
  section?: string;
  label: string;
  /** One line, under 15 words: what it changes. */
  description: string;
  /** Replaces `description` on the row when it depends on the user's setup (their shortcut keys). */
  liveDescription?: () => string;
  /** Docs path + anchor, e.g. `guides/view#color`. Missing = not documented yet. */
  docs?: string;
  /** Other places to change it: menu path and key, e.g. `View ▸ Show Edges · T`. */
  alsoIn?: string;
  /** Extra search words: old names, PyQt names, menu paths. */
  aliases?: string[];
  control: SettingControl;
  /** Where it exists. Default `all`. */
  platform?: "all" | "desktop";
  /** When a change takes effect. Default `live`. */
  apply?: ApplyKind;
  /** Replaces the standard wording of `apply` in the badge's details, e.g. "The next time sharing starts." */
  applyNote?: string;
  /** Where it's kept. Default `local`. Actions have none. */
  savedIn?: SavedIn;
  /**
   * Ask before changing to `value`; return the consequence to show, or null
   * to apply at once (e.g. only widening network access asks).
   */
  confirm?: (value: T, previous: T) => string | null;
  /** Error message for an invalid value, or null. Invalid values are not saved. */
  validate?: (value: T) => string | null;
  /** A line under the description about the current state, or null for none. */
  note?: () => string | null;
  /** Why it can't be changed right now (an install is using it), or null. */
  locked?: () => string | null;
  /** Called when its row appears, e.g. to look up its options. */
  onShow?: () => void;
  /** Hide the row (e.g. a reduction picker when the graph has none). */
  hidden?: () => boolean;
  /** Reset leaves it alone (update channel, usage data). Default true. */
  resettable?: boolean;
  /** Text for a value, for details, undo and reset messages. */
  format?: (value: T) => string;
  /** Value settings only (absent for actions). */
  default?: T;
  get?: () => T;
  set?: (value: T) => void | Promise<void>;
  subscribe?: (onChange: () => void) => () => void;
  /**
   * How to confirm a change was saved: the localStorage key, the field inside
   * its `state`, and the live store value the saved copy should now equal.
   */
  persisted?: { storageKey: string; path: string; live: () => unknown };
}

/** A setting that holds a value (everything but actions). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ValueSetting<T = any> = SettingDef<T> & {
  default: T;
  get: () => T;
  set: (value: T) => void | Promise<void>;
  subscribe: (onChange: () => void) => () => void;
};

export function isValueSetting(def: SettingDef): def is ValueSetting {
  return def.control.kind !== "action" && typeof def.get === "function";
}
