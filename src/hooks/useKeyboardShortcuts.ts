/**
 * Global keyboard shortcut handler using tinykeys.
 *
 * Binds shortcuts defined in lib/shortcuts.ts to command actions.
 * Navigation shortcuts that need immediate responsiveness call store directly.
 * Logical commands go through the CommandContext.
 */

import { useEffect } from "react";
import { tinykeys } from "tinykeys";
import { STEP_SIZES, bindActions, shortcutBindings, type ShortcutOverrides } from "../lib/shortcuts";
import { SHIFT_SELECT_ACTIONS, extendFrameRange, withShift } from "../lib/frameRangeExtend";
import { EDITABLE_ACTIONS, isEditableAction, sameKey } from "../lib/shortcutEditing";
import { currentAppMenu } from "../lib/menu/useAppMenu";
import { menuItemForAction } from "../lib/menu/menuShortcuts";
import { useAppStore } from "../stores/appStore";
import { Track } from "@talmolab/sleap-io.js";
import { confirmDeleteInstanceAndTrack } from "@/lib/trackDeleteConfirms";
import { quitApp } from "../lib/quit";
import { openNewInstance } from "../lib/newInstance";
import { dismiss, toast } from "../lib/notify";
import { hintIfPredictionsRemain } from "../lib/labelingHints";
import { spacePanState } from "../lib/spacePanTracking";
import { classifySpacePress, createSpacePlayPause, isInDialogOrMenuTarget } from "../lib/spaceTap";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import {
  commandContext,
  OpenProjectCommand,
  SaveProjectCommand,
  SaveAsProjectCommand,
  GoNextLabeledFrame,
  GoPrevLabeledFrame,
  GoNextSuggestion,
  GoPrevSuggestion,
  GoToLastInteracted,
  GoNextUserFrame,
  GoPrevUserFrame,
  GoToMarkedFrame,
  GoNextTrackSpawnFrame,
  GoNextQcFlag,
  GoPrevQcFlag,
  MarkQcFlagOk,
  GoToStartFrame,
  GoToEndFrame,
  AddInstance,
  AddInstancesFromAllPredictions,
  DeleteSelectedInstance,
  MergeInstance,
  CopyInstance,
  PasteInstance,
  requestTranspose,
  AddTrack,
  SetInstanceTrack,
  CopyTrack,
  PasteTrack,
  DeleteInstanceAndTrack,
} from "../commands";
import { requestToggleNegativeFrame } from "@/lib/negativeFrame";
import { isNativeMenuShortcut } from "@/lib/menu/nativeMenuOwnership";
import { handleQcReviewKey, qcOkTarget } from "@/stores/qcStore";
import { handleProposalKey } from "@/lib/proposalReview";
import { handleAiReviewKey } from "@/lib/aiReview";
import { useModelOverlayStore } from "@/stores/modelOverlayStore";
import { toggleModelPredictions } from "@/lib/modelOverlay/canvasActions";
import { stepBrushSize } from "@/lib/maskPolygon";
import { togglePolygonTool } from "@/lib/polygonTools";

type Bindings = Record<string, (e: KeyboardEvent) => void>;

/** Each binding, skipped while the native menu owns its keystroke. */
function leaveNativeMenuShortcuts(bindings: Bindings): Bindings {
  return Object.fromEntries(
    Object.entries(bindings).map(([binding, handler]) => [
      binding,
      (e: KeyboardEvent) => {
        if (isNativeMenuShortcut(binding)) return;
        handler(e);
      },
    ]),
  );
}

/** Inputs you don't type text into: keys there still go to the app. */
const NON_TEXT_INPUTS = new Set(["range", "checkbox", "radio", "button", "submit", "reset", "color", "file", "image"]);

/**
 * Whether a key press is typing in a text field. A shortcut without ⌘/Ctrl
 * (a letter, an arrow, Space) leaves those alone, whatever the user bound.
 */
function isTypingTarget(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable === true || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  return el.tagName === "INPUT" && !NON_TEXT_INPUTS.has((el as HTMLInputElement).type);
}

