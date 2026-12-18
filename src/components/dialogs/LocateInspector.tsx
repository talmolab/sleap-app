/**
 * The Locate window's details pane: what the selected file is, the evidence
 * that it is (or isn't) the video being looked for, and the path change that
 * choosing it implies, with where the project's other missing videos land
 * under that change.
 *
 * Nothing here changes the project: the pane reports what the user decided
 * (`onDecision`) and the window answers with it when the file is chosen.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CornerDownRight,
  FileVideoCamera,
  Folder,
  FolderSearch,
  Loader2,
  Minus,
  Pencil,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { SlpPreviewView } from "@/components/dialogs/SlpPreviewView";
import { StartTruncate, WrappingPath, type BrowserSelection } from "@/components/dialogs/RemoteFileBrowser";
import type { LocateRequest } from "@/stores/locateStore";
import { nativePathExists } from "@/lib/fsGrants";
import { findFilesNamed, isWindowsPath, toBrowserPath, toNativePath, typedFolder } from "@/lib/localBrowser";
import {
  VERDICT_LABELS,
  applySwapToAll,
  matchEvidence,
  pathChangeBetween,
  swapTree,
  type MatchSignal,
  type SwapTreeNode,
  type Verdict,
} from "@/lib/locateExplain";
import { KIND_LABELS, baseName, fileKind, formatModified, formatSize } from "@/lib/remoteBrowser";
import { pickFolderMatches } from "@/lib/resolveVideos";
import { applyPrefixSwap, type VideoPrefixSwap } from "@/lib/videoPrefixSwaps";
import { canProbeVideo, probeVideo, type VideoProbe } from "@/lib/videoProbe";
import { cn } from "@/lib/utils";

/** What the user has decided about the selected file, for the window's answer. */
export interface LocateDecision {
  /** Native path of the file the decision is about. */
  path: string;
  /** The path change to carry to the other missing videos; null for none. */
  swap: VideoPrefixSwap | null;
  applyToOthers: boolean;
  remember: boolean;
  /** How many other missing videos the change finds (checked on disk). */
  alsoFinds: number;
}

/** What the path change card has worked out and the user has ticked. */
interface SwapState {
  swap: VideoPrefixSwap | null;
  applyToOthers: boolean;
  remember: boolean;
  /** Of the other missing videos the change reaches, how many are there. */
  alsoFinds: number;
  /** How many it reaches at all. */
  reaches: number;
  /** Every one of them has been looked for. */
  settled: boolean;
}

/** A path as this computer spells it, whatever separators it was built with. */
const shown = (path: string) => toNativePath(toBrowserPath(path));

/** Whether two paths name the same file (case aside on Windows). */
function samePath(a: string, b: string): boolean {
  const na = a.replace(/\\/g, "/").replace(/\/+$/, "");
  const nb = b.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindowsPath(a) || isWindowsPath(b) ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
        <span className="flex-1" />
        {aside}
      </div>
      {children}
    </section>
  );
}

const VERDICT_STYLE: Record<Verdict, { icon: typeof CircleCheck; className: string }> = {
  same: { icon: CircleCheck, className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  likely: { icon: CircleCheck, className: "border-sky-500/30 bg-sky-500/10 text-sky-300" },
  unsure: { icon: CircleHelp, className: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  different: { icon: CircleAlert, className: "border-red-500/30 bg-red-500/10 text-red-300" },
};

function SignalRow({ signal }: { signal: MatchSignal }) {
  const Icon = signal.tone === "good" ? Check : signal.tone === "bad" ? X : Minus;
  return (
    <li className="flex items-start gap-2">
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 h-3.5 w-3.5 shrink-0",
          signal.tone === "good" ? "text-emerald-400" : signal.tone === "bad" ? "text-red-400" : "text-muted-foreground",
        )}
      />
      <span className={cn("min-w-0 break-words", signal.tone === "bad" ? "text-foreground" : "text-muted-foreground")}>
        <span className="sr-only">{signal.tone === "good" ? "For: " : signal.tone === "bad" ? "Against: " : "Neither way: "}</span>
        {signal.text}
      </span>
    </li>
  );
}

