/**
 * Environment panel: the software SLEAP runs on, and AI agents.
 *
 * Each component (SLEAP itself, uv, sleap-nn, sleap-connect) is one line: its
 * version and ONE status, an Update button or "up to date". Its channel,
 * extras, paths and Reinstall are behind its name. "Update all" runs every
 * known update; installs go through environmentStore's queue, one at a time.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  CheckCircle2,
  XCircle,
  Loader2,
  RefreshCw,
  Download,
  RotateCw,
  ArrowUpCircle,
  ArrowDownCircle,
  ChevronRight,
  Settings,
} from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import {
  Actions,
  Detail,
  ExternalLinkButton,
  Field,
  Hint,
  Section,
  stateFromFlag,
  Tag,
  UNKNOWN_TITLE,
  UpdateBadge,
  VersionLine,
  type UpdateState,
} from "./environmentLayout";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { isTauri } from "../../platform/index";
import { openPreferences, usePreferencesStore } from "@/stores/preferencesStore";
import { isValueSetting } from "@/lib/settings/types";
import { updateSetting } from "@/lib/settings/pages/updates";
import { SearchSelect } from "@/components/preferences/SearchSelect";
import { AiConnectorSection } from "./AiConnectorSection";
import {
  classifyVersion,
  releaseNotesUrlFor,
  SLEAP_APP_RELEASES_URL,
  VERSION_KIND_LABEL,
} from "@/lib/version";
import { useDocsUrl } from "@/lib/docsUrl";
import { remoteComputeDocsUrl } from "@/components/connect/PairWorkerForm";
import {
  knownBranchCommit,
  useEnvironmentStore,
  type DetectionStatus,
  type InstallStatus,
} from "../../stores/environmentStore";
import type {
  AcceleratorInfo,
  SleapNnExtras,
  UvTool,
} from "../../platform/backend";
import {
  sleapNnImportError,
  summarizeAccelerator,
  type AcceleratorLevel,
} from "@/lib/accelerator";
import {
  tensorrtAvailability,
  toggleExtra,
  type ExtrasSelection,
} from "@/lib/extras";
import {
  comparePep440Versions,
  isPythonVersionCompatible,
  resolveSleapNnStatus,
  SLEAP_NN_PYTHON_SPEC,
} from "@/lib/sleapNnVersion";
import { MIN_SLEAP_CONNECT_VERSION } from "@/lib/workerCommand";
import { shortCommit } from "@/lib/devBranch";
import { cn } from "@/lib/utils";
import {
  checkUpdateCached,
  type PendingUpdate,
} from "@/lib/updateCheckCache";
import { useAppStore, type UpdateChannel } from "@/stores/appStore";
import { toast } from "@/lib/notify";
import { useAppUpdateStore } from "@/stores/appUpdateStore";

const SLEAP_NN_RELEASES_URL = "https://github.com/talmolab/sleap-nn/releases/tag";
const SLEAP_IO_RELEASES_URL = "https://github.com/talmolab/sleap-io/releases/tag";

/** What to do about a uv that a package manager installed (it can't self-update). */
const UV_PACKAGE_MANAGER_HINT =
  "Installed by a package manager, so it can't update itself — update it with `brew upgrade uv`, `pip install --upgrade uv`, or similar.";

/** A tool on its Dev channel: the commit installed, and whether its branch has moved on. */
function devVersion(
  tool: UvTool,
  branch: string,
  branchCommit: string | null
): { version: ReactNode; versionTitle: string; state: UpdateState | null } {
  const commit = tool.commit ? shortCommit(tool.commit) : "release";
  return {
    version: (
      <>
        {tool.version ? `v${tool.version} ` : ""}
        <span className="text-muted-foreground">@{commit}</span>
      </>
    ),
    versionTitle: tool.commit ?? "Installed from a release, not from a branch",
    state: branchCommit
      ? tool.updateAvailable
        ? {
            kind: "update",
            label: "newer commit",
            title: `${branch} is at ${branchCommit}`,
          }
        : { kind: "current" }
      : {
          kind: "unknown",
          title: `SLEAP couldn't look up the newest commit on ${branch}. Update still installs it; Refresh checks again.`,
        },
  };
}

const ACCELERATOR_DOT: Record<AcceleratorLevel, string> = {
  ok: "bg-green-500 shadow-[0_0_5px_0] shadow-green-500/70",
  warn: "bg-orange-500",
  none: "bg-muted-foreground/60",
  unknown: "bg-muted-foreground/60",
};

const ACCELERATOR_TEXT: Record<AcceleratorLevel, string> = {
  ok: "text-green-500",
  warn: "text-orange-500",
  none: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

/**
 * The "did my GPU actually get picked up?" light, plus the versions behind it.
 * Lives under sleap-nn because it's sleap-nn's own torch being asked (see
 * detectAccelerator) — which is the point: it answers whether THIS install can
 * train on the GPU, not merely whether the machine has one.
 */
function AcceleratorFields({
  info,
  status,
}: {
  info: AcceleratorInfo | null;
  status: DetectionStatus;
}) {
  if (status === "checking") {
    return (
      <Field label="Accelerator">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
          Checking...
        </span>
      </Field>
    );
  }
  if (!info) return null;

  const { level, label, rows, devices, platform, hint } =
    summarizeAccelerator(info);

  return (
    <>
      <Field label="Accelerator">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              ACCELERATOR_DOT[level]
            )}
          />
          <span
            className={cn("truncate", ACCELERATOR_TEXT[level])}
            title={platform ? `${label} — ${platform}` : label}
          >
            {label}
          </span>
          {hint && level !== "warn" && level !== "unknown" && <Hint>{hint}</Hint>}
        </span>
        {/* Something to fix: say what, in words that can be copied, not
            only in a tooltip (an "Unknown" with the reason hidden behind an
            icon is how a broken sleap-nn went unnoticed). */}
        {hint && (level === "warn" || level === "unknown") && (
          <p className="line-clamp-6 whitespace-pre-line break-words text-[10px] text-muted-foreground select-text" title={hint}>
            {hint}
          </p>
        )}
        {devices.map((device, i) => (
          <Detail key={i} title={device}>
            {device}
          </Detail>
        ))}
      </Field>
      {rows.map((row) => (
        <Field key={row.label} label={row.label}>
          <span className="truncate" title={row.value}>
            {row.value}
          </span>
        </Field>
      ))}
    </>
  );
}

/**
 * Optional-extras checkboxes for the installed sleap-nn (ONNX / TensorRT
 * export support).
 *
 * These are a DESIRED-state selection, not toggles that act immediately:
 * `uv tool install` replaces the whole tool env, so changing extras means a
 * full sleap-nn reinstall. Hence a single Apply that appears only once the
 * selection differs from what's installed, and hence unchecking removes an
 * extra (it simply isn't in the replacement env).
 */