/** A binding with ⌘/Ctrl (or the Control key) is a command even while typing. */
function hasCommandModifier(binding: string): boolean {
  return binding.split("+").some((t) => t === "$mod" || t === "Control" || t === "Meta");
}

/**
 * Standard text-editing ⌘/Ctrl combos that must always belong to focused text
 * inputs/textareas rather than being hijacked by canvas shortcuts.
 */
const TEXT_EDITING_BINDINGS = new Set([
  "$mod+KeyC",
  "$mod+KeyV",
  "$mod+Shift+KeyV",
  "$mod+KeyX",
  "$mod+KeyA",
  "$mod+KeyZ",
  "$mod+Shift+KeyZ",
  "$mod+KeyY",
]);

function isTextInput(e: KeyboardEvent): boolean {
  const tag = (e.target as HTMLElement)?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target as HTMLElement)?.isContentEditable === true;
}

/** Space-tap Play/Pause (lib/spaceTap.ts), on the app store. */
const spacePlayPause = createSpacePlayPause({
  now: () => performance.now(),
  canPlay: () => useAppStore.getState().video !== null,
  isPlaying: () => useAppStore.getState().isPlaying,
  frameIdx: () => useAppStore.getState().frameIdx,
  togglePlay: () => useAppStore.getState().togglePlay(),
  restore: (playing, frameIdx) => {
    const st = useAppStore.getState();
    // setFrameIdx pauses (a seek stops playback), so seek first, then resume
    // if the tap found it playing.
    if (st.frameIdx !== frameIdx || st.isPlaying) st.setFrameIdx(frameIdx);
    if (playing !== useAppStore.getState().isPlaying) useAppStore.getState().togglePlay();
  },
  draggedWhileHeld: () => spacePanState.draggedWhileHeld,
});

/**
 * Editable actions with no handler of their own here (e.g. Delete Predictions
 * on Current Frame) run their menu item, if it's enabled, so any key the user
 * gives them works.
 */
function menuFallbacks(handled: Set<string>): Bindings {
  const out: Bindings = {};
  for (const action of EDITABLE_ACTIONS) {
    if (handled.has(action)) continue;
    out[action] = (e) => {
      if (isTextInput(e)) return;
      const item = menuItemForAction(currentAppMenu(), action);
      if (!item || item.enabled === false) return;
      e.preventDefault();
      void item.run();
    };
  }
  return out;
}

/**
 * The tinykeys map: each action's handler on the key(s) the user gave it
 * (or its defaults), plus the fixed keys. Where a fixed key that only acts
 * in one place (Tab in node placement mode, A/X/0 in Label QC Review) is
 * also an action's key, the fixed handler goes first and the action runs
 * only if it didn't take the key.
 */
export function buildKeyBindings(handlers: Bindings, overrides: ShortcutOverrides): Bindings {
  const actions: Bindings = {};
  const fixed: Bindings = {};
  for (const [name, handler] of Object.entries(handlers)) {
    if (isEditableAction(name)) actions[name] = handler;
    else fixed[name] = handler;
  }
  const out = bindActions({ ...menuFallbacks(new Set(Object.keys(actions))), ...actions }, overrides);
  // The user can bind plain keys to actions that only ever had ⌘ keys (Fit,
  // Close, …), and standard text-editing combos (⌘/Ctrl+C/V/X/A/Z) must never
  // hijack focused inputs/textareas.
  for (const [key, handler] of Object.entries(out)) {
    if (!hasCommandModifier(key) || TEXT_EDITING_BINDINGS.has(key)) {
      out[key] = (e) => {
        if (isTypingTarget(e)) return;
        handler(e);
      };
    }
  }
  for (const [key, handler] of Object.entries(fixed)) {
    const action = out[key];
    out[key] = action
      ? (e) => {
          handler(e);
          if (!e.defaultPrevented) action(e);
        }
      : handler;
  }
  return out;
}

/**
 * Shift + each frame-step / Home / End key: the same move, and the seekbar
 * selection grows to the new frame (legacy SLEAP's Shift selection). A
 * Shift+key that is already some action's key (⌘⇧→ is the large step) keeps
 * that meaning.
 */
