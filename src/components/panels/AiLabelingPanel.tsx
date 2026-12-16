/**
 * AI labeling: label frames with an AI app and review what it proposes. A
 * dropdown at the top picks the kind of labeling (AI_LABELING_MODES); the
 * first is Pose labeling, in the style of Keypoint Draft (arXiv 2612.13460).
 * The AI app works in its own chat (SLEAP can't type there, so the panel
 * offers the prompt to copy); the panel is where the user reviews and accepts.
 * Pose labeling:
 *
 *  - One line for the connection, with a way to set it up when it isn't.
 *  - Review, the frame on screen: each proposed animal with its keypoints,
 *    one row each — a checkbox (keep it), its name, and how sure the AI app
 *    is (a bar and the number, rose below the threshold). Unsure keypoints
 *    start unchecked; pointing at a row rings that keypoint on the video.
 *    Dragging a point on the video moves it in the proposal ("moved"; kept).
 *    Accept & next (A) places each animal's checked keypoints (unchecked ones
 *    stay unplaced, to place by hand; one with none checked is dropped) and
 *    goes to the next frame with proposals; Reject & next (X) drops them; ‹ ›
 *    move between those frames. A keypoint the AI app placed at a best guess
 *    but can't see is hidden (an eye-off at the end of its row, a dashed ring
 *    on the video): it is placed as not visible; clicking the eye flips it.
 *  - More (folded): the threshold, accepting every fully sure pose at once,
 *    the keypoint descriptions, and other suggestions.
 *
 * Two banners catch what labeling needs first: no skeleton (create one, or
 * copy the setup prompt so the AI app proposes one, shown here to accept) and,
 * once there is one, no unlabeled suggested frames (Generate 20 frames, or
 * pick them in Suggestions). The labeling prompt is offered only when neither
 * shows, with a checkbox (when the project has user labels) that lets the AI
 * app study a few of them as examples first. With no user labels yet, a
 * banner asks for a few first: in a trial on a fly project (PR 713), an
 * AI app's "sure" keypoints were wrong 27% of the time without examples
 * and 7% with five, so without them the unsure-first review steers the
 * wrong way. Poses made without examples say so in the review, and More's
 * "Accept N fully sure poses" leaves them out.
 *
 * Proposed keypoint descriptions show at the top until decided. While
 * the AI app is making requests, a line says it is working. Desktop only, like
 * the connector.
 */
import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Copy, Eye, EyeOff, Loader2, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isTauri } from "@/platform/index";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/notify";
import { saveTextFile } from "@/commands/fileCommands";
import { selfNamed } from "@/automation/clients";
import { findPrompt } from "@/automation/prompts";
import { useAppStore } from "@/stores/appStore";
import { activeClients, useAiConnectorStore } from "@/stores/aiConnectorStore";
import { openPreferences } from "@/stores/preferencesStore";
import {
  changeState,
  hiddenNodes,
  pendingInstances,
  pickedNodes,
  placedNodes,
  skeletonIsEmpty,
  unsureNodes,
  useAiChangeStore,
  type AiChange,
} from "@/stores/aiChangeStore";
import {
  hasProtocol,
  MAX_REFERENCE_FRAMES,
  protocolMarkdown,
  useLabelingProtocolStore,
  useSkeletonProtocol,
} from "@/stores/labelingProtocolStore";
import { acceptChange } from "@/components/dialogs/AiChangesDialog";
import { SegmentationLabeling } from "./AiSegmentationMode";
import {
  AI_LABELING_PANEL_ID,
  FRAMES_TO_GENERATE,
  decideFrameAndNext,
  generateFramesToLabel,
  goToFirstUnlabeledSuggestion,
  goToNeighbour,
  proposalsOn,
  reviewFrames,
} from "@/lib/aiReview";

export { AI_LABELING_PANEL_ID };


/** Copy a connector prompt's instructions, to paste into any AI app's chat. */
async function copyPrompt(name: string): Promise<void> {
  const p = findPrompt(name);
  if (!p) return;
  try {
    await navigator.clipboard.writeText(p.text({}));
    toast.success("Prompt copied", { description: "Paste it into your AI app's chat." });
  } catch {
    toast.error("Couldn't copy the prompt");
  }
}

