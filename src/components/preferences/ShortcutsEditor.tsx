/**
 * The keyboard shortcuts editor, on the Preferences window's "Keyboard
 * shortcuts" page (Help ▸ Keyboard Shortcuts… opens it there), as in PyQt
 * SLEAP's `dialogs/shortcuts.py`: every rebindable action grouped by
 * category, each with its key(s). Click a key to change it; a key another
 * action already has is moved here after a yes ("⌘K is used by Delete Area
 * Predictions — move it here?"), leaving that action without it.
 *
 * Like every preference, a change applies and saves at once (canvas keys,
 * the menus and their native macOS accelerators, Search Menus) and is one
 * undo step in the window: a move takes the key from the other action in the
 * same step, so Undo puts both back. Export… / Import… save and load the
 * keys as a shortcuts.yaml file, in PyQt's format.
 *
 * Below the editable list: other fixed keys, the Label QC Review window's
 * keys and the canvas's mouse gestures, for reference.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import { shortcutBindings, type ShortcutOverrides } from "@/lib/shortcuts";
import {
  SHORTCUT_CATEGORIES,
  actionLabel,
  assignShortcut,
  clearShortcut,
  defaultKeyConflicts,
  findConflict,
  isCustomized,
  keyFromEvent,
  resetShortcut,
} from "@/lib/shortcutEditing";
import {
  SHORTCUTS_FILE_NAME,
  describeMoves,
  exportShortcutsYaml,
  parseShortcutsYaml,
} from "@/lib/shortcutsFile";
import { formatShortcut } from "@/lib/formatShortcut";
import { CANVAS_GESTURES } from "@/lib/canvasGestures";
import { QC_REVIEW_KEYS } from "@/lib/qcReview";
import { OTHER_KEYS } from "@/lib/frameRangeExtend";
import { downloadFile } from "@/lib/exportUtils";
import { useAppStore } from "@/stores/appStore";
import { confirmDialog } from "@/stores/confirmStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { Button } from "@/components/ui/button";

/** The registry id of the keyboard shortcuts setting (lib/settings/pages/system.ts). */
export const SHORTCUTS_SETTING_ID = "shortcuts.keys";

/** The keys of a binding list, or "None". */
function KeyChips({ bindings }: { bindings: string[] }) {
  if (bindings.length === 0) return <span className="text-xs text-muted-foreground">None</span>;
  return (
    <>
      {bindings.map((binding, i) => (
        <span key={binding}>
          {i > 0 && <span className="mx-1 text-xs text-muted-foreground">or</span>}
          <kbd className="px-1.5 py-0.5 text-xs bg-muted rounded font-mono">{formatShortcut(binding)}</kbd>
        </span>
      ))}
    </>
  );
}

/** "⌘K" / "⌘K or ⌥K" / "no key", for undo labels. */
function keysText(bindings: string[]): string {
  return bindings.length ? bindings.map((k) => formatShortcut(k)).join(" or ") : "no key";
}

/** Save a shortcuts file: native dialog on desktop, picker or download in a browser. */
async function saveShortcutsFile(text: string): Promise<string | null> {
  // Loaded on use: keeps the settings registry (which renders this editor)
  // free of the platform layer, which some tests mock in part.
  const { getPlatform } = await import("@/platform/index");
  const platform = await getPlatform();
  if (platform.isTauri) {
    const path = await platform.showSaveDialog({
      filters: [{ name: "Shortcuts YAML", extensions: ["yaml", "yml"] }],
      defaultName: SHORTCUTS_FILE_NAME,
    });
    if (!path) return null;
    await platform.writeFile(path, new TextEncoder().encode(text));
    return path;
  }
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await (
        window as unknown as { showSaveFilePicker: (opts: unknown) => Promise<FileSystemFileHandle> }
      ).showSaveFilePicker({
        types: [{ description: "Shortcuts YAML", accept: { "text/yaml": [".yaml", ".yml"] } }],
        suggestedName: SHORTCUTS_FILE_NAME,
      });
      const writable = await handle.createWritable();
      await writable.write(new Blob([text], { type: "text/yaml" }));
      await writable.close();
      return handle.name;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return null;
      throw err;
    }
  }
  downloadFile(text, SHORTCUTS_FILE_NAME, "text/yaml");
  return SHORTCUTS_FILE_NAME;
}

/** Pick a shortcuts file and read its text, or null if cancelled. */
async function readShortcutsFile(): Promise<string | null> {
  // Loaded on use: keeps the settings registry (which renders this editor)
  // free of the platform layer, which some tests mock in part.
  const { getPlatform } = await import("@/platform/index");
  const platform = await getPlatform();
  const picked = await platform.showOpenDialog({
    filters: [{ name: "Shortcuts YAML", extensions: ["yaml", "yml"] }],
  });
  const one = Array.isArray(picked) ? picked[0] : picked;
  if (one == null) return null;
  if (typeof one === "string") return new TextDecoder().decode(await platform.readFile(one));
  return one.text();
}