/** One leaf's state on disk: found, not there, or not checked yet. */
type Presence = boolean | undefined;

function TreeRows({
  nodes,
  depth,
  presence,
  thisStored,
}: {
  nodes: SwapTreeNode[];
  depth: number;
  presence: (stored: string) => Presence;
  thisStored: string;
}) {
  return (
    <>
      {nodes.map((node) => {
        const isFile = node.stored !== undefined;
        const here = isFile ? presence(node.stored!) : undefined;
        return (
          <li key={`${depth}:${node.name}`}>
            <div className="flex items-center gap-1.5 py-0.5" style={{ paddingLeft: depth * 14 }}>
              {isFile ? (
                here === undefined ? (
                  <Loader2 aria-label="Checking" className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                ) : here ? (
                  <Check aria-label="Found" className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <X aria-label="Not there" className="h-3.5 w-3.5 shrink-0 text-red-400" />
                )
              ) : (
                <Folder aria-hidden className="h-3.5 w-3.5 shrink-0 text-primary fill-primary/20" />
              )}
              <span
                className={cn(
                  "min-w-0 truncate",
                  isFile ? (here === false ? "text-muted-foreground line-through decoration-red-400/60" : "text-foreground") : "text-muted-foreground",
                )}
                title={node.name}
              >
                {node.name}
              </span>
              {isFile && node.stored === thisStored && (
                <span className="shrink-0 rounded-sm bg-primary/15 px-1.5 py-px text-[10px] font-medium text-primary">this video</span>
              )}
            </div>
            {node.children.length > 0 && (
              <ul>
                <TreeRows nodes={node.children} depth={depth + 1} presence={presence} thisStored={thisStored} />
              </ul>
            )}
          </li>
        );
      })}
    </>
  );
}

/**
 * The path change choosing `located` implies: what is replaced by what, the
 * missing videos under the new place as a tree (found or not), and whether to
 * carry it to them and keep it for later.
 */