function CopyPrompt({ name, children, primary }: { name: string; children: ReactNode; primary?: boolean }) {
  return (
    <Button variant={primary ? "default" : "subtle"} size="xs" className="gap-1" onClick={() => void copyPrompt(name)}>
      <Copy className="h-3 w-3" aria-hidden />
      {children}
    </Button>
  );
}

function Connection() {
  const enabled = useAiConnectorStore((s) => s.enabled);
  const activity = useAiConnectorStore((s) => s.activity);
  const app = activeClients(activity)[0];
  return (
    <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-2 text-xs" data-testid="ai-connection">
      <span className={cn("h-2 w-2 shrink-0 rounded-full", app ? "bg-emerald-500" : "bg-muted-foreground/40")} aria-hidden />
      <span className={cn(!app && "text-muted-foreground")}>{app ? `${app.label} connected` : enabled ? "No AI app connected" : "AI apps are off"}</span>
      {!app && (
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto h-6 px-1.5"
          onClick={() =>
            enabled ? useAiConnectorStore.getState().setConnectOpen(true) : openPreferences({ id: "privacy.aiConnector" })
          }
        >
          Set up
        </Button>
      )}
    </div>
  );
}

function ProtocolProposal({ c }: { c: AiChange }) {
  const p = c.protocol!;
  return (
    <div className="space-y-1 border-b border-border/60 px-2.5 py-2 text-xs" data-testid="ai-protocol-proposal">
      <div className="font-medium">Keypoint descriptions from {selfNamed(c.client)}</div>
      <dl className="space-y-0.5">
        {Object.entries(p.descriptions).map(([node, text]) => (
          <div key={node}>
            <dt className="inline font-medium">{node}: </dt>
            <dd className="inline text-muted-foreground">{text || "(remove)"}</dd>
          </div>
        ))}
        {p.notes !== undefined && (
          <div>
            <dt className="inline font-medium">Notes: </dt>
            <dd className="inline text-muted-foreground">{p.notes || "(clear)"}</dd>
          </div>
        )}
      </dl>
      <div className="flex gap-1">
        <Button size="xs" onClick={() => void acceptChange(c)}>
          Accept
        </Button>
        <Button variant="ghost" size="xs" onClick={() => useAiChangeStore.getState().reject(c.id)}>
          Reject
        </Button>
      </div>
    </div>
  );
}

function Banner({ testId, title, children }: { testId: string; title: string; children: ReactNode }) {
  return (
    <div className="m-2.5 space-y-1.5 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs" data-testid={testId}>
      <div className="flex items-center gap-1.5 font-medium">
        <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
        {title}
      </div>
      {children}
    </div>
  );
}

/** No skeleton yet: create one in SLEAP, or describe the animal to the AI app and it proposes one. */
function SkeletonBanner() {
  return (
    <Banner testId="ai-banner-skeleton" title="No skeleton yet">
      <p className="text-muted-foreground">
        The AI app needs to know which keypoints to place. Create a skeleton, or describe your animal to your AI app and it will propose one here for
        you to accept.
      </p>
      <div className="flex flex-wrap gap-1">
        <Button size="xs" onClick={() => useAppStore.getState().openPanel("skeleton")}>
          Create skeleton
        </Button>
        <CopyPrompt name="set-up-skeleton">Copy setup prompt</CopyPrompt>
      </div>
    </Banner>
  );
}