function ExtrasField({
  extras,
  status,
  accelerator,
  installing,
  onApply,
}: {
  extras: SleapNnExtras | null;
  status: DetectionStatus;
  accelerator: AcceleratorInfo | null;
  installing: boolean;
  onApply: (want: {
    onnx: boolean;
    tensorrt: boolean;
    backbones?: boolean;
  }) => void;
}) {
  const [sel, setSel] = useState<ExtrasSelection | null>(null);

  // Re-seed from every probe result, so after an Apply (which refreshes) the
  // boxes show what actually landed rather than what was asked for.
  useEffect(() => {
    if (extras) {
      setSel({
        onnx: extras.onnx,
        tensorrt: extras.tensorrt,
        backbones: Boolean(extras.backbones),
      });
    }
  }, [extras]);

  if (status === "checking" && !extras) {
    return (
      <Field label="Extras">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
          Checking...
        </span>
      </Field>
    );
  }
  if (!extras || !sel) return null;

  const trt = tensorrtAvailability(extras, accelerator);
  const installedBackbones = Boolean(extras.backbones);
  const selectedBackbones = Boolean(sel.backbones);
  const dirty =
    sel.onnx !== extras.onnx ||
    sel.tensorrt !== extras.tensorrt ||
    selectedBackbones !== installedBackbones;

  const box = (
    checked: boolean,
    enabled: boolean,
    name: string,
    note: string | null,
    onChange: (v: boolean) => void
  ) => (
    <label
      className={cn(
        "flex items-center gap-1.5",
        enabled && !installing
          ? "cursor-pointer"
          : "cursor-not-allowed opacity-50"
      )}
    >
      <Checkbox
        className="h-3.5 w-3.5"
        checked={checked}
        disabled={installing || !enabled}
        onCheckedChange={(c) => onChange(c === true)}
      />
      {name}
      {note && <span className="text-[10px] text-muted-foreground">{note}</span>}
    </label>
  );

  return (
    <Field label="Extras" align="start">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          {box(sel.onnx, true, "ONNX", null, (v) =>
            setSel(toggleExtra(sel, "onnx", v))
          )}
          <Hint>
            Optional sleap-nn dependencies for model export (ONNX / TensorRT)
            and pretrained backbones (DETR / ViT). Applying reinstalls sleap-nn,
            because a uv tool install replaces the whole environment.
          </Hint>
        </div>
        {box(sel.tensorrt, trt.enabled, "TensorRT", trt.note, (v) =>
          setSel(toggleExtra(sel, "tensorrt", v))
        )}
        {box(
          selectedBackbones,
          true,
          "Pretrained backbones",
          "timm, transformers",
          (v) => setSel(toggleExtra(sel, "backbones", v))
        )}
        {extras.error ? (
          <Detail title={extras.error}>
            Couldn't check extras: {extras.error}
          </Detail>
        ) : dirty ? (
          <Button
            variant="outline"
            size="sm"
            className="h-5 self-start text-[10px]"
            onClick={() => onApply(sel)}
            disabled={installing}
            title="Reinstall sleap-nn with exactly these extras"
          >
            <Download className="mr-1 size-3" />
            Apply
          </Button>
        ) : (
          !extras.onnx && !installedBackbones && (
            <Detail>Optional: ONNX/TensorRT export and DETR/ViT backbones.</Detail>
          )
        )}
      </div>
    </Field>
  );
}

