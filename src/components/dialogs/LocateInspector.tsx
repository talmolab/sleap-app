/**
 * The Locate window's details pane. For the selected file it shows, and by
 * default no more than:
 *
 * - a preview (a video's first frame, a `.slp`'s labeled frame);
 * - whether it looks like the video wanted, in one line, with what speaks
 *   against it spelled out;
 * - the project's other missing videos that moved the same way, and whether
 *   to locate them too.
 *
 * The full list of what was checked and the path fix itself (what is replaced
 * by what, editing it, remembering it) are behind disclosures.
 *
 * Nothing here changes the project: the pane reports what the user decided
 * (`onDecision`) and the window answers with it when the file is chosen.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  FileVideoCamera,
  Folder,
  FolderSearch,
  Loader2,
  Minus,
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
  evidenceSummary,
  matchEvidence,
  pathChangeBetween,
  swapTree,
  type MatchSignal,
  type SwapTreeNode,
  type Verdict,
} from "@/lib/locateExplain";
import { baseName } from "@/lib/remoteBrowser";
import { pickFolderMatches } from "@/lib/resolveVideos";
import { applyPrefixSwap, type VideoPrefixSwap } from "@/lib/videoPrefixSwaps";
import { canProbeVideo, probeVideo, type VideoProbe } from "@/lib/videoProbe";
import { cn } from "@/lib/utils";

/** What the user has decided about the selected file, for the window's answer. */
export interface LocateDecision {
  /** Native path of the file the decision is about. */
  path: string;
  /** The path fix to carry to the other missing videos; null for none. */
  swap: VideoPrefixSwap | null;
  applyToOthers: boolean;
  remember: boolean;
  /** How many other missing videos choosing the file also locates. */
  alsoFinds: number;
}

/** What the "other missing videos" part has worked out and the user has ticked. */
interface SwapState {
  swap: VideoPrefixSwap | null;
  applyToOthers: boolean;
  remember: boolean;
  /** Of the other missing videos the fix reaches, how many are there. */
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

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{children}</h3>;
}

/** A line that unfolds what is under it. */
function Disclosure({
  label,
  open,
  onToggle,
  children,
}: {
  label: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        className="-ml-1 flex max-w-full items-center gap-1 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={onToggle}
      >
        <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="min-w-0 truncate">{label}</span>
      </button>
      {open && <div className="pt-2">{children}</div>}
    </div>
  );
}

const VERDICT_STYLE: Record<Verdict, { icon: typeof CircleCheck; className: string }> = {
  same: { icon: CircleCheck, className: "text-emerald-400" },
  likely: { icon: CircleCheck, className: "text-sky-400" },
  unsure: { icon: CircleHelp, className: "text-amber-400" },
  different: { icon: CircleAlert, className: "text-red-400" },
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

/**
 * Whether the file looks like the video wanted: the verdict, the short reason
 * for it, and in full only what speaks against it. Everything checked is one
 * click away.
 */
function VerdictBlock({
  verdict,
  signals,
  probe,
  probeError,
}: {
  verdict: Verdict;
  signals: MatchSignal[];
  probe: "idle" | "checking" | "done" | "failed";
  probeError: string | null;
}) {
  const [showAll, setShowAll] = useState(false);
  const style = VERDICT_STYLE[verdict];
  const Icon = style.icon;
  const summary = evidenceSummary(signals);
  const against = signals.filter((s) => s.tone === "bad");
  return (
    <section className="space-y-2" aria-label="Is it the right file?">
      <p className="flex items-center gap-2 text-[13px] font-medium text-foreground" role="status">
        <Icon aria-hidden className={cn("h-4 w-4 shrink-0", style.className)} />
        {VERDICT_LABELS[verdict]}
      </p>
      {against.length > 0 && (
        <ul className="space-y-1.5 select-text">
          {against.map((s) => (
            <SignalRow key={s.id} signal={s} />
          ))}
        </ul>
      )}
      {summary && <p className="text-muted-foreground select-text">{summary}</p>}
      {probe === "checking" && (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          Checking its length and frame size…
        </p>
      )}
      {probe === "failed" && (
        <p className="text-muted-foreground [overflow-wrap:anywhere]">
          Its length and frame size couldn&apos;t be read{probeError ? `: ${probeError}` : "."}
        </p>
      )}
      <Disclosure label="What was checked" open={showAll} onToggle={() => setShowAll((v) => !v)}>
        <ul className="space-y-1.5 select-text">
          {signals.map((s) => (
            <SignalRow key={s.id} signal={s} />
          ))}
        </ul>
      </Disclosure>
    </section>
  );
}

/** Up to this many other videos are listed one per line; more are drawn as a tree. */
const FLAT_LIST_MAX = 6;

/** One leaf's state on disk: found, not there, or not checked yet. */
type Presence = boolean | undefined;

function TreeRows({ nodes, depth, presence }: { nodes: SwapTreeNode[]; depth: number; presence: (stored: string) => Presence }) {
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
                className={cn("min-w-0 truncate", isFile && here !== false ? "text-foreground" : "text-muted-foreground")}
                title={node.name}
              >
                {node.name}
              </span>
            </div>
            {node.children.length > 0 && (
              <ul>
                <TreeRows nodes={node.children} depth={depth + 1} presence={presence} />
              </ul>
            )}
          </li>
        );
      })}
    </>
  );
}