export function shiftSelectBindings(
  handlers: Bindings,
  taken: Bindings,
  overrides: ShortcutOverrides,
): Bindings {
  const out: Bindings = {};
  const used = Object.keys(taken);
  for (const action of SHIFT_SELECT_ACTIONS) {
    const move = handlers[action];
    if (!move) continue;
    for (const key of shortcutBindings(action, overrides)) {
      const shifted = withShift(key);
      if (!shifted || [...used, ...Object.keys(out)].some((k) => sameKey(k, shifted))) continue;
      const commandKey = hasCommandModifier(shifted);
      out[shifted] = (e) => {
        if (!commandKey && isTypingTarget(e)) return;
        const { video, frameIdx: before } = useAppStore.getState();
        move(e);
        const s = useAppStore.getState();
        if (s.video !== video || s.frameIdx === before) return;
        s.set("frameRange", extendFrameRange(s.frameRange, before, s.frameIdx));
      };
    }
  }
  return out;
}

/**
 * Key N (1–9): select the Nth instance on the frame. If an action has the key
 * (3 is Ignore Label QC Flag), that action gets it instead, except that 3
 * only ignores a flag when there is one here to ignore.
 */
export function selectNthInstanceKey(n: number, overrides: ShortcutOverrides): (e: KeyboardEvent) => void {
  const key = `Digit${n}`;
  return (e) => {
    if (isTypingTarget(e)) return;
    const owner = EDITABLE_ACTIONS.find((a) => shortcutBindings(a, overrides).some((k) => sameKey(k, key)));
    if (owner && (owner !== "ignore qc flag" || qcOkTarget() !== null)) return;
    e.preventDefault();
    const s = useAppStore.getState();
    const instance = s.labeledFrame?.instances[n - 1];
    if (instance) s.setInstance(instance);
  };
}