function PathChangeCard({
  stored,
  located,
  otherMissing,
  remembered,
  cautious,
  onChange,
}: {
  stored: string;
  located: string;
  otherMissing: readonly string[];
  /** The saved path change that leads here, when one does. */
  remembered?: VideoPrefixSwap;
  /**
   * The file doesn't look like the video wanted: nothing is carried to other
   * videos or kept for later unless the user asks for it.
   */
  cautious: boolean;
  onChange: (state: SwapState) => void;
}) {
  const derived = useMemo(() => pathChangeBetween(stored, located), [stored, located]);
  const [edited, setEdited] = useState<VideoPrefixSwap | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ oldPrefix: "", newPrefix: "" });
  // What the user ticked, when they have; else yes, unless the file looks wrong.
  const [applyChoice, setApplyToOthers] = useState<boolean | null>(null);
  const [rememberChoice, setRemember] = useState<boolean | null>(null);
  const applyToOthers = applyChoice ?? !cautious;
  const remember = rememberChoice ?? !cautious;
  const [exists, setExists] = useState<Record<string, boolean>>({});

  // Only the two prefixes: this is what gets remembered and applied.
  const swap: VideoPrefixSwap | null = useMemo(
    () => edited ?? (derived ? { oldPrefix: derived.oldPrefix, newPrefix: derived.newPrefix } : null),
    [edited, derived],
  );
  // An edited change only counts while it still leads to the file selected.
  const leadsHere = !swap || (() => {
    const moved = applyPrefixSwap(stored, swap.oldPrefix, swap.newPrefix);
    return moved !== null && samePath(moved, located);
  })();
  const usable = swap !== null && leadsHere;

  const outcomes = useMemo(() => (swap && usable ? applySwapToAll(swap, otherMissing) : []), [swap, usable, otherMissing]);
  const reachable = outcomes.filter((o): o is { stored: string; candidate: string } => o.candidate !== null);
  const outside = outcomes.length - reachable.length;

  // Look for each of the other videos where the change puts it.
  const candidatesKey = reachable.map((o) => o.candidate).join("\n");
  useEffect(() => {
    let alive = true;
    for (const { candidate } of reachable) {
      void nativePathExists(shown(candidate)).then((found) => {
        if (alive) setExists((e) => (e[candidate] === found ? e : { ...e, [candidate]: found }));
      });
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidatesKey]);

  const found = reachable.filter((o) => exists[o.candidate] === true).length;
  const pending = reachable.some((o) => exists[o.candidate] === undefined);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    onChangeRef.current({
      swap: usable ? swap : null,
      applyToOthers: usable && applyToOthers,
      remember: usable && remember,
      alsoFinds: usable ? found : 0,
      reaches: usable ? reachable.length : 0,
      settled: !pending,
    });
  }, [usable, swap, applyToOthers, remember, found, pending, reachable.length]);

  if (!derived && !edited) {
    return (
      <Section title="Path change">
        <p className="text-muted-foreground">
          The file has another name than the project&apos;s, so only this video is located. A rename says nothing about
          where the others went.
        </p>
      </Section>
    );
  }

  const presence = (s: string): Presence => {
    if (s === stored) return true;
    const candidate = reachable.find((o) => o.stored === s)?.candidate;
    return candidate ? exists[candidate] : undefined;
  };
  const tree = swap && usable ? swapTree(swap, [stored, ...reachable.map((o) => o.stored)]) : [];

  return (
    <Section
      title="Path change"
      aside={
        !editing && (
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => {
              setDraft({ oldPrefix: swap?.oldPrefix ?? "", newPrefix: swap ? shown(swap.newPrefix) : "" });
              setEditing(true);
            }}
          >
            <Pencil className="h-3 w-3" />
            Edit
          </button>
        )
      }
    >
      {editing ? (
        <form
          className="space-y-2 rounded-md border border-border bg-background/60 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            setEdited({
              oldPrefix: draft.oldPrefix
                .trim()
                .replace(/^["']|["']$/g, "")
                .replace(/\\/g, "/")
                .replace(/\/+$/, ""),
              // Quotes come with a path copied from Explorer ("Copy as path").
              newPrefix: typedFolder(draft.newPrefix),
            });
            setEditing(false);
          }}
        >
          <label className="block space-y-1">
            <span className="text-muted-foreground">Replace this start of the stored paths</span>
            <input
              autoFocus
              value={draft.oldPrefix}
              onChange={(e) => setDraft((d) => ({ ...d, oldPrefix: e.target.value }))}
              spellCheck={false}
              className="h-7 w-full rounded-md border border-border bg-background px-2 outline-none focus:border-ring"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-muted-foreground">with this folder</span>
            <input
              value={draft.newPrefix}
              onChange={(e) => setDraft((d) => ({ ...d, newPrefix: e.target.value }))}
              spellCheck={false}
              className="h-7 w-full rounded-md border border-border bg-background px-2 outline-none focus:border-ring"
            />
          </label>
          <div className="flex items-center justify-end gap-2">
            {edited && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="mr-auto"
                onClick={() => {
                  setEdited(null);
                  setEditing(false);
                }}
              >
                Reset
              </Button>
            )}
            <Button type="button" variant="ghost" size="xs" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" size="xs">
              Apply
            </Button>
          </div>
        </form>
      ) : (
        swap && (
          <div className="rounded-md border border-border bg-background/60 p-2.5">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-1">
              <dt className="text-muted-foreground">was</dt>
              <dd className="text-muted-foreground line-through decoration-muted-foreground/50" data-testid="path-change-old">
                {swap.oldPrefix ? <WrappingPath text={swap.oldPrefix} /> : <span className="italic no-underline">a relative path</span>}
              </dd>
              <dt className="text-muted-foreground">now</dt>
              <dd className="font-medium text-foreground" data-testid="path-change-new">
                <WrappingPath text={shown(swap.newPrefix)} />
              </dd>
            </dl>
            {usable && tree.length > 0 && (
              <ul className="mt-2 border-t border-border pt-2" aria-label="Videos under the new place">
                <li className="flex items-center gap-1.5 pb-0.5 text-muted-foreground">
                  <CornerDownRight aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  <span>under it</span>
                </li>
                <TreeRows nodes={tree} depth={1} presence={presence} thisStored={stored} />
              </ul>
            )}
          </div>
        )
      )}

      {!editing && swap && !leadsHere && (
        <p className="flex items-start gap-2 text-amber-300">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            That change doesn&apos;t lead to the file selected, so it won&apos;t be used: only this video is located.
          </span>
        </p>
      )}

      {!editing && usable && remembered && (
        <p className="text-muted-foreground">
          This is a path change remembered on this computer from an earlier project (Preferences ▸ Files).
        </p>
      )}

      {!editing && usable && reachable.length > 0 && (
        <p className={cn(found > 0 ? "text-foreground" : "text-muted-foreground")} role="status">
          {pending
            ? "Checking the other missing videos…"
            : found === reachable.length
              ? `Finds ${reachable.length === 1 ? "the other missing video" : `all ${reachable.length} other missing videos`}.`
              : `Finds ${found} of ${reachable.length} other missing videos; ${reachable.length - found} still missing.`}
        </p>
      )}
      {!editing && usable && outside > 0 && (
        <p className="text-muted-foreground">
          {outside} other missing video{outside === 1 ? " is" : "s are"} stored somewhere else, so this change doesn&apos;t
          reach {outside === 1 ? "it" : "them"}.
        </p>
      )}

      {!editing && usable && (
        <div className="space-y-1.5 pt-0.5">
          {reachable.length > 0 && (
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5 accent-primary"
                checked={applyToOthers}
                onChange={(e) => setApplyToOthers(e.target.checked)}
              />
              <span>Also locate the other videos it finds</span>
            </label>
          )}
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 accent-primary"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>
              Remember it on this computer
              <span className="block text-muted-foreground">
                Other projects stored under the same place then open without asking.
              </span>
            </span>
          </label>
        </div>
      )}
    </Section>
  );
}