/**
 * What choosing `located` means for the project's other missing videos: the
 * path fix it implies (the start of the stored path replaced by where the
 * file is now) puts each of them somewhere, and they are looked for there.
 * Shows which were found and asks whether to locate them too. The fix itself
 * is a line that unfolds.
 */
function OtherVideos({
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
  /** The saved path fix that leads here, when one does. */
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
  const [showFix, setShowFix] = useState(false);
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
  // An edited fix only counts while it still leads to the file selected.
  const leadsHere = !swap || (() => {
    const moved = applyPrefixSwap(stored, swap.oldPrefix, swap.newPrefix);
    return moved !== null && samePath(moved, located);
  })();
  const usable = swap !== null && leadsHere;

  const outcomes = useMemo(() => (swap && usable ? applySwapToAll(swap, otherMissing) : []), [swap, usable, otherMissing]);
  const reachable = outcomes.filter((o): o is { stored: string; candidate: string } => o.candidate !== null);
  const outside = outcomes.length - reachable.length;

  // Look for each of the other videos where the fix puts it.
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

  const others = otherMissing.length;
  if (!swap) {
    // Another file name: nothing to carry over. Only worth saying when there are others.
    return others > 0 ? (
      <p className="text-muted-foreground">
        This file has another name than the project&apos;s, so the{" "}
        {others === 1 ? "other missing video isn't" : `other ${others} missing videos aren't`} looked for from it.
      </p>
    ) : null;
  }

  const presence = (s: string): Presence => {
    const candidate = reachable.find((o) => o.stored === s)?.candidate;
    return candidate ? exists[candidate] : undefined;
  };
  const tree = usable ? swapTree(swap, reachable.map((o) => o.stored)) : [];
  const fixLine = `${swap.oldPrefix || "a relative path"} → ${shown(swap.newPrefix)}`;

  return (
    <section className="space-y-2.5" aria-label="Other missing videos">
      {/* Only when this file's move says something about them: otherwise there is nothing to decide. */}
      {usable && reachable.length > 0 && (
        <>
          <SectionTitle>{others === 1 ? "The other missing video" : `The ${others} other missing videos`}</SectionTitle>
          {
            <>
              <p className={cn(found > 0 ? "text-foreground" : "text-muted-foreground")} role="status">
                {pending
                  ? "Looking for them where this file's move would put them…"
                  : found === 0
                    ? reachable.length === 1
                      ? "It isn't where this file's move would put it."
                      : "None is where this file's move would put it."
                    : found === reachable.length
                      ? reachable.length === 1
                        ? "Found too, moved the same way as this file."
                        : `All ${found} found too, moved the same way as this file.`
                      : `${found} of ${reachable.length} found too, moved the same way as this file.`}
              </p>
              <ul aria-label="The other missing videos, where the same move puts them">
                {reachable.length <= FLAT_LIST_MAX ? (
                  // A few: one line each, its folder and name. Many: the tree they form.
                  reachable.map((o) => {
                    const here = exists[o.candidate];
                    return (
                      <li key={o.stored} className="flex items-center gap-1.5 py-0.5">
                        {here === undefined ? (
                          <Loader2 aria-label="Checking" className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                        ) : here ? (
                          <Check aria-label="Found" className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        ) : (
                          <X aria-label="Not there" className="h-3.5 w-3.5 shrink-0 text-red-400" />
                        )}
                        <StartTruncate
                          text={shown(o.candidate)}
                          className={cn("min-w-0 flex-1", here === false ? "text-muted-foreground" : "text-foreground")}
                        />
                      </li>
                    );
                  })
                ) : (
                  <TreeRows nodes={tree} depth={0} presence={presence} />
                )}
              </ul>
              {found > 0 && (
                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-primary"
                    checked={applyToOthers}
                    onChange={(e) => setApplyToOthers(e.target.checked)}
                  />
                  <span>{found === 1 ? "Locate it too" : `Locate these ${found} too`}</span>
                </label>
              )}
            </>
          }
          {outside > 0 && (
            <p className="text-muted-foreground">
              {outside} more {outside === 1 ? "is" : "are"} stored somewhere else.
            </p>
          )}
        </>
      )}

      {!leadsHere && (
        <p className="flex items-start gap-2 text-amber-300">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>That path fix doesn&apos;t lead to the file selected, so it won&apos;t be used.</span>
        </p>
      )}

      <Disclosure
        label={<>Path fix: {fixLine}</>}
        open={showFix || editing}
        onToggle={() => {
          setShowFix(!(showFix || editing));
          setEditing(false);
        }}
      >
        {editing ? (
          <form
            className="space-y-2"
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
              setShowFix(true);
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
          <div className="space-y-2.5">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-1 select-text">
              <dt className="text-muted-foreground">was</dt>
              <dd className="text-muted-foreground" data-testid="path-change-old">
                {swap.oldPrefix ? <WrappingPath text={swap.oldPrefix} /> : <span className="italic">a relative path</span>}
              </dd>
              <dt className="text-muted-foreground">now</dt>
              <dd className="text-foreground" data-testid="path-change-new">
                <WrappingPath text={shown(swap.newPrefix)} />
              </dd>
            </dl>
            {usable && (
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-primary"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                <span>
                  Remember on this computer
                  <span className="block text-muted-foreground">
                    {remembered
                      ? "Already remembered from an earlier project."
                      : "Other projects stored under the same place then open without asking."}
                  </span>
                </span>
              </label>
            )}
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                setDraft({ oldPrefix: swap.oldPrefix, newPrefix: shown(swap.newPrefix) });
                setEditing(true);
              }}
            >
              Edit
            </Button>
          </div>
        )}
      </Disclosure>
    </section>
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
  entry: { name: string };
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

  // Said right under the picture: for locating a video it is the first thing to know.
  const slpNote = noFrames ? (
    <p className="flex items-start gap-2 text-amber-300" role="status">
      <CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span>This file holds labels but no frames (its videos are in other files), so it can&apos;t stand in for the video.</span>
    </p>
  ) : (
    <p className="text-muted-foreground">
      A SLEAP file can stand in for a video when it holds the frames. Choosing it asks which of its videos to use.
    </p>
  );

  return (
    <div className="space-y-5 p-4" data-testid="locate-inspector">
      {isSlp ? (
        <SlpPreviewView path={native} header={slpNote} onSummary={(s) => setSlpEmbedded(s.counts.embedded_videos)} />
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

      {!isSlp && <VerdictBlock verdict={verdict} signals={signals} probe={state} probeError={error} />}

      {!noFrames && (
        <OtherVideos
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
      <SectionTitle>Missing videos ({stored.length})</SectionTitle>
      <ul className="space-y-1.5 select-text">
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
              {/* Cut at the start: two videos of one name differ in their folders. */}
              <StartTruncate text={s} className="min-w-0 flex-1 text-foreground" />
            </li>
          );
        })}
        {stored.length > 200 && <li className="text-muted-foreground">and {stored.length - 200} more</li>}
      </ul>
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
        <p>Select a file to see it and how it compares with the video the project expects.</p>
      </div>
    );
  }
  return <FilePanel key={sel.path} request={request} path={sel.path} entry={sel.entry} onDecision={onDecision} />;
}
