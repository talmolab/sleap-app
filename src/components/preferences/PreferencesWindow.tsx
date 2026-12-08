/**
 * The Preferences window (File ▸ Preferences…, Ctrl/⌘+,): every lasting,
 * app-wide setting in one place, built from the settings registry
 * (lib/settings).
 *
 * It floats over the workspace without blocking it, so a display change
 * shows on the canvas as it's made; drag it by its title bar. There is no
 * OK, Cancel or Apply: each change applies and saves at once, and the window
 * says so — "✓ Saved" on the row, the footer's save status, an Undo toast,
 * a bar on every setting that differs from its default. The exceptions are
 * marked on the setting itself: a badge for changes that wait (next run,
 * next update check, restart), an inline confirmation for ones that widen
 * access, and a banner listing anything that needs a restart.
 *
 * Key presses inside the window stay inside it (the app's shortcuts don't
 * fire while you type here), and so do their releases; Esc closes it (or the
 * dropdown open in it) and Ctrl/⌘+Z undoes the last preference change.
 */

import { Component, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ExternalLink, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { isMac, isTauri } from "@/lib/platform";
import { reportError } from "@/lib/analytics";
import { toast } from "@/lib/notify";
import { openExternal } from "@/lib/openExternal";
import { settingDocsUrl } from "@/lib/settings/docs";
import { getPage } from "@/lib/settings/pageList";
import { SETTINGS, getSetting, isAvailable, isModified, pagesWithSettings } from "@/lib/settings/registry";
import { changedResettable, listNames, resetPage } from "@/lib/settings/reset";
import { matchesQuery } from "@/lib/settings/search";
import type { SettingDef } from "@/lib/settings/types";
import { useAppStore } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { isPreferencesFileError, isPreviewing, usePreferencesStore } from "@/stores/preferencesStore";
import { SettingRow } from "./SettingRow";

const W = 760;
const H = 620;

const MODIFIER_KEYS = new Set(["Control", "Meta", "Shift", "Alt"]);

/** Re-render when any setting (or what their options depend on) changes. */
function useRegistryVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const bump = () => setV((n) => n + 1);
    const unsubs = SETTINGS.map((s) => s.subscribe?.(bump)).filter(Boolean) as (() => void)[];
    unsubs.push(useAppStore.subscribe((s) => s.skeleton, bump));
    unsubs.push(useEnvironmentStore.subscribe(bump));
    return () => unsubs.forEach((u) => u());
  }, []);
  return v;
}

