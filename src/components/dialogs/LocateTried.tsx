/**
 * "Where the app looked", in the Locate window: every place the app tried
 * for the missing video on its own and why it went there, with how much of
 * each path exists. A path change remembered on this computer is named as
 * such, and can be forgotten here. Below, a path change can be tried by hand.
 *
 * Shown on request (the window opens with it folded): it answers "why wasn't
 * it found?", which most locates never need to ask.
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, ChevronRight, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { LocateRequest, TriedPlace } from "@/stores/locateStore";
import { useAppStore } from "@/stores/appStore";
import { nativePathExists } from "@/lib/fsGrants";
import { deepestExistingFolder, isWindowsPath, toBrowserPath, toNativePath, typedFolder } from "@/lib/localBrowser";
import { splitAtBreak } from "@/lib/locateExplain";
import { parentPath } from "@/lib/remoteBrowser";
import { applyPrefixSwap, type VideoPrefixSwap } from "@/lib/videoPrefixSwaps";
import { WrappingPath } from "@/components/dialogs/RemoteFileBrowser";
import { cn } from "@/lib/utils";

const VIA_LABELS: Record<TriedPlace["via"], string> = {
  remembered: "Remembered path fix",
  stored: "As the project stores it",
  "near-project": "Near the project",
};

/** A path as this computer spells it. */
const shown = (path: string) => toNativePath(toBrowserPath(path));

/** Whether `path` is written the way this computer writes paths. */
function isLocalForm(path: string, posix: boolean): boolean {
  return posix ? path.startsWith("/") && !path.startsWith("//") : isWindowsPath(path);
}

/**
 * How much of a path exists: `undefined` while being checked, `null` when the
 * path is another computer's (not checked), else the deepest existing folder
 * (a browser path) or `""` when not even its drive or share is there.
 */
type Break = string | null | undefined;

function BrokenPath({ path, at }: { path: string; at: Break }) {
  const native = shown(path);
  if (at === undefined) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        <WrappingPath text={native} />
      </span>
    );
  }
  if (at === null) {
    return (
      <span className="min-w-0 text-muted-foreground">
        <WrappingPath text={path} /> <span className="whitespace-nowrap">(a path from another computer)</span>
      </span>
    );
  }
  const { found, missing } = splitAtBreak(native, at === "" ? null : toNativePath(at));
  return (
    <span className="min-w-0">
      {found ? <WrappingPath text={found} className="text-foreground" /> : null}
      <WrappingPath text={missing} className="text-red-300/90 line-through decoration-red-400/50" />
      {!found && <span className="whitespace-nowrap text-muted-foreground"> (the drive or share isn&apos;t there)</span>}
    </span>
  );
}

/** The start of a stored path as typed: quotes and a trailing separator off, separators as stored paths are compared. */
function typedOldPrefix(typed: string): string {
  return typed
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}

/** A guess at the part of a stored path that names another computer's root. */
function guessOldPrefix(stored: string): string {
  const p = stored.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(p)) return p.slice(0, 2);
  if (p.startsWith("/")) return `/${p.split("/").filter(Boolean).slice(0, 2).join("/")}`;
  return "";
}