export function useKeyboardShortcuts() {
  const overrides = useAppStore((s) => s.shortcutOverrides);
  useEffect(() => {
    const store = useAppStore.getState;

    // Handlers by action name (see lib/shortcuts.ts), bound to the user's
    // keys; the rest are fixed keys. On macOS desktop the native menu owns
    // its ⌘ shortcuts: leave those to it (not preventDefault-ed, so the menu
    // still gets the keystroke).
    const handlers: Bindings = {
      // Frame navigation (direct store for responsiveness). In the Label QC
      // Review window ← / → step through the flags instead.
      "frame next": (e) => {
        e.preventDefault();
        if (handleQcReviewKey("frame next")) return;
        store().incrementFrameIdx(STEP_SIZES.small);
      },
      "frame prev": (e) => {
        e.preventDefault();
        if (handleQcReviewKey("frame prev")) return;
        store().incrementFrameIdx(-STEP_SIZES.small);
      },
      "frame next medium step": (e) => {
        if (isTextInput(e)) return; // ⌘←/→ moves the caret in a text field
        e.preventDefault();
        store().incrementFrameIdx(store().mediumStepSize);
      },
      "frame prev medium step": (e) => {
        if (isTextInput(e)) return; // ⌘←/→ moves the caret in a text field
        e.preventDefault();
        store().incrementFrameIdx(-store().mediumStepSize);
      },
      "frame next large step": (e) => {
        if (isTextInput(e)) return; // ⌘←/→ moves the caret in a text field
        e.preventDefault();
        store().incrementFrameIdx(store().largeStepSize);
      },
      "frame prev large step": (e) => {
        if (isTextInput(e)) return; // ⌘←/→ moves the caret in a text field
        e.preventDefault();
        store().incrementFrameIdx(-store().largeStepSize);
      },

      // Skip to start/end
      "goto start": (e) => {
        e.preventDefault();
        commandContext.execute(GoToStartFrame);
      },
      "goto end": (e) => {
        e.preventDefault();
        commandContext.execute(GoToEndFrame);
      },

      // Labeled frame navigation (via command system)
      "goto next labeled": (e) => {
        e.preventDefault();
        commandContext.execute(GoNextLabeledFrame);
      },
      "goto prev labeled": (e) => {
        e.preventDefault();
        commandContext.execute(GoPrevLabeledFrame);
      },

      // Play/Pause. On Space (the default) it acts on release, and only for a
      // quick tap — a hold pans the view (VideoPlayer) — so the press is only
      // recorded here; see the keyup bindings below and lib/spaceTap.ts. Any
      // other key the user gives it toggles at once.
      "play/pause": (e) => {
        // No video open (the Welcome screen): leave the key alone, so it
        // can't arm playback for the next project.
        if (isTextInput(e) || !store().video) return;
        if (e.code !== "Space") {
          e.preventDefault();
          store().togglePlay();
          return;
        }
        // The same classifier VideoPlayer asks for its double-tap zoom, so the
        // two always agree on whether this press is a double tap.
        const kind = classifySpacePress(e);
        if (kind === "ignore") return; // repeat, modifier, dialog or menu
        e.preventDefault();
        spacePlayPause.press(kind);
      },

      // Suggestion navigation (Space / Shift+Space). Only preventDefault here
      // -- the actual jump is deferred to key-release below, so a hold-Space-
      // then-drag pan gesture (VideoPlayer.tsx) doesn't also jump frames out
      // from under the drag the instant Space goes down.
      "goto next suggestion": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        // A key other than Space acts at once (a ⌘ combo never gets its
        // keyup on macOS while ⌘ is held).
        if (e.code !== "Space") commandContext.execute(GoNextSuggestion);
      },
      "goto prev suggestion": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        if (e.code !== "Space") commandContext.execute(GoPrevSuggestion);
      },

      // Go to last interacted frame
      "goto last interacted": (e) => {
        e.preventDefault();
        commandContext.execute(GoToLastInteracted);
      },
      "goto next user": (e) => {
        e.preventDefault();
        commandContext.execute(GoNextUserFrame);
      },
      "goto prev user": (e) => {
        e.preventDefault();
        commandContext.execute(GoPrevUserFrame);
      },

      // Mark the current frame / jump back to it (PyQt Ctrl+M / Ctrl+Shift+M).
      "mark frame": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        const s = store();
        if (!s.video) return;
        s.setMarkedFrame({ video: s.video, frameIdx: s.frameIdx });
        toast.info(`Marked frame ${s.frameIdx.toLocaleString()}`, {
          id: "mark-frame",
          duration: 1400,
        });
      },
      "goto marked frame": (e) => {
        e.preventDefault();
        commandContext.execute(GoToMarkedFrame);
      },

      // Open the Training panel (PyQt "learning" dialog, Ctrl+L).
      "learning": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().openPanel("training");
      },

      // View toggles (direct store)
      "show instances": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("showInstances");
      },
      "show model predictions": (e) => {
        if (isTextInput(e)) return;
        if (useModelOverlayStore.getState().models.length === 0) return;
        e.preventDefault();
        toggleModelPredictions();
      },
      "show labels": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("showLabels");
      },
      "show track names": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("showTrackNames");
      },
      "show edges": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("showEdges");
      },
      "show non-visible nodes": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("showNonVisibleNodes");
      },
      "fit": (e) => {
        e.preventDefault();
        store().setZoomMode("fit", !store().fit);
      },
      // Reset the video canvas view to default (zoom=1, no pan). Plain letter
      // key, so ignore it while typing in an input.
      "reset view": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().resetView();
      },
      "toggle pan mode": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("defaultToPan");
      },
      "box tool": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("bboxDrawMode");
      },
      "mask polygon": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        togglePolygonTool("mask");
      },
      "roi tool": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        togglePolygonTool("roi");
      },
      "mask brush": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().set("maskPaintTool", store().maskPaintTool === "brush" ? null : "brush");
      },
      "mask eraser": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().set("maskPaintTool", store().maskPaintTool === "eraser" ? null : "eraser");
      },
      "brush smaller": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().set("brushSize", stepBrushSize(store().brushSize, -1));
      },
      "brush bigger": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().set("brushSize", stepBrushSize(store().brushSize, 1));
      },

      // Label QC review queue (F / Shift+F; 3 marks the selected flag OK).
      "goto next qc flag": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        commandContext.execute(GoNextQcFlag);
      },
      "goto prev qc flag": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        commandContext.execute(GoPrevQcFlag);
      },
      "ignore qc flag": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        commandContext.execute(MarkQcFlagOk);
      },
      // Label QC Review only: 0 zooms back to the flagged instance.
      Digit0: (e) => {
        if (isTextInput(e)) return;
        if (handleQcReviewKey("refit")) e.preventDefault();
      },
      // A / X accept / reject the AI app's suggestion on screen: in Label QC
      // Review, its fix; with the AI labeling panel open, the frame's proposed
      // poses (Accept & next / Reject & next).
      KeyA: (e) => {
        if (isTextInput(e)) return;
        if (handleProposalKey("accept") || handleAiReviewKey("accept")) e.preventDefault();
      },
      KeyX: (e) => {
        if (isTextInput(e)) return;
        if (handleProposalKey("reject") || handleAiReviewKey("reject")) e.preventDefault();
      },

      // Mark Frame as Negative (N, as in SLEAP) — asks first if it would remove instances.
      "mark negative": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        void requestToggleNegativeFrame();
      },

      // Merge Instance (Shift+M): merge another user instance into the selected one.
      "merge instance": (e) => {
        if (isTextInput(e)) return;
        if (!store().instance) return;
        e.preventDefault();
        commandContext.execute(MergeInstance);
      },

      // Toggle place mode (Shift+N)
      "toggle place mode": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        const { labelingMode, instance, enterPlacementMode, exitPlacementMode } = store();
        if (labelingMode === "place") {
          exitPlacementMode();
        } else if (instance) {
          enterPlacementMode();
        }
      },

      // Node cycling in place mode (Tab / Shift+Tab)
      "Tab": (e) => {
        if (isTextInput(e)) return;
        const s = store();
        if (s.labelingMode !== "place" || !s.instance) return;
        e.preventDefault();
        const count = s.instance.points.length;
        if (count === 0) return;
        const current = s.placementNodeIdx ?? 0;
        s.set("placementNodeIdx", (current + 1) % count);
      },
      "Shift+Tab": (e) => {
        if (isTextInput(e)) return;
        const s = store();
        if (s.labelingMode !== "place" || !s.instance) return;
        e.preventDefault();
        const count = s.instance.points.length;
        if (count === 0) return;
        const current = s.placementNodeIdx ?? 0;
        s.set("placementNodeIdx", (current - 1 + count) % count);
      },

      // Instance editing (via command system)
      "add instance": (e) => {
        e.preventDefault();
        commandContext.execute(AddInstance);
      },
      // ⌘/Ctrl+Backspace deletes a word (or to the line start) in a text
      // field, so these two leave the key to whatever field has focus.
      "delete instance": (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        commandContext.execute(DeleteSelectedInstance);
      },
      "accept all predictions": (e) => {
        e.preventDefault();
        commandContext.execute(AddInstancesFromAllPredictions);
      },

      // Track commands
      "transpose": (e) => {
        e.preventDefault();
        requestTranspose(commandContext);
      },
      // Tracks ▸ Propagate Track Labels on/off (Shift+P). The setting is
      // otherwise only visible in the menu, so say which way it went.
      "propagate track labels": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        store().toggle("propagateTrackLabels");
        const on = store().propagateTrackLabels;
        toast.info(`Propagate Track Labels ${on ? "on" : "off"}`, {
          id: "propagate-track-labels",
          duration: 1400,
        });
      },
      "add track": (e) => {
        e.preventDefault();
        commandContext.execute(AddTrack);
      },
      "delete track": async (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        if (await confirmDeleteInstanceAndTrack(commandContext.state)) {
          commandContext.execute(DeleteInstanceAndTrack);
        }
      },
      "select to frame": (e) => {
        e.preventDefault();
        store().setSelectToFrameDialogOpen(true);
      },

      // Set instance track via Ctrl+1-9 (core proofreading interaction)
      ...Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [
          `$mod+Digit${n}`,
          (e: KeyboardEvent) => {
            e.preventDefault();
            const { labels, instance } = store();
            if (!labels || !instance) return;

            const trackIdx = n - 1; // 1-indexed for user, 0-indexed internally
            if (trackIdx >= labels.tracks.length) {
              // Create tracks up to the requested index
              while (labels.tracks.length <= trackIdx) {
                const trackNumber = labels.tracks.length + 1;
                labels.tracks.push(new Track(`Track ${trackNumber}`));
              }
              // These new tracks are pushed directly (not via the AddTrack
              // command), so the autosave classifier never sees them — mark
              // structural so the next tick rewrites the base (the delta can't
              // encode a track absent from the base). Belt-and-suspenders with
              // the tick-time structural-signature backstop.
              dirtyFrameTracker.markStructural();
            }
            commandContext.execute(SetInstanceTrack, { trackIdx });
          },
        ])
      ),

      // Next track spawn frame
      "goto next track spawn": (e) => {
        e.preventDefault();
        commandContext.execute(GoNextTrackSpawnFrame);
      },

      // Dismiss ALL currently-stacked on-screen toasts at once. The no-id form
      // of sonner's dismiss clears the whole live stack. (This is distinct from
      // the NotificationsPanel "Clear" button, which empties history.)
      "dismiss all toasts": (e) => {
        e.preventDefault();
        dismiss();
      },

      // Undo/Redo
      "$mod+KeyZ": (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        commandContext.undo();
      },
      "$mod+Shift+KeyZ": (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        commandContext.redo();
      },

      // File commands
      "open": (e) => {
        e.preventDefault();
        commandContext.execute(OpenProjectCommand);
      },
      "new": (e) => {
        e.preventDefault();
        // Open a fresh instance (new tab / native window) at the Welcome screen;
        // the current project stays put. The create-empty flow lives on the
        // Welcome screen's New Project button (NewProjectDialog).
        void openNewInstance();
      },
      "save": (e) => {
        e.preventDefault();
        commandContext.execute(SaveProjectCommand);
      },
      "save as": (e) => {
        e.preventDefault();
        commandContext.execute(SaveAsProjectCommand);
      },
      "close": async (e) => {
        e.preventDefault();
        await quitApp();
      },

      // Copy/paste — never hijack native clipboard shortcuts in text fields or
      // when the user has highlighted text in the UI.
      "copy instance": (e) => {
        if (isTypingTarget(e)) return;
        if (window.getSelection()?.toString()) return;
        e.preventDefault();
        commandContext.execute(CopyInstance);
      },
      "paste instance": (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        commandContext.execute(PasteInstance);
      },

      // Track copy/paste
      "copy track": (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        commandContext.execute(CopyTrack);
      },
      "paste track": (e) => {
        if (isTypingTarget(e)) return;
        e.preventDefault();
        commandContext.execute(PasteTrack);
      },

      // Delete predictions from area (Ctrl+K)
      "delete area predictions": (e) => {
        e.preventDefault();
        store().toggle("areaDeleteMode");
      },

      // Selection / exit placement mode / cancel area-delete
      "clear selection": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        const s = store();
        if (s.areaDeleteMode) {
          s.set("areaDeleteMode", false);
        } else if (s.labelingMode === "place") {
          s.exitPlacementMode();
        } else if (handleQcReviewKey("clear selection")) {
          // Closed the Label QC Review window.
        } else {
          hintIfPredictionsRemain(s.instance, s.labeledFrame);
          s.setInstance(null);
        }
      },
      "select next": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        const { labeledFrame, instance } = store();
        if (!labeledFrame) return;
        const instances = labeledFrame.instances;
        if (instances.length === 0) return;
        if (!instance) {
          store().setInstance(instances[0]);
        } else {
          const idx = instances.indexOf(instance);
          store().setInstance(instances[(idx + 1) % instances.length]);
        }
      },

      // Cycle through instances on the current frame and zoom to fit each one
      // (Shift+Down / Shift+Up), mirroring the legacy sleap desktop app.
      "select next instance zoom": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        const { labeledFrame, instance } = store();
        if (!labeledFrame) return;
        const instances = labeledFrame.instances;
        if (instances.length === 0) return;
        if (!instance) {
          store().setInstance(instances[0]);
        } else {
          const idx = instances.indexOf(instance);
          store().setInstance(instances[(idx + 1) % instances.length]);
        }
        store().set("fitSelection", true);
      },
      "select prev instance zoom": (e) => {
        if (isTextInput(e)) return;
        e.preventDefault();
        const { labeledFrame, instance } = store();
        if (!labeledFrame) return;
        const instances = labeledFrame.instances;
        if (instances.length === 0) return;
        if (!instance) {
          store().setInstance(instances[instances.length - 1]);
        } else {
          const idx = instances.indexOf(instance);
          store().setInstance(instances[(idx - 1 + instances.length) % instances.length]);
        }
        store().set("fitSelection", true);
      },

      // Go to frame (Ctrl+J)
      "goto frame": (e) => {
        e.preventDefault();
        store().setGoToFrameDialogOpen(true);
      },

      // UI scale
      "$mod+Shift+Equal": (e) => {
        e.preventDefault();
        const uiScale = store().uiScale;
        const newScale = Math.min(1.5, uiScale + 0.05);
        store().set("uiScale", Math.round(newScale * 100) / 100);
        document.documentElement.style.setProperty("--ui-scale", String(newScale));
      },
      "$mod+Minus": (e) => {
        e.preventDefault();
        const uiScale = store().uiScale;
        const newScale = Math.max(0.75, uiScale - 0.05);
        store().set("uiScale", Math.round(newScale * 100) / 100);
        document.documentElement.style.setProperty("--ui-scale", String(newScale));
      },

      // Video navigation
      "next video": (e) => {
        e.preventDefault();
        const { labels, video } = store();
        if (!labels || !video) return;
        const idx = labels.videos.indexOf(video);
        const next = labels.videos[(idx + 1) % labels.videos.length];
        if (next) store().setVideo(next);
      },
      "prev video": (e) => {
        e.preventDefault();
        const { labels, video } = store();
        if (!labels || !video) return;
        const idx = labels.videos.indexOf(video);
        const prev = labels.videos[(idx - 1 + labels.videos.length) % labels.videos.length];
        if (prev) store().setVideo(prev);
      },

      // 1–9 select the Nth instance on the frame, as in legacy SLEAP.
      ...Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`Digit${n}`, selectNthInstanceKey(n, overrides)]),
      ),
    };
    const bindings = buildKeyBindings(handlers, overrides);
    const unsubscribe = tinykeys(window, leaveNativeMenuShortcuts({
      ...shiftSelectBindings(handlers, bindings, overrides),
      ...bindings,
    }));

    // Suggestion navigation on Space/Shift+Space fires on *release*, not
    // press, and only if no pan-drag happened while Space was held (see
    // spacePanTracking.ts) -- see the stubs above. Only the Space keys are
    // bound here; any other key the user gives these actions acts on press.
    const unsubscribeSuggestionNav = tinykeys(
      window,
      onlySpaceKeys(bindActions<(e: KeyboardEvent) => void>({
        // Play/Pause on a quick tap of Space (lib/spaceTap.ts decides tap vs
        // hold, and lets a double tap only zoom).
        "play/pause": (e) => {
          if (isTextInput(e) || isInDialogOrMenuTarget(e.target)) return;
          spacePlayPause.release();
        },
        "goto next suggestion": (e) => {
          if (isTextInput(e)) return;
          if (spacePanState.draggedWhileHeld) return;
          commandContext.execute(GoNextSuggestion);
        },
        "goto prev suggestion": (e) => {
          if (isTextInput(e)) return;
          if (spacePanState.draggedWhileHeld) return;
          commandContext.execute(GoPrevSuggestion);
        },
      }, overrides)),
      { event: "keyup" }
    );

    return () => {
      unsubscribe();
      unsubscribeSuggestionNav();
    };
  }, [overrides]);
  // Shortcuts saved in another window reach this one through the app store's
  // cross-window sync (`followOtherWindows` in appStore), like every preference.
}

/** The bindings whose key is Space (with any modifiers). */
function onlySpaceKeys(bindings: Bindings): Bindings {
  return Object.fromEntries(Object.entries(bindings).filter(([key]) => key.split("+").includes("Space")));
}
