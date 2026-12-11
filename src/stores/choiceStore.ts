/**
 * App-wide promise-based multi-choice prompt — a 3+-option sibling of
 * {@link import("@/stores/confirmStore").confirmDialog} (which is binary). Rendered
 * as an in-WebView React modal ({@link import("@/components/dialogs/ChoiceDialog").ChoiceDialog})
 * styled to match SLEAP. Resolves the chosen option's `key`, or `null` on
 * Cancel / dismiss (Esc / click-outside / ✕).
 *
 * Usage:
 *   const choice = await choiceDialog({
 *     title: "Add this file?",
 *     message: "…",
 *     options: [{ key: "merge", label: "Merge", primary: true }, { key: "new", label: "New window" }],
 *   });
 *   if (choice === "merge") { … }
 */

import { create } from "zustand";

export interface ChoiceOption {
  /** Value returned by `choiceDialog` when this option is picked. */
  key: string;
  /** Button label. */
  label: string;
  /** Render as the primary (accent) button. */
  primary?: boolean;
  /** Smaller second line under the label (`layout: "list"` only). */
  detail?: string;
}

export interface ChoiceRequest {
  /** Header text (default "Choose an action"). */
  title?: string;
  /** Body — `\n` renders as line breaks. */
  message: string;
  /** Action buttons (in order). A Cancel button is shown alongside unless `hideCancel`. */
  options: ChoiceOption[];
  /**
   * `row` (default): buttons in a row beside Cancel. `list`: one full-width
   * button per option, stacked, with Cancel below; for a choice among several
   * named things (e.g. a project's skeletons), which would wrap untidily in a row.
   */
  layout?: "row" | "list";
  /** Cancel button label (default "Cancel"). */
  cancelLabel?: string;
  /**
   * Hide the Cancel button, for a prompt where every answer is an option.
   * Esc / click-outside / ✕ still resolve `null`; the caller decides what that means.
   */
  hideCancel?: boolean;
  /**
   * Show an "Always do this" checkbox; whether it was ticked comes back from
   * {@link choiceDialogRemember}. Only for prompts with a matching preference.
   */
  rememberable?: boolean;
}

/** The answer to a prompt, and whether "Always do this" was ticked. */
export interface ChoiceReply {
  key: string | null;
  remember: boolean;
}

interface ChoiceStore {
  request: ChoiceRequest | null;
  /** Show the modal; resolves the chosen option key (and the checkbox), or null on cancel/dismiss. */
  choose: (req: ChoiceRequest) => Promise<ChoiceReply>;
  /** Answer the active request (from the dialog buttons / dismiss). */
  respond: (key: string | null, remember?: boolean) => void;
}

// Single pending resolver — prompts are sequential; a new request supersedes any
// pending one (resolved null). Not render state, so kept out of the store.
let resolver: ((reply: ChoiceReply) => void) | null = null;

export const useChoiceStore = create<ChoiceStore>((set) => ({
  request: null,
  choose: (req) =>
    new Promise<ChoiceReply>((resolve) => {
      resolver?.({ key: null, remember: false }); // supersede any prior pending prompt
      resolver = resolve;
      set({ request: req });
    }),
  respond: (key, remember = false) => {
    const r = resolver;
    resolver = null;
    set({ request: null });
    // Dismissing never remembers anything.
    r?.({ key, remember: key !== null && remember });
  },
}));

/** Promise-based multi-choice prompt. Resolves the chosen key, or `null` on cancel/dismiss. */
export function choiceDialog(req: ChoiceRequest): Promise<string | null> {
  return useChoiceStore.getState().choose(req).then((r) => r.key);
}

/** {@link choiceDialog} with an "Always do this" checkbox; resolves the key and whether it was ticked. */
export function choiceDialogRemember(req: Omit<ChoiceRequest, "rememberable">): Promise<ChoiceReply> {
  return useChoiceStore.getState().choose({ ...req, rememberable: true });
}