function InstallLog({
  lines,
  status,
  target,
  queued,
  onDismiss,
}: {
  lines: string[];
  status: InstallStatus;
  target: string | null;
  /** Installs waiting behind this one. */
  queued: number;
  onDismiss: () => void;
}) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "instant" });
  }, [lines.length]);

  if (status === "idle") return null;

  return (
    <div className="border border-border rounded mt-2">
      <div className="flex items-center gap-2 px-2 py-1 border-b border-border bg-muted/30">
        {status === "installing" && (
          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
        )}
        {status === "done" && (
          <CheckCircle2 className="h-3 w-3 text-green-500 shrink-0" />
        )}
        {status === "error" && (
          <XCircle className="h-3 w-3 text-red-500 shrink-0" />
        )}
        <span className="text-[10px] font-medium truncate">
          {status === "installing"
            ? `Installing ${target}...`
            : status === "done"
              ? `${target} installed`
              : `Failed to install ${target}`}
        </span>
        {queued > 0 && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {queued} more waiting
          </span>
        )}
        {status !== "installing" && queued === 0 && (
          <Button
            variant="ghost"
            size="icon"
            className="h-4 w-4 ml-auto"
            onClick={onDismiss}
            aria-label="Close the install log"
          >
            <XCircle className="h-3 w-3" />
          </Button>
        )}
      </div>
      <div className="max-h-32 overflow-auto p-1 text-[10px] leading-4 text-muted-foreground select-text">
        {lines.map((line, i) => (
          <div key={i}>{line}</div>
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Building blocks of a component's row
// ---------------------------------------------------------------------------

const BUTTON = "h-5 text-[10px]";

/** The Update action, the same for every component that has one. */
function UpdateButton({
  onClick,
  title,
  disabled = false,
  busy = false,
  busyLabel = "Updating...",
  downgrade = false,
}: {
  onClick: () => void;
  title: string;
  disabled?: boolean;
  busy?: boolean;
  /** What the button says while busy, e.g. a download's progress. */
  busyLabel?: string;
  /** The target is older than what's installed: it's a switch, not an update. */
  downgrade?: boolean;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={BUTTON}
      onClick={onClick}
      disabled={disabled || busy}
      title={title}
    >
      {busy ? (
        <Loader2 className="mr-1 size-3 animate-spin" />
      ) : downgrade ? (
        <ArrowDownCircle className="mr-1 size-3" />
      ) : (
        <ArrowUpCircle className="mr-1 size-3" />
      )}
      {busy ? busyLabel : downgrade ? "Switch" : "Update"}
    </Button>
  );
}

function ActionButton({
  onClick,
  title,
  icon: Icon,
  children,
  variant = "outline",
}: {
  onClick: () => void;
  title?: string;
  icon: typeof Download;
  children: ReactNode;
  variant?: "outline" | "ghost";
}) {
  return (
    <Button variant={variant} size="sm" className={BUTTON} onClick={onClick} title={title}>
      <Icon className="mr-1 size-3" />
      {children}
    </Button>
  );
}

/** Where a component's install stands in the queue (environmentStore's QUEUED_ACTIONS). */
type Busy = "running" | "queued" | null;

function useBusy(component: string): Busy {
  return useEnvironmentStore((s) =>
    s.installRunning === component
      ? "running"
      : s.installQueue.some((q) => q.component === component)
        ? "queued"
        : null
  );
}

/** Replaces a component's action while its install runs or waits its turn. */
function BusyStatus({ busy, running = "Updating..." }: { busy: Exclude<Busy, null>; running?: string }) {
  if (busy === "queued") {
    return (
      <Tag
        className="bg-muted text-muted-foreground"
        title="Waits for the install before it to finish, then starts by itself"
      >
        Waiting
      </Tag>
    );
  }
  return (
    <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
      <Loader2 className="size-3 animate-spin" />
      {running}
    </span>
  );
}

/** "↑ v1.2.4" / "↓ v0.3.5" after the version: what Update or Switch would install. */
function TargetNote({ state }: { state: UpdateState | null }) {
  if (state?.kind === "update" && (state.to || state.label)) {
    return (
      <span
        className="shrink-0 truncate text-[10px] text-orange-500"
        title={state.title ?? (state.to ? `v${state.to} is available` : undefined)}
      >
        {state.label ?? `↑ v${state.to}`}
      </span>
    );
  }
  if (state?.kind === "switch") {
    return (
      <span
        className="shrink-0 truncate text-[10px] text-blue-500"
        title={
          state.title ??
          (state.to
            ? `The selected channel's version, v${state.to}, is older than the one installed`
            : undefined)
        }
      >
        {state.label ?? (state.to ? `↓ v${state.to}` : "switch")}
      </span>
    );
  }
  return null;
}

/**
 * One component (SLEAP, uv, sleap-nn, sleap-connect): a line with its name,
 * version and ONE status (an Update button, or "up to date" when there is
 * nothing to update to), and everything else (channel, extras, paths,
 * Reinstall) behind the name, folded away until asked for.
 */
function ComponentRow({
  name,
  testId,
  version,
  versionTitle,
  note,
  status,
  children,
}: {
  name: string;
  testId: string;
  version: ReactNode;
  versionTitle?: string;
  note?: ReactNode;
  status: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section data-testid={testId} className="border-b border-border/50 last:border-b-0">
      <div className="flex min-h-7 items-center gap-1.5 py-0.5">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          title={open ? `Hide ${name} details` : `Show ${name} details`}
          className="flex w-[100px] shrink-0 items-center gap-1 text-left text-xs font-medium text-foreground"
        >
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
          <span className="truncate">{name}</span>
        </button>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs select-text">
          <span className="truncate" title={versionTitle}>
            {version}
          </span>
          {note}
        </span>
        <div className="flex shrink-0 items-center gap-1">{status}</div>
      </div>
      {open && <div className="pb-2 pl-4">{children}</div>}
    </section>
  );
}

function NotInstalled() {
  return <span className="text-muted-foreground">Not installed</span>;
}

/**
 * A select for one Preferences setting (a channel or a branch), changed the
 * same way as its Preferences row (`applySetting`: same locks, same saving).
 * Renders nothing while its row would be hidden there (a branch off Dev).
 */
function SettingSelect({ id, label, testId }: { id: string; label: string; testId?: string }) {
  const found = updateSetting(id);
  const def = found && isValueSetting(found) ? found : null;
  const value = useSyncExternalStore(
    useCallback((cb: () => void) => def?.subscribe(cb) ?? (() => {}), [def]),
    () => (def ? def.get() : undefined)
  );
  // A branch list is looked up when its row appears, like in Preferences.
  useEffect(() => {
    def?.onShow?.();
  }, [def]);
  // Branch options come from here; re-read them when a lookup lands.
  useEnvironmentStore((s) => s.devBranches);
  useEnvironmentStore((s) => s.installStatus);

  if (!def || def.control.kind !== "select" || def.hidden?.()) return null;
  const options =
    typeof def.control.options === "function" ? def.control.options() : def.control.options;
  const locked = def.locked?.() ?? null;
  const note = def.note?.() ?? null;
  const change = (v: string) => void usePreferencesStore.getState().applySetting(id, v);

  return (
    <Field label={label} align={note ? "start" : "center"}>
      <div title={locked ?? undefined} data-testid={testId} data-value={String(value ?? "")}>
        {def.control.search ? (
          <SearchSelect
            label={label}
            value={String(value ?? "")}
            options={options}
            disabled={!!locked}
            onChange={change}
          />
        ) : (
          <Select value={String(value ?? "")} onValueChange={change} disabled={!!locked}>
            <SelectTrigger size="sm" className="h-6 w-full max-w-[13rem] text-[11px]" aria-label={label}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((o) => (
                <SelectItem key={o.value} value={o.value} className="text-xs">
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      {note && <Detail title={note}>{note}</Detail>}
    </Field>
  );
}

/** Preferences ▸ Updates & environment ▸ Auto-update, as a checkbox. */
function AutoUpdateCheckbox() {
  const mode = useAppStore((s) => s.appInstallMode);
  return (
    <label
      className="flex cursor-pointer items-center gap-1.5 pt-1.5 text-[11px]"
      data-testid="auto-update"
    >
      <Checkbox
        className="h-3.5 w-3.5"
        checked={mode === "onQuit"}
        onCheckedChange={(c) =>
          void usePreferencesStore
            .getState()
            .applySetting("updates.appInstall", c === true ? "onQuit" : "notify")
        }
      />
      Auto-update SLEAP
      <Hint label="About auto-update">
        Downloads new versions of SLEAP in the background and installs them
        when you quit. Never while SLEAP is open. sleap-nn and the other
        tools update only when you ask.
      </Hint>
    </label>
  );
}

// ---------------------------------------------------------------------------
// sleap-app self-update
// ---------------------------------------------------------------------------

// Base (major.minor.patch) comparison only -- ignores pre-release/build
// metadata, since that's all that's needed to tell whether switching
// channels would move to an older release, to pick the right icon/wording.
// Not a full semver comparator.
export function parseBaseVersion(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version
    .split(/[-+]/)[0]
    .split(".")
    .map((n) => Number(n) || 0);
  return [major, minor, patch];
}

export function isOlderVersion(target: string, current: string): boolean {
  const t = parseBaseVersion(target);
  const c = parseBaseVersion(current);
  for (let i = 0; i < 3; i++) {
    if (t[i] !== c[i]) return t[i] < c[i];
  }
  return false;
}

// Whether this is an unpackaged `tauri:dev` run — checking still works (it's
// just a network call + version compare), but there's no installer for an
// update to swap, so Update is never offered. Entirely orthogonal to the
// "Dev" UPDATE CHANNEL, which is a normal PACKAGED build, just one built off a
// branch instead of a tagged release — hence the distinct "local build" label
// rather than reusing the word "dev" for both.
const isLocalBuild = import.meta.env.DEV;

/**
 * Release-notes link for the INSTALLED build: a URL when it has notes of its
 * own, otherwise null and the tooltip says why the button is greyed out.
 *
 * Only stable and pre-release ("latest") builds are a published GitHub Release
 * with real notes. A dev build's rolling `dev` release describes no particular
 * build, and a local build's version is just whatever package.json on `main`
 * says -- it would link the notes of a release this tree is not. Exported for
 * tests: `isLocalBuild` is always truthy under `bun test`, so the panel itself
 * can only exercise the local-build branch.
 */
export function installedReleaseNotes(
  version: string,
  localBuild: boolean,
): { url: string | null; title: string } {
  if (localBuild) {
    return {
      url: null,
      title:
        "Running from source (tauri:dev) — this isn't a published release, so it has no release notes.",
    };
  }
  const url = releaseNotesUrlFor(version);
  return url
    ? { url, title: `View release notes for v${version}` }
    : {
        url: null,
        title:
          "Dev builds are built from a branch and have no release notes of their own.",
      };
}

/**
 * The desktop app's own update: its version, whether the selected update
 * channel has another one (via the check_update/download_update commands —
 * see src-tauri/src/update_channels.rs — the same ones App.tsx's startup
 * check uses), and the actions on it. Update only downloads; the update
 * installs when SLEAP quits, or on an explicit Restart now (appUpdateStore.ts).
 *
 * A hook rather than state inside the SLEAP row because the panel's Update all
 * needs the same answer.
 */
function useAppUpdate() {
  const [version, setVersion] = useState<string | null>(null);
  const [pendingUpdate, setPendingUpdate] = useState<PendingUpdate | null>(null);
  // Shared with the startup notice, so a download it started shows here too.
  const downloading = useAppUpdateStore((s) => s.downloading);
  const progress = useAppUpdateStore((s) => s.progress);
  const ready = useAppUpdateStore((s) => s.ready);
  const installing = usePreferencesStore((s) => s.appUpdateInstalling);
  const [checking, setChecking] = useState(false);
  // Why the last check failed, or null if it didn't. A check that fails has
  // to SAY so, with a Retry: it used to only console.warn.
  const [checkError, setCheckError] = useState<string | null>(null);
  const channel = useAppStore((s) => s.updateChannel);
  const branch = useAppStore((s) => s.updateBranch);

  // Guards against a stale response from an earlier channel overwriting a
  // fresher one: check_update's requests can resolve out of order, so only
  // the response matching the most recently STARTED request is applied.
  const requestIdRef = useRef(0);

  // Through checkUpdateCached (src/lib/updateCheckCache.ts), so reopening the
  // panel doesn't re-hit the GitHub API on every visit.
  //
  // allowDowngrade: true because this check is for the channel the user has
  // selected -- it should report that channel's actual current version even if
  // it's older than what's running (e.g. switching off a `dev` build back to
  // `stable`), not just "nothing newer here".
  const runCheck = useCallback(async (ch: UpdateChannel, br: string, force = false) => {
    const requestId = ++requestIdRef.current;
    setChecking(true);
    setPendingUpdate(null);
    setCheckError(null);
    try {
      const update = await checkUpdateCached(ch, {
        force,
        allowDowngrade: true,
        branch: br,
      });
      if (requestIdRef.current !== requestId) return; // superseded — drop it
      setPendingUpdate(update);
      // The allowDowngrade check above never feeds the ambient "something
      // newer is out" badge (see updateCheckCache.ts) -- fire the plain strict
      // check too so App.tsx's badge stays current. Fire-and-forget.
      if (ch === "stable" || ch === "latest") {
        void checkUpdateCached(ch, { force }).catch(() => {});
      }
    } catch (err) {
      if (requestIdRef.current !== requestId) return;
      console.warn("[env] App update check failed:", err);
      setCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestIdRef.current === requestId) setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    (async () => {
      try {
        const { getVersion } = await import("@tauri-apps/api/app");
        const v = await getVersion();
        if (!active) return;
        setVersion(v);
        // Only build-dev.yml's dev-channel builds carry a "+run.sha" build
        // metadata suffix. Correct updateChannel's hardcoded "stable" default
        // to match, but only before the user has ever picked a channel.
        if (
          !useAppStore.getState().updateChannelExplicitlySet &&
          v.includes("+")
        ) {
          useAppStore.setState((state) => {
            state.updateChannel = "dev";
          });
        }
      } catch (err) {
        console.warn("[env] Failed to read app version:", err);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    void runCheck(channel, branch);
  }, [channel, branch, runCheck]);

  // An update downloaded before this window (or this panel) opened.
  useEffect(() => {
    if (!isTauri) return;
    void useAppUpdateStore.getState().init();
  }, []);

  const reportUpdateError = (err: unknown) => {
    console.error("[env] App update failed:", err);
    toast.error("Update failed", {
      description: err instanceof Error ? err.message : String(err),
    });
    // Forced: download_update's own rejection (e.g. a newer version landed on
    // this channel since we last checked) means the cached result is stale.
    void runCheck(channel, branch, true);
  };

  // Downloads only: SLEAP stays open, and the update installs when it quits.
  const download = async () => {
    if (!pendingUpdate) return;
    try {
      // Pinned to the exact version shown: download_update refuses if a newer
      // release landed on this channel in the meantime. allowDowngrade must
      // match the runCheck call that produced pendingUpdate.
      await useAppUpdateStore.getState().download({
        channel,
        branch,
        version: pendingUpdate.version,
        allowDowngrade: true,
      });
    } catch (err) {
      reportUpdateError(err);
    }
  };

  const restart = async () => {
    try {
      await useAppUpdateStore.getState().restartNow();
    } catch (err) {
      reportUpdateError(err);
    }
  };

  const latestVersion = pendingUpdate?.version ?? version;
  const updateAvailable = !!pendingUpdate;
  // With allowDowngrade, "available" can mean this channel's version is OLDER
  // than what's running -- that's a switch, not an update.
  const isSwitchDowngrade =
    updateAvailable && !!version && !!latestVersion && isOlderVersion(latestVersion, version);

  const localBuildTitle = (why: string) =>
    `Running via \`tauri:dev\` (unpackaged) — there is no installer to apply an update to, so this check is informational only. ${why}`;
  // A downloaded update outranks whatever the channel check says: it is what
  // installs when SLEAP quits.
  const state: UpdateState = ready
    ? {
        kind: "update",
        to: ready,
        label: `v${ready} ready`,
        title: `v${ready} is downloaded. It installs when you quit SLEAP.`,
      }
    : checking
      ? { kind: "checking" }
      : checkError
        ? isLocalBuild
          ? { kind: "na", title: localBuildTitle(`It did not complete: ${checkError}`) }
          : { kind: "failed", reason: checkError }
        : updateAvailable
          ? isLocalBuild
            ? { kind: "na", title: localBuildTitle(`This channel has v${latestVersion}.`) }
            : isSwitchDowngrade
              ? { kind: "switch", to: latestVersion }
              : { kind: "update", to: latestVersion }
          : { kind: "current" };

  return {
    version,
    latestVersion,
    channel,
    branch,
    checking,
    checkError,
    downloading,
    progress,
    ready,
    installing,
    isSwitchDowngrade,
    state,
    /** A plain update (not a switch, not yet downloaded) that Update all may start. */
    canUpdate: !ready && !downloading && !installing && state.kind === "update",
    download,
    restart,
    retry: () => void runCheck(channel, branch, true),
  };
}

type AppUpdate = ReturnType<typeof useAppUpdate>;

/** SLEAP's own row: its version, one action, and channel / build / notes folded away. */
function AppRow({ app }: { app: AppUpdate }) {
  const { version, latestVersion, state, ready, downloading, progress, installing } = app;
  const installedNotes = version ? installedReleaseNotes(version, !!isLocalBuild) : null;
  // Dev-channel builds live under one rolling `dev` release, and a local
  // build has nothing to apply: neither has a page for the target version.
  const targetNotes =
    state.kind === "update" && !ready && app.channel !== "dev" && !isLocalBuild && latestVersion
      ? `${SLEAP_APP_RELEASES_URL}/v${latestVersion}`
      : null;
  const kind = version ? classifyVersion(version) : null;

  const status = ready ? (
    <Button
      variant="outline"
      size="sm"
      className={BUTTON}
      onClick={() => void app.restart()}
      disabled={installing}
      title={`v${ready} is downloaded and installs when you quit SLEAP. Restart now to install it at once.`}
    >
      {installing ? (
        <Loader2 className="mr-1 size-3 animate-spin" />
      ) : (
        <RotateCw className="mr-1 size-3" />
      )}
      {installing ? "Restarting..." : "Restart now"}
    </Button>
  ) : downloading ? (
    <BusyStatus
      busy="running"
      running={`Downloading...${progress !== null ? ` ${progress}%` : ""}`}
    />
  ) : isLocalBuild ? (
    // Run from source: nothing the check says can be installed here, so the
    // row names the reason instead of an "up to date" or an Update. The
    // check's own result stays in the tooltip for whoever debugs it.
    <Tag
      className="bg-muted text-muted-foreground"
      title={
        state.kind === "na"
          ? state.title
          : "Running via `tauri:dev` (unpackaged): there is no installer to apply an update to, so SLEAP doesn't update itself here. Run `bun run tauri:build` to install one."
      }
    >
      local build
    </Tag>
  ) : state.kind === "update" || state.kind === "switch" ? (
    <UpdateButton
      onClick={() => void app.download()}
      downgrade={state.kind === "switch"}
      title={
        state.kind === "switch"
          ? `Download v${latestVersion} (this channel's current version, older than what's running). It installs when you quit SLEAP.`
          : `Download v${latestVersion}. It installs when you quit SLEAP.`
      }
    />
  ) : state.kind === "failed" ? (
    <>
      <UpdateBadge state={state} />
      <button
        type="button"
        onClick={app.retry}
        className="shrink-0 text-[10px] text-amber-500 underline underline-offset-2 transition-colors hover:text-foreground"
      >
        Retry
      </button>
    </>
  ) : (
    <UpdateBadge state={state} />
  );

  return (
    <ComponentRow
      name="SLEAP"
      testId="sleap-app-section"
      version={version ? `v${version}` : <span className="text-muted-foreground">Unknown</span>}
      versionTitle={version ? `v${version}` : "SLEAP couldn't read its own version"}
      note={
        ready ? (
          <span
            className="shrink-0 truncate text-[10px] text-green-500"
            title={`v${ready} is downloaded. It installs when you quit SLEAP.`}
          >
            v{ready} ready
          </span>
        ) : isLocalBuild ? null : (
          <TargetNote state={state} />
        )
      }
      status={status}
    >
      <SettingSelect id="updates.appChannel" label="Channel" testId="update-channel" />
      <SettingSelect id="updates.appBranch" label="Branch" />
      <Field label="Build">
        <span className="flex min-w-0 items-center gap-1.5">
          {isLocalBuild ? (
            // Its version is whatever package.json says, so the kind
            // inferred from it would describe a release this isn't.
            <span className="truncate">Run from source</span>
          ) : (
            <span
              className="truncate"
              title="Inferred from the version string: a `-pre.release` suffix means a pre-release, a `+build.meta` suffix means a continuous Dev-channel build, otherwise it's a full Stable release."
            >
              {kind ? VERSION_KIND_LABEL[kind] : "Unknown"}
            </span>
          )}
        </span>
      </Field>
      {app.checkError && !isLocalBuild && (
        <Field label="Check">
          <Detail title={app.checkError}>Couldn't check for updates: {app.checkError}</Detail>
        </Field>
      )}
      {ready && (
        <Field>
          <Detail>v{ready} is downloaded. It installs when you quit SLEAP.</Detail>
        </Field>
      )}
      <Actions>
        {installedNotes && (
          <ExternalLinkButton url={installedNotes.url} title={installedNotes.title}>
            Release notes
          </ExternalLinkButton>
        )}
        {targetNotes && (
          <ExternalLinkButton url={targetNotes} title={`View release notes for v${latestVersion}`}>
            v{latestVersion} notes
          </ExternalLinkButton>
        )}
      </Actions>
    </ComponentRow>
  );
}

/** SLEAP's row on its own (tests render it without the rest of the panel). */
export function AppUpdateSection() {
  const app = useAppUpdate();
  if (!isTauri) return null;
  return <AppRow app={app} />;
}

// ---------------------------------------------------------------------------
// Main panel
// ---------------------------------------------------------------------------

/**
 * The panel's link to Preferences ▸ Updates & environment, for what the panel
 * doesn't show (the Python interpreter). Channels and auto-update are changed
 * right in the panel too.
 */
export function EnvironmentPreferencesLink() {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-5 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
      onClick={() => openPreferences({ page: "updates" })}
      title="Update channels, auto-update and the Python interpreter, in Preferences"
    >
      <Settings className="h-3 w-3" />
      Preferences
    </Button>
  );
}

export interface EnvironmentPanelProps {
  /**
   * Omit the top Refresh action bar when the hosting chrome (e.g.
   * `WelcomeEnvironmentsPanel`) already places Refresh in its own header.
   */
  hideRefreshBar?: boolean;
}

export function EnvironmentPanel({
  hideRefreshBar = false,
}: EnvironmentPanelProps = {}) {
  const {
    uv,
    tools,
    interpreters,
    downloadable,
    sleapNnChannel,
    sleapNnBranch,
    sleapConnectChannel,
    sleapConnectBranch,
    pypiVersions,
    accelerator,
    acceleratorStatus,
    extras,
    extrasStatus,
    selectedPythonPath,
    pythonCheck,
    detectionStatus,
    detectionError,
    installStatus,
    installLog,
    installTarget,
    installQueue,
    refresh,
    doInstallPython,
    doInstallTool,
    installExtras,
    doUpgradeTool,
    doSwitchSleapNnChannel,
    doReinstallTool,
    switchToSleapConnect,
    doUpdateUv,
    doInstallUv,
    clearInstallLog,
  } = useEnvironmentStore();
  const sleapNnCommit = useEnvironmentStore((s) => knownBranchCommit(s, "sleap-nn"));
  const connectCommit = useEnvironmentStore((s) => knownBranchCommit(s, "sleap-connect"));
  const uvBusy = useBusy("uv");
  const nnBusy = useBusy("sleap-nn");
  const connectBusy = useBusy("sleap-connect");
  const pythonBusy = useEnvironmentStore(
    (s) =>
      !!s.installRunning?.startsWith("Python") ||
      s.installQueue.some((q) => q.component.startsWith("Python"))
  );
  const app = useAppUpdate();
  const docsUrl = useDocsUrl();

  // Auto-detect on mount
  useEffect(() => {
    if (isTauri && detectionStatus === "idle") {
      refresh();
    }
  }, [refresh, detectionStatus]);

  if (!isTauri) {
    return (
      <div className="p-2 text-xs text-muted-foreground">
        <p>Environment detection is only available in the desktop app.</p>
        <p className="mt-1">
          Run <code className="bg-muted px-1 rounded">sleap</code> as a
          desktop application to configure Python environments.
        </p>
      </div>
    );
  }

  const sleapNnTool = tools.find((t) => t.name === "sleap-nn");
  const sleapNnStatus = resolveSleapNnStatus({
    tool: sleapNnTool,
    channel: sleapNnChannel,
    pypi: pypiVersions,
    installedSleapIoVersion: extras?.sleapIoVersion,
  });
  // The SLEAP Connect worker. Up to 0.0.7 its PyPI package was `sleap-rtc`;
  // an install under that name is offered a switch to `sleap-connect`.
  const connectTool = tools.find((t) => t.name === "sleap-connect");
  const oldConnectTool = connectTool
    ? undefined
    : tools.find((t) => t.name === "sleap-rtc");
  // A branch is installed, and the user went back to releases.
  const connectIsSwitch = sleapConnectChannel !== "dev" && !!connectTool?.commit;
  const connectTooOld =
    (comparePep440Versions(connectTool?.version, MIN_SLEAP_CONNECT_VERSION) ?? 0) < 0;
  const isDetecting = detectionStatus === "checking";
  // Keep showing the last answer while Refresh looks again.
  const detected = uv !== null && detectionStatus !== "idle";
  // sleap-nn fails to import at all (seen by the accelerator probe): it can't
  // train either, so the row says so and offers Reinstall.
  const sleapNnBroken =
    !!sleapNnTool && acceleratorStatus === "done" && sleapNnImportError(accelerator?.error);

  // sleap-nn's version line: a Dev-channel commit, a switch back to the
  // selected channel, or the usual "is there something newer".
  const sleapNnLine = (tool: UvTool): {
    version: ReactNode;
    versionTitle?: string;
    state: UpdateState | null;
    notesVersion: string | null;
  } => {
    if (sleapNnChannel === "dev") {
      return { ...devVersion(tool, sleapNnBranch, sleapNnCommit), notesVersion: null };
    }
    const target = sleapNnStatus.targetVersion;
    if (sleapNnStatus.isSwitchDowngrade) {
      return {
        version: tool.version ? `v${tool.version}` : null,
        state: { kind: "switch", to: target, label: target ? undefined : "switch to stable" },
        notesVersion: target,
      };
    }
    return {
      version: tool.version ? `v${tool.version}` : null,
      state: stateFromFlag(tool.updateAvailable, tool.latestVersion),
      notesVersion: tool.updateAvailable ? tool.latestVersion : tool.version,
    };
  };

  const connectLine = (tool: UvTool): { version: ReactNode; versionTitle?: string; state: UpdateState | null } =>
    sleapConnectChannel === "dev"
      ? devVersion(tool, sleapConnectBranch, connectCommit)
      : {
          version: tool.version ? `v${tool.version}` : null,
          state: connectIsSwitch
            ? {
                kind: "switch",
                label: "switch to release",
                title: "A branch is installed; the selected channel is Latest",
              }
            : stateFromFlag(tool.updateAvailable, tool.latestVersion),
        };

  // What Install would put there, under sleap-nn's "not installed".
  const willInstall =
    sleapNnChannel === "dev"
      ? `Will install the ${sleapNnBranch} branch`
      : sleapNnChannel === "prerelease"
        ? `Will install ${
            sleapNnStatus.targetVersion
              ? `v${sleapNnStatus.targetVersion}`
              : "0.4 pre-release"
          } (pre-release)${
            sleapNnStatus.targetSleapIoVersion
              ? ` + sleap-io v${sleapNnStatus.targetSleapIoVersion}`
              : ""
          }`
        : `Will install ${
            sleapNnStatus.targetVersion
              ? `v${sleapNnStatus.targetVersion} (stable)`
              : "latest stable (<0.5)"
          }`;

  const sleapIoTarget = sleapNnStatus.targetSleapIoVersion;
  const sleapIoUpdate = sleapNnStatus.sleapIoUpdateAvailable && !!sleapIoTarget;

  const nnLine = sleapNnTool ? sleapNnLine(sleapNnTool) : null;
  const connectInfo = connectTool ? connectLine(connectTool) : null;

  // --- What Update all would do: known updates only (not switches, not a
  // check that couldn't run), each component not already busy. -------------
  const uvCanUpdate =
    !!uv?.available && uv.selfUpdateSupported !== false && uv.updateAvailable === true;
  const nnCanUpdate =
    !!nnLine && !sleapNnBroken && !sleapNnStatus.isSwitchDowngrade &&
    (nnLine.state?.kind === "update" || (sleapNnChannel !== "dev" && sleapIoUpdate));
  const connectCanUpdate = !!oldConnectTool || connectInfo?.state?.kind === "update";
  const updateAll: { component: string; run: () => void }[] = [
    ...(app.canUpdate ? [{ component: "SLEAP", run: () => void app.download() }] : []),
    // uv first: the tool installs after it run with the new uv.
    ...(uvCanUpdate && !uvBusy ? [{ component: "uv", run: () => void doUpdateUv() }] : []),
    ...(nnCanUpdate && !nnBusy
      ? [{ component: "sleap-nn", run: () => void doUpgradeTool("sleap-nn") }]
      : []),
    ...(detected && uv?.available && connectCanUpdate && !connectBusy
      ? [
          {
            component: "sleap-connect",
            run: () =>
              void (oldConnectTool ? switchToSleapConnect() : doUpgradeTool("sleap-connect")),
          },
        ]
      : []),
  ];

  // --- Row statuses: exactly one thing each. --------------------------------
  const uvStatus = uvBusy ? (
    <BusyStatus busy={uvBusy} running={uv?.available ? "Updating..." : "Installing..."} />
  ) : !uv?.available ? (
    <ActionButton onClick={() => void doInstallUv()} title="Install uv via official installer" icon={Download}>
      Install
    </ActionButton>
  ) : uv.selfUpdateSupported === false ? (
    // uv self update refuses for a Homebrew/pip install: say who updates it.
    <UpdateBadge state={{ kind: "external", label: "package manager", title: UV_PACKAGE_MANAGER_HINT }} />
  ) : uv.updateAvailable !== false ? (
    // Known newer, or the check couldn't run: Update stays usable either way.
    <UpdateButton
      onClick={() => void doUpdateUv()}
      title={
        uv.updateAvailable && uv.latestVersion
          ? `Update to v${uv.latestVersion}`
          : "Update uv to latest version"
      }
    />
  ) : (
    <UpdateBadge state={{ kind: "current" }} />
  );

  const nnUpdateTitle =
    sleapNnTool?.updateAvailable && sleapNnTool.latestVersion
      ? `Upgrade to v${sleapNnTool.latestVersion}`
      : sleapIoUpdate && sleapIoTarget
        ? `Upgrade sleap-io to v${sleapIoTarget}`
        : "Upgrade to latest version";
  const nnStatus = nnBusy ? (
    <BusyStatus busy={nnBusy} running={sleapNnTool ? "Updating..." : "Installing..."} />
  ) : !sleapNnTool ? (
    <ActionButton
      onClick={() => void doInstallTool("sleap-nn")}
      icon={Download}
      title={
        sleapNnChannel === "dev"
          ? `Install sleap-nn from the ${sleapNnBranch} branch`
          : sleapNnStatus.targetVersion
            ? `Install sleap-nn v${sleapNnStatus.targetVersion} (${sleapNnChannel === "prerelease" ? "pre-release" : "stable"})`
            : `Install sleap-nn (${sleapNnChannel})`
      }
    >
      Install
    </ActionButton>
  ) : sleapNnBroken ? (
    <ActionButton
      onClick={() => void doReinstallTool("sleap-nn")}
      icon={RotateCw}
      title="This sleap-nn fails to start (see its details). Reinstall it."
    >
      Reinstall
    </ActionButton>
  ) : sleapNnStatus.isSwitchDowngrade ? (
    <UpdateButton
      onClick={() => void doSwitchSleapNnChannel()}
      downgrade
      title={
        sleapNnStatus.targetVersion
          ? `Switch to v${sleapNnStatus.targetVersion} (selected channel)`
          : "Switch to selected channel"
      }
    />
  ) : nnLine?.state?.kind === "current" && !sleapIoUpdate ? (
    <UpdateBadge state={{ kind: "current" }} />
  ) : (
    // Known newer (sleap-nn or its sleap-io), or the check couldn't run.
    <UpdateButton onClick={() => void doUpgradeTool("sleap-nn")} title={nnUpdateTitle} />
  );

  const connectStatus = connectBusy ? (
    <BusyStatus busy={connectBusy} running={connectTool ? "Updating..." : "Installing..."} />
  ) : oldConnectTool ? (
    <ActionButton
      onClick={() => void switchToSleapConnect()}
      icon={ArrowUpCircle}
      title="SLEAP Connect is now installed as sleap-connect. Switch to get updates; paired devices and shared folders are kept."
    >
      Switch
    </ActionButton>
  ) : !connectTool ? (
    <ActionButton onClick={() => void doInstallTool("sleap-connect")} icon={Download}>
      Install
    </ActionButton>
  ) : connectIsSwitch ? (
    <UpdateButton
      onClick={() => void doReinstallTool("sleap-connect")}
      downgrade
      title="Switch to the selected channel"
    />
  ) : connectInfo?.state?.kind === "current" ? (
    <UpdateBadge state={{ kind: "current" }} />
  ) : (
    <UpdateButton
      onClick={() => void doUpgradeTool("sleap-connect")}
      title={
        connectTool.updateAvailable && connectTool.latestVersion
          ? `Upgrade to v${connectTool.latestVersion}`
          : "Upgrade to latest version"
      }
    />
  );

  /** "Couldn't check" in a row's details, where its summary only shows Update. */
  const checkNote = (state: UpdateState | null | undefined) =>
    state?.kind === "unknown" ? (
      <Field label="Newest">
        <span className="text-muted-foreground" title={state.title ?? UNKNOWN_TITLE}>
          couldn&apos;t check
        </span>
      </Field>
    ) : null;

  const selectedInterpreter = selectedPythonPath
    ? interpreters.find((i) => i.path === selectedPythonPath)
    : undefined;
  const selectedVersion = selectedInterpreter?.version ?? pythonCheck?.version;

  return (
    <div
      className={cn("flex flex-col gap-3", !hideRefreshBar && "-m-2")}
      data-tutorial="environment-panel"
    >
      {/* Compact action bar for the Sidebar host (whose section header
          already shows "Environment"). WelcomeEnvironmentsPanel inlines these
          into its own header and passes hideRefreshBar. */}
      {!hideRefreshBar && (
        <div className="flex items-center justify-end gap-1 px-2 py-1 border-b border-border shrink-0">
          <EnvironmentPreferencesLink />
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground gap-1"
            onClick={refresh}
            disabled={isDetecting}
            title="Refresh environment detection"
          >
            <RefreshCw
              className={cn("h-3 w-3", isDetecting && "animate-spin")}
            />
            Refresh
          </Button>
        </div>
      )}

      <div className={cn("flex flex-col gap-3", !hideRefreshBar && "px-2 pb-2")}>
        <Section
          title="Software"
          testId="software"
          aside={
            updateAll.length > 0 && (
              <Button
                size="sm"
                className="h-5 gap-1 px-2 text-[10px]"
                onClick={() => updateAll.forEach((u) => u.run())}
                title={`Update ${updateAll.map((u) => u.component).join(", ")}. They install one after another.`}
                data-testid="update-all"
              >
                <ArrowUpCircle className="size-3" />
                {updateAll.length > 1 ? `Update all (${updateAll.length})` : "Update all"}
              </Button>
            )
          }
        >
          <AppRow app={app} />

          {isDetecting && !detected && (
            <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Detecting environment...
            </div>
          )}

          {detectionError && (
            <div className="my-1 rounded bg-red-500/10 px-2 py-1 text-xs text-red-500 select-text">
              {detectionError}
            </div>
          )}

          {/* uv, and the Python it provisions. uv picks a suitable Python on
              its own (downloading one if none exists), so the interpreter
              details are only in here for whoever looks. */}
          {detected && (
            <ComponentRow
              name="uv"
              testId="uv-section"
              version={uv?.available ? (uv.version ? `v${uv.version}` : "") : <NotInstalled />}
              note={uv?.available && uv.updateAvailable ? <TargetNote state={{ kind: "update", to: uv.latestVersion }} /> : null}
              status={uvStatus}
            >
              {!uv?.available ? (
                <Field>
                  <Detail>Installs Python and sleap-nn. Install it to enable training &amp; inference.</Detail>
                </Field>
              ) : (
                <>
                  {uv.selfUpdateSupported === false && (
                    <Field>
                      <Detail title={UV_PACKAGE_MANAGER_HINT}>
                        Update it with brew upgrade uv, pip install -U uv, or similar.
                      </Detail>
                    </Field>
                  )}
                  {uv.selfUpdateSupported !== false && checkNote(stateFromFlag(uv.updateAvailable))}
                  <Field label="Python" align={selectedPythonPath ? "start" : "center"}>
                    {selectedPythonPath ? (
                      <>
                        <span className="block truncate" data-testid="selected-interpreter">
                          {selectedInterpreter
                            ? `Python ${selectedInterpreter.version} (${selectedInterpreter.source === "managed" ? "uv managed" : "system"})`
                            : pythonCheck?.version
                              ? `Python ${pythonCheck.version}`
                              : "Checking..."}
                        </span>
                        <Detail title={selectedPythonPath}>
                          <span className="select-text">{selectedPythonPath}</span>
                        </Detail>
                        {selectedVersion && !isPythonVersionCompatible(selectedVersion) && (
                          <p className="text-[10px] text-amber-500">
                            Python {selectedVersion} is outside {SLEAP_NN_PYTHON_SPEC} required
                            by sleap-nn 0.4; installs will pick a compatible 3.11–3.13 Python
                            automatically.
                          </p>
                        )}
                      </>
                    ) : (
                      <span className="text-muted-foreground">Picked by uv</span>
                    )}
                  </Field>
                  {/* sleap-nn in the SELECTED interpreter. Training runs the
                      isolated uv-tool install, not this one, so its absence
                      here is normal — hence info, not an error. */}
                  {selectedPythonPath && pythonCheck && (
                    <Field label="sleap-nn">
                      {pythonCheck.sleapNnVersion ? (
                        <span>v{pythonCheck.sleapNnVersion}</span>
                      ) : (
                        <Detail>
                          {sleapNnTool
                            ? "Not in this Python — training uses the uv-tool install, so this is expected."
                            : "Not installed."}
                        </Detail>
                      )}
                    </Field>
                  )}
                  {downloadable.some((d) => isPythonVersionCompatible(d.version)) && (
                    <Field label="Add Python">
                      <Select
                        value=""
                        onValueChange={(version) => void doInstallPython(version)}
                        disabled={pythonBusy}
                      >
                        <SelectTrigger size="sm" className="h-6 w-full max-w-[13rem] text-[11px]">
                          <SelectValue placeholder="Install a Python version..." />
                        </SelectTrigger>
                        <SelectContent>
                          {downloadable
                            .filter((d) => isPythonVersionCompatible(d.version))
                            .map((d) => (
                              <SelectItem key={d.key} value={d.version} className="text-xs">
                                Python {d.version}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  )}
                  {uv.path && (
                    <Field label="uv path">
                      <Detail title={uv.path}>
                        <span className="select-text">{uv.path}</span>
                      </Detail>
                    </Field>
                  )}
                  {uv.pythonDir && (
                    <Field label="Pythons">
                      <Detail title={uv.pythonDir}>
                        <span className="select-text">{uv.pythonDir}</span>
                      </Detail>
                    </Field>
                  )}
                </>
              )}
            </ComponentRow>
          )}

          {/* sleap-nn: the training/inference engine. Its channel, sleap-io,
              accelerator and extras are properties OF this install, so they
              live in its details. */}
          {detected && uv?.available && (
            <ComponentRow
              name="sleap-nn"
              testId="sleap-nn-section"
              version={nnLine ? nnLine.version : <NotInstalled />}
              versionTitle={nnLine?.versionTitle}
              note={
                sleapNnBroken ? (
                  <span className="shrink-0 text-[10px] text-amber-500" title={accelerator?.error ?? undefined}>
                    won&apos;t start
                  </span>
                ) : nnLine?.state?.kind === "update" || nnLine?.state?.kind === "switch" ? (
                  <TargetNote state={nnLine.state} />
                ) : sleapIoUpdate && sleapNnChannel !== "dev" ? (
                  <TargetNote
                    state={{
                      kind: "update",
                      to: sleapIoTarget,
                      label: `↑ sleap-io v${sleapIoTarget}`,
                      title: `sleap-io v${sleapIoTarget} is available; it is updated together with sleap-nn`,
                    }}
                  />
                ) : null
              }
              status={nnStatus}
            >
              <SettingSelect id="updates.sleapNnChannel" label="Channel" testId="sleap-nn-channel" />
              <SettingSelect id="updates.sleapNnBranch" label="Branch" />
              {!sleapNnTool && (
                <Field>
                  <Detail title={willInstall}>{willInstall}</Detail>
                </Field>
              )}
              {sleapNnTool && (
                <>
                  {checkNote(nnLine?.state)}
                  {(sleapNnStatus.installedIsPrerelease || nnLine?.notesVersion) && (
                    <Field label="Release">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {sleapNnStatus.installedIsPrerelease && (
                          <Tag title="Installed sleap-nn version is a pre-release (derived from the installed version string, independent of the selected channel).">
                            Pre-release
                          </Tag>
                        )}
                        {nnLine?.notesVersion && (
                          <ExternalLinkButton
                            url={`${SLEAP_NN_RELEASES_URL}/v${nnLine.notesVersion}`}
                            title={`View release notes for v${nnLine.notesVersion}`}
                          >
                            v{nnLine.notesVersion} notes
                          </ExternalLinkButton>
                        )}
                      </span>
                    </Field>
                  )}
                  {extras?.sleapIoVersion && (
                    <Field label="sleap-io">
                      <VersionLine
                        version={`v${extras.sleapIoVersion}`}
                        tags={
                          sleapNnStatus.installedSleapIoIsPrerelease && (
                            <Tag title="Installed sleap-io version inside sleap-nn's venv is a pre-release.">
                              Pre-release
                            </Tag>
                          )
                        }
                        state={
                          sleapIoTarget
                            ? sleapIoUpdate
                              ? {
                                  kind: "update",
                                  to: sleapIoTarget,
                                  title: `v${sleapIoTarget} is available; it is updated together with sleap-nn`,
                                }
                              : { kind: "current" }
                            : null
                        }
                        notes={{
                          url: `${SLEAP_IO_RELEASES_URL}/v${sleapIoUpdate ? sleapIoTarget : extras.sleapIoVersion}`,
                          title: `View sleap-io v${sleapIoUpdate ? sleapIoTarget : extras.sleapIoVersion} release notes`,
                        }}
                      />
                    </Field>
                  )}
                  <AcceleratorFields info={accelerator} status={acceleratorStatus} />
                  <ExtrasField
                    extras={extras}
                    status={extrasStatus}
                    accelerator={accelerator}
                    installing={!!nnBusy}
                    onApply={installExtras}
                  />
                  {!nnBusy && !sleapNnBroken && (
                    <Actions>
                      <ActionButton
                        variant="ghost"
                        onClick={() => void doReinstallTool("sleap-nn")}
                        icon={RotateCw}
                        title="Force reinstall"
                      >
                        Reinstall
                      </ActionButton>
                    </Actions>
                  )}
                </>
              )}
            </ComponentRow>
          )}

          {/* sleap-connect (the SLEAP Connect worker): lets other computers
              train and run inference on this one, with the sleap-nn above. */}
          {detected && uv?.available && (
            <ComponentRow
              name="sleap-connect"
              testId="sleap-connect-section"
              version={
                connectInfo ? (
                  connectInfo.version
                ) : oldConnectTool ? (
                  oldConnectTool.version ? `v${oldConnectTool.version} (sleap-rtc)` : "sleap-rtc"
                ) : (
                  <NotInstalled />
                )
              }
              versionTitle={connectInfo?.versionTitle}
              note={
                connectTooOld && connectTool ? (
                  <span
                    className="shrink-0 text-[10px] text-amber-500"
                    title={`This version of SLEAP needs sleap-connect ${MIN_SLEAP_CONNECT_VERSION} or newer.`}
                  >
                    too old
                  </span>
                ) : (
                  <TargetNote state={connectInfo?.state ?? null} />
                )
              }
              status={connectStatus}
            >
              <Field>
                <Detail title="Start a worker with sleap-connect serve, then pair with sleap-connect pair.">
                  Lets SLEAP on other computers train and run inference on this one,
                  with the sleap-nn above.
                </Detail>
              </Field>
              <SettingSelect id="updates.sleapConnectChannel" label="Channel" testId="sleap-connect-channel" />
              <SettingSelect id="updates.sleapConnectBranch" label="Branch" />
              {checkNote(connectInfo?.state)}
              {connectTooOld && (
                <p className="text-[10px] text-amber-400">
                  This version of SLEAP needs sleap-connect {MIN_SLEAP_CONNECT_VERSION} or newer.
                </p>
              )}
              {oldConnectTool && (
                <p className="text-[10px] text-amber-400">
                  SLEAP Connect is now installed as sleap-connect. Switch to get
                  updates; paired devices and shared folders are kept.
                </p>
              )}
              {(connectTool || oldConnectTool) && !sleapNnTool && (
                <p className="text-[10px] text-amber-400">
                  Jobs on this worker run with sleap-nn — install it above.
                </p>
              )}
              <Actions>
                <ExternalLinkButton
                  url={remoteComputeDocsUrl(docsUrl)}
                  title="Remote Compute guide: pairing a worker, connection routes and troubleshooting"
                >
                  Docs
                </ExternalLinkButton>
                {connectTool && !connectBusy && (
                  <ActionButton
                    variant="ghost"
                    onClick={() => void doReinstallTool("sleap-connect")}
                    icon={RotateCw}
                    title="Force reinstall"
                  >
                    Reinstall
                  </ActionButton>
                )}
              </Actions>
            </ComponentRow>
          )}

          <AutoUpdateCheckbox />
        </Section>

        {/* AI agents (via sleap-mcp): desktop only. */}
        <AiConnectorSection />

        {/* Install log (shared by every install; one runs at a time) */}
        <InstallLog
          lines={installLog}
          status={installStatus}
          target={installTarget}
          queued={installQueue.length}
          onDismiss={clearInstallLog}
        />
      </div>
    </div>
  );
}