function relTime(at: number, now: number): string {
  const s = Math.round((now - at) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `at ${new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

/** Rows grouped under their section headings, available ones first; desktop-only ones on the web go last, greyed. */
function RowList({ defs, focusId }: { defs: SettingDef[]; focusId: string | null }) {
  const here = defs.filter((d) => isAvailable(d));
  const elsewhere = defs.filter((d) => !isAvailable(d));
  const render = (list: SettingDef[]) => {
    const out: React.ReactNode[] = [];
    let section: string | undefined;
    for (const d of list) {
      if (d.section && d.section !== section) {
        section = d.section;
        out.push(
          <h4 key={`h-${d.id}`} className="pt-4 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {section}
          </h4>,
        );
      }
      out.push(<SettingRow key={d.id} def={d} highlight={focusId === d.id} />);
    }
    return out;
  };
  return (
    <>
      {render(here)}
      {elsewhere.length > 0 && (
        <>
          <h4 className="flex items-center gap-2 pt-5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Desktop app only
            <button
              type="button"
              className="normal-case tracking-normal text-primary hover:underline"
              onClick={() => void openExternal(settingDocsUrl("reference/browser-vs-desktop"))}
            >
              why?
            </button>
          </h4>
          {elsewhere.map((d) => (
            <SettingRow key={d.id} def={d} />
          ))}
        </>
      )}
    </>
  );
}

/** How long a menu or dialog that opened the window may take to hand focus back. */
const FOCUS_HANDBACK_MS = 500;

/**
 * Focus the window, unless something in it already has focus. A menu or
 * Search Menus returns focus to where it was as it closes, after the window
 * has taken it, so for a moment focus that moves away without a click or a
 * key is taken back (twice at most: a modal dialog that is open keeps it).
 */
function focusWindow(root: HTMLElement | null): (() => void) | undefined {
  if (!root || root.contains(document.activeElement)) return;
  root.focus({ preventScroll: true });
  let tries = 2;
  const onFocusIn = (e: FocusEvent) => {
    if (root.contains(e.target as Node)) return;
    if (tries-- > 0) root.focus({ preventScroll: true });
    else stop();
  };
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener("focusin", onFocusIn);
    window.removeEventListener("pointerdown", stop, true);
    window.removeEventListener("keydown", stop, true);
  };
  const timer = setTimeout(stop, FOCUS_HANDBACK_MS);
  document.addEventListener("focusin", onFocusIn);
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", stop, true);
  return stop;
}

export function PreferencesWindow() {
  const open = usePreferencesStore((s) => s.open);
  if (!open) return null;
  return (
    <PreferencesErrorBoundary>
      <PreferencesWindowBody />
    </PreferencesErrorBoundary>
  );
}

/**
 * Keeps an error in the window from blanking the whole app: the window closes
 * and says so, and reopens on General with no search, in case the page or the
 * search it was on is what failed. Closing unmounts this, so reopening starts
 * clean.
 */
class PreferencesErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error("[preferences] The window failed:", error);
    reportError("render", error?.message, error?.stack);
    const st = usePreferencesStore.getState();
    st.setPage("general");
    st.closePreferences();
    toast.error("Preferences ran into a problem and closed", { description: error?.message });
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function PreferencesWindowBody() {
  const st = usePreferencesStore();
  const version = useRegistryVersion();
  const [pos, setPos] = useState(() => ({
    x: Math.max(16, window.innerWidth - Math.min(W, window.innerWidth - 32) - 24),
    y: Math.max(16, Math.min(72, window.innerHeight - H - 16)),
  }));
  const [confirmReset, setConfirmReset] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** Keys pressed in this window and not yet released. */
  const keysDown = useRef(new Set<string>());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => setNow(Date.now()), [st.lastSavedAt]);
  useEffect(() => setConfirmReset(false), [st.page, version]);

  // Focus the window each time it's asked for, so Esc and Ctrl/⌘+Z work right
  // away.
  useEffect(() => focusWindow(rootRef.current), [st.openRequest]);

  // A deep-link highlight fades after a moment.
  useEffect(() => {
    if (!st.focusId) return;
    const t = setTimeout(() => st.clearFocus(), 2500);
    return () => clearTimeout(t);
  }, [st.focusId, st]);

  // The undo toast goes away by itself.
  useEffect(() => {
    if (!st.toast) return;
    const t = setTimeout(() => st.dismissToast(), 6000);
    return () => clearTimeout(t);
  }, [st.toast, st]);

  const pages = pagesWithSettings();
  const page = getPage(st.page);
  const pageId = page.id;

  // A slider dragged past its default stays put under "Show changed only".
  const visible = (d: SettingDef) => !d.hidden?.() && (!st.changedOnly || isModified(d) || isPreviewing(d.id));
  const pageDefs = useMemo(
    () => SETTINGS.filter((d) => d.page === pageId && visible(d)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pageId, st.changedOnly, version],
  );
  const results = useMemo(
    () =>
      st.query
        ? pages
            .map((p) => ({ page: p, defs: SETTINGS.filter((d) => d.page === p.id && visible(d) && matchesQuery(d, st.query)) }))
            .filter((g) => g.defs.length > 0)
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [st.query, st.changedOnly, version],
  );
  const changedOnPage = changedResettable(pageId);

  const onDragStart = (e: ReactPointerEvent) => {
    if ((e.target as HTMLElement).closest("input,button")) return;
    const start = { x: e.clientX, y: e.clientY, px: pos.x, py: pos.y };
    const move = (ev: PointerEvent) =>
      setPos({
        x: Math.min(window.innerWidth - 120, Math.max(-W + 160, start.px + ev.clientX - start.x)),
        y: Math.min(window.innerHeight - 48, Math.max(0, start.py + ev.clientY - start.y)),
      });
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keep key presses here: the app's shortcuts (arrows, letters, ⌘Z…) must
    // not act on the project while the user works in this window.
    e.stopPropagation();
    if (!MODIFIER_KEYS.has(e.key)) keysDown.current.add(e.code);
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const target = e.target as HTMLElement;
    const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA";
    if (e.key === "Escape") {
      // An open dropdown takes its own Esc (Radix closes it and prevents the
      // default), and React passes the key on here even though the dropdown
      // is drawn outside the window.
      if (e.defaultPrevented || !rootRef.current?.contains(target)) return;
      if (st.query && target === searchRef.current) st.setQuery("");
      else st.closePreferences();
    } else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey && !typing) {
      e.preventDefault();
      void st.undo();
    } else if (mod && e.key === ",") {
      e.preventDefault();
      st.closePreferences();
    } else if (mod && e.key.toLowerCase() === "s") {
      // Preferences are already saved, and the project is saved from the
      // workspace: only keep the browser from offering to save the page.
      e.preventDefault();
    } else if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
    }
  };

  // Some of the app's shortcuts act on release (Space: next suggestion), so a
  // key pressed here must be released here too. Other releases go through: the
  // viewer saw those presses (the Ctrl of Ctrl+, that opened this window) and
  // would think the key was still held. So do modifiers, which do nothing on
  // release but end such a hold.
  const onKeyUp = (e: React.KeyboardEvent) => {
    if (keysDown.current.delete(e.code)) e.stopPropagation();
  };

  const where = isTauri ? "on this computer" : "in this browser";
  const restartIds = st.pendingRestart;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal={false}
      aria-label="Preferences"
      tabIndex={-1}
      data-preferences-window
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      className="fixed z-40 flex flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground shadow-2xl outline-none"
      style={{
        left: pos.x,
        top: pos.y,
        width: `min(${W}px, calc(100vw - 32px))`,
        height: `min(${H}px, calc(100vh - 32px))`,
      }}
    >
      {/* Title bar: drag handle, search, close */}
      <div
        className="flex cursor-move select-none items-center gap-3 border-b border-border bg-muted/40 px-3 py-2"
        onPointerDown={onDragStart}
      >
        <span className="text-sm font-semibold">Preferences</span>
        <div className="relative ml-auto w-64 max-w-[45%]">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={st.query}
            onChange={(e) => st.setQuery(e.target.value)}
            placeholder="Search settings"
            aria-label="Search settings"
            className="h-8 pl-7 text-xs"
          />
        </div>
        <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="Close preferences" title="Close (Esc)" onClick={st.closePreferences}>
          <X className="h-4 w-4" />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Pages */}
        <nav aria-label="Preference pages" className="w-48 shrink-0 overflow-y-auto border-r border-border p-2">
          {pages.map((p) => {
            const changed = SETTINGS.filter((d) => d.page === p.id && isAvailable(d) && isModified(d)).length;
            const current = !st.query && p.id === pageId;
            return (
              <button
                key={p.id}
                type="button"
                aria-current={current ? "page" : undefined}
                onClick={() => st.setPage(p.id)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs",
                  current ? "bg-accent font-medium text-foreground shadow-[inset_3px_0_0_var(--color-primary)]" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="truncate">{p.title}</span>
                {changed > 0 && (
                  <span className="shrink-0 text-[10px] text-emerald-600 dark:text-emerald-400" title={`${changed} changed from the default`}>
                    {changed}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Page */}
        <div className="relative min-w-0 flex-1 overflow-y-auto px-5 pb-20" data-testid="preferences-page">
          {restartIds.length > 0 && !st.restartBannerHidden && (
            <div className="sticky top-0 z-10 -mx-5 mb-2 flex flex-wrap items-center gap-2 bg-amber-500/15 px-5 py-2 text-xs backdrop-blur">
              <span className="min-w-[12rem] flex-1">
                <span className="font-medium text-amber-700 dark:text-amber-300">After restart:</span>{" "}
                {listNames(restartIds.map((id) => getSetting(id)).filter(Boolean) as SettingDef[])}{" "}
                {restartIds.length === 1 ? "takes" : "take"} effect when SLEAP restarts.
              </span>
              <Button size="sm" className="h-7 text-xs" onClick={() => void st.restartNow()}>
                Restart now
              </Button>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={st.hideRestartBanner}>
                Later
              </Button>
            </div>
          )}

          {st.query ? (
            results.length === 0 ? (
              <p className="py-10 text-center text-xs text-muted-foreground">
                No setting matches “{st.query}”. Search covers names, descriptions and menu paths.
              </p>
            ) : (
              results.map((g) => (
                <section key={g.page.id} className="pt-3">
                  <button
                    type="button"
                    className="text-xs font-semibold text-foreground hover:underline"
                    onClick={() => st.setPage(g.page.id)}
                  >
                    {g.page.title}
                  </button>
                  <RowList defs={g.defs} focusId={st.focusId} />
                </section>
              ))
            )
          ) : (
            <>
              <header className="border-b-2 border-foreground/80 pt-4 pb-3">
                <h3 className="text-base font-semibold">{page.title}</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {page.intro}{" "}
                  {page.guide && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-0.5 text-primary hover:underline"
                      onClick={() => void openExternal(settingDocsUrl(page.guide as string))}
                    >
                      Guide: {page.guideTitle} <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </p>
              </header>
              {pageDefs.length === 0 ? (
                <p className="py-10 text-center text-xs text-muted-foreground">
                  {st.changedOnly ? "Nothing on this page differs from its default." : "Nothing here yet."}
                </p>
              ) : (
                <RowList defs={pageDefs} focusId={st.focusId} />
              )}
            </>
          )}
        </div>
      </div>

      {/* Undo toast */}
      {st.toast && (
        <div
          role="status"
          className="absolute bottom-14 left-1/2 flex max-w-[calc(100%-32px)] -translate-x-1/2 items-center gap-3 rounded-md bg-foreground py-1.5 pl-3 pr-1.5 text-xs text-background shadow-lg"
        >
          <span className="truncate">{st.toast.text}</span>
          {st.toast.undo && (
            <button type="button" className="rounded px-2 py-1 font-semibold underline hover:bg-background/10" onClick={() => void st.undo()}>
              Undo
            </button>
          )}
        </div>
      )}

      {/* Footer: save status, filter, page reset, close */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-muted/40 px-3 py-2 text-xs">
        <div role="status" aria-live="polite" className="flex min-w-[14rem] flex-1 items-center gap-2">
          {st.saveError ? (
            <>
              <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
              <span className="text-amber-700 dark:text-amber-300">
                {isPreferencesFileError(st.saveError)
                  ? "Applied and saved, but not backed up: a new localhost port would lose these changes."
                  : "Applied, but couldn’t save. These changes will be lost when SLEAP closes."}{" "}
                {st.saveError}
              </span>
              <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={st.retrySave}>
                Try again
              </Button>
            </>
          ) : (
            <>
              <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
              <span className="text-muted-foreground">
                {st.lastSavedAt ? `All changes saved ${where} · ${relTime(st.lastSavedAt, now)}` : `Changes apply and save ${where} as you make them`}
                {restartIds.length > 0 && st.restartBannerHidden && ` · ${restartIds.length} waiting for restart`}
              </span>
            </>
          )}
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground">
          <Checkbox checked={st.changedOnly} onCheckedChange={(v) => st.setChangedOnly(v === true)} aria-label="Show changed only" />
          Show changed only
        </label>
        {!st.query && (
          <Button
            size="sm"
            variant={confirmReset ? "default" : "outline"}
            className="h-7 max-w-[22rem] truncate text-xs"
            disabled={changedOnPage.length === 0}
            title={changedOnPage.length === 0 ? "Everything on this page is at its default" : undefined}
            onClick={async () => {
              if (!confirmReset) {
                setConfirmReset(true);
                return;
              }
              setConfirmReset(false);
              await resetPage(pageId);
            }}
          >
            {confirmReset ? `Reset ${listNames(changedOnPage, 3)}?` : "Restore page defaults"}
          </Button>
        )}
        <Button size="sm" className="h-7 text-xs" onClick={st.closePreferences}>
          Close
        </Button>
      </div>
    </div>
  );
}
