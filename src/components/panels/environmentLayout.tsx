/**
 * Layout primitives shared by the Environment panel and its AI agents section.
 *
 * Every row is a label/value pair on a SHARED label column, so values line up
 * down the whole panel instead of starting wherever the preceding label
 * happened to end. Before this, rows nested themselves with ad-hoc indents and
 * packed version + status + badges + buttons into one line, which overflowed
 * at this panel's ~320px and left a ragged left edge.
 *
 * Every updatable component (SLEAP itself, uv, sleap-nn, sleap-io,
 * sleap-connect) reads the same way: a version string with an
 * {@link UpdateBadge} beside it, and an Update action that appears only when
 * there is something to update to.
 */

import type { ReactNode } from "react";
import { ExternalLink, Info, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { openExternal } from "@/lib/openExternal";
import { cn } from "@/lib/utils";

/** Width of the shared label column. Fits "Accelerator", the longest label. */
export const LABEL_COL = "w-[74px]";

/** One label/value row. Omit `label` to align content under the value column. */
export function Field({
  label,
  children,
  align = "center",
  className,
}: {
  label?: string;
  children: ReactNode;
  /** "start" for values that wrap to several lines (e.g. the extras boxes). */
  align?: "center" | "start";
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex gap-2 py-[3px]",
        align === "center" ? "items-center" : "items-start",
        className
      )}
    >
      <span
        className={cn(
          LABEL_COL,
          "shrink-0 text-[10px] text-muted-foreground",
          align === "start" && "pt-[3px]"
        )}
      >
        {label}
      </span>
      <div className="min-w-0 flex-1 text-xs">{children}</div>
    </div>
  );
}

/** Secondary text under a value — paths, device names, status sentences. */
export function Detail({
  children,
  title,
}: {
  children: ReactNode;
  title?: string;
}) {
  return (
    <div className="truncate text-[10px] text-muted-foreground" title={title}>
      {children}
    </div>
  );
}

/**
 * A titled block. `aside` sits opposite the title: links about the whole
 * section (docs, release notes) and its busy spinner.
 */