export function LocateTried({
  request,
  /** Whether this computer's paths start at `/` (macOS, Linux). */
  posix,
  /** The folder showing in the browser (a browser path), to offer as the new place. */
  folder,
  startNote,
  onShow,
}: {
  request: LocateRequest;
  /** Why the window opened in the folder it did, said first. */
  startNote?: string;
  posix: boolean;
  folder: string | null;
  /** Show `file` (a browser path) in the browser, selected. */
  onShow: (folder: string, file: string) => void;
}) {
  const stored = request.storedPath ?? "";
  const tried = request.tried ?? [];
  const main = tried.filter((t) => t.via !== "near-project");
  const near = tried.filter((t) => t.via === "near-project");
  const savedSwaps = useAppStore((s) => s.videoPrefixSwaps);
  const isSaved = (swap: VideoPrefixSwap) =>
    savedSwaps.some((s) => s.oldPrefix === swap.oldPrefix && s.newPrefix === swap.newPrefix);

  // How much of each of the main places exists.
  const [breaks, setBreaks] = useState<Record<string, Break>>({});
  const mainKey = main.map((t) => t.path).join("\n");
  useEffect(() => {
    let alive = true;
    for (const place of main) {
      if (!isLocalForm(place.path, posix)) {
        setBreaks((b) => ({ ...b, [place.path]: null }));
        continue;
      }
      void deepestExistingFolder(parentPath(toBrowserPath(place.path))).then((dir) => {
        if (alive) setBreaks((b) => ({ ...b, [place.path]: dir ?? "" }));
      });
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mainKey, posix]);

  // --- Try a path change -------------------------------------------------
  const [oldPrefix, setOldPrefix] = useState(() => guessOldPrefix(stored));
  const [newPrefix, setNewPrefix] = useState("");
  const [attempt, setAttempt] = useState<
    { state: "checking" | "found" | "missing" | "no-match"; path?: string; at?: Break } | null
  >(null);
  const candidate = useMemo(() => {
    if (!newPrefix.trim()) return null;
    // Quotes come with a path copied from Explorer ("Copy as path").
    return applyPrefixSwap(stored, typedOldPrefix(oldPrefix), typedFolder(newPrefix));
  }, [stored, oldPrefix, newPrefix]);

  const tryIt = () => {
    if (!newPrefix.trim()) return;
    if (!candidate) return setAttempt({ state: "no-match" });
    const path = candidate;
    setAttempt({ state: "checking", path });
    void nativePathExists(shown(path)).then(async (exists) => {
      if (exists) return setAttempt({ state: "found", path });
      const at = await deepestExistingFolder(parentPath(toBrowserPath(path)));
      setAttempt({ state: "missing", path, at: at ?? "" });
    });
  };

  return (
    <div className="space-y-3 rounded-md border border-border bg-background/50 p-3" data-testid="locate-tried">
      {main.length === 0 && near.length === 0 ? (
        <p className="text-muted-foreground">The project isn&apos;t saved to a file yet, so there was nowhere to look for it.</p>
      ) : (
        <ul className="space-y-2.5">
          <li className="text-muted-foreground">
            The app looked in these places when the project opened. Each path is shown as far as it exists; the part
            struck through is missing.{startNote ? ` ${startNote}` : ""}
          </li>
          {main.map((place) => {
            const forgotten = place.swap ? !isSaved(place.swap) : false;
            return (
              <li key={place.path} className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{VIA_LABELS[place.via]}</span>
                  {place.swap && (
                    <>
                      <span className={cn("inline-flex min-w-0 items-center gap-1 text-muted-foreground", forgotten && "line-through")}>
                        <span className="break-all">{place.swap.oldPrefix || "relative paths"}</span>
                        <ArrowRight aria-label="to" className="h-3 w-3 shrink-0" />
                        <span className="break-all text-foreground">{shown(place.swap.newPrefix)}</span>
                      </span>
                      <button
                        type="button"
                        className="rounded px-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                        title={
                          forgotten
                            ? "Keep this path fix after all"
                            : "Stop using this path fix on this computer (Preferences ▸ Files lists them all)"
                        }
                        onClick={() => {
                          const store = useAppStore.getState();
                          if (forgotten) store.addVideoPrefixSwap(place.swap!);
                          else store.removeVideoPrefixSwap(place.swap!);
                        }}
                      >
                        {forgotten ? "Undo" : "Forget"}
                      </button>
                    </>
                  )}
                </div>
                <BrokenPath path={place.path} at={breaks[place.path]} />
              </li>
            );
          })}
          {near.length > 0 && (
            <li>
              <details className="group">
                <summary className="cursor-pointer list-none text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground">
                  <ChevronRight className="mr-0.5 inline h-3 w-3 transition-transform group-open:rotate-90" />
                  {VIA_LABELS["near-project"]} ({near.length} place{near.length === 1 ? "" : "s"})
                </summary>
                <p className="pt-1 text-muted-foreground">
                  The stored path, re-rooted on the project&apos;s folder and the ones above it. None of these exists:
                </p>
                <ul className="space-y-0.5 pt-1 text-muted-foreground">
                  {near.slice(0, 30).map((place) => (
                    <li key={place.path} className="break-all">
                      {shown(place.path)}
                    </li>
                  ))}
                  {near.length > 30 && <li>and {near.length - 30} more</li>}
                </ul>
              </details>
            </li>
          )}
        </ul>
      )}

      <form
        className="space-y-2 border-t border-border pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          tryIt();
        }}
      >
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Try a path fix</p>
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1.4fr)_auto] items-center gap-2">
          <label htmlFor="locate-old-prefix" className="text-muted-foreground">
            Replace
          </label>
          <input
            id="locate-old-prefix"
            value={oldPrefix}
            onChange={(e) => {
              setOldPrefix(e.target.value);
              setAttempt(null);
            }}
            spellCheck={false}
            placeholder="the start of the stored path"
            className="h-7 min-w-0 rounded-md border border-border bg-background px-2 outline-none focus:border-ring"
          />
          <label htmlFor="locate-new-prefix" className="text-muted-foreground">
            with
          </label>
          <input
            id="locate-new-prefix"
            value={newPrefix}
            onChange={(e) => {
              setNewPrefix(e.target.value);
              setAttempt(null);
            }}
            spellCheck={false}
            placeholder="a folder on this computer"
            className="h-7 min-w-0 rounded-md border border-border bg-background px-2 outline-none focus:border-ring"
          />
          <span className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!folder}
              title="Fill in the folder showing below"
              onClick={() => {
                if (!folder) return;
                setNewPrefix(toNativePath(folder));
                setAttempt(null);
              }}
            >
              Use Folder Below
            </Button>
            <Button type="submit" variant="outline" size="xs" disabled={!newPrefix.trim() || attempt?.state === "checking"}>
              Try
            </Button>
          </span>
        </div>
        {attempt?.state === "no-match" && (
          <p className="text-amber-300">The stored path doesn&apos;t start with “{oldPrefix}”, so there is nothing to replace.</p>
        )}
        {attempt?.state === "checking" && (
          <p className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            Looking…
          </p>
        )}
        {attempt?.state === "found" && attempt.path && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span className="min-w-0 break-all text-foreground">{shown(attempt.path)}</span>
            <Button
              type="button"
              size="xs"
              onClick={() => {
                const file = toBrowserPath(attempt.path!);
                onShow(parentPath(file), file);
              }}
            >
              Show It
            </Button>
          </p>
        )}
        {attempt?.state === "missing" && attempt.path && (
          <p className="flex items-start gap-2">
            <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
            <span className="min-w-0">
              <span className="text-muted-foreground">Not there: </span>
              <BrokenPath path={attempt.path} at={attempt.at} />
            </span>
          </p>
        )}
      </form>
    </div>
  );
}