/** Apply new overrides as one undoable, saved preference change. */
function commit(next: ShortcutOverrides, label: string): Promise<string | null> {
  return usePreferencesStore.getState().applySetting(SHORTCUTS_SETTING_ID, next, { label });
}

export function ShortcutsEditor() {
  const overrides = useAppStore((s) => s.shortcutOverrides);
  const [capturing, setCapturing] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  // The release of a captured key mustn't reach the app either (a Space tap acts
  // on release: Play/Pause, or the suggestion keys if bound to Space).
  const swallowKeyUp = useRef(false);

  const tryAssign = useCallback(async (action: string, key: string) => {
    const current = useAppStore.getState().shortcutOverrides;
    const conflict = findConflict(current, action, key);
    const shown = formatShortcut(key);
    if (conflict?.kind === "reserved") {
      setMessage({ text: `${shown} is reserved for ${conflict.label} and can't be used here. Pick another key.`, error: true });
      return;
    }
    if (conflict?.kind === "action") {
      const ok = await confirmDialog({
        title: "Shortcut in use",
        message: `${shown} is used by ${actionLabel(conflict.action)} — move it here?`,
        confirmLabel: "Move",
      });
      if (!ok) return;
      setMessage({ text: `${shown} moved from ${actionLabel(conflict.action)} to ${actionLabel(action)}.` });
    } else {
      setMessage(null);
    }
    const latest = useAppStore.getState().shortcutOverrides;
    await commit(assignShortcut(latest, action, key), `${actionLabel(action)}: ${shown}`);
  }, []);

  // While waiting for a key the menus own no shortcuts: on macOS the native
  // menu would otherwise take its ⌘ keys (e.g. ⌘K runs Delete Predictions
  // from Area…) before the page sees them.
  useEffect(() => {
    useAppStore.getState().set("shortcutCaptureActive", capturing !== null);
    return () => useAppStore.getState().set("shortcutCaptureActive", false);
  }, [capturing]);

  // While waiting for a key, take every key press before anything else on
  // the page sees it: the app's own shortcuts, and the Preferences window's
  // Esc-to-close and ⌘Z (a capture-phase listener on window runs before the
  // window's own key handler).
  useEffect(() => {
    if (!capturing) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.code === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setCapturing(null);
        return;
      }
      const key = keyFromEvent(e);
      if (!key) return; // only modifiers so far
      const action = capturing;
      swallowKeyUp.current = true;
      setCapturing(null);
      void tryAssign(action, key);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [capturing, tryAssign]);

  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      if (!capturing && !swallowKeyUp.current) return;
      if (!capturing) swallowKeyUp.current = false;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keyup", onKeyUp, { capture: true });
    return () => window.removeEventListener("keyup", onKeyUp, { capture: true });
  }, [capturing]);

  const reset = async (action: string) => {
    const current = useAppStore.getState().shortcutOverrides;
    const taken = defaultKeyConflicts(current, action);
    if (taken.length > 0) {
      const list = taken.map((t) => `${formatShortcut(t.key)} is used by ${actionLabel(t.action)}`).join("\n");
      const ok = await confirmDialog({
        title: "Shortcut in use",
        message: `${list} — move it back to ${actionLabel(action)}?`,
        confirmLabel: "Move",
      });
      if (!ok) return;
    }
    setMessage(null);
    const latest = useAppStore.getState().shortcutOverrides;
    await commit(resetShortcut(latest, action), `${actionLabel(action)}: back to ${keysText(shortcutBindings(action))}`);
  };

  const clear = async (action: string) => {
    setMessage(null);
    await commit(clearShortcut(useAppStore.getState().shortcutOverrides, action), `${actionLabel(action)}: no key`);
  };

  const doExport = async () => {
    try {
      const where = await saveShortcutsFile(exportShortcutsYaml(useAppStore.getState().shortcutOverrides));
      if (where) setMessage({ text: `Exported to ${where}.` });
    } catch (err) {
      setMessage({ text: `Couldn't export: ${err instanceof Error ? err.message : String(err)}`, error: true });
    }
  };

  const doImport = async () => {
    try {
      const text = await readShortcutsFile();
      if (text == null) return;
      const result = parseShortcutsYaml(text);
      const error = await commit(result.overrides, `Imported ${result.count} keyboard shortcut${result.count === 1 ? "" : "s"}`);
      const lines = [
        `Imported ${result.count} shortcut${result.count === 1 ? "" : "s"}; the rest are the defaults.`,
        ...describeMoves(result.moved, formatShortcut),
        ...(result.unknown.length ? [`Not in this app (ignored): ${result.unknown.join(", ")}`] : []),
        ...(result.invalid.length ? [`Couldn't use (ignored): ${result.invalid.join("; ")}`] : []),
        ...(error ? [`Not saved: ${error}`] : []),
      ];
      setMessage({ text: lines.join("\n"), error: !!error });
    } catch (err) {
      setMessage({ text: `Couldn't import: ${err instanceof Error ? err.message : String(err)}`, error: true });
    }
  };

  const customized = Object.keys(overrides).length;

  return (
    <div className="space-y-3" data-testid="shortcuts-editor">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void doImport()}>
          Import…
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void doExport()}>
          Export…
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          disabled={customized === 0}
          title={customized === 0 ? "Every shortcut is at its default" : undefined}
          onClick={() => {
            setMessage(null);
            void commit({}, "Reset all keyboard shortcuts");
          }}
        >
          Reset all shortcuts
        </Button>
        <span className="text-[11px] text-muted-foreground">shortcuts.yaml, as in SLEAP 1.x</span>
      </div>

      {message && (
        <p
          className={`text-xs whitespace-pre-line ${message.error ? "text-destructive" : "text-muted-foreground"}`}
          role="status"
        >
          {message.text}
        </p>
      )}

      <div className="space-y-4" data-testid="shortcuts-list">
        {Object.entries(SHORTCUT_CATEGORIES).map(([category, actions]) => (
          <div key={category}>
            <h5 className="text-xs font-semibold mb-1 text-muted-foreground">{category}</h5>
            <table className="w-full text-xs">
              <tbody>
                {actions.map((action) => {
                  const bindings = shortcutBindings(action, overrides);
                  const changed = isCustomized(overrides, action);
                  return (
                    <tr key={action} className="border-b border-border/50 last:border-0" data-action={action}>
                      <td className={`py-1 ${changed ? "font-medium" : ""}`}>{actionLabel(action)}</td>
                      <td className="py-1 text-right whitespace-nowrap">
                        <button
                          type="button"
                          className="rounded px-1 py-0.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          title={`Change the key for ${actionLabel(action)}`}
                          onClick={() => {
                            setMessage(null);
                            setCapturing(capturing === action ? null : action);
                          }}
                        >
                          {capturing === action ? (
                            <span className="text-xs text-primary">Press a key… (Esc cancels)</span>
                          ) : (
                            <KeyChips bindings={bindings} />
                          )}
                        </button>
                      </td>
                      <td className="py-1 w-14 text-right whitespace-nowrap">
                        {bindings.length > 0 && (
                          <button
                            type="button"
                            className="p-0.5 text-muted-foreground hover:text-foreground"
                            title={`Remove the key from ${actionLabel(action)}`}
                            aria-label={`Clear ${actionLabel(action)}`}
                            onClick={() => void clear(action)}
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {changed && (
                          <button
                            type="button"
                            className="p-0.5 ml-1 text-muted-foreground hover:text-foreground"
                            title={`Back to the default (${shortcutBindings(action).map((k) => formatShortcut(k)).join(" or ") || "none"})`}
                            aria-label={`Reset ${actionLabel(action)}`}
                            onClick={() => void reset(action)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}

        <div>
          <h5 className="text-xs font-semibold mb-1 text-muted-foreground">Other keys</h5>
          <table className="w-full text-xs">
            <tbody>
              {OTHER_KEYS.map((k) => (
                <tr key={k.action} className="border-b border-border/50 last:border-0">
                  <td className="py-1">{k.action}</td>
                  <td className="py-1 text-right">
                    <kbd className="px-1.5 py-0.5 text-xs bg-muted rounded font-mono">{k.keys}</kbd>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div>
          <h5 className="text-xs font-semibold mb-1 text-muted-foreground">Label QC Review window</h5>
          <table className="w-full text-xs">
            <tbody>
              {QC_REVIEW_KEYS.map((k) => (
                <tr key={k.action} className="border-b border-border/50 last:border-0">
                  <td className="py-1">{k.action}</td>
                  <td className="py-1 text-right">
                    <kbd className="px-1.5 py-0.5 text-xs bg-muted rounded font-mono">{k.keys}</kbd>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div>
          <h5 className="text-xs font-semibold mb-1 text-muted-foreground">Canvas gestures</h5>
          <table className="w-full text-xs">
            <tbody>
              {CANVAS_GESTURES.map((g) => (
                <tr key={`${g.modifiers}|${g.gesture}`} className="border-b border-border/50 last:border-0">
                  <td className="py-1">{g.action}</td>
                  <td className="py-1 text-right whitespace-nowrap">
                    {g.modifiers && (
                      <kbd className="px-1.5 py-0.5 mr-1 text-xs bg-muted rounded font-mono">
                        {formatShortcut(g.modifiers)}
                      </kbd>
                    )}
                    <span className="text-xs text-muted-foreground">{g.gesture}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