/** The selected video's first frame and what it holds. */
function useVideoProbe(nativePath: string | null): { probe: VideoProbe | null; state: "idle" | "checking" | "done" | "failed"; error: string | null } {
  const [result, setResult] = useState<{ path: string; probe: VideoProbe | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!nativePath) return;
    let alive = true;
    probeVideo(nativePath).then(
      (probe) => alive && setResult({ path: nativePath, probe, error: null }),
      (err) => alive && setResult({ path: nativePath, probe: null, error: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      alive = false;
    };
  }, [nativePath]);
  if (!nativePath) return { probe: null, state: "idle", error: null };
  if (!result || result.path !== nativePath) return { probe: null, state: "checking", error: null };
  return { probe: result.probe, state: result.probe ? "done" : "failed", error: result.error };
}

function FilePanel({
  request,
  path,
  entry,
  onDecision,
}: {
  request: LocateRequest;
  /** Browser path of the selected file. */
  path: string;
  entry: { name: string; size?: number; modified?: number };
  onDecision: (decision: LocateDecision) => void;
}) {
  const native = toNativePath(path);
  const stored = request.storedPath ?? request.names[0] ?? "";
  const isSlp = /\.slp$/i.test(entry.name);
  const probeable = !isSlp && canProbeVideo(entry.name);
  const { probe, state, error } = useVideoProbe(probeable ? native : null);
  const [swapState, setSwapState] = useState<SwapState | null>(null);
  // A `.slp` whose videos are all in other files has no frames to give.
  const [slpEmbedded, setSlpEmbedded] = useState<number | null>(null);
  const noFrames = isSlp && slpEmbedded === 0;

  const remembered = request.tried?.find((t) => t.via === "remembered" && samePath(t.path, native))?.swap;
  const otherMissing = request.otherMissing ?? [];

  const onDecisionRef = useRef(onDecision);
  onDecisionRef.current = onDecision;
  useEffect(() => {
    onDecisionRef.current({
      path: native,
      swap: swapState?.swap ?? null,
      applyToOthers: swapState?.applyToOthers ?? false,
      remember: swapState?.remember ?? false,
      alsoFinds: swapState?.applyToOthers ? swapState.alsoFinds : 0,
    });
  }, [native, swapState]);

  const { signals, verdict } = matchEvidence({
    stored,
    candidate: native,
    expected: request.expected,
    found: probe ?? undefined,
    siblings:
      swapState && swapState.settled && swapState.reaches > 0
        ? { found: swapState.alsoFinds, total: swapState.reaches }
        : undefined,
    remembered,
  });
  const style = VERDICT_STYLE[verdict];
  const VerdictIcon = style.icon;

  const facts = (
    <div className="space-y-1">
      <p className="font-medium text-foreground select-text [overflow-wrap:anywhere]">{entry.name}</p>
      <p className="text-muted-foreground select-text">
        {[
          KIND_LABELS[fileKind({ name: entry.name, isDir: false })],
          entry.size != null ? formatSize(entry.size) : null,
          entry.modified ? formatModified(entry.modified) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {probe && (probe.frames || probe.width) && (
        <p className="text-muted-foreground select-text">
          {[
            probe.frames ? `${probe.frames.toLocaleString()} frames` : null,
            probe.width && probe.height ? `${probe.width} × ${probe.height}` : null,
            probe.fps ? `${Math.round(probe.fps * 100) / 100} fps` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
    </div>
  );

  // Said right under the name: for locating a video it is the first thing to know.
  const slpNote = noFrames ? (
    <p className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-amber-300" role="status">
      <CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span>This file holds labels but no frames (its videos are in other files), so it can&apos;t stand in for the video.</span>
    </p>
  ) : (
    <p className="text-muted-foreground">
      A SLEAP file can stand in for a video when it holds the frames. Choosing it asks which of its videos to use.
    </p>
  );

  return (
    <div className="space-y-4 p-4" data-testid="locate-inspector">
      {isSlp ? (
        <SlpPreviewView
          path={native}
          header={
            <div className="space-y-3">
              {facts}
              {slpNote}
            </div>
          }
          onSummary={(s) => setSlpEmbedded(s.counts.embedded_videos)}
        />
      ) : (
        <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-md border border-border bg-black">
          {probe?.poster ? (
            <img src={probe.poster} alt="The video's first frame" className="h-full w-full object-contain" />
          ) : state === "checking" ? (
            <span className="inline-flex items-center gap-2 text-white/60">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Opening the video…
            </span>
          ) : (
            <FileVideoCamera aria-hidden className="h-10 w-10 text-white/25" />
          )}
        </div>
      )}

      {!isSlp && facts}

      {!isSlp && (
        <Section title="Is it the right file?">
          <div className={cn("flex items-center gap-2 rounded-md border px-2.5 py-1.5 font-medium", style.className)} role="status">
            <VerdictIcon aria-hidden className="h-4 w-4 shrink-0" />
            {VERDICT_LABELS[verdict]}
          </div>
          <ul className="space-y-1.5 select-text">
            {signals.map((s) => (
              <SignalRow key={s.id} signal={s} />
            ))}
            {state === "checking" && (
              <li className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                Checking its length and frame size…
              </li>
            )}
            {state === "failed" && (
              <li className="flex items-start gap-2 text-muted-foreground">
                <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">Its length and frame size couldn&apos;t be read{error ? `: ${error}` : "."}</span>
              </li>
            )}
            {!probeable && !request.expected?.frames && (
              <li className="flex items-start gap-2 text-muted-foreground">
                <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                The project stores nothing of this video to compare with.
              </li>
            )}
          </ul>
        </Section>
      )}

      {!noFrames && (
      <PathChangeCard
        // Edits belong to one file: a new selection starts from what its own paths say.
        key={native}
        stored={stored}
        located={native}
        otherMissing={otherMissing}
        remembered={remembered}
        cautious={verdict === "different"}
        onChange={setSwapState}
      />
      )}
    </div>
  );
}

/**
 * "Locate All Missing": what the folder showing would find, before it is
 * chosen. The search is the one choosing the folder runs.
 */
function FolderPanel({ request, folder }: { request: LocateRequest; folder: string | null }) {
  const [result, setResult] = useState<{ folder: string; found: Map<string, string>; truncated: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const names = request.names;
  const stored = request.otherMissing ?? names;
  const current = result && result.folder === folder ? result : null;

  const check = () => {
    if (!folder) return;
    const searched = folder;
    setBusy(searched);
    findFilesNamed([searched], names, { maxDepth: 10, maxEntries: 300_000, timeoutMs: 15_000 }).then(
      (r) => {
        const picks = pickFolderMatches(
          stored,
          r.matches.filter((m) => m.exact).map((m) => ({ path: toNativePath(m.path), wanted: m.wanted })),
        );
        setResult({ folder: searched, found: picks, truncated: r.truncated });
        setBusy((b) => (b === searched ? null : b));
      },
      () => setBusy((b) => (b === searched ? null : b)),
    );
  };

  const foundCount = current ? stored.filter((s) => current.found.has(s)).length : 0;
  return (
    <div className="space-y-4 p-4" data-testid="locate-inspector">
      <Section title={`Missing videos (${stored.length})`}>
        <ul className="space-y-1 select-text">
          {stored.slice(0, 200).map((s) => {
            const at = current?.found.get(s);
            return (
              <li key={s} className="flex items-start gap-2">
                {current ? (
                  at ? (
                    <Check aria-label="Found" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  ) : (
                    <X aria-label="Not found" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                  )
                ) : (
                  <Minus aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1">
                  {/* Cut at the start: two videos of one name differ in their folders. */}
                  <StartTruncate text={s} className="text-foreground" />
                  {at && <StartTruncate text={at} className="text-muted-foreground" />}
                </span>
              </li>
            );
          })}
          {stored.length > 200 && <li className="text-muted-foreground">and {stored.length - 200} more</li>}
        </ul>
      </Section>
      <div className="space-y-2">
        <Button variant="outline" size="xs" disabled={!folder || busy !== null} onClick={check}>
          {busy ? <Loader2 className="animate-spin" /> : <FolderSearch />}
          {busy ? "Looking…" : `See what “${folder ? baseName(folder) : "this folder"}” finds`}
        </Button>
        {current && (
          <p className={cn(foundCount > 0 ? "text-foreground" : "text-muted-foreground")} role="status">
            {foundCount === stored.length
              ? `Finds all ${stored.length}.`
              : `Finds ${foundCount} of ${stored.length}; ${stored.length - foundCount} still missing.`}
            {current.truncated && " It is a large folder, and the search stopped before it had looked everywhere."}
          </p>
        )}
        <p className="text-muted-foreground">
          Choosing a folder searches it and its subfolders for each name. Nothing changes until you choose.
        </p>
      </div>
    </div>
  );
}

/** The details pane of the Locate window, for `selection`. */
export function LocateInspector({
  request,
  selection,
  onDecision,
}: {
  request: LocateRequest;
  selection: BrowserSelection;
  onDecision: (decision: LocateDecision) => void;
}) {
  if (request.kind === "folder") return <FolderPanel request={request} folder={selection.selected?.entry.isDir ? selection.selected.path : selection.folder} />;
  const sel = selection.selected;
  if (!sel || sel.entry.isDir) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground" data-testid="locate-inspector">
        <FileVideoCamera aria-hidden className="h-8 w-8 opacity-40" />
        <p>Select a file to see what it holds and how it compares with the video the project expects.</p>
      </div>
    );
  }
  return <FilePanel key={sel.path} request={request} path={sel.path} entry={sel.entry} onDecision={onDecision} />;
}