export function Section({
  title,
  aside,
  children,
  testId,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section data-testid={testId}>
      <div className="mb-0.5 flex items-center gap-2">
        <h4 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          {title}
        </h4>
        {aside && <div className="ml-auto flex items-center gap-2">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/** Action buttons on their own line, aligned under the value column. */
export function Actions({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-1 pt-1">
      <span className={cn(LABEL_COL, "shrink-0")} aria-hidden />
      {children}
    </div>
  );
}

/** Small info tooltip; used wherever a row needs a "why" it can't fit inline. */
export function Hint({
  children,
  label,
}: {
  children: ReactNode;
  /** Accessible name for the icon. */
  label?: string;
}) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Info
            className="h-3 w-3 shrink-0 cursor-help text-muted-foreground"
            aria-label={label}
          />
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64 whitespace-pre-line break-words text-left">
          {children}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * A visible link out of the panel ("Docs ↗", "Release notes ↗"). A tooltip
 * alone is not discoverable, so sections that have a guide show one of these.
 *
 * With `url` null it renders greyed, and its title says why. aria-disabled
 * rather than `disabled`: a disabled button swallows the hover that shows the
 * tooltip, and the tooltip is the only place that explains it.
 */
export function ExternalLinkButton({
  url,
  title,
  children,
}: {
  url: string | null;
  title: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        if (url) void openExternal(url);
      }}
      aria-disabled={!url}
      title={title}
      className={cn(
        "flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground transition-colors",
        url ? "hover:text-foreground" : "cursor-not-allowed opacity-50"
      )}
    >
      {children}
      <ExternalLink className="h-2.5 w-2.5" />
    </button>
  );
}

/** The release-notes icon that sits at the end of a version line. */
export function NotesIcon({ url, title }: { url: string; title: string }) {
  return (
    <button
      type="button"
      onClick={() => void openExternal(url)}
      title={title}
      aria-label={title}
      className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
    >
      <ExternalLink className="h-3 w-3" />
    </button>
  );
}

/** A small tag beside a version: build kind, "local build", "Pre-release". */
export function Tag({
  children,
  title,
  className,
}: {
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <Badge
      variant="secondary"
      className={cn(
        "h-4 shrink-0 rounded-sm px-1.5 py-0 text-[10px] font-normal",
        className
      )}
      title={title}
    >
      {children}
    </Badge>
  );
}

/** Where an updatable component stands. `null` = nothing to say (no badge). */
export type UpdateState =
  | { kind: "current" }
  /** Something newer is out. `label` overrides "↑ v{to}". */
  | { kind: "update"; to?: string | null; label?: string; title?: string }
  /** The selected channel's version is older (or not a branch): moving to it is a switch. */
  | { kind: "switch"; to?: string | null; label?: string; title?: string }
  | { kind: "checking" }
  | { kind: "failed"; reason: string }
  | { kind: "missing" }
  /**
   * The check couldn't run (offline, timed out, a branch lookup failed). Not
   * the same as "up to date": the Update action stays available.
   */
  | { kind: "unknown"; title?: string }
  /** Updated by something else (uv from Homebrew or pip); `title` says what to run. */
  | { kind: "external"; label: string; title: string }
  /** Nothing to report that the user can act on; `title` says why. */
  | { kind: "na"; title: string };

/** The tooltip on a "couldn't check" badge when the caller gives none. */
export const UNKNOWN_TITLE =
  "SLEAP couldn't check for a newer version (offline, or the check timed out). Update still works; Refresh checks again.";

const BADGE_TONE = {
  ok: "bg-green-500/10 text-green-500",
  update: "bg-orange-500/10 text-orange-500",
  switch: "bg-blue-500/10 text-blue-500",
  warn: "bg-amber-500/10 text-amber-500",
  muted: "bg-muted text-muted-foreground",
} as const;

/** The one status badge every updatable component shows beside its version. */
export function UpdateBadge({ state }: { state: UpdateState | null }) {
  if (!state) return null;
  switch (state.kind) {
    case "current":
      return <Tag className={BADGE_TONE.ok}>up to date</Tag>;
    // Arrows rather than "v1.2.4 available": the badge shares the value
    // column with the version and a Pre-release tag, and at the panel's
    // ~320px the longer wording pushed the version itself into an ellipsis.
    // ↑/↓ match the Update/Switch buttons' icons; the tooltip says it in words.
    case "update":
      return (
        <Tag
          className={BADGE_TONE.update}
          title={state.title ?? (state.to ? `v${state.to} is available` : undefined)}
        >
          {state.label ?? (state.to ? `↑ v${state.to}` : "update available")}
        </Tag>
      );
    case "switch":
      return (
        <Tag
          className={BADGE_TONE.switch}
          title={
            state.title ??
            (state.to
              ? `The selected channel's version, v${state.to}, is older than the one installed`
              : undefined)
          }
        >
          {state.label ?? (state.to ? `↓ v${state.to}` : "switch")}
        </Tag>
      );
    case "checking":
      return (
        <Tag className={BADGE_TONE.muted}>
          <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" />
          Checking...
        </Tag>
      );
    case "failed":
      return (
        <Tag className={BADGE_TONE.warn} title={state.reason}>
          Check failed
        </Tag>
      );
    case "missing":
      return <Tag className={BADGE_TONE.muted}>not installed</Tag>;
    case "unknown":
      return (
        <Tag className={BADGE_TONE.muted} title={state.title ?? UNKNOWN_TITLE}>
          couldn't check
        </Tag>
      );
    case "external":
      return (
        <Tag className={BADGE_TONE.muted} title={state.title}>
          {state.label}
        </Tag>
      );
    case "na":
      return (
        <Tag className={BADGE_TONE.muted} title={state.title}>
          not applicable
        </Tag>
      );
  }
}

/**
 * `v1.2.3 [tags…] [status] ↗`: the row every updatable component gets. The
 * version text truncates first, so the badge never falls off the edge.
 */
export function VersionLine({
  version,
  versionTitle,
  tags,
  state,
  notes,
  after,
}: {
  /** Already formatted ("v1.2.3", "abc1234"). Omitted when nothing is installed. */
  version?: ReactNode;
  versionTitle?: string;
  tags?: ReactNode;
  state: UpdateState | null;
  notes?: { url: string; title: string } | null;
  after?: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {version != null && (
        <span className="truncate" title={versionTitle}>
          {version}
        </span>
      )}
      {tags}
      <UpdateBadge state={state} />
      {notes && <NotesIcon url={notes.url} title={notes.title} />}
      {after}
    </span>
  );
}

/**
 * Tri-state `updateAvailable` to a badge state. `null` means the check
 * couldn't run, which the backend leaves unknown on purpose (so Update stays
 * usable): it is shown as "couldn't check", never as nothing, because no
 * badge next to a version reads as "nothing to do".
 */
export function stateFromFlag(
  updateAvailable: boolean | null | undefined,
  latestVersion?: string | null
): UpdateState {
  if (updateAvailable === true) return { kind: "update", to: latestVersion };
  if (updateAvailable === false) return { kind: "current" };
  return { kind: "unknown" };
}