/** No unlabeled suggested frames: generate some, or pick them in Suggestions. */
function FramesBanner() {
  const labels = useAppStore((s) => s.labels);
  const [busy, setBusy] = useState(false);
  const videos = labels?.videos.length ?? 0;
  const generate = async () => {
    setBusy(true);
    try {
      const n = await generateFramesToLabel();
      if (n > 0) toast.success(`Added ${n} frame${n === 1 ? "" : "s"} to Suggestions`);
      else toast.info("No new frames to add");
    } catch (e) {
      toast.error("Couldn't generate frames", { description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Banner testId="ai-banner-frames" title="No frames to label">
      <p className="text-muted-foreground">
        The AI app labels the frames in Suggestions{labels?.suggestions.length ? ", and every one is labeled already" : ""}. Generate{" "}
        {FRAMES_TO_GENERATE} frames spread evenly {videos > 1 ? `over your ${videos} videos` : "over the video"}, or pick them yourself.
      </p>
      <div className="flex flex-wrap gap-1">
        <Button size="xs" disabled={busy} onClick={() => void generate()} data-testid="ai-generate-frames">
          {busy && <Loader2 className="h-3 w-3 animate-spin" />}
          Generate {FRAMES_TO_GENERATE} frames
        </Button>
        <Button variant="subtle" size="xs" onClick={() => useAppStore.getState().openPanel("suggestions")}>
          Open Suggestions
        </Button>
      </div>
    </Banner>
  );
}

/** A skeleton the AI app proposes, to accept or reject. */
function SkeletonProposal({ c }: { c: AiChange }) {
  const d = c.skeleton!;
  return (
    <div className="space-y-1 border-b border-border/60 px-2.5 py-2 text-xs" data-testid="ai-skeleton-proposal">
      <div className="font-medium">Skeleton from {selfNamed(c.client)}</div>
      <ol className="list-decimal space-y-0.5 pl-5">
        {d.nodes.map((n) => (
          <li key={n}>
            <span className="font-medium">{n}</span>
            {d.descriptions[n] && <span className="text-muted-foreground">: {d.descriptions[n]}</span>}
          </li>
        ))}
      </ol>
      {d.edges.length > 0 && <p className="text-muted-foreground">Edges: {d.edges.map(([a, b]) => `${a}–${b}`).join(", ")}</p>}
      {d.symmetries.length > 0 && <p className="text-muted-foreground">Left/right: {d.symmetries.map(([a, b]) => `${a} / ${b}`).join(", ")}</p>}
      {d.notes && <p className="text-muted-foreground">Notes: {d.notes}</p>}
      <div className="flex gap-1">
        <Button size="xs" onClick={() => void acceptChange(c)}>
          Accept
        </Button>
        <Button variant="ghost" size="xs" onClick={() => useAiChangeStore.getState().reject(c.id)}>
          Reject
        </Button>
      </div>
    </div>
  );
}

/** One proposed animal: its keypoints with checkboxes and confidence. */
function AnimalCard({ c, n }: { c: AiChange; n: number }) {
  const skeleton = useAppStore((s) => s.labels?.skeletons[0]);
  const threshold = useAiChangeStore((s) => s.threshold);
  const picks = useAiChangeStore((s) => s.picks);
  const hover = useAiChangeStore((s) => s.hover);
  const op = c.ops[0];
  if (op?.op !== "add_instance" || !skeleton) return null;
  const picked = new Set(pickedNodes(c, threshold, picks));
  const unsure = new Set(unsureNodes(c, threshold));
  const hidden = new Set(hiddenNodes(c));
  const store = useAiChangeStore.getState();
  const name = op.track ?? `Animal ${n}`;
  const placedCount = placedNodes(c).length;
  // All kept: ticked; none: unticked (Accept & next drops it); some: half-ticked.
  const all = picked.size > 0 && picked.size === placedCount;
  const some = picked.size > 0 && !all;

  return (
    <div className="space-y-1" data-testid="ai-animal">
      <div className="flex items-center gap-1.5">
        <input
          type="checkbox"
          className="h-3.5 w-3.5"
          checked={all}
          ref={(el) => {
            if (el) el.indeterminate = some;
          }}
          onChange={() => store.setAllPicked(c, !all)}
          aria-label={`Keep ${name}`}
          title={all ? "Unticked, the whole animal is dropped" : "Keep all its keypoints"}
          data-testid="ai-animal-keep"
        />
        <span className={cn("font-medium", picked.size === 0 && "text-muted-foreground line-through")}>{name}</span>
        <span className="min-w-0 truncate text-muted-foreground" title={c.reason}>
          {c.reason}
        </span>
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto h-5 w-5 shrink-0 p-0"
          aria-label={`Reject ${name}`}
          title="Reject this animal"
          onClick={() => store.reject(c.id)}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>
      <ul onMouseLeave={() => store.setHover(null)}>
        {skeleton.nodeNames.map((node) => {
          const v = op.nodes[node];
          if (v === undefined) {
            return (
              <li key={node} className="flex items-center gap-1.5 py-0.5 pl-5 text-muted-foreground/70">
                <span className="w-20 truncate">{node}</span>
                <span>not placed</span>
              </li>
            );
          }
          if (v === null) {
            return (
              <li key={node} className="flex items-center gap-1.5 py-0.5 pl-5 text-muted-foreground/70">
                <span className="w-20 truncate">{node}</span>
                <span>not visible</span>
              </li>
            );
          }
          const conf = c.confidence?.[node];
          const low = unsure.has(node);
          const moved = c.edited?.includes(node);
          const pointed = hover?.id === c.id && hover.node === node;
          return (
            <li
              key={node}
              className={cn("flex items-center gap-1.5 rounded py-0.5 hover:bg-muted/50", pointed && "bg-muted/60")}
              onMouseEnter={() => store.setHover({ id: c.id, node })}
              data-testid="ai-node"
            >
              <input
                type="checkbox"
                className="h-3.5 w-3.5"
                checked={picked.has(node)}
                onChange={(e) => store.setPicked(c, node, e.target.checked)}
                aria-label={`Keep ${node}`}
              />
              <span className={cn("w-20 truncate", !picked.has(node) && "text-muted-foreground")}>{node}</span>
              {moved ? (
                <span className="flex-1 text-right text-sky-400" title="You moved it; it will be placed where you put it">
                  moved
                </span>
              ) : conf !== undefined ? (
                <>
                  <span className="h-1.5 flex-1 overflow-hidden rounded bg-muted">
                    <span className={cn("block h-full", low ? "bg-rose-500" : "bg-orange-400")} style={{ width: `${Math.round(conf * 100)}%` }} />
                  </span>
                  <span className={cn("w-8 text-right tabular-nums", low ? "text-rose-400" : "text-muted-foreground")}>{conf.toFixed(2)}</span>
                </>
              ) : (
                <span className="flex-1 text-right text-muted-foreground">—</span>
              )}
              <button
                type="button"
                className={cn("shrink-0 rounded p-0.5 hover:bg-muted", hidden.has(node) ? "text-amber-500" : "text-muted-foreground/40 hover:text-muted-foreground")}
                onClick={() => store.setNodeHidden(c.id, node, !hidden.has(node))}
                aria-label={hidden.has(node) ? `${node} is hidden; make it visible` : `${node} is visible; mark it hidden`}
                aria-pressed={hidden.has(node)}
                title={
                  hidden.has(node)
                    ? "Hidden: a best guess at a part it can't see. Placed but marked not visible, so training leaves it out. Click to make it visible."
                    : "Visible. Click to mark it hidden (placed, but not visible)."
                }
                data-testid="ai-node-hidden"
              >
                {hidden.has(node) ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** How long after its last request an AI app counts as still working. */
const WORKING_MS = 45_000;

/** The AI app that made a request in the last WORKING_MS, re-checked every few seconds; null if none. */
function useWorkingApp(): string | null {
  const activity = useAiConnectorStore((s) => s.activity);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 3000);
    return () => clearInterval(t);
  }, []);
  const latest = Object.values(activity).sort((a, b) => b.lastSeen - a.lastSeen)[0];
  return latest && now - latest.lastSeen < WORKING_MS ? latest.label : null;
}

function Working({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-1.5 text-sky-400" data-testid="ai-working">
      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
      {label} is working…
    </div>
  );
}

/** Suggested frames with no user labels yet: what the labeling prompt works through. */
function unlabeledSuggestions(labels: NonNullable<ReturnType<typeof useAppStore.getState>["labels"]>): number {
  return labels.suggestions.filter((sf) => !(labels.find({ video: sf.video, frameIdx: sf.frameIdx })[0]?.userInstances.length ?? 0)).length;
}

/** Frames with user labels. */
function userLabeledFrames(labels: NonNullable<ReturnType<typeof useAppStore.getState>["labels"]>): number {
  return labels.labeledFrames.filter((lf) => lf.userInstances.length > 0).length;
}

/**
 * No user labels yet: ask for a few first. The AI app copies how the user
 * places keypoints from them, and without them its confidence is no guide.
 */
function LabelFirstNote() {
  return (
    <div className="space-y-1.5 rounded border border-amber-500/40 bg-amber-500/10 p-2" data-testid="ai-label-first">
      <div className="flex items-center gap-1.5 font-medium">
        <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
        Label 3–5 frames yourself first
      </div>
      <p className="text-muted-foreground">
        The AI app studies them to see exactly where you put each keypoint. Without them, its placements drift from yours and how sure it says it is
        tells you little about which keypoints are wrong.
      </p>
      <Button variant="subtle" size="xs" onClick={() => goToFirstUnlabeledSuggestion()} data-testid="ai-label-first-go">
        Go to a suggested frame
      </Button>
    </div>
  );
}

/** Whether the AI app may look at the user's labeled frames as examples (get_skeleton's reference_frames). */
function ShareExamples({ labeled }: { labeled: number }) {
  const on = useLabelingProtocolStore((s) => s.shareExamples);
  const shown = Math.min(labeled, MAX_REFERENCE_FRAMES);
  return (
    <label className="flex items-start gap-1.5" data-testid="ai-share-examples">
      <input
        type="checkbox"
        className="mt-0.5 h-3.5 w-3.5"
        checked={on}
        onChange={(e) => useLabelingProtocolStore.getState().setShareExamples(e.target.checked)}
      />
      <span>
        Use my labeled frames as examples
        <span className="block text-muted-foreground">
          {on ? (
            <>
              The AI app looks at{" "}
              {shown === labeled ? (labeled === 1 ? "your labeled frame" : `your ${labeled} labeled frames`) : `${shown} of your ${labeled} labeled frames`} to
              see how you place each keypoint.
            </>
          ) : (
            "Off: it goes by the keypoint names and descriptions alone, and how sure it says it is tells you little about which keypoints are wrong."
          )}
        </span>
      </span>
    </label>
  );
}

function Review() {
  const changes = useAiChangeStore((s) => s.changes);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // An edit can make a proposal outdated.
  useAppStore((s) => s.editSeq);
  const [busy, setBusy] = useState(false);
  const labels = useAppStore((s) => s.labels);
  const working = useWorkingApp();
  const frames = reviewFrames(changes);
  const here = proposalsOn(changes, video, frameIdx);

  if (frames.length === 0) {
    const toLabel = labels ? unlabeledSuggestions(labels) : 0;
    const labeled = labels ? userLabeledFrames(labels) : 0;
    return (
      <div className="space-y-2 px-2.5 py-3 text-xs" data-testid="ai-review-empty">
        {working && <Working label={working} />}
        <p className="font-medium">No poses to review</p>
        {toLabel === 0 || skeletonIsEmpty(labels) ? null : (
          <>
            <p className="text-muted-foreground">
              {toLabel} suggested frame{toLabel === 1 ? "" : "s"} to label. Copy the prompt into your AI app's chat; its poses show up here, one frame at a
              time.
            </p>
            {labeled > 0 ? <ShareExamples labeled={labeled} /> : <LabelFirstNote />}
            <CopyPrompt name="label-suggested-frames" primary>
              Copy labeling prompt
            </CopyPrompt>
          </>
        )}
      </div>
    );
  }

  const decide = async (action: "accept" | "reject") => {
    setBusy(true);
    try {
      await decideFrameAndNext(action);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 px-2.5 py-2 text-xs" data-testid="ai-review">
      {working && <Working label={working} />}
      <div className="flex items-center gap-1">
        <span className="font-medium">Frame {frameIdx}</span>
        <span className="text-muted-foreground" data-testid="ai-review-status">
          · {frames.length} frame{frames.length === 1 ? "" : "s"} to review
        </span>
        <Button variant="ghost" size="xs" className="ml-auto h-6 w-6 p-0" aria-label="Previous frame to review" onClick={() => goToNeighbour(-1)}>
          <ChevronLeft className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="xs" className="h-6 w-6 p-0" aria-label="Next frame to review" onClick={() => goToNeighbour(1)}>
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
      {here.length === 0 ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          No proposed poses on this frame.
          <Button variant="subtle" size="xs" onClick={() => goToNeighbour(1)}>
            Go to next
          </Button>
        </div>
      ) : (
        <>
          {here.some((c) => c.confidence && c.withExamples === false) && (
            <p className="flex items-start gap-1.5 text-muted-foreground" data-testid="ai-no-examples">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
              Made without your labeled frames as examples: check the ticked keypoints too, not just the unsure ones.
            </p>
          )}
          {here.map((c, i) => (
            <AnimalCard key={c.id} c={c} n={i + 1} />
          ))}
          <div className="flex gap-1 pt-1">
            <Button size="xs" disabled={busy} onClick={() => void decide("accept")} data-testid="ai-accept-next">
              Accept &amp; next <kbd className="ml-1 opacity-60">A</kbd>
            </Button>
            <Button variant="ghost" size="xs" disabled={busy} onClick={() => void decide("reject")} data-testid="ai-reject-next">
              Reject &amp; next <kbd className="ml-1 opacity-60">X</kbd>
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">Drag a point on the video to correct it. Unchecked keypoints stay unplaced.</p>
        </>
      )}
    </div>
  );
}

function Row({ title, status, children }: { title: string; status?: ReactNode; children?: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <span className="font-medium">{title}</span>
        {status !== undefined && <span className="ml-auto text-muted-foreground">{status}</span>}
      </div>
      {children}
    </div>
  );
}

function More() {
  const [open, setOpen] = useState(false);
  const skeleton = useAppStore((s) => s.skeleton);
  const protocol = useSkeletonProtocol(skeleton);
  const changes = useAiChangeStore((s) => s.changes);
  const threshold = useAiChangeStore((s) => s.threshold);
  const [busy, setBusy] = useState(false);
  const pending = pendingInstances(changes);
  const allSure = pending.filter((c) => c.confidence && unsureNodes(c, threshold).length === 0);
  // Without examples an AI app's "sure" says little, so those are reviewed frame by frame.
  const fullySure = allSure.filter((c) => c.withExamples !== false);
  const sureWithout = allSure.length - fullySure.length;
  const others = changes.filter((c) => c.kind !== "instance" && c.kind !== "protocol" && changeState(c) === "pending").length;
  const total = skeleton?.nodeNames.length ?? 0;
  const described = skeleton ? skeleton.nodeNames.filter((n) => protocol.nodes[n]).length : 0;

  const acceptAllSure = async () => {
    setBusy(true);
    let n = 0;
    try {
      for (const c of fullySure) if (await acceptChange(c)) n++;
    } finally {
      setBusy(false);
    }
    if (n > 0) toast.success(`Accepted ${n} pose${n === 1 ? "" : "s"}`, { description: "Each is its own Undo step." });
  };

  const exportMd = async () => {
    if (!skeleton) return;
    const base = (skeleton.name?.trim() || "skeleton").replace(/[^\w.-]+/g, "_");
    try {
      const saved = await saveTextFile(protocolMarkdown(skeleton, protocol), `${base}-labeling-protocol.md`, {
        name: "Markdown",
        ext: "md",
        mime: "text/markdown",
      });
      if (saved) toast.success("Labeling protocol exported", { description: saved });
    } catch (e) {
      toast.error("Couldn't export the labeling protocol", { description: (e as Error).message });
    }
  };

  const clear = () => {
    if (!skeleton) return;
    const before = protocol;
    useLabelingProtocolStore.getState().clear(skeleton);
    toast.info("Keypoint descriptions cleared", {
      action: { label: "Undo", onClick: () => useLabelingProtocolStore.getState().update(skeleton, before.nodes, before.notes) },
    });
  };

  return (
    <div className="border-t border-border/60 text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-1 px-2.5 py-2 text-muted-foreground hover:text-foreground"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        More
      </button>
      {open && (
        <div className="space-y-3 px-2.5 pb-3" data-testid="ai-more">
          <Row title="Unsure below" status={null}>
            <input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={threshold}
              onChange={(e) => useAiChangeStore.getState().setThreshold(Number(e.target.value))}
              className="h-6 w-16 rounded border border-border bg-transparent px-1"
              data-testid="ai-threshold"
              aria-label="Unsure below"
            />
            {fullySure.length > 0 && (
              <Button variant="subtle" size="xs" className="ml-1" disabled={busy} onClick={() => void acceptAllSure()} data-testid="ai-accept-sure">
                Accept {fullySure.length} fully sure pose{fullySure.length === 1 ? "" : "s"}
              </Button>
            )}
            {sureWithout > 0 && (
              <p className="text-muted-foreground" data-testid="ai-sure-without-examples">
                {sureWithout} fully sure pose{sureWithout === 1 ? " was" : "s were"} made without your labeled frames as examples; review{" "}
                {sureWithout === 1 ? "it" : "them"} frame by frame.
              </p>
            )}
          </Row>

          <Row title="Keypoint descriptions" status={skeleton ? `${described} of ${total}` : undefined}>
            <p className="text-muted-foreground">Where each keypoint goes. Every AI app follows them; kept for this skeleton.</p>
            <div className="flex flex-wrap gap-1">
              <CopyPrompt name="describe-keypoints">Copy prompt</CopyPrompt>
              {skeleton && hasProtocol(protocol) && (
                <>
                  <Button variant="subtle" size="xs" onClick={() => void exportMd()}>
                    Export as Markdown…
                  </Button>
                  <Button variant="subtle" size="xs" onClick={clear}>
                    Clear
                  </Button>
                </>
              )}
            </div>
          </Row>

          {others > 0 && (
            <button
              type="button"
              className="text-muted-foreground underline-offset-2 hover:underline"
              onClick={() => useAiChangeStore.getState().setOpen(true)}
            >
              {others} other suggestion{others === 1 ? "" : "s"} (tracks, deletions, frames)
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function AiLabelingPanel() {
  return <AiLabelingContent desktop={isTauri} />;
}

/** Pose labeling in the browser: AI apps connect through the desktop app. */
function PoseLabelingNeedsDesktop() {
  return (
    <p className="p-2.5 text-xs text-muted-foreground">
      AI-assisted pose labeling works with AI apps (Claude Desktop, Cursor, Codex and others) through the desktop app.
    </p>
  );
}

/** Pose labeling: the banners, proposals, frame-by-frame review and More (the panel's first mode). */
function PoseLabeling() {
  const labels = useAppStore((s) => s.labels);
  const changes = useAiChangeStore((s) => s.changes);
  // Adding nodes or suggestions changes what the banners say.
  useAppStore((s) => s.editSeq);
  const protocolProposals = changes.filter((c) => c.kind === "protocol" && changeState(c) === "pending");
  const skeletonProposals = changes.filter((c) => c.kind === "skeleton" && changeState(c) === "pending");
  const noSkeleton = skeletonIsEmpty(labels);
  const noFrames = !!labels && !noSkeleton && unlabeledSuggestions(labels) === 0 && reviewFrames(changes).length === 0;
  return (
    <>
      {noSkeleton && skeletonProposals.length === 0 && <SkeletonBanner />}
      {skeletonProposals.map((c) => (
        <SkeletonProposal key={c.id} c={c} />
      ))}
      {noFrames && <FramesBanner />}
      {protocolProposals.map((c) => (
        <ProtocolProposal key={c.id} c={c} />
      ))}
      <Review />
      <More />
    </>
  );
}

/** One kind of AI labeling the panel offers, picked in its dropdown. */
export interface AiLabelingMode {
  id: string;
  label: string;
  /** What the panel shows for it while a project is open. */
  Content: () => ReactNode;
}

/** The panel's modes, in dropdown order. Add a kind of AI labeling here with its own content. */
export const AI_LABELING_MODES: AiLabelingMode[] = [
  { id: "pose", label: "Pose labeling", Content: PoseLabeling },
  // Boxes → SAM → review (works in the browser too: SAM runs there on WebGPU).
  { id: "segmentation", label: "Segmentation (boxes → SAM)", Content: SegmentationLabeling },
];

/**
 * The panel's content. `desktop` (the default): pose labeling with an AI app
 * and its connection line; in the browser pose labeling says it needs the
 * desktop app, and the Segmentation mode works as on desktop.
 */
export function AiLabelingContent({ desktop = true }: { desktop?: boolean }) {
  const labels = useAppStore((s) => s.labels);
  const [modeId, setModeId] = useState(AI_LABELING_MODES[0].id);
  const mode = AI_LABELING_MODES.find((m) => m.id === modeId) ?? AI_LABELING_MODES[0];
  const Content = mode.id === "pose" && !desktop ? PoseLabelingNeedsDesktop : mode.Content;
  return (
    <div className="flex flex-col" data-testid="ai-labeling-panel">
      {desktop && mode.id === "pose" && <Connection />}
      <div className="border-b border-border/60 px-2.5 py-2">
        <Select value={mode.id} onValueChange={setModeId}>
          <SelectTrigger className="h-7 w-full text-xs" aria-label="Kind of AI labeling" data-testid="ai-labeling-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {AI_LABELING_MODES.map((m) => (
              <SelectItem key={m.id} value={m.id} className="text-xs">
                {m.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {labels ? <Content /> : <p className="p-2.5 text-xs text-muted-foreground">Open a project to label it with an AI app.</p>}
    </div>
  );
}
