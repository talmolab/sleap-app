/**
 * Inference panel for configuring and running sleap-nn predictions.
 *
 * Layout (top to bottom):
 *  - Configuration sections (all collapsible)
 *  - Run button
 *  - Progress / log (when running or done, at bottom)
 */

import { useState, useRef, useEffect, useMemo } from "react";
import { useAppStore } from "../../stores/appStore";
import { toast } from "@/lib/notify";
import { useEnvironmentStore } from "../../stores/environmentStore";
import {
  skeletonInferenceSettings,
  useInferenceStore,
  useSkeletonInferenceSettingsStore,
} from "../../stores/inferenceStore";
import {
  centroidOutputFor,
  normalizeIntegralRefinement,
  mergeOptionsFor,
  type ChiralityView,
  type InferenceConfig,
  type InferencePrecision,
  type InferenceSlpVersion,
  type IntegralRefinementMethod,
  type PipelineType,
} from "@/stores/inferenceStore";
import { DEFAULT_POSE_NMS_BOX_IOU, isBoxPipeline } from "@/platform/inferenceArgs";
import { boxInferenceProblem, seedBoxCount } from "@/lib/boxInference";
import { installedSleapNnVersion } from "@/lib/sleapNnVersion";
import { centroidOnlyProblem } from "@/lib/centroidOnly";
import { bboxRemoteInferenceProblem, bboxRemoteProblem, headTypeMatches } from "@/lib/bboxModels";
import {
  localPredictOptionsV3Problem,
  remoteInferenceVersionWarning,
  remotePredictOptionsV3Problem,
  remoteRuntimeOptionBlock,
} from "@/lib/remoteVersionGuard";
import type { WorkerInfo } from "@/lib/protocolV1/client";
import { INFERENCE_DEFAULTS as DEFAULTS } from "@/lib/inferenceDefaults";
import { describeClip, normalizeClip } from "@/lib/postTrainingTarget";
import { resolveSavedInferenceSettings, settingsToSave, type SavedInferenceSettings } from "@/lib/inferenceSettings";
import { initialRemoteEnabled } from "@/lib/computeDefaults";
import { useConnectStore } from "@/stores/connectStore";
import { isManagedWorkerActive, useManagedWorkerStore } from "@/stores/managedWorkerStore";
import { BackendPicker } from "@/components/common/BackendPicker";
import { RemoteFileBrowser } from "@/components/dialogs/RemoteFileBrowser";
import { ModelDropzone } from "@/components/panels/ModelDropzone";
import { addUniquePaths } from "@/lib/modelDrop";
import { isTauri } from "../../platform/index";
import { pipelineModelsProblem, readModelHead, type DiscoveredModel, type ModelHead } from "@/lib/modelDiscovery";
import { detectGpu } from "../../platform/backend";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/NumberInput";
import { Separator } from "@/components/ui/separator";
import { HelpTooltip, PanelBanner, PanelFieldLabel, PanelSection } from "@/components/panels/PanelSection";
import { inferenceRunBlocker } from "@/lib/inferenceRunBlocker";
import { RUN_INFERENCE_STEP } from "@/lib/tutorial/steps";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CLASSIC_TRACKER_INFO,
  CLASSIC_TRACKER_METHODS,
  configForNodeCount,
  isMotTracker,
  MIN_SLEAP_NN_MOT_TRACKER_VERSION,
  MOT_PRESET_KEYS,
  MOT_TRACKER_INFO,
  MOT_TRACKERS,
  motSimilarityForNodeCount,
  TRACKER_METHOD_HINT,
  TRACKER_OPTION_DEFAULTS,
  TRACKER_OPTION_KEYS,
  trackerField,
  trackerFieldContext,
  visibleTrackerFields,
  type TrackerField,
  type TrackerFieldContext,
  type TrackerOptionKey,
  type TrackerOptions,
} from "@/lib/trackerOptions";
import {
  Loader2,
  CheckCircle2,
  XCircle,
  AlertCircle,
  AlertTriangle,
  Folder,
  Play,
  X,
  Download,
  Copy,
  Settings2,
  Maximize2,
} from "lucide-react";
import { InferenceConfigDialog } from "@/components/dialogs/InferenceConfigDialog";
import { LogTerminalDialog } from "@/components/monitors/LogTerminalDialog";
import { hasMultipleSkeletons } from "@/lib/multiSkeleton";
import {
  forgetFailedModelReads,
  localRunScope,
  planMultiSkeletonInference,
  readModelInfo,
  remoteIgnoredRunSettings,
  remoteMixedFramesProblem,
  remoteMultiSkeletonTargetProblem,
  localTrackingRunProblem,
  remoteTrackingRunProblem,
  configDialogPipeline,
  runSpecsFromPlan,
  skeletonRunSettings,
  skeletonSettingsKey,
  skeletonsInUse,
  similarityAllowed,
  similarityForNodeCount,
  SINGLE_POINT_SIMILARITY_NOTE,
  SKELETON_PIPELINE_LABELS,
  SKELETON_RUN_SETTING_KEYS,
  type ModelInfo,
  type SkeletonInferenceSettings,
  type SkeletonRunPlan,
  type SkeletonRunSettingKey,
} from "@/lib/multiSkeletonInference";
import {
  PIPELINE_HEADS,
  assignModelsToStages,
  inferenceApproaches,
  pipelineForPipelineType,
  pipelineTypeForModels,
  stageLabel,
  type ModelTask,
} from "@/lib/models/pipelines";
import { needsOnDemandExport, planOnDemandExport } from "@/lib/exportOnDemand";

// ── Types & Constants ─────────────────────────────────────────────────────────

type FrameRange = "all_videos" | "video" | "suggestions" | "user_labeled" | "predicted" | "random_video" | "random" | "frame" | "custom" | "clip";

const PIPELINE_OPTIONS: { value: PipelineType; label: string; desc: string }[] = (
  ["top-down", "bottom-up", "single-animal", "top-down-id", "bottom-up-id", "bbox", "top-down-bbox", "pose-from-boxes", "top-down-bbox-id", "centroid"] as const
).map((value) => {
  const p = pipelineForPipelineType(value)!;
  return { value, label: p.label, desc: p.inferenceDesc ?? "" };
});

const DEVICE_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "cuda", label: "CUDA (GPU)" },
  { value: "cpu", label: "CPU" },
  { value: "mps", label: "MPS (Apple Silicon)" },
];

const RUNTIME_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "onnx", label: "ONNX" },
  // TensorRT is NVIDIA-only (Linux/Windows); filtered out on non-CUDA hosts.
  { value: "tensorrt", label: "TensorRT" },
];


/**
 * Extensions sleap-nn inference accepts as a data_path input:
 *   - .slp: labeled project (inference writes predictions back into it)
 *   - .mp4 / .avi / .mov / .mkv: raw video files (inference produces a sibling .predictions.slp)
 * Matches the video format set used in src/lib/resolveVideos.ts.
 */
const INFERENCE_DATA_EXTENSIONS = [".slp", ".mp4", ".avi", ".mov", ".mkv"];

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function formatEta(seconds: number): string {
  if (seconds <= 0) return "0s";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// ── Reusable widgets ──────────────────────────────────────────────────────────

/** Label + optional hint bubble, shared by the compact field rows below. */
function FieldLabel({ label, hint }: { label: string; hint?: string }) {
  return <PanelFieldLabel label={label} help={hint} />;
}

function Check({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-1.5 text-[10px] cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        className="rounded border-border accent-primary"
      />
      {label}
      {hint && <HelpTooltip text={hint} />}
    </label>
  );
}

function NumField({
  label,
  hint,
  value,
  onChange,
  min,
  max,
  step,
  disabled,
}: {
  label: string;
  hint?: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <FieldLabel label={label} hint={hint} />
      <NumberInput
        value={value}
        onCommit={(n) => onChange(n)}
        min={min}
        max={max}
        step={step}
        className="h-6 text-[10px] w-20"
        disabled={disabled}
      />
    </div>
  );
}

function NullableNumField({
  label,
  hint,
  value,
  onChange,
  min,
  max,
  step,
  placeholder = "Off",
  disabled,
  integer,
}: {
  label: string;
  hint?: string;
  value: number | null;
  onChange: (v: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  disabled?: boolean;
  /** Whole numbers only (a CLI int option). */
  integer?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <FieldLabel label={label} hint={hint} />
      <NumberInput nullable integer={integer}
        value={value}
        onCommit={(n) => onChange(n)}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        className="h-6 text-[10px] w-20"
        disabled={disabled}
      />
    </div>
  );
}

/** A checkbox that enables/disables an optional numeric filter, revealing its value field only when on. */
function ToggleNumField({
  label,
  hint,
  valueLabel,
  value,
  onChange,
  defaultValue,
  min,
  max,
  step,
  disabled,
}: {
  label: string;
  hint?: string;
  valueLabel: string;
  value: number | null;
  onChange: (v: number | null) => void;
  defaultValue: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
}) {
  return (
    <>
      <Check
        label={label}
        hint={hint}
        checked={value != null}
        onChange={(checked) => onChange(checked ? defaultValue : null)}
        disabled={disabled}
      />
      {value != null && (
        <NumField
          label={valueLabel}
          value={value}
          onChange={onChange}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
        />
      )}
    </>
  );
}

function NodeCheckboxList({
  nodes,
  selected,
  onChange,
  disabled,
  emptyText = "No skeleton loaded — all nodes used.",
}: {
  nodes: string[];
  selected: number[];
  onChange: (indices: number[]) => void;
  disabled?: boolean;
  emptyText?: string;
}) {
  if (nodes.length === 0) {
    return <p className="text-[10px] text-muted-foreground">{emptyText}</p>;
  }
  const toggle = (i: number) => {
    onChange(
      selected.includes(i) ? selected.filter((x) => x !== i) : [...selected, i].sort((a, b) => a - b)
    );
  };
  return (
    <div className="border rounded max-h-28 overflow-y-auto p-1 space-y-0.5">
      {nodes.map((name, i) => (
        <label key={i} className="flex items-center gap-1.5 text-[10px] px-1 cursor-pointer">
          <input
            type="checkbox"
            checked={selected.includes(i)}
            onChange={() => toggle(i)}
            disabled={disabled}
            className="rounded border-border accent-primary"
          />
          {name}
        </label>
      ))}
    </div>
  );
}

// ── Tracking fields (single-skeleton Tracking section, and each skeleton tab) ─

// Kalman nodes are passed in as `kalmanNodes` (each caller lists its own skeleton's).
type TrackingKey = Exclude<SkeletonRunSettingKey, "maxInstances" | "peakThreshold" | "kfNodeIndices">;
/** The tracking settings one run uses, plus the Max tracks "No limit" box. */
type TrackingValues = Pick<SkeletonInferenceSettings, TrackingKey | "noMaxTracks">;

/** One of the newer tracker options, drawn from its TRACKER_FIELDS entry (Full Configuration draws the same entry). */
function TrackerOptionRow({
  field,
  v,
  ctx,
  set,
  disabled,
}: {
  field: TrackerField;
  v: TrackingValues;
  ctx: TrackerFieldContext;
  set: (patch: Partial<TrackingValues>) => void;
  disabled: boolean;
}) {
  const hint = field.hint(ctx);
  const patch = (value: unknown) => set({ [field.key]: value } as Partial<TrackingValues>);
  if (field.kind === "toggle") {
    const implied = field.implied(ctx);
    return (
      <Check label={field.label} hint={hint} checked={Boolean(v[field.key]) || implied}
        onChange={patch} disabled={disabled || implied} />
    );
  }
  if (field.kind === "select") {
    const stored = String(v[field.key]);
    return (
      <div className="flex items-center justify-between gap-2">
        <FieldLabel label={field.label} hint={hint} />
        <Select value={field.shown?.(stored, ctx) ?? stored} onValueChange={patch} disabled={disabled}>
          <SelectTrigger className="h-6 text-[10px] w-28" aria-label={field.label} data-testid={`tracking-${field.key}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {field.options.map((o) => (
              <SelectItem key={o.value} value={o.value} disabled={o.disabled?.(ctx)}>{o.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    );
  }
  const raw = v[field.key];
  const value = typeof raw === "number" ? raw : null;
  return field.nullable ? (
    <NullableNumField label={field.label} hint={hint} value={value} onChange={patch}
      integer={field.integer} min={field.min} max={field.max} step={field.step}
      placeholder={field.placeholder?.(ctx) ?? ""} disabled={disabled} />
  ) : (
    <NumField label={field.label} hint={hint} value={value ?? 0} onChange={patch}
      min={field.min} max={field.max} step={field.step} disabled={disabled} />
  );
}

function TrackingFields({
  v,
  set,
  disabled,
  trackOnly = false,
  trackingUnavailable = false,
  unavailableHint,
  nodeCount,
  kalmanNodes,
}: {
  v: TrackingValues;
  set: (patch: Partial<TrackingValues>) => void;
  disabled: boolean;
  trackOnly?: boolean;
  /** A box detector alone: sleap-nn tracks poses, not boxes. */
  trackingUnavailable?: boolean;
  /** Why tracking is unavailable, when it isn't a box detector. */
  unavailableHint?: string;
  /** The skeleton's node count, when known (1 = matched by point distance only). */
  nodeCount?: number;
  /** The Kalman "Tracked nodes" control. */
  kalmanNodes: React.ReactNode;
}) {
  const mot = isMotTracker(v.trackerMethod);
  const motInfo = isMotTracker(v.trackerMethod) ? MOT_TRACKER_INFO[v.trackerMethod] : null;
  const methodHint = motInfo?.hint ?? CLASSIC_TRACKER_INFO[v.trackerMethod as keyof typeof CLASSIC_TRACKER_INFO]?.hint;
  const motPresetSet = MOT_PRESET_KEYS.some((k) => v[k] != null);
  // The newer tracker options are drawn from their TRACKER_FIELDS entries.
  const ctx = trackerFieldContext({ ...v, maxTracks: v.noMaxTracks ? null : v.maxTracks }, nodeCount);
  const row = { v, ctx, set, disabled };
  return (
    <>
      <Check label="Enable tracking"
        hint={trackOnly
          ? "Always on in track-only mode."
          : trackingUnavailable
            ? (unavailableHint ?? "Not available for a box detector alone: sleap-nn tracks poses, not boxes. Use Top-Down (Box Crops) to track.")
            : "Connect predicted instances across frames to maintain identity over time."}
        checked={trackOnly || (v.tracking && !trackingUnavailable)} onChange={(x) => set({ tracking: x })} disabled={disabled || trackOnly || trackingUnavailable} />
      {(trackOnly || (v.tracking && !trackingUnavailable)) && (
        <>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel label="Method" hint={TRACKER_METHOD_HINT} />
            <Select value={v.trackerMethod} onValueChange={(x) => set({ trackerMethod: x as TrackingValues["trackerMethod"] })} disabled={disabled}>
              <SelectTrigger className="h-6 text-[10px] w-28" data-testid="tracking-method"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectLabel className="text-[10px]">Classic tracker</SelectLabel>
                  {CLASSIC_TRACKER_METHODS.map((m) => (
                    <SelectItem key={m} value={m} title={CLASSIC_TRACKER_INFO[m].hint}>{CLASSIC_TRACKER_INFO[m].label}</SelectItem>
                  ))}
                </SelectGroup>
                <SelectSeparator />
                <SelectGroup>
                  <SelectLabel className="text-[10px]">MOT trackers (sleap-nn ≥ {MIN_SLEAP_NN_MOT_TRACKER_VERSION})</SelectLabel>
                  {MOT_TRACKERS.map((m) => (
                    <SelectItem key={m} value={m} title={MOT_TRACKER_INFO[m].hint}>{MOT_TRACKER_INFO[m].label}</SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          {methodHint && (
            <p className="text-[10px] text-muted-foreground" data-testid="tracking-method-hint">{methodHint}</p>
          )}
          {mot ? (
            <TrackerOptionRow field={trackerField("motSimilarity")} {...row} />
          ) : (
            <div className="flex items-center justify-between gap-2">
              <FieldLabel label="Similarity" hint="Metric for comparing instances across frames. OKS uses keypoint positions, IoU uses bounding boxes, Centroids uses center distance." />
              <Select value={similarityForNodeCount(v.similarityMethod, nodeCount)} onValueChange={(x) => set({ similarityMethod: x as TrackingValues["similarityMethod"] })} disabled={disabled}>
                <SelectTrigger className="h-6 text-[10px] w-28" data-testid="tracking-similarity"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="oks" disabled={!similarityAllowed("oks", nodeCount)}>OKS</SelectItem>
                  <SelectItem value="iou" disabled={!similarityAllowed("iou", nodeCount)}>IoU</SelectItem>
                  <SelectItem value="centroids">Centroid dist.</SelectItem>
                  <SelectItem value="euclidean_dist">Euclidean dist.</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          {nodeCount === 1 && (
            <p className="text-[10px] text-muted-foreground" data-testid="single-point-similarity-note">
              {SINGLE_POINT_SIMILARITY_NOTE}
            </p>
          )}
          {!mot && (
            <>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel label="Matching" hint="Algorithm for assigning detections to tracks. Hungarian finds the globally optimal assignment; Greedy is faster but may be suboptimal." />
                <Select value={v.matchingMethod} onValueChange={(x) => set({ matchingMethod: x as TrackingValues["matchingMethod"] })} disabled={disabled}>
                  <SelectTrigger className="h-6 text-[10px] w-28"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hungarian">Hungarian</SelectItem>
                    <SelectItem value="greedy">Greedy</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <NumField label="Window size" value={v.trackingWindowSize} onChange={(x) => set({ trackingWindowSize: x })}
                hint="Number of past frames used as matching candidates. Fixed Window (default) uses the last N frames; Local Queues (used automatically when Max Tracks is set) keeps the last N instances per track ID instead — more robust to track breaks and occlusions."
                min={1} max={100} disabled={disabled} />
            </>
          )}
          <div className="space-y-1">
            <NumField label={mot ? "Animals (max tracks)" : "Max tracks"} value={v.maxTracks ?? 0}
              hint={mot
                ? "The known number of animals. Identity linking then runs at the end of each video and keeps at most this many tracks. Leave on No limit when the count varies."
                : "Maximum number of simultaneous tracks. Leave empty for no limit; set to the number of animals if known. Setting this automatically switches matching to Local Queues, since Fixed Window ignores this cap."}
              onChange={(x) => set({ maxTracks: x })} min={1} max={100} disabled={disabled || v.noMaxTracks} />
            <Check label="No limit" checked={v.noMaxTracks}
              onChange={(x) => set(!x && v.maxTracks === null ? { noMaxTracks: x, maxTracks: 2 } : { noMaxTracks: x })}
              disabled={disabled} />
          </div>
          <TrackerOptionRow field={trackerField("linkTracklets")} {...row} />
          {mot && (
            <PanelSection title="Advanced">
              {motInfo && (
                <p className="text-[10px] text-muted-foreground" data-testid="tracking-mot-note">
                  Empty fields use the {motInfo.label} preset (shown in grey). The classic tracker&apos;s
                  window, matching and clean-up options don&apos;t apply to it.
                </p>
              )}
              {visibleTrackerFields("mot", ctx).map((field) => (
                <TrackerOptionRow key={field.key} field={field} {...row} />
              ))}
              <button type="button" className="text-[10px] text-muted-foreground underline hover:text-foreground disabled:opacity-50 disabled:no-underline"
                onClick={() => set(Object.fromEntries(MOT_PRESET_KEYS.map((k) => [k, null])) as Partial<TrackingValues>)}
                disabled={disabled || !motPresetSet} data-testid="tracking-mot-reset">
                Reset to {motInfo?.label ?? "tracker"} preset
              </button>
            </PanelSection>
          )}
          {!mot && (
          <PanelSection title="Advanced">
            {visibleTrackerFields("classic", ctx).map((field) => (
              <TrackerOptionRow key={field.key} field={field} {...row} />
            ))}
            <NumField label="Robust (quantile)" value={v.robust} onChange={(x) => set({ robust: x })}
              hint="If between 0 and 1 (exclusive), uses a robust quantile similarity score instead of the plain max across matched keypoints — 0.95 is a good starting value. Leave at 1 to use max similarity (non-robust)."
              min={0} max={1} step={0.05} disabled={disabled} />
            <Check label="Connect single-frame breaks" checked={v.connectSingleBreaks}
              hint="When Max Tracks is set (Local Queues matching), reconnects a track break where exactly one track is lost and exactly one new track is spawned in the same frame — fixes brief detection dropouts without merging unrelated tracks."
              onChange={(x) => set({ connectSingleBreaks: x })} disabled={disabled} />
            <NumField label="Min match points" value={v.minMatchPoints} onChange={(x) => set({ minMatchPoints: x })}
              hint="Minimum number of non-missing keypoints an instance needs to be considered a valid match candidate."
              min={0} disabled={disabled} />
            <NumField label="Min new-track points" value={v.minNewTrackPoints} onChange={(x) => set({ minNewTrackPoints: x })}
              hint="Minimum number of non-missing keypoints required before an unmatched instance is allowed to spawn a new track."
              min={0} disabled={disabled} />
            <div className="flex items-center justify-between gap-2">
              <FieldLabel label="Scoring reduction" hint="How to combine multiple similarity scores when several detections could match the same track: Mean averages them, Max takes the best score, Robust quantile is tolerant of outlier scores." />
              <Select value={v.scoringReduction} onValueChange={(x) => set({ scoringReduction: x as TrackingValues["scoringReduction"] })} disabled={disabled}>
                <SelectTrigger className="h-6 text-[10px] w-28"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="mean">Mean</SelectItem>
                  <SelectItem value="max">Max</SelectItem>
                  <SelectItem value="robust_quantile">Robust quantile</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <NullableNumField label="Target instance count" value={v.trackingTargetInstanceCount}
              hint="Target number of instances to track per frame. Required by Kalman filtering and Pre-cull; auto-derived from Max Tracks/Max Instances if left empty."
              onChange={(x) => set({ trackingTargetInstanceCount: x })} min={1} max={100} placeholder="Auto" disabled={disabled} />
            <Check label="Pre-cull to target" checked={v.trackingPreCullToTarget}
              hint="Before tracking, discard detections above the target instance count for that frame."
              onChange={(x) => set({ trackingPreCullToTarget: x })} disabled={disabled} />
            {v.trackingPreCullToTarget && (
              <NumField label="Pre-cull IoU threshold" value={v.trackingPreCullIouThreshold} onChange={(x) => set({ trackingPreCullIouThreshold: x })}
                hint="IoU threshold used to remove overlapping instances above the target count before tracking."
                min={0} max={1} step={0.05} disabled={disabled} />
            )}
            <NullableNumField label="Clean-up instance count" value={v.trackingCleanInstanceCount}
              hint="After tracking, cull instances above this target count per frame — unlike Pre-cull (which trims before tracking), this trims the tracked output. Leave empty to disable."
              onChange={(x) => set({ trackingCleanInstanceCount: x })} min={1} max={100} placeholder="Disabled" disabled={disabled} />
            {v.trackingCleanInstanceCount != null && (
              <NumField label="Clean-up IoU threshold" value={v.trackingCleanIouThreshold} onChange={(x) => set({ trackingCleanIouThreshold: x })}
                hint="IoU threshold used when culling instances above the clean-up target count after tracking."
                min={0} max={1} step={0.05} disabled={disabled} />
            )}
          </PanelSection>
          )}

          {v.trackerMethod === "flow" && (
            <>
              <div className="pt-1 text-[10px] font-medium text-muted-foreground">Optical Flow</div>
              <NumField label="Image scale" value={v.flowImgScale} onChange={(x) => set({ flowImgScale: x })}
                hint="Scale factor for images before computing optical flow. Lower values are faster but less precise."
                min={0.1} max={2} step={0.1} disabled={disabled} />
              <NumField label="Flow window size" value={v.flowWindowSize} onChange={(x) => set({ flowWindowSize: x })}
                hint="Size of the search window for optical flow computation. Larger windows handle faster motion but are slower."
                min={3} max={99} step={2} disabled={disabled} />
              <NumField label="Pyramid levels" value={v.flowMaxLevels} onChange={(x) => set({ flowMaxLevels: x })}
                hint="Number of image pyramid levels for multi-scale optical flow. More levels handle larger displacements."
                min={1} max={10} disabled={disabled} />
            </>
          )}

          {v.trackerMethod === "kalman" && (
            <>
              <div className="pt-1 text-[10px] font-medium text-muted-foreground">Kalman Filter</div>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel label="Track features" hint="What the motion model tracks. Centroid (default) rigidly translates the last pose using a single filter per track — stable and recommended. Keypoints runs one filter per node for noisier but sometimes more distinctive per-node motion; pair it with a permissive similarity setting." />
                <Select value={v.kfTrackFeatures} onValueChange={(x) => set({ kfTrackFeatures: x as TrackingValues["kfTrackFeatures"] })} disabled={disabled}>
                  <SelectTrigger className="h-6 text-[10px] w-28"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="centroid">Centroid</SelectItem>
                    <SelectItem value="keypoints">Keypoints</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <NumField label="Init frame count" value={v.kfInitFrameCount} onChange={(x) => set({ kfInitFrameCount: x })}
                hint="Number of warm-up frames tracked with the base tracker before the Kalman filters are fit via EM."
                min={1} disabled={disabled} />
              <NumField label="Reset gap size" value={v.kfResetGapSize} onChange={(x) => set({ kfResetGapSize: x })}
                hint="Number of consecutive missed frames after which a stale track's Kalman filter is reset."
                min={1} disabled={disabled} />
              <FieldLabel label="Tracked nodes (all if none checked)" hint="Skeleton nodes to track with the motion model. Useful for restricting to a stable subset, e.g. spine nodes. Leave all unchecked to use every node." />
              {kalmanNodes}
            </>
          )}
        </>
      )}
    </>
  );
}


// ── Panel ─────────────────────────────────────────────────────────────────────

/**
 * Not gated on several skeletons (#99): on such a project every model is
 * matched to the project skeleton with the same node names, and each
 * skeleton's models run (and merge) separately — see multiSkeletonInference.ts.
 */
export function InferencePanel() {
  return <InferencePanelContent />;
}

/** Reads a small worker-side text file over Connect (`fs.read`, paged). */
async function readWorkerText(path: string): Promise<string> {
  const client = useConnectStore.getState()._client;
  if (!client) throw new Error("Not connected to a worker");
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const { content, eof } = await client.fsRead(path, offset);
    chunks.push(content);
    offset += content.length;
    if (eof || content.length === 0) break;
  }
  const all = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    all.set(c, pos);
    pos += c.length;
  }
  return new TextDecoder().decode(all);
}

/** Reads a local text file (desktop). */
async function readLocalText(path: string): Promise<string> {
  const { readTextFile } = await import("@tauri-apps/plugin-fs");
  return readTextFile(path);
}

function InferencePanelContent() {
  const video = useAppStore((s) => s.video);
  const projectPath = useAppStore((s) => s.projectPath);
  // The seekbar selection: the "Selected clip" target, and the starting
  // values of a custom range.
  const seekbarSelection = useAppStore((s) => s.frameRange);
  const selectedClip = normalizeClip(seekbarSelection);
  const skeleton = useAppStore((s) => s.skeleton);
  const labels = useAppStore((s) => s.labels);
  // Instances' skeletons change on edits (editSeq) and undo (overlayVersion);
  // the skeleton list on Add/undo. Recount only then.
  const editSeq = useAppStore((s) => s.editSeq);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const skeletonObjects = useAppStore((s) => s.labels?.skeletons.length ?? 0);
  const multiSkeleton = useMemo(
    () => hasMultipleSkeletons(labels, skeleton),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, skeleton, editSeq, overlayVersion, skeletonObjects]
  );
  // The single-skeleton Kalman node picker's nodes. Several skeletons: each
  // skeleton's tab (and the Full Configuration window) lists its own nodes.
  const skeletonNodeNames = multiSkeleton ? [] : (skeleton?.nodes?.map((n) => n.name) ?? []);
  const tools = useEnvironmentStore((s) => s.tools);
  const pythonCheck = useEnvironmentStore((s) => s.pythonCheck);
  const detectionStatus = useEnvironmentStore((s) => s.detectionStatus);
  const refresh = useEnvironmentStore((s) => s.refresh);

  useEffect(() => {
    if (isTauri && detectionStatus === "idle") refresh();
  }, [refresh, detectionStatus]);

  const inferenceStatus = useInferenceStore((s) => s.status);
  const progress = useInferenceStore((s) => s.progress);
  const log = useInferenceStore((s) => s.log);
  const error = useInferenceStore((s) => s.error);
  const outputPath = useInferenceStore((s) => s.outputPath);
  const startedAt = useInferenceStore((s) => s.startedAt);
  const startInference = useInferenceStore((s) => s.startInference);
  const cancelInference = useInferenceStore((s) => s.cancelInference);
  const loadAndMergeResults = useInferenceStore((s) => s.loadAndMergeResults);
  const pendingRemoteMerge = useInferenceStore((s) => s.pendingRemoteMerge);
  const mergePendingRemoteResults = useInferenceStore((s) => s.mergePendingRemoteResults);
  const reset = useInferenceStore((s) => s.reset);

  // Config state
  const [pipeline, setPipeline] = useState<PipelineType>(DEFAULTS.pipeline);
  const [trackOnly, setTrackOnly] = useState(DEFAULTS.trackOnly);
  const [logDialogOpen, setLogDialogOpen] = useState(false);
  const [modelPaths, setModelPaths] = useState<string[]>([]);
  const [frameRange, setFrameRange] = useState<FrameRange>("suggestions");
  const [frameStart, setFrameStart] = useState("0");
  const [frameEnd, setFrameEnd] = useState("1000");
  const [sampleCount, setSampleCount] = useState(20);
  const [excludeUserLabeled, setExcludeUserLabeled] = useState(DEFAULTS.excludeUserLabeled);
  const [existingPredictions, setExistingPredictions] = useState(DEFAULTS.existingPredictions);
  const [batchSize, setBatchSize] = useState(DEFAULTS.batchSize);
  const [device, setDevice] = useState(DEFAULTS.device);
  const [runtime, setRuntime] = useState(DEFAULTS.runtime);
  // GPU backend, used to gate the TensorRT runtime option (NVIDIA/Linux/Windows
  // only — detectGpu() returns "cuda" exactly there; Mac returns mps/cpu).
  const [gpuBackend, setGpuBackend] = useState<string | null>(null);
  useEffect(() => {
    if (isTauri) detectGpu().then(setGpuBackend).catch(() => setGpuBackend(null));
  }, []);
  const [maxInstances, setMaxInstances] = useState<number | null>(DEFAULTS.maxInstances);
  const [noMaxInstances, setNoMaxInstances] = useState(true);
  const [peakThreshold, setPeakThreshold] = useState(DEFAULTS.peakThreshold);
  const [integralRefinement, setIntegralRefinement] = useState<IntegralRefinementMethod>(
    normalizeIntegralRefinement(DEFAULTS.integralRefinement),
  );
  const [integralPatchSize, setIntegralPatchSize] = useState(DEFAULTS.integralPatchSize);
  const [precision, setPrecision] = useState<InferencePrecision>(DEFAULTS.precision ?? "32");
  const [uploadBatches, setUploadBatches] = useState(DEFAULTS.uploadBatches ?? false);
  const [flipTest, setFlipTest] = useState(DEFAULTS.flipTest ?? false);
  const [rescore, setRescore] = useState(DEFAULTS.rescore ?? false);
  const [bboxNmsIou, setBboxNmsIou] = useState<number | null>(DEFAULTS.bboxNmsIou ?? null);
  // "Poses on Boxes" and other box options (#659).
  const [givenBoxes, setGivenBoxes] = useState<"predicted" | "drawn" | "gt">(DEFAULTS.givenBoxes ?? "predicted");
  const [boxScoreThreshold, setBoxScoreThreshold] = useState<number>(DEFAULTS.boxScoreThreshold ?? 0);
  const [rescoreThreshold, setRescoreThreshold] = useState<number | null>(DEFAULTS.rescoreThreshold ?? null);
  const [inferMaxHeight, setInferMaxHeight] = useState<number | null>(DEFAULTS.inferMaxHeight ?? null);
  const [inferMaxWidth, setInferMaxWidth] = useState<number | null>(DEFAULTS.inferMaxWidth ?? null);
  const [trimInstances, setTrimInstances] = useState<boolean>(DEFAULTS.trimInstances ?? true);
  const [bboxVisBeta, setBboxVisBeta] = useState<number>(DEFAULTS.bboxVisBeta ?? 0);
  const [probposeThreshold, setProbposeThreshold] = useState<number>(DEFAULTS.probposeThreshold ?? 0);
  const [chiralityView, setChiralityView] = useState<ChiralityView>(DEFAULTS.chiralityView ?? "auto");
  const [poseNmsOksThreshold, setPoseNmsOksThreshold] = useState<number | null>(
    DEFAULTS.poseNmsOksThreshold ?? null,
  );
  const [poseNmsBoxIou, setPoseNmsBoxIou] = useState<number>(
    DEFAULTS.poseNmsBoxIou ?? DEFAULT_POSE_NMS_BOX_IOU,
  );
  const [slpVersion, setSlpVersion] = useState<InferenceSlpVersion>(DEFAULTS.slpVersion ?? "auto");
  const [nPoints, setNPoints] = useState(DEFAULTS.nPoints);
  const [maxEdgeLengthRatio, setMaxEdgeLengthRatio] = useState(DEFAULTS.maxEdgeLengthRatio);
  const [distPenaltyWeight, setDistPenaltyWeight] = useState(DEFAULTS.distPenaltyWeight);
  const [minLineScores, setMinLineScores] = useState(DEFAULTS.minLineScores);
  const [tracking, setTracking] = useState(DEFAULTS.tracking);
  const [trackerMethod, setTrackerMethod] = useState(DEFAULTS.trackerMethod);
  const [similarityMethod, setSimilarityMethod] = useState(DEFAULTS.similarityMethod);
  const [matchingMethod, setMatchingMethod] = useState(DEFAULTS.matchingMethod);
  const [trackingWindowSize, setTrackingWindowSize] = useState(DEFAULTS.trackingWindowSize);
  const [maxTracks, setMaxTracks] = useState<number | null>(DEFAULTS.maxTracks);
  const [noMaxTracks, setNoMaxTracks] = useState(true);
  const [connectSingleBreaks, setConnectSingleBreaks] = useState(DEFAULTS.connectSingleBreaks);
  const [robust, setRobust] = useState(DEFAULTS.robust);
  const [minMatchPoints, setMinMatchPoints] = useState(DEFAULTS.minMatchPoints);
  const [minNewTrackPoints, setMinNewTrackPoints] = useState(DEFAULTS.minNewTrackPoints);
  const [scoringReduction, setScoringReduction] = useState(DEFAULTS.scoringReduction);
  const [trackingTargetInstanceCount, setTrackingTargetInstanceCount] = useState<number | null>(DEFAULTS.trackingTargetInstanceCount);
  const [trackingPreCullToTarget, setTrackingPreCullToTarget] = useState(DEFAULTS.trackingPreCullToTarget);
  const [trackingPreCullIouThreshold, setTrackingPreCullIouThreshold] = useState(DEFAULTS.trackingPreCullIouThreshold);
  const [trackingCleanInstanceCount, setTrackingCleanInstanceCount] = useState<number | null>(DEFAULTS.trackingCleanInstanceCount);
  const [trackingCleanIouThreshold, setTrackingCleanIouThreshold] = useState(DEFAULTS.trackingCleanIouThreshold);
  // MOT trackers, identity linking and the classic additions (lib/trackerOptions.ts), kept together.
  const [trackerOptions, setTrackerOptions] = useState<TrackerOptions>({ ...TRACKER_OPTION_DEFAULTS });
  const patchTrackerOptions = (patch: Partial<TrackerOptions>) => setTrackerOptions((prev) => ({ ...prev, ...patch }));
  const [flowImgScale, setFlowImgScale] = useState(DEFAULTS.flowImgScale);
  const [flowWindowSize, setFlowWindowSize] = useState(DEFAULTS.flowWindowSize);
  const [flowMaxLevels, setFlowMaxLevels] = useState(DEFAULTS.flowMaxLevels);
  const [kfTrackFeatures, setKfTrackFeatures] = useState(DEFAULTS.kfTrackFeatures);
  const [kfInitFrameCount, setKfInitFrameCount] = useState(DEFAULTS.kfInitFrameCount);
  const [kfNodeIndices, setKfNodeIndices] = useState<number[]>(DEFAULTS.kfNodeIndices);
  const [kfResetGapSize, setKfResetGapSize] = useState(DEFAULTS.kfResetGapSize);
  const [ensureChannels, setEnsureChannels] = useState(DEFAULTS.ensureChannels);
  const [filterOverlapping, setFilterOverlapping] = useState(DEFAULTS.filterOverlapping);
  const [filterMethod, setFilterMethod] = useState(DEFAULTS.filterMethod);
  const [filterThreshold, setFilterThreshold] = useState(DEFAULTS.filterThreshold);
  const [filterMinVisibleNodes, setFilterMinVisibleNodes] = useState<number | null>(DEFAULTS.filterMinVisibleNodes);
  const [filterMinVisibleNodeFraction, setFilterMinVisibleNodeFraction] = useState<number | null>(DEFAULTS.filterMinVisibleNodeFraction);
  const [filterMinMeanNodeScore, setFilterMinMeanNodeScore] = useState<number | null>(DEFAULTS.filterMinMeanNodeScore);
  const [filterMinInstanceScore, setFilterMinInstanceScore] = useState<number | null>(DEFAULTS.filterMinInstanceScore);
  const [filterMinCentroidDistance, setFilterMinCentroidDistance] = useState<number | null>(DEFAULTS.filterMinCentroidDistance);
  const [merging, setMerging] = useState(false);
  const [configDialogOpen, setConfigDialogOpen] = useState(false);
  const managedWorkerStatus = useManagedWorkerStore((s) => s.status);
  const workerGpuBusy =
    isTauri &&
    isManagedWorkerActive(managedWorkerStatus) &&
    (managedWorkerStatus?.running_jobs ?? 0) > 0;

  // The single-skeleton Tracking section's values, for TrackingFields.
  const singleTracking: TrackingValues = {
    tracking, trackerMethod, similarityMethod, matchingMethod, trackingWindowSize,
    maxTracks, noMaxTracks, connectSingleBreaks, robust, minMatchPoints, minNewTrackPoints,
    scoringReduction, trackingTargetInstanceCount, trackingPreCullToTarget,
    trackingPreCullIouThreshold, trackingCleanInstanceCount, trackingCleanIouThreshold,
    flowImgScale, flowWindowSize, flowMaxLevels, kfTrackFeatures, kfInitFrameCount, kfResetGapSize,
    ...trackerOptions,
  };
  const singleTrackingSetters: { [K in Exclude<keyof TrackingValues, TrackerOptionKey>]: (v: TrackingValues[K]) => void } = {
    tracking: setTracking, trackerMethod: setTrackerMethod, similarityMethod: setSimilarityMethod,
    matchingMethod: setMatchingMethod, trackingWindowSize: setTrackingWindowSize,
    maxTracks: setMaxTracks, noMaxTracks: setNoMaxTracks, connectSingleBreaks: setConnectSingleBreaks,
    robust: setRobust, minMatchPoints: setMinMatchPoints, minNewTrackPoints: setMinNewTrackPoints,
    scoringReduction: setScoringReduction, trackingTargetInstanceCount: setTrackingTargetInstanceCount,
    trackingPreCullToTarget: setTrackingPreCullToTarget, trackingPreCullIouThreshold: setTrackingPreCullIouThreshold,
    trackingCleanInstanceCount: setTrackingCleanInstanceCount, trackingCleanIouThreshold: setTrackingCleanIouThreshold,
    flowImgScale: setFlowImgScale, flowWindowSize: setFlowWindowSize, flowMaxLevels: setFlowMaxLevels,
    kfTrackFeatures: setKfTrackFeatures, kfInitFrameCount: setKfInitFrameCount, kfResetGapSize: setKfResetGapSize,
  };
  const setSingleTracking = (patch: Partial<TrackingValues>) => {
    const trackerPatch: Partial<TrackerOptions> = {};
    for (const k of Object.keys(patch) as (keyof TrackingValues)[]) {
      if ((TRACKER_OPTION_KEYS as readonly string[]).includes(k)) {
        (trackerPatch as Record<string, unknown>)[k] = patch[k];
      } else {
        (singleTrackingSetters[k as Exclude<keyof TrackingValues, TrackerOptionKey>] as (v: unknown) => void)(patch[k]);
      }
    }
    if (Object.keys(trackerPatch).length > 0) patchTrackerOptions(trackerPatch);
  };

  // Several skeletons: each skeleton's own Max instances / peak threshold /
  // tracking (one tab per skeleton with models), saved by name + node set.
  const savedSkeletonSettings = useSkeletonInferenceSettingsStore((s) => s.bySkeleton);
  const updateSkeletonSettings = useSkeletonInferenceSettingsStore((s) => s.update);
  const resetSkeletonSettings = useSkeletonInferenceSettingsStore((s) => s.resetSkeleton);
  const settingsForRun = (run: Pick<SkeletonRunPlan, "skeleton">): SkeletonInferenceSettings =>
    skeletonInferenceSettings(savedSkeletonSettings, skeletonSettingsKey(run.skeleton));
  const [activeSkeletonTab, setActiveSkeletonTab] = useState<string | null>(null);
  const logRef = useRef<HTMLPreElement>(null);

  // Remote inference state
  // Where it starts: Preferences ▸ Compute ▸ Run jobs on (always a worker on the web).
  const [remoteEnabled, setRemoteEnabled] = useState(() =>
    initialRemoteEnabled(isTauri, useAppStore.getState().runJobsOn, useConnectStore.getState().selectedWorkerId),
  );
  const [remoteDataPath, setRemoteDataPath] = useState("");
  const [remoteModelPaths, setRemoteModelPaths] = useState<string[]>([]);
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false);
  const [fileBrowserMode, setFileBrowserMode] = useState<"directory" | "file">("directory");
  const [fileBrowserCallback, setFileBrowserCallback] = useState<((path: string) => void) | null>(null);

  const connectionStatus = useConnectStore((s) => s.connectionStatus);
  const selectedWorkerId = useConnectStore((s) => s.selectedWorkerId);
  const clientFor = useConnectStore((s) => s.clientFor);
  // What the selected worker supports (`worker.info`), to say which
  // settings it won't apply (see remoteInferenceSupport.ts & centroidOnly.ts).
  const [activeWorkerInfo, setActiveWorkerInfo] = useState<WorkerInfo | undefined>(undefined);
  const workerFeatures = activeWorkerInfo?.features ?? [];
  useEffect(() => {
    setActiveWorkerInfo(undefined);
    if (!remoteEnabled || !selectedWorkerId || connectionStatus !== "connected") return;
    let cancelled = false;
    void (async () => {
      try {
        const info = await (await clientFor(selectedWorkerId)).workerInfo();
        if (!cancelled) setActiveWorkerInfo(info);
      } catch {
        /* unknown: treat as a worker without extra features */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [remoteEnabled, selectedWorkerId, connectionStatus, clientFor]);
  const connectedMounts = useConnectStore((s) => s.workerMounts);

  // Empty (not ["/"]) while disconnected: RemoteFileBrowser treats a single
  // mount as "browse it directly", which would immediately hit connectStore's
  // "Not connected to worker" error instead of showing an empty/disabled state.
  const workerMounts =
    connectionStatus === "connected" ? connectedMounts.map((m) => m.path) : [];

  // The tutorial's whole-video inference step starts with the target already
  // on the entire current video, so the user only has to click Run Inference.
  // Set on entering the step only, so a target picked afterwards is kept.
  const onTutorialInferenceStep = useAppStore(
    (s) => s.tutorialActive && s.tutorialSteps[s.tutorialStepIndex]?.id === RUN_INFERENCE_STEP.id,
  );
  useEffect(() => {
    if (onTutorialInferenceStep) setFrameRange("video");
  }, [onTutorialInferenceStep]);

  // Track-only needs a temporally CONTIGUOUS run of frames to track across —
  // a single frame or a scattered subset (suggestions/user-labeled/predicted/
  // random) has no meaningful "previous frame" for the tracker to associate
  // against. If Track only is enabled while one of those is selected, fall
  // back to a contiguous target instead of leaving an option selected that's
  // no longer even shown in the dropdown.
  useEffect(() => {
    if (trackOnly && !["video", "all_videos", "custom", "clip"].includes(frameRange)) {
      setFrameRange("video");
    }
  }, [trackOnly, frameRange]);

  // Elapsed time ticker
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (inferenceStatus !== "running" || !startedAt) return;
    setElapsed(Date.now() - startedAt);
    const id = setInterval(() => setElapsed(Date.now() - startedAt), 1000);
    return () => clearInterval(id);
  }, [inferenceStatus, startedAt]);

  // Auto-scroll log
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  // Auto-detect trained models: if the project has a `models/` folder with a
  // trained run for every head the selected pipeline needs, default to the
  // most recently trained one per head — mirrors legacy SLEAP's
  // TrainingConfigsGetter auto-selecting the most recent trained config.
  // Never overwrites an existing selection (manual pick or a prior
  // auto-detect), and never runs for remote inference (no local project dir).
  useEffect(() => {
    if (!isTauri || remoteEnabled || !projectPath) return;
    let cancelled = false;
    (async () => {
      const [{ findTrainedModels, pickModelsForPipeline }, { dirname }] = await Promise.all([
        import("@/lib/modelDiscovery"),
        import("@tauri-apps/api/path"),
      ]);
      const projectDir = await dirname(projectPath);
      const models = await findTrainedModels(projectDir);
      if (cancelled) return;
      setDiscovered(models);
      const projectLabels = useAppStore.getState().labels;
      let picked: string[];
      if (multiSkeleton && projectLabels) {
        // One model set per project skeleton, matched by node names.
        const { pickModelsForSkeletons } = await import("@/lib/multiSkeletonInference");
        const infos = await Promise.all(models.map((m) => readModelInfo(m.path, readLocalText)));
        if (cancelled) return;
        picked = pickModelsForSkeletons(
          infos,
          projectLabels.skeletons,
          skeletonsInUse(projectLabels, useAppStore.getState().skeleton),
        );
      } else {
        picked = pickModelsForPipeline(models, pipeline);
      }
      if (picked.length === 0) return;
      setModelPaths((prev) => (prev.length === 0 ? picked : prev));
    })();
    return () => {
      cancelled = true;
    };
  }, [remoteEnabled, projectPath, pipeline, multiSkeleton]);

  // Head of each local model directory, so Run can require one per head the
  // pipeline needs. Worker paths can't be read from here.
  const [modelHeads, setModelHeads] = useState<Record<string, ModelHead | null>>({});
  const anyExportedModel = modelPaths.some((p) => modelHeads[p]?.exported);
  // "Run with" ONNX / TensorRT on checkpoints: say the run exports first, or
  // why it can't (lib/exportOnDemand.ts; the store falls back to the checkpoints).
  const engineExportNote = useMemo(() => {
    if (remoteEnabled || trackOnly || multiSkeleton || modelPaths.length === 0) return null;
    if (!needsOnDemandExport(runtime, modelPaths.map((p) => modelHeads[p]?.exported ?? null))) return null;
    const label = runtime === "onnx" ? "ONNX" : "TensorRT";
    const plan = planOnDemandExport(
      modelPaths.map((path) => ({ path, headKey: modelHeads[path]?.headKey ?? null })),
      runtime as "onnx" | "tensorrt",
      "fp16",
    );
    if ("problem" in plan) return { problem: true, text: `Can't export these models to ${label} (${plan.problem}), so the checkpoints run.` };
    return { problem: false, text: `Exports the models to ${label} first, once; later runs reuse it.` };
  }, [remoteEnabled, trackOnly, multiSkeleton, modelPaths, modelHeads, runtime]);
  useEffect(() => {
    if (!isTauri || remoteEnabled) return;
    const unread = modelPaths.filter((p) => !(p in modelHeads));
    if (unread.length === 0) return;
    let cancelled = false;
    Promise.all(unread.map(async (p) => [p, await readModelHead(p)] as const)).then((entries) => {
      if (!cancelled) setModelHeads((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    });
    return () => {
      cancelled = true;
    };
  }, [modelPaths, modelHeads, remoteEnabled]);

  // ── Stage slots (local, one skeleton) ──────────────────────────────
  // Task → Approach (+ Identity) name the pipeline (lib/models/pipelines.ts);
  // each of its stages is a slot holding one model, picked from the runs the
  // scan found or browsed for. Worker runs and several skeletons keep the
  // model list below.
  const [discovered, setDiscovered] = useState<DiscoveredModel[]>([]);
  const slotUi = isTauri && !remoteEnabled && !multiSkeleton;
  const pipelineDef = pipelineForPipelineType(pipeline);
  const task: ModelTask = pipelineDef?.task ?? "poses";
  const approaches = inferenceApproaches(task);
  const approach = approaches.find((a) => a.approach === pipelineDef?.approach) ?? approaches[0];
  const stageFamilies = PIPELINE_HEADS[pipeline];
  const modelFits = (path: string, family: string) => {
    const head = modelHeads[path];
    return !!head?.headKey && headTypeMatches(family, head);
  };
  // Each stage's model: the first not-yet-used path that fits it.
  const stagePaths: (string | null)[] = (() => {
    const used = new Set<string>();
    return stageFamilies.map((family) => {
      const p = modelPaths.find((q) => !used.has(q) && modelFits(q, family)) ?? null;
      if (p) used.add(p);
      return p;
    });
  })();
  const unplacedPaths = modelPaths.filter((p) => !stagePaths.includes(p));
  /** Switch pipeline; models that don't fit it are let go, so the scan can fill it. */
  const choosePipeline = (next: PipelineType) => {
    if (next === pipeline) return;
    setPipeline(next);
    const fits = assignModelsToStages(next, (i, family) => modelFits(modelPaths[i], family), modelPaths.length);
    if (!fits) setModelPaths([]);
  };
  const chooseTask = (t: ModelTask) => {
    const first = inferenceApproaches(t)[0];
    if (first && t !== task) choosePipeline(first.pipelineType);
  };
  const chooseApproach = (a: string, identity: boolean) => {
    const next = inferenceApproaches(task).find((x) => x.approach === a);
    if (next) choosePipeline(identity && next.identityPipelineType ? next.identityPipelineType : next.pipelineType);
  };
  const setStagePath = (stage: number, path: string | null) => {
    const next = stagePaths.map((p, i) => (i === stage ? path : p)).filter((p): p is string => !!p);
    setModelPaths(addUniquePaths(next, unplacedPaths));
  };
  // Dropped or browsed folders set the pipeline they make up.
  const detectPipelineRef = useRef(false);
  useEffect(() => {
    if (!slotUi || !detectPipelineRef.current || modelPaths.length === 0) return;
    if (modelPaths.some((p) => !(p in modelHeads))) return;
    detectPipelineRef.current = false;
    const found = pipelineTypeForModels(modelPaths.length, (i, family) => {
      const head = modelHeads[modelPaths[i]];
      return !!head?.headKey && headTypeMatches(family, head);
    });
    if (found && found !== pipeline) setPipeline(found);
  }, [slotUi, modelPaths, modelHeads, pipeline]);

  // Several skeletons: each model's head + node names (local file, or the
  // worker's copy over Connect), to match it to a project skeleton.
  const [modelInfos, setModelInfos] = useState<Record<string, ModelInfo>>({});
  const activePaths = remoteEnabled ? remoteModelPaths : modelPaths;
  // Local and worker paths are different files: re-read on switching.
  useEffect(() => {
    setModelInfos({});
  }, [remoteEnabled, selectedWorkerId]);
  // A model whose config couldn't be read is retried when it's added again
  // (or via its Retry link): forget failed reads once the path is removed.
  useEffect(() => {
    setModelInfos((prev) => forgetFailedModelReads(prev, activePaths));
  }, [activePaths]);
  const retryModelInfo = (path: string) => setModelInfos((prev) => forgetFailedModelReads(prev, [], [path]));
  useEffect(() => {
    if (!multiSkeleton) return;
    const unread = activePaths.filter((p) => !(p in modelInfos));
    if (unread.length === 0) return;
    let cancelled = false;
    const readText = remoteEnabled ? readWorkerText : readLocalText;
    Promise.all(unread.map((p) => readModelInfo(p, readText))).then((infos) => {
      if (!cancelled) setModelInfos((prev) => ({ ...prev, ...Object.fromEntries(infos.map((i) => [i.path, i])) }));
    });
    return () => {
      cancelled = true;
    };
  }, [multiSkeleton, activePaths, modelInfos, remoteEnabled]);

  const multiPlan = useMemo(() => {
    if (!multiSkeleton || !labels) return null;
    const pending = activePaths.some((p) => !(p in modelInfos));
    const plan = planMultiSkeletonInference(
      activePaths.filter((p) => p in modelInfos).map((p) => modelInfos[p]),
      labels.skeletons,
      skeletonsInUse(labels, skeleton),
    );
    return { plan, pending };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multiSkeleton, labels, skeleton, activePaths, modelInfos, skeletonObjects, editSeq, overlayVersion]);

  const sleapNnAvailable = tools.some(
    (t) => t.name === "sleap-nn" || t.commands?.includes("sleap-nn")
  );
  const isRunning = inferenceStatus === "running";

  // Predict ▸ Inference… asks for the Full Configuration window too (not over
  // a running job).
  // Models ▸ Run Inference: take the models (and their pipeline) it sent.
  const inferenceModelsRequest = useAppStore((s) => s.inferenceModelsRequest);
  useEffect(() => {
    if (!inferenceModelsRequest || isRunning) return;
    useAppStore.getState().set("inferenceModelsRequest", null);
    if (remoteEnabled) {
      toast.info("Turn off Remote to run models from this computer's Library.");
      return;
    }
    setTrackOnly(false);
    setPipeline(inferenceModelsRequest.pipeline);
    setModelPaths(inferenceModelsRequest.paths);
  }, [inferenceModelsRequest, isRunning, remoteEnabled]);
  const configDialogRequest = useAppStore((s) => s.configDialogRequest);
  useEffect(() => {
    if (configDialogRequest !== "inference") return;
    useAppStore.getState().set("configDialogRequest", null);
    if (!isRunning) setConfigDialogOpen(true);
  }, [configDialogRequest, isRunning]);
  const isDone = inferenceStatus === "completed" || inferenceStatus === "error" || inferenceStatus === "cancelled";
  const activeModelPaths = remoteEnabled ? remoteModelPaths : modelPaths;

  // Custom range validation: check against current video's frame count
  const currentVideoFrameCount = video?.shape?.[0] ?? Infinity;
  const clipMissing = frameRange === "clip" && !selectedClip;
  const customRangeInvalid = frameRange === "custom" && (
    Number(frameStart) < 0 ||
    Number(frameEnd) < 0 ||
    Number(frameStart) >= currentVideoFrameCount ||
    Number(frameEnd) >= currentVideoFrameCount ||
    Number(frameStart) > Number(frameEnd) ||
    isNaN(Number(frameStart)) ||
    isNaN(Number(frameEnd))
  );

  const sleapNnVersion = installedSleapNnVersion({ tools, pythonCheck });
  const predictV3Fields = {
    bboxVisBeta,
    probposeThreshold,
    chiralityView,
    poseNmsOksThreshold,
    poseNmsBoxIou,
  };
  const localV3Problem = !remoteEnabled
    ? localPredictOptionsV3Problem(predictV3Fields, sleapNnVersion)
    : null;
  const remoteV3Problem = remoteEnabled
    ? remotePredictOptionsV3Problem(predictV3Fields, activeWorkerInfo)
    : null;
  const predictOptionsV3Problem = remoteEnabled ? remoteV3Problem : localV3Problem;
  // "Poses on Boxes": how many seed boxes the chosen source has.
  const seedCount = useMemo(
    () => (pipeline === "pose-from-boxes" ? seedBoxCount(labels, givenBoxes) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- labels are edited in place
    [pipeline, labels, givenBoxes, editSeq, overlayVersion],
  );
  // Shown under the pipeline as soon as it's picked, before any model is added.
  // (Several skeletons pick a pipeline per skeleton instead.)
  const pipelineProblem =
    !multiSkeleton && !trackOnly && pipeline === "centroid"
      ? centroidOnlyProblem({
          remote: remoteEnabled,
          sleapNnVersion: remoteEnabled ? activeWorkerInfo?.sleapNnVersion : sleapNnVersion,
          workerFeatures: remoteEnabled ? workerFeatures : undefined,
        })
      : !multiSkeleton && !trackOnly && remoteEnabled && activeWorkerInfo &&
          isBoxPipeline(pipeline)
        ? (bboxRemoteProblem(activeWorkerInfo.sleapNnVersion) ?? bboxRemoteInferenceProblem(workerFeatures))
        : !multiSkeleton && !trackOnly
          ? boxInferenceProblem(
              { pipeline, trimInstances, givenBoxes },
              {
                remote: remoteEnabled,
                sleapNnVersion,
                seedCount: pipeline === "pose-from-boxes" ? seedCount : null,
                exportedModel: !remoteEnabled && modelPaths.some((p) => modelHeads[p]?.exported),
              },
            )
          : null;
  // A worker reads its own copy of the project, and sleap-nn (≤ 0.3.5) crashes
  // on frames mixing skeletons: refuse targets that read such frames. Random
  // samples are checked on submit (their frames are drawn then).
  const remoteMixedTarget = multiSkeleton && remoteEnabled && ["frame", "video", "custom", "clip"].includes(frameRange);
  const watchedFrameIdx = useAppStore((s) => (remoteMixedTarget && frameRange === "frame" ? s.frameIdx : -1));
  const remoteMixedProblem = useMemo(() => {
    if (!remoteMixedTarget || !labels || !video) return null;
    const vi = labels.videos.indexOf(video);
    if (vi < 0) return null;
    const range = (frameRange === "custom"
      ? { start: Number(frameStart), end: Number(frameEnd) }
      : frameRange === "clip"
        ? (selectedClip ?? { start: 0, end: 0 })
        : frameRange) as InferenceConfig["frameRange"];
    return remoteMixedFramesProblem(labels, localRunScope({ frameRange: range, videoIndex: vi }, watchedFrameIdx));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteMixedTarget, labels, video, frameRange, frameStart, frameEnd, selectedClip?.start, selectedClip?.end, watchedFrameIdx, editSeq, overlayVersion]);
  const multiTargetProblem =
    multiSkeleton && remoteEnabled ? (remoteMultiSkeletonTargetProblem(frameRange) ?? remoteMixedProblem) : null;
  const modelsProblem = multiSkeleton
    ? trackOnly
      ? "Track only with several skeletons isn't supported yet."
      : multiPlan?.pending
        ? "Reading the models' skeletons…"
        : (multiPlan?.plan.problem ?? null)
    : trackOnly
      ? null
      : pipelineModelsProblem(pipeline, activeModelPaths.map((p) => (remoteEnabled ? null : (modelHeads[p] ?? null))));
  const runBlocker = inferenceRunBlocker({
    remoteEnabled,
    selectedWorkerId,
    workerConnected: connectionStatus === "connected",
    remoteDataPath,
    sleapNnAvailable,
    predictOptionsProblem: predictOptionsV3Problem,
    multiSkeleton,
    trackOnly,
    modelCount: activeModelPaths.length,
    modelsProblem,
    pipelineProblem,
    multiTargetProblem,
    customRangeInvalid,
    clipMissing,
  });
  const canRun = !isRunning && !isDone && runBlocker === null;
  const isTopDown = pipeline === "top-down" || pipeline === "top-down-id" || pipeline === "top-down-bbox" || pipeline === "top-down-bbox-id";
  // sleap-nn tracks poses and masks only, not a detector's boxes.
  // A Centroid Only run on a multi-node skeleton writes centroids, which
  // sleap-nn doesn't track (on a 1-node skeleton it writes instances).
  // The skeleton's own node count: skeletonNodeNames is empty with several skeletons.
  const centroidOutput = centroidOutputFor(skeleton?.nodes?.length ?? 0);
  const trackingUnavailable =
    !trackOnly && (pipeline === "bbox" || (pipeline === "centroid" && centroidOutput === "centroid"));

  // ── Remembered settings (lib/inferenceSettings.ts) ─────────────
  // The panel follows `inferenceSettings` in the app store: restored on mount,
  // saved whenever they change here, and applied again whenever they change
  // anywhere else (Preferences ▸ Compute, its inference defaults editor, Reset
  // Preferences), so those changes show here and stick instead of being
  // overwritten by this panel's next save. `restored` keeps the first render's
  // defaults from overwriting what was saved: it turns true in the same update
  // as the restored values, so the first save has them. `lastSavedRef` is what
  // this panel last saved, to tell its own saves from changes made elsewhere.
  const [restored, setRestored] = useState(false);
  const lastSavedRef = useRef<string | null>(null);
  useEffect(() => {
    // Every setting, saved or default: a key missing from the store (or the
    // whole store value, after a reset) goes back to its default here too.
    const applySaved = (raw: unknown) => {
      const saved = resolveSavedInferenceSettings(raw);
      const apply: { [K in keyof SavedInferenceSettings]-?: (v: NonNullable<SavedInferenceSettings[K]> | null) => void } = {
        pipeline: (v) => v && setPipeline(v),
        sampleCount: (v) => v != null && setSampleCount(v),
        excludeUserLabeled: (v) => v != null && setExcludeUserLabeled(v),
        existingPredictions: (v) => v && setExistingPredictions(v),
        batchSize: (v) => v != null && setBatchSize(v),
        device: (v) => v && setDevice(v),
        runtime: (v) => v && setRuntime(v),
        maxInstances: (v) => {
          setNoMaxInstances(v == null);
          if (v != null) setMaxInstances(v);
        },
        peakThreshold: (v) => v != null && setPeakThreshold(v),
        integralRefinement: (v) => v != null && setIntegralRefinement(normalizeIntegralRefinement(v)),
        integralPatchSize: (v) => v != null && setIntegralPatchSize(v),
        precision: (v) => v && setPrecision(v),
        uploadBatches: (v) => v != null && setUploadBatches(v),
        flipTest: (v) => v != null && setFlipTest(v),
        rescore: (v) => v != null && setRescore(v),
        bboxNmsIou: (v) => setBboxNmsIou(v ?? null),
        givenBoxes: (v) => setGivenBoxes(v ?? "predicted"),
        boxScoreThreshold: (v) => setBoxScoreThreshold(v ?? 0),
        rescoreThreshold: (v) => setRescoreThreshold(v ?? null),
        inferMaxHeight: (v) => setInferMaxHeight(v ?? null),
        inferMaxWidth: (v) => setInferMaxWidth(v ?? null),
        trimInstances: (v) => setTrimInstances(v ?? true),
        bboxVisBeta: (v) => setBboxVisBeta(v ?? 0),
        probposeThreshold: (v) => setProbposeThreshold(v ?? 0),
        chiralityView: (v) => v && setChiralityView(v),
        poseNmsOksThreshold: (v) => setPoseNmsOksThreshold(v ?? null),
        poseNmsBoxIou: (v) => setPoseNmsBoxIou(v ?? DEFAULT_POSE_NMS_BOX_IOU),
        slpVersion: (v) => v && setSlpVersion(v),
        nPoints: (v) => v != null && setNPoints(v),
        maxEdgeLengthRatio: (v) => v != null && setMaxEdgeLengthRatio(v),
        distPenaltyWeight: (v) => v != null && setDistPenaltyWeight(v),
        minLineScores: (v) => v != null && setMinLineScores(v),
        tracking: (v) => v != null && setTracking(v),
        trackerMethod: (v) => v && setTrackerMethod(v),
        similarityMethod: (v) => v && setSimilarityMethod(v),
        matchingMethod: (v) => v && setMatchingMethod(v),
        trackingWindowSize: (v) => v != null && setTrackingWindowSize(v),
        maxTracks: (v) => {
          setNoMaxTracks(v == null);
          if (v != null) setMaxTracks(v);
        },
        connectSingleBreaks: (v) => v != null && setConnectSingleBreaks(v),
        robust: (v) => v != null && setRobust(v),
        minMatchPoints: (v) => v != null && setMinMatchPoints(v),
        minNewTrackPoints: (v) => v != null && setMinNewTrackPoints(v),
        scoringReduction: (v) => v && setScoringReduction(v),
        trackingTargetInstanceCount: (v) => setTrackingTargetInstanceCount(v ?? null),
        trackingPreCullToTarget: (v) => v != null && setTrackingPreCullToTarget(v),
        trackingPreCullIouThreshold: (v) => v != null && setTrackingPreCullIouThreshold(v),
        trackingCleanInstanceCount: (v) => setTrackingCleanInstanceCount(v ?? null),
        trackingCleanIouThreshold: (v) => v != null && setTrackingCleanIouThreshold(v),
        // Null is a value here (the tracker's preset / unset); resolve filled in every key.
        ...(Object.fromEntries(
          TRACKER_OPTION_KEYS.map((k) => [k, (v: unknown) => patchTrackerOptions({ [k]: v ?? TRACKER_OPTION_DEFAULTS[k] } as Partial<TrackerOptions>)]),
        ) as { [K in TrackerOptionKey]: (v: unknown) => void }),
        flowImgScale: (v) => v != null && setFlowImgScale(v),
        flowWindowSize: (v) => v != null && setFlowWindowSize(v),
        flowMaxLevels: (v) => v != null && setFlowMaxLevels(v),
        kfTrackFeatures: (v) => v && setKfTrackFeatures(v),
        kfInitFrameCount: (v) => v != null && setKfInitFrameCount(v),
        kfNodeIndices: (v) => v && setKfNodeIndices(v),
        kfResetGapSize: (v) => v != null && setKfResetGapSize(v),
        ensureChannels: (v) => v && setEnsureChannels(v),
        filterOverlapping: (v) => v != null && setFilterOverlapping(v),
        filterMethod: (v) => v && setFilterMethod(v),
        filterThreshold: (v) => v != null && setFilterThreshold(v),
        filterMinVisibleNodes: (v) => setFilterMinVisibleNodes(v ?? null),
        filterMinVisibleNodeFraction: (v) => setFilterMinVisibleNodeFraction(v ?? null),
        filterMinMeanNodeScore: (v) => setFilterMinMeanNodeScore(v ?? null),
        filterMinInstanceScore: (v) => setFilterMinInstanceScore(v ?? null),
        filterMinCentroidDistance: (v) => setFilterMinCentroidDistance(v ?? null),
        target: (v) => v && setFrameRange(v as FrameRange),
        customStart: (v) => v != null && setFrameStart(v),
        customEnd: (v) => v != null && setFrameEnd(v),
      };
      for (const [k, v] of Object.entries(saved)) {
        (apply as Record<string, (v: unknown) => void>)[k]?.(v);
      }
    };
    applySaved(useAppStore.getState().inferenceSettings);
    setRestored(true);
    return useAppStore.subscribe(
      (s) => s.inferenceSettings,
      (next) => {
        if (JSON.stringify(next) !== lastSavedRef.current) applySaved(next);
      },
    );
  }, []);

  // Several skeletons: one settings tab per skeleton that has models.
  const skeletonRuns = multiSkeleton ? (multiPlan?.plan.runs ?? []) : [];
  const activeRun =
    skeletonRuns.find((r) => String(r.skeletonIndex) === activeSkeletonTab) ?? skeletonRuns[0] ?? null;
  const activeRunKey = activeRun ? skeletonSettingsKey(activeRun.skeleton) : null;
  const activeRunSettings = activeRun ? settingsForRun(activeRun) : null;
  const matchedModelPaths = new Set(skeletonRuns.flatMap((r) => r.modelPaths));

  /** The run's settings as they stand in the panel. */
  const buildInferenceConfig = (): InferenceConfig => {
    // Derive video index from inference target: "current video" targets use the
    // active video from appStore, "all videos" targets use "all"
    const currentVideoTargets = ["frame", "video", "random_video", "custom", "clip"];
    const currentVideoIdx = (() => {
      const { labels, video: activeVideo } = useAppStore.getState();
      if (!labels || !activeVideo) return 0;
      const idx = labels.videos.indexOf(activeVideo);
      return idx >= 0 ? idx : 0;
    })();
    const videoIndex = currentVideoTargets.includes(frameRange as string)
      ? currentVideoIdx
      : ("all" as const);

    return {
      pipeline, trackOnly,
      // Track-only never sends a model: sleap-nn's predict CLI detects
      // "--tracking with no --model_paths" and takes its dedicated
      // retrack-only path (see InferenceConfig.trackOnly's doc).
      modelPaths: trackOnly ? [] : (remoteEnabled ? remoteModelPaths : modelPaths),
      videoIndex,
      frameRange:
        frameRange === "custom"
          ? { start: Number(frameStart), end: Number(frameEnd) }
          : frameRange === "clip"
            ? (selectedClip ?? { start: 0, end: 0 })
            : frameRange,
      sampleCount,
      excludeUserLabeled: trackOnly ? false : excludeUserLabeled,
      existingPredictions, batchSize, device, runtime,
      maxInstances: noMaxInstances ? null : maxInstances,
      peakThreshold,
      integralRefinement, integralPatchSize,
      precision, uploadBatches, flipTest, rescore, bboxNmsIou,
      givenBoxes, boxScoreThreshold, rescoreThreshold, inferMaxHeight, inferMaxWidth, trimInstances,
      bboxVisBeta, probposeThreshold, chiralityView, poseNmsOksThreshold, poseNmsBoxIou,
      slpVersion,
      nPoints, maxEdgeLengthRatio, distPenaltyWeight, minLineScores,
      // Track-only implies tracking is always on, regardless of the
      // (hidden, in this mode) "Enable tracking" checkbox's own state.
      tracking: trackOnly || tracking, trackerMethod, similarityMethod, matchingMethod,
      trackingWindowSize,
      maxTracks: noMaxTracks ? null : maxTracks,
      connectSingleBreaks, robust,
      minMatchPoints, minNewTrackPoints, scoringReduction,
      trackingTargetInstanceCount, trackingPreCullToTarget, trackingPreCullIouThreshold,
      trackingCleanInstanceCount, trackingCleanIouThreshold,
      ...trackerOptions,
      flowImgScale, flowWindowSize, flowMaxLevels,
      kfTrackFeatures, kfInitFrameCount, kfNodeIndices, kfResetGapSize,
      ensureChannels, filterOverlapping, filterMethod, filterThreshold,
      filterMinVisibleNodes, filterMinVisibleNodeFraction, filterMinMeanNodeScore,
      filterMinInstanceScore, filterMinCentroidDistance,
      ...(pipeline === "centroid" ? { centroidOutput } : {}),
      // Several skeletons: one run per skeleton, models matched by node names.
      // Each run uses its own tab's settings (Max instances, peak threshold, tracking).
      skeletonRuns: multiSkeleton && multiPlan
        ? runSpecsFromPlan(multiPlan.plan, (r) => skeletonRunSettings(settingsForRun(r)))
        : undefined,
    };
  };


  // Tracking settings sleap-nn can't run (too old, or a combination it would
  // refuse): shown under Full Configuration and blocks Run. Remote: only on a
  // worker that applies them ("track_options_v3"); any other runs the classic
  // tracker without them (listed with the settings it ignores).
  const trackingProblem = remoteEnabled
    ? remoteTrackingRunProblem(buildInferenceConfig(), activeWorkerInfo, skeleton?.nodes?.length)
    : localTrackingRunProblem(buildInferenceConfig(), sleapNnVersion, skeleton?.nodes?.length);

  // Save on every change (after the restore above has run).
  const settingsJson = JSON.stringify(
    settingsToSave(buildInferenceConfig(), { target: frameRange, customStart: frameStart, customEnd: frameEnd }),
  );
  useEffect(() => {
    if (!restored) return;
    lastSavedRef.current = settingsJson;
    useAppStore.getState().set("inferenceSettings", JSON.parse(settingsJson));
  }, [settingsJson, restored]);

  if (!isTauri && connectionStatus !== "connected") {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
        <p className="text-xs text-muted-foreground">
          Connect to a worker in the Connect tab to start remote inference.
        </p>
      </div>
    );
  }

  /** Add model directories (picked or dropped) to the list in use, skipping repeats. */
  const addModelPaths = (paths: string[]) => {
    if (remoteEnabled) setRemoteModelPaths((prev) => addUniquePaths(prev, paths));
    else {
      detectPipelineRef.current = true;
      setModelPaths((prev) => addUniquePaths(prev, paths));
    }
  };

  const handleAddModel = async () => {
    try {
      const { open: tauriOpen } = await import("@/lib/nativeDialog");
      // Several model folders at once (⌘/Ctrl- or Shift-click in the picker).
      const selected = await tauriOpen({ directory: true, multiple: true, title: "Select Model Folders" });
      const paths = selected == null ? [] : Array.isArray(selected) ? selected : [selected];
      if (paths.length) addModelPaths(paths as string[]);
    } catch { /* cancelled */ }
  };

  /** Click on the Models box: this computer's folder picker, or the worker's browser. */
  const browseForModel = () => {
    if (remoteEnabled) {
      setFileBrowserMode("directory");
      setFileBrowserCallback(() => (path: string) => addModelPaths([path]));
      setFileBrowserOpen(true);
    } else {
      void handleAddModel();
    }
  };

  const handleRunInference = async () => {
    const config = buildInferenceConfig();
    if (remoteEnabled) {
      await startInference(config, {
        remote: true,
        dataPath: remoteDataPath,
        workerId: selectedWorkerId!,
      });
    } else {
      await startInference(config);
    }
  };

  const pct = progress && progress.nTotal > 0 ? (progress.nProcessed / progress.nTotal) * 100 : 0;

  const removeModel = (path: string) => {
    const i = activeModelPaths.indexOf(path);
    if (i < 0) return;
    if (remoteEnabled) setRemoteModelPaths((prev) => prev.filter((_, j) => j !== i));
    else setModelPaths((prev) => prev.filter((_, j) => j !== i));
  };

  /** One model directory in the Models list (or a skeleton tab). */
  const renderModelRow = (p: string) => {
    const verdict = multiPlan?.plan.models.find((m) => m.path === p) ?? null;
    const refused = !!verdict?.reason;
    return (
      <div key={p} className="space-y-0.5">
        <div className={`flex items-center gap-1 rounded border px-2 py-1 ${refused ? "border-red-500/50 bg-red-500/5" : "border-green-500/50 bg-green-500/5"}`}>
          <Folder className={`h-3.5 w-3.5 flex-shrink-0 ${refused ? "text-red-400" : "text-green-500"}`} />
          <span className="text-[10px] truncate flex-1 font-medium" title={p}>{remoteEnabled ? p : p.split(/[\\/]/).pop()}</span>
          <button className="text-muted-foreground hover:text-destructive shrink-0"
            onClick={() => removeModel(p)}
            disabled={isRunning} title="Remove">
            <X className="h-3 w-3" />
          </button>
        </div>
        {verdict?.reason && (
          <p className="text-[10px] text-red-400 pl-1" data-testid="model-skeleton-refused">
            {verdict.reason}
            {modelInfos[p]?.nodeNames === null && (
              <>
                {" "}
                <button type="button" className="underline hover:text-red-300" data-testid="model-skeleton-retry"
                  onClick={() => retryModelInfo(p)}>Retry</button>
              </>
            )}
          </p>
        )}
      </div>
    );
  };

  /** "Poses on Boxes": which boxes the pose model crops. */
  const givenBoxesBlock = pipeline === "pose-from-boxes" && !trackOnly ? (
<div className="space-y-1 pt-1" data-testid="given-boxes">
                        <PanelFieldLabel
                          label="Boxes"
                          help="Which boxes the pose model crops: the project's predicted boxes (from a box detector), the boxes drawn in the project, or a box around each labeled pose (re-predict poses on perfect boxes, e.g. to check the pose model alone)."
                        />
                        <Select value={givenBoxes} onValueChange={(v) => setGivenBoxes(v as "predicted" | "drawn" | "gt")} disabled={isRunning}>
                          <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="predicted">Predicted boxes</SelectItem>
                            <SelectItem value="drawn">Drawn boxes</SelectItem>
                            <SelectItem value="gt">Around labeled poses</SelectItem>
                          </SelectContent>
                        </Select>
                        {givenBoxes !== "gt" && (
                          <NumField label="Min box score" value={boxScoreThreshold} onChange={setBoxScoreThreshold}
                            hint="Boxes scoring below this are skipped (drawn boxes score 1)." min={0} max={1} step={0.05} disabled={isRunning} />
                        )}
                        <p className="text-[10px] text-muted-foreground" data-testid="given-boxes-count">
                          {seedCount === 0 ? "None in this project." : `${seedCount} ${givenBoxes === "gt" ? "labeled poses" : "boxes"}; every frame with one is predicted.`}
                        </p>
                      </div>
  ) : null;

  const BROWSE = "__browse__";
  const runtimeLabel = runtime === "onnx" ? "ONNX" : "TensorRT";

  /** One stage of the pipeline: its model, picked from the scanned runs or browsed for. */
  const renderStageSlot = (family: string, i: number) => {
    const path = stagePaths[i];
    const candidates = discovered.filter((m) => m.runnable !== false && headTypeMatches(family, m));
    const head = path ? modelHeads[path] : null;
    const scanned = path ? discovered.find((m) => m.path === path) : undefined;
    const exportsOnRun = runtime === "onnx" || runtime === "tensorrt";
    const status = !path
      ? null
      : scanned?.runnable === false
        ? { text: "no best.ckpt: can't run", tone: "text-red-400" }
        : exportsOnRun
          ? head?.exported
            ? { text: `${runtimeLabel} export`, tone: "text-green-500" }
            : { text: "exports first", tone: "text-yellow-500" }
          : null;
    const name = (p: string) => p.split(/[\\/]/).pop() || p;
    return (
      <div key={`${pipeline}-${i}`} className="space-y-1" data-testid={`inference-stage-${i + 1}`}>
        <PanelFieldLabel label={`Stage ${i + 1} · ${stageLabel(family)}`} />
        <div className={`rounded-md border p-1.5 space-y-1 ${path ? "border-green-500/50 bg-green-500/5" : "border-dashed border-border"}`}>
          <div className="flex items-center gap-1">
            <Select
              value={path ?? ""}
              onValueChange={(v) => (v === BROWSE ? browseForModel() : setStagePath(i, v))}
              disabled={isRunning}
            >
              <SelectTrigger className="h-7 text-xs flex-1 bg-background" aria-label={`Stage ${i + 1} model`}>
                <SelectValue placeholder={candidates.length > 0 ? "Choose a run…" : "Browse for a model…"} />
              </SelectTrigger>
              <SelectContent>
                {path && !candidates.some((c) => c.path === path) && <SelectItem value={path}>{name(path)}</SelectItem>}
                {candidates.map((c) => (
                  <SelectItem key={c.path} value={c.path}>{c.runName ?? name(c.path)}</SelectItem>
                ))}
                <SelectItem value={BROWSE}>Browse…</SelectItem>
              </SelectContent>
            </Select>
            {path && (
              <button
                type="button"
                className="text-muted-foreground hover:text-destructive shrink-0"
                onClick={() => setStagePath(i, null)}
                disabled={isRunning}
                aria-label={`Remove the stage ${i + 1} model`}
                title="Remove"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          {path ? (
            <div className="flex items-center justify-between gap-2 text-[10px]">
              <span className="font-mono text-muted-foreground truncate">head: {head?.headKey ?? "…"}</span>
              {status && <span className={`shrink-0 ${status.tone}`} data-testid={`inference-stage-${i + 1}-status`}>{status.text}</span>}
            </div>
          ) : (
            <p className="text-[10px] text-muted-foreground">
              {candidates.length > 0
                ? `${candidates.length} trained run${candidates.length === 1 ? "" : "s"} in models/ fit this stage.`
                : "No trained run in models/ fits this stage: browse for one, or drop it below."}
            </p>
          )}
        </div>
      </div>
    );
  };

  /** Task → Approach (+ Identity) → one slot per stage (local, one skeleton). */
  const renderStageSlots = () => (
    <div className="space-y-2" data-testid="inference-stage-slots">
      <div className="space-y-1">
        <PanelFieldLabel label="Task" help="What the models predict. Masks (segmentation) can't be run from the app yet." />
        <div className="flex gap-0.5 p-[3px] rounded-md bg-muted" role="radiogroup" aria-label="Task">
          {(["poses", "boxes", "masks"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={task === t}
              disabled={isRunning || t === "masks"}
              onClick={() => chooseTask(t)}
              title={t === "masks" ? "Segmentation models can't be run from the app yet." : undefined}
              className={`flex-1 h-6 rounded text-[10px] font-medium border transition-colors disabled:opacity-50 ${
                task === t ? "bg-zinc-700 border-transparent text-foreground shadow-sm" : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {t === "poses" ? "Poses" : t === "boxes" ? "Boxes" : "Masks"}
            </button>
          ))}
        </div>
      </div>
      {approaches.length > 1 && (
        <div className="space-y-1">
          <PanelFieldLabel
            label="Approach"
            help="How the models find each animal: one animal per frame, the whole frame at once (bottom-up), or each animal's centroid or box first, then its pose on a crop (top-down)."
          />
          <Select value={approach.approach} onValueChange={(v) => chooseApproach(v, !!pipelineDef?.identity)} disabled={isRunning}>
            <SelectTrigger className="h-7 text-xs" aria-label="Approach"><SelectValue /></SelectTrigger>
            <SelectContent>
              {approaches.map((a) => (
                <SelectItem key={a.approach} value={a.approach}>{a.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <p className="text-[10px] text-muted-foreground">{pipelineDef?.inferenceDesc}</p>
      {approach?.identityPipelineType && (
        <Check
          label="Identity"
          hint="Multi-class models that also predict which animal is which (trained with identity)."
          checked={!!pipelineDef?.identity}
          onChange={(v) => chooseApproach(approach.approach, v)}
          disabled={isRunning}
        />
      )}
      {givenBoxesBlock}
      {stageFamilies.map((family, i) => renderStageSlot(family, i))}
      {unplacedPaths.length > 0 && (
        <div className="space-y-1" data-testid="inference-unplaced-models">
          <p className="text-[10px] text-yellow-500">Not a stage of {pipelineDef?.label ?? "this pipeline"}:</p>
          {unplacedPaths.map(renderModelRow)}
        </div>
      )}
      <ModelDropzone remote={false} disabled={isRunning} onBrowse={browseForModel} onAdd={addModelPaths} />
      {pipelineProblem && (
        <p className="text-[10px] text-red-400" data-testid="inference-pipeline-problem">{pipelineProblem}</p>
      )}
      {modelsProblem && (
        <p className="text-[10px] text-red-400" data-testid="inference-models-problem">{modelsProblem}</p>
      )}
    </div>
  );

  /** A skeleton's tab: its models and its own run settings (several skeletons). */
  const renderSkeletonTab = (r: SkeletonRunPlan) => {
    const key = skeletonSettingsKey(r.skeleton);
    const st = settingsForRun(r);
    const set = (patch: Partial<SkeletonInferenceSettings>) => updateSkeletonSettings(key, patch);
    return (
      <TabsContent key={r.skeletonIndex} value={String(r.skeletonIndex)} className="space-y-2 pt-1"
        data-testid={`skeleton-tab-content-${r.skeletonName}`}>
        <p className="text-[10px] text-muted-foreground">
          {r.pipeline ? SKELETON_PIPELINE_LABELS[r.pipeline] : "No pipeline"}
          {` · ${r.modelPaths.length} model${r.modelPaths.length === 1 ? "" : "s"}`}
        </p>
        <div className="space-y-1">{r.modelPaths.map(renderModelRow)}</div>
        <NumField label="Peak threshold" value={st.peakThreshold} onChange={(x) => set({ peakThreshold: x })}
          min={0} max={1} step={0.05} disabled={isRunning} />
        <div className="space-y-1">
          <NumField label="Max instances" value={st.maxInstances ?? 0}
            onChange={(x) => set({ maxInstances: x })} min={1} max={100} disabled={isRunning || st.noMaxInstances} />
          <Check label="No limit" checked={st.noMaxInstances}
            onChange={(x) => set(!x && st.maxInstances === null ? { noMaxInstances: x, maxInstances: 2 } : { noMaxInstances: x })}
            disabled={isRunning} />
        </div>
        <Separator />
        <TrackingFields
          v={st}
          set={set}
          disabled={isRunning}
          trackingUnavailable={r.pipeline === "bbox"}
          nodeCount={r.skeleton.nodeNames.length}
          kalmanNodes={<NodeCheckboxList nodes={r.skeleton.nodeNames} selected={st.kfNodeIndices}
            onChange={(ix) => set({ kfNodeIndices: ix })} disabled={isRunning} />}
        />
        <button type="button" className="text-[10px] text-muted-foreground underline hover:text-foreground disabled:opacity-50"
          onClick={() => resetSkeletonSettings(key)} disabled={isRunning} data-testid="skeleton-tab-reset">
          Reset {r.skeletonName} to defaults
        </button>
      </TabsContent>
    );
  };

  return (
    <div className="flex flex-col gap-0 -m-2">
      {!sleapNnAvailable && isTauri && (
        <PanelBanner
          icon={<AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-yellow-500" />}
          testId="inference-sleap-nn-missing"
        >
          <p className="font-medium">sleap-nn not detected</p>
          <p>Install it from the Environment panel first.</p>
        </PanelBanner>
      )}
      {/* ── Configuration ──────────────────────────────────────────── */}
      <div className="px-3 py-2 space-y-1">
        {/* ── Model Type & Models (Training: Model Type & Configs) ─── */}
        <PanelSection title="Model Type & Models" defaultOpen={true} testId="inference-section-model">
          <Check
            label="Track only"
            hint="Run tracking on the instances already in this project (labeled or predicted) without running pose estimation. No model needed — hides model type and model selection."
            checked={trackOnly}
            onChange={setTrackOnly}
            disabled={isRunning || (multiSkeleton && !trackOnly)}
          />
          {multiSkeleton && trackOnly && (
            <p className="text-[10px] text-red-400">Track only with several skeletons isn&apos;t supported yet — untick it to run models.</p>
          )}
          {!trackOnly && slotUi && renderStageSlots()}
          {!trackOnly && !slotUi && (
            <>
              <div className="space-y-1">
                <PanelFieldLabel
                  label="Model Type"
                  help="The pose-estimation pipeline the models make up. It must match the trained models: Top-Down needs a centroid and a centered-instance model, Bottom-Up one bottom-up model, and so on."
                />
                {multiSkeleton ? (
                  <p className="text-[10px] text-muted-foreground" data-testid="multi-skeleton-pipeline-note">
                    This project has several skeletons. Each model is matched to the
                    skeleton with the same node names, and each skeleton&apos;s models run
                    separately with the settings in its tab below (the pipeline follows
                    from their types). Predictions are merged under their own skeleton.
                  </p>
                ) : (
                  <>
                    <Select value={pipeline} onValueChange={(v) => setPipeline(v as PipelineType)} disabled={isRunning}>
                      <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {PIPELINE_OPTIONS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-[10px] text-muted-foreground">
                      {PIPELINE_OPTIONS.find((o) => o.value === pipeline)?.desc}
                    </p>
                    {givenBoxesBlock}
                    {pipelineProblem && (
                      <p className="text-[10px] text-red-400" data-testid="inference-pipeline-problem">{pipelineProblem}</p>
                    )}
                  </>
                )}
              </div>

              <div className="space-y-1">
                <PanelFieldLabel
                  label="Models"
                  help="Trained model folders (each holds a training_config and best.ckpt, or an exported model). Drop them on the box or click it to browse."
                />
                <ModelDropzone
                  remote={remoteEnabled}
                  disabled={isRunning}
                  onBrowse={browseForModel}
                  onAdd={addModelPaths}
                />
                {activeModelPaths.length === 0 ? (
                  <p className="text-[10px] text-muted-foreground">
                    {multiSkeleton
                      ? "Add model directories — at least one per skeleton you want to predict."
                      : pipeline === "top-down-bbox"
                      ? "Add two directories (box detector + centered-instance)."
                      : pipeline === "top-down-bbox-id"
                      ? "Add two directories (box detector + multi-class top-down)."
                      : pipeline === "pose-from-boxes"
                      ? "Add one box-crop pose model (centered instance or multi-class top-down)."
                      : isTopDown ? "Add two directories (centroid + centered-instance)." : "Add a model directory."}
                  </p>
                ) : (
                  <div className="space-y-1">
                    {/* Several skeletons: matched models are listed in their skeleton's tab. */}
                    {activeModelPaths.filter((p) => !matchedModelPaths.has(p)).map(renderModelRow)}
                    {modelsProblem && (
                      <p className="text-[10px] text-red-400" data-testid="inference-models-problem">{modelsProblem}</p>
                    )}
                  </div>
                )}
              </div>
              {skeletonRuns.length > 0 && activeRun && (
                <Tabs value={String(activeRun.skeletonIndex)} onValueChange={setActiveSkeletonTab} data-testid="skeleton-tabs">
                  <TabsList className="w-full h-7">
                    {skeletonRuns.map((r) => (
                      <TabsTrigger key={r.skeletonIndex} value={String(r.skeletonIndex)} className="flex-1 text-[10px] h-6"
                        data-testid={`skeleton-tab-${r.skeletonName}`}>
                        {r.skeletonName}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  {skeletonRuns.map((r) => renderSkeletonTab(r))}
                </Tabs>
              )}
            </>
          )}
        </PanelSection>

        <Separator />

        {/* ── Data ────────────────────────────────────────────────── */}
        <PanelSection title="Data" defaultOpen={true} testId="inference-section-data">
          {remoteEnabled && (
            <div className="space-y-1">
              <PanelFieldLabel
                label="Inference Data (on worker)"
                help="The .slp or video file on the worker to run the models on. The worker reads it directly (no upload)."
              />
              <div className="flex gap-1">
                <Input
                  value={remoteDataPath}
                  readOnly
                  className="h-7 text-xs font-mono flex-1"
                  placeholder="Select a .slp or video file on the worker"
                />
                <Button
                  variant="outline"
                  size="xs"
                  className="px-2"
                  disabled={isRunning}
                  onClick={() => {
                    setFileBrowserMode("file");
                    setFileBrowserCallback(() => (path: string) => {
                      setRemoteDataPath(path);
                    });
                    setFileBrowserOpen(true);
                  }}
                >
                  <Folder className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          )}
          <div className="space-y-1">
            <PanelFieldLabel
              label="Inference Target"
              help="Which frames to run inference on. Predictions are merged back into the project."
            />
            {pipeline === "pose-from-boxes" && (
              <p className="text-[10px] text-muted-foreground" data-testid="pose-from-boxes-target-note">
                Poses on Boxes predicts every frame that has a box from the chosen source; this target doesn't apply.
              </p>
            )}
            <Select
              value={frameRange}
              onValueChange={(v) => {
                // A custom range starts from the seekbar selection, if any.
                if (v === "custom" && selectedClip) {
                  setFrameStart(String(selectedClip.start));
                  setFrameEnd(String(selectedClip.end));
                }
                setFrameRange(v as FrameRange);
              }}
              disabled={isRunning}
            >
              <SelectTrigger className="h-7 text-xs" data-tutorial="inference-target-select"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="clip">Selected clip</SelectItem>
                <SelectItem value="custom">Custom range</SelectItem>
                <SelectItem value="video">Entire current video</SelectItem>
                <SelectItem value="all_videos">All videos</SelectItem>
                {!trackOnly && (
                  <>
                    <SelectItem value="frame">Current frame</SelectItem>
                    <SelectItem value="random_video">Random sample (current video)</SelectItem>
                    <SelectItem value="random">Random sample (all videos)</SelectItem>
                    <SelectItem value="suggestions">Suggested frames</SelectItem>
                    <SelectItem value="user_labeled">User labeled frames</SelectItem>
                    <SelectItem value="predicted">Frames with predictions</SelectItem>
                  </>
                )}
              </SelectContent>
            </Select>
            {(frameRange === "random_video" || frameRange === "random") && (
              <div className="flex items-center justify-between gap-2 mt-1">
                <PanelFieldLabel label="Sample count" help="How many frames to randomly sample." />
                <NumberInput min={1} integer value={sampleCount}
                  onCommit={(n) => setSampleCount(n)}
                  className="h-6 text-[10px] w-20" disabled={isRunning} />
              </div>
            )}
            {frameRange === "clip" && (
              <p className={`text-[10px] mt-1 ${selectedClip ? "text-muted-foreground" : "text-red-400"}`} data-testid="inference-clip-description">
                {describeClip(seekbarSelection) ?? "Select a clip first: shift-drag on the seekbar."}
              </p>
            )}
            {frameRange === "custom" && (
              <div className="space-y-1 mt-1">
                <div className="flex items-center gap-1">
                  <Input type="number" min={0} placeholder="Start" value={frameStart}
                    onChange={(e) => setFrameStart(e.target.value)}
                    className={`h-6 text-[10px] flex-1 ${customRangeInvalid ? "border-red-500" : ""}`}
                    disabled={isRunning} />
                  <span className="text-[10px] text-muted-foreground">to</span>
                  <Input type="number" min={0} placeholder="End" value={frameEnd}
                    onChange={(e) => setFrameEnd(e.target.value)}
                    className={`h-6 text-[10px] flex-1 ${customRangeInvalid ? "border-red-500" : ""}`}
                    disabled={isRunning} />
                </div>
                {customRangeInvalid && (
                  <p className="text-[10px] text-red-400">
                    {Number(frameStart) > Number(frameEnd)
                      ? "Start must be less than end"
                      : currentVideoFrameCount !== Infinity
                        ? `Range must be 0–${currentVideoFrameCount - 1} (${currentVideoFrameCount} frames in current video)`
                        : "Invalid range"}
                  </p>
                )}
              </div>
            )}
          </div>
          {multiTargetProblem && (
            <p className="text-[10px] text-red-400" data-testid="multi-skeleton-target-problem">{multiTargetProblem}</p>
          )}
          <Check
            label="Exclude user-labeled frames"
            hint={trackOnly
              ? "Always off in track-only mode -- excluding user-labeled frames would leave gaps a tracker can't bridge, and sleap-nn's retrack path tracks user instances (preferentially) anyway."
              : undefined}
            checked={trackOnly ? false : excludeUserLabeled}
            onChange={setExcludeUserLabeled} disabled={isRunning || trackOnly} />
          {!trackOnly && (
            <div className="space-y-1">
              <PanelFieldLabel
                label="Existing predictions"
                help="What to do with the predictions already in the project."
              />
              <Select
                value={existingPredictions}
                onValueChange={(v) => setExistingPredictions(v as InferenceConfig["existingPredictions"])}
                disabled={isRunning}
              >
                <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="clear_all">Clear all</SelectItem>
                  <SelectItem value="replace">Replace</SelectItem>
                  <SelectItem value="keep">Keep</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[10px] text-muted-foreground">
                {existingPredictions === "clear_all"
                  ? "Remove all existing predictions first, then add the new ones."
                  : existingPredictions === "keep"
                    ? "Add new predictions on top of existing ones (may duplicate)."
                    : "Replace predictions on re-inferred frames; keep your labels."}
              </p>
            </div>
          )}
          {trackOnly && (
            <p className="text-[10px] text-muted-foreground">
              Track-only never adds, removes, or replaces instances — every
              instance keeps its geometry; only its track assignment changes.
            </p>
          )}
        </PanelSection>

        <Separator />

        {/* ── Run With: what runs the models, and where ───────────────── */}
        {!trackOnly && isTauri && (
          <>
            <PanelSection title="Run With" testId="inference-section-runwith" defaultOpen={true}>
              {isTauri && (
                <div className="flex items-center justify-between gap-2">
                  <PanelFieldLabel label="Device" help="The processor sleap-nn runs the models on. Auto lets sleap-nn choose." />
                  <Select value={device} onValueChange={(v) => setDevice(v as typeof device)} disabled={isRunning}>
                    <SelectTrigger className="h-6 text-[10px] w-32"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {DEVICE_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {isTauri && (
                <div className="flex items-center justify-between gap-2">
                  <PanelFieldLabel
                    label={remoteEnabled ? "Runtime" : "Engine"}
                    help={remoteEnabled
                      ? "Inference engine. 'Auto' lets sleap-nn choose. 'ONNX'/'TensorRT' apply only when the selected model is an exported model directory (containing model.onnx / model.trt) — they're ignored for regular checkpoints, and require ONNX/TensorRT export support to be installed."
                      : "What runs the models. Checkpoint runs them as trained. ONNX / TensorRT export them first, once, into models/exported/, and reuse that export until a model is retrained. If the export fails, the checkpoints run instead. TensorRT needs an NVIDIA GPU; its precision is set in Preferences ▸ Compute."} />
                  <Select value={runtime} onValueChange={(v) => setRuntime(v as typeof runtime)} disabled={isRunning}>
                    <SelectTrigger className="h-6 text-[10px] w-32"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {/* On a worker its GPU and extras decide (greyed with the reason in the label: disabled items take no hover). */}
                      {RUNTIME_OPTIONS.filter((o) => remoteEnabled || o.value !== "tensorrt" || gpuBackend === "cuda").map((o) => {
                        const block = remoteEnabled ? remoteRuntimeOptionBlock(o.value as typeof runtime, activeWorkerInfo) : null;
                        return (
                          <SelectItem key={o.value} value={o.value} disabled={!!block} title={block?.reason}>
                            {block ? `${o.label} (${block.short})` : o.value === "auto" && !remoteEnabled && !anyExportedModel ? "Checkpoint" : o.label}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {isTauri && engineExportNote && (
                <p className={`text-[10px] ${engineExportNote.problem ? "text-yellow-500" : "text-muted-foreground"}`} data-testid="inference-engine-note">
                  {engineExportNote.text}
                </p>
              )}
            </PanelSection>
            <Separator />
          </>
        )}

        {/* ── Inference ───────────────────────────────────────────── */}
        {!trackOnly && (
          <>
            <PanelSection title="Inference" testId="inference-section-inference" defaultOpen={true}>
              <NumField label="Batch size" value={batchSize} onChange={setBatchSize} min={1} max={128} disabled={isRunning} />


              {/* Several skeletons: set per skeleton, in the Models tabs. */}
              {!multiSkeleton && (
                <>
                  <NumField label={pipeline === "bbox" ? "Box score threshold" : "Peak threshold"} value={peakThreshold} onChange={setPeakThreshold}
                    hint={pipeline === "bbox" ? "A box detector keeps boxes scoring at least this (--peak_threshold)." : undefined}
                    min={0} max={1} step={0.05} disabled={isRunning} />

                  {isBoxPipeline(pipeline) && !trackOnly && (
                    <NullableNumField
                      label="Box overlap (NMS IoU)"
                      hint="Two detected boxes that overlap by more than this IoU are merged into the higher-scoring one. Lower merges more; 1 never merges, so touching animals keep separate boxes. Empty (Auto) keeps the model's default: 0.45 for SSD, off for CenterNet."
                      value={bboxNmsIou}
                      onChange={setBboxNmsIou}
                      min={0} max={1} step={0.05}
                      placeholder="Auto"
                      disabled={isRunning}
                    />
                  )}

                  <div className="space-y-1">
                    <NumField label={pipeline === "bbox" ? "Max boxes per frame" : "Max instances"} value={maxInstances ?? 0}
                      onChange={(v) => setMaxInstances(v)} min={1} max={100} disabled={isRunning || noMaxInstances} />
                    <Check label="No limit" checked={noMaxInstances}
                      onChange={(v) => { setNoMaxInstances(v); if (!v && maxInstances === null) setMaxInstances(2); }}
                      disabled={isRunning} />
                  </div>
                </>
              )}

            </PanelSection>

            <Separator />
          </>
        )}

        {/* ── Tracking (several skeletons: per skeleton, in the tabs) ── */}
        {!multiSkeleton && (
          <>
            <PanelSection title="Tracking" testId="inference-section-tracking" defaultOpen={false}>
              <TrackingFields
                v={singleTracking}
                set={setSingleTracking}
                disabled={isRunning}
                trackOnly={trackOnly}
                trackingUnavailable={trackingUnavailable}
                unavailableHint={pipeline === "centroid"
                  ? "Not available for Centroid Only on a skeleton with more than one node: sleap-nn tracks instances, not centroids."
                  : undefined}
                nodeCount={skeleton?.nodes?.length}
                kalmanNodes={<NodeCheckboxList nodes={skeletonNodeNames} selected={kfNodeIndices} onChange={setKfNodeIndices} disabled={isRunning} />}
              />
            </PanelSection>

            <Separator />
          </>
        )}

        {/* ── Post-processing ─────────────────────────────────────── */}
        <PanelSection title="Post-processing" testId="inference-section-postprocessing" defaultOpen={false}>
          <Check label="Filter overlapping instances" checked={filterOverlapping}
            hint="Remove duplicate detections that overlap significantly, using greedy non-max suppression. Applied independently of tracking, after node-count and confidence filters."
            onChange={setFilterOverlapping} disabled={isRunning} />
          {filterOverlapping && (
            <>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel label="Method" hint="Metric for measuring overlap. IoU uses bounding box intersection; OKS uses keypoint similarity." />
                <Select value={filterMethod} onValueChange={(v) => setFilterMethod(v as typeof filterMethod)} disabled={isRunning}>
                  <SelectTrigger className="h-6 text-[10px] w-28"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="iou">IoU</SelectItem>
                    <SelectItem value="oks">OKS</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <NumField label="Threshold" value={filterThreshold} onChange={setFilterThreshold}
                hint="Overlap score above which instances are considered duplicates and the lower-scoring one is removed. Lower is more aggressive (~0.3), higher is more permissive (0.8 default)."
                min={0} max={1} step={0.05} disabled={isRunning} />
            </>
          )}
          <Separator />
          <NullableNumField
            label="Pose-NMS OKS threshold"
            value={poseNmsOksThreshold}
            onChange={setPoseNmsOksThreshold}
            hint="Stage-2 Pose-OKS duplicate NMS threshold in [0, 1] for top-down inference (--pose_nms_oks_threshold, sleap-nn >= 0.4.0a2). Leave empty to disable."
            min={0}
            max={1}
            step={0.05}
            placeholder="Off"
            disabled={isRunning}
          />
          <NumField
            label="Pose-NMS box IoU"
            value={poseNmsBoxIou}
            onChange={setPoseNmsBoxIou}
            hint="Box-IoU threshold in [0, 1] for unconditional duplicate suppression when Pose-NMS is enabled (--pose_nms_box_iou, sleap-nn >= 0.4.0a2). Default: 0.6."
            min={0}
            max={1}
            step={0.05}
            disabled={isRunning}
          />
          <Separator />
          <ToggleNumField label="Min visible nodes" valueLabel="Minimum nodes" value={filterMinVisibleNodes}
            hint="Minimum number of visible (non-missing) keypoints an instance must have to be kept."
            onChange={setFilterMinVisibleNodes} defaultValue={1} min={0} disabled={isRunning} />
          <ToggleNumField label="Min visible node fraction" valueLabel="Minimum fraction" value={filterMinVisibleNodeFraction}
            hint="Minimum fraction of skeleton nodes that must be visible, e.g. 0.5 requires at least half."
            onChange={setFilterMinVisibleNodeFraction} defaultValue={0.5} min={0} max={1} step={0.05} disabled={isRunning} />
          <ToggleNumField label="Min mean node score" valueLabel="Minimum score" value={filterMinMeanNodeScore}
            hint="Minimum mean confidence score across an instance's visible nodes. Instances scoring lower are removed."
            onChange={setFilterMinMeanNodeScore} defaultValue={0.3} min={0} max={1} step={0.05} disabled={isRunning} />
          <ToggleNumField label="Min instance score" valueLabel="Minimum score" value={filterMinInstanceScore}
            hint="Minimum overall instance confidence score. Meaning differs by pipeline: for Top-Down this is centroid confidence; for Bottom-Up it's derived from PAF grouping quality."
            onChange={setFilterMinInstanceScore} defaultValue={0.3} min={0} max={1} step={0.05} disabled={isRunning} />
          <ToggleNumField label="Min centroid distance" valueLabel="Distance (px)" value={filterMinCentroidDistance}
            hint="Centroid-only de-duplication radius in pixels: drops any predicted centroid within this distance of a higher-scored kept centroid. Use this instead of Filter Overlapping for centroid-only output, since bounding-box IoU/OKS are degenerate for single points."
            onChange={setFilterMinCentroidDistance} defaultValue={10} min={0} step={1} disabled={isRunning} />
        </PanelSection>

        {isTauri && (
          <>
            <Separator />

            {/* ── Remote (desktop only — web is always remote) ──────── */}
            <PanelSection title="Remote" testId="inference-section-remote" defaultOpen={false}>
              <BackendPicker
                jobLabel="inference job"
                remoteEnabled={remoteEnabled}
                onRemoteEnabledChange={setRemoteEnabled}
              />
            </PanelSection>
          </>
        )}

        <Separator />

        {/* ── Action buttons ──────────────────────────────────────── */}
        <Button
          variant="outline"
          className="w-full h-8 text-xs border-blue-500/50 text-blue-400 hover:bg-blue-500/10"
          onClick={() => setConfigDialogOpen(true)}
          disabled={isRunning}
        >
          <Settings2 className="h-3 w-3 mr-1.5" />
          Full Configuration...
        </Button>
        {!remoteEnabled && localV3Problem && (
          <div
            className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[10px] text-amber-700 dark:text-amber-400"
            data-testid="local-version-warning"
          >
            {localV3Problem}
          </div>
        )}
        {trackingProblem && (
          <div
            className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[10px] text-amber-700 dark:text-amber-400"
            data-testid={remoteEnabled ? "remote-tracking-warning" : "local-tracking-warning"}
          >
            {trackingProblem}
          </div>
        )}
        {remoteEnabled && (() => {
          const cfg = buildInferenceConfig();
          const ignored = remoteIgnoredRunSettings(cfg, workerFeatures);
          const versionWarn = remoteInferenceVersionWarning(cfg, activeWorkerInfo);
          return (
            <>
              {versionWarn && (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[10px] text-amber-700 dark:text-amber-400" data-testid="remote-version-warning">
                  {versionWarn}
                </div>
              )}
              {ignored.length > 0 && (
                <div className="rounded-md border border-yellow-500/40 bg-yellow-500/10 p-2 text-[10px] text-yellow-700 dark:text-yellow-400" data-testid="remote-ignored-settings">
                  <p className="font-medium">This worker won&apos;t apply these settings:</p>
                  <p className="mt-0.5">{ignored.join("; ")}.</p>
                  <p className="mt-0.5">It runs sleap-nn&apos;s defaults for them. Run on this computer to use them.</p>
                </div>
              )}
            </>
          );
        })()}
        {!remoteEnabled && workerGpuBusy && managedWorkerStatus && (
          <div
            data-testid="inference-gpu-contention-warning"
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[10px] text-amber-200"
          >
            <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <p>
                This computer&apos;s GPU is currently running{" "}
                <strong>
                  {managedWorkerStatus.running_jobs} remote job
                  {managedWorkerStatus.running_jobs === 1 ? "" : "s"}
                </strong>{" "}
                for SLEAP Connect, so local inference can&apos;t start until{" "}
                {managedWorkerStatus.running_jobs === 1 ? "it finishes" : "they finish"} (both
                would compete for the GPU). Run it on a worker instead, or stop sharing.
              </p>
              <button
                type="button"
                className="underline text-amber-300 hover:text-amber-100"
                onClick={() =>
                  useAppStore.getState().setConnectWindowOpen(true, "this-computer")
                }
              >
                Manage sharing…
              </button>
            </div>
          </div>
        )}
        {/* Same place as Training's Start / Stop Early + Cancel: Run while
            idle, Cancel in its place while running. */}
        {!isRunning && (
          <>
            <div className="flex gap-2">
              <Button
                className="flex-1 h-8 text-xs"
                onClick={handleRunInference}
                disabled={!canRun || !!trackingProblem || (!remoteEnabled && workerGpuBusy)}
                data-tutorial="run-inference-button"
              >
                <Play className="h-3.5 w-3.5 mr-1.5" /> {remoteEnabled ? "Run Remote Inference" : "Run Inference"}
              </Button>
            </div>
            {!isDone && runBlocker && (
              <p className="text-[10px] text-muted-foreground text-center mt-1" data-testid="inference-run-blocker">
                {runBlocker}
              </p>
            )}
          </>
        )}
        {isRunning && (
          <div className="flex gap-2">
            <Button
              variant="destructive"
              className="flex-1 h-8 text-xs"
              onClick={() => cancelInference()}
            >
              <X className="h-3.5 w-3.5 mr-1" />
              Cancel
            </Button>
          </div>
        )}
      </div>

      {/* ── Progress (bottom) ──────────────────────────────────────── */}
      {(isRunning || isDone) && (
        <>
          <Separator />
          <div className="px-3 py-2 space-y-2">
            {/* Status header */}
            <div className="flex items-center gap-2">
              {isRunning && (
                <>
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span className="text-xs font-medium">Running...</span>
                </>
              )}
              {inferenceStatus === "completed" && (
                <>
                  <CheckCircle2 className="h-4 w-4 text-green-500" />
                  <span className="text-xs font-medium">Complete</span>
                </>
              )}
              {inferenceStatus === "error" && (
                <>
                  <XCircle className="h-4 w-4 text-destructive" />
                  <span className="text-xs font-medium">Failed</span>
                </>
              )}
              {inferenceStatus === "cancelled" && (
                <>
                  <AlertCircle className="h-4 w-4 text-yellow-500" />
                  <span className="text-xs font-medium">Cancelled</span>
                </>
              )}
              {startedAt && (
                <span className="text-[10px] text-muted-foreground ml-auto">
                  {formatDuration(isDone ? elapsed : Date.now() - startedAt)}
                </span>
              )}
            </div>

            {/* Progress bar */}
            <div className="space-y-1">
              <div className="h-2 w-full rounded-full bg-secondary overflow-hidden">
                <div className="h-full bg-primary transition-all duration-300"
                  style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
              </div>
              <div className="flex justify-between text-[10px] text-muted-foreground">
                <span>{progress ? `${progress.nProcessed} / ${progress.nTotal} frames` : "Initializing..."}</span>
                <span>{pct > 0 ? `${pct.toFixed(1)}%` : ""}</span>
              </div>
            </div>

            {/* Stats */}
            {progress && (
              <div className="flex gap-3 text-[10px] text-muted-foreground">
                {progress.rate > 0 && <span>{progress.rate.toFixed(1)} fps</span>}
                {progress.eta > 0 && <span>ETA {formatEta(progress.eta)}</span>}
              </div>
            )}

            {/* Error */}
            {error && (
              <div className="rounded-md bg-destructive/15 border border-destructive/30 px-2 py-1.5 text-[10px] text-destructive">
                {error}
              </div>
            )}

            {/* Load results on complete (Cancel sits where Run was, above). */}
            {inferenceStatus === "completed" && outputPath && (
              isTauri ? (
                <Button size="sm" className="h-7 text-xs"
                  onClick={async () => { setMerging(true); await loadAndMergeResults(existingPredictions, trackOnly, undefined, mergeOptionsFor({ excludeUserLabeled, pipeline, trackOnly })); setMerging(false); }}
                  disabled={merging}>
                  {merging ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Download className="h-3.5 w-3.5 mr-1" />}
                  {merging ? "Loading..." : "Load Results"}
                </Button>
              ) : (
                <div className="text-[10px] text-muted-foreground">
                  Results saved on worker. Download from the worker filesystem to load.
                </div>
              )
            )}
            {/* A remote job's result is fetched (over WebSocket or, since
                item 2.4, an iroh connection's range-read RangeSource) only
                on this explicit click — never automatically on completion,
                since the app has no way to notice a job finished while it
                wasn't live and connected (see pendingRemoteMerge's own doc
                comment in inferenceStore.ts). */}
            {inferenceStatus === "completed" && pendingRemoteMerge && (
              <Button size="sm" className="h-7 text-xs"
                onClick={async () => { setMerging(true); await mergePendingRemoteResults(); setMerging(false); }}
                disabled={merging}>
                {merging ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Download className="h-3.5 w-3.5 mr-1" />}
                {merging ? "Fetching..." : "Fetch & Load Results"}
              </Button>
            )}

            {/* Log */}
            {log.length > 0 && (
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-muted-foreground">Log</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[10px]"
                    onClick={() => setLogDialogOpen(true)}
                  >
                    <Maximize2 className="h-3 w-3 mr-1" /> Expand
                  </Button>
                </div>
                <pre
                  ref={logRef}
                  onClick={() => setLogDialogOpen(true)}
                  title="Click to open the full log"
                  className="max-h-48 overflow-auto rounded border bg-muted p-1.5 text-[10px] font-mono whitespace-pre-wrap break-all cursor-pointer hover:border-muted-foreground/50"
                >
                  {log.join("\n")}
                </pre>
              </div>
            )}
            <LogTerminalDialog
              open={logDialogOpen}
              onOpenChange={setLogDialogOpen}
              log={log}
              title="Inference log"
            />

            {/* Bottom actions: copy + dismiss */}
            {isDone && (
              <div className="flex gap-2">
                <Button variant="outline" size="sm" className="h-7 text-xs"
                  onClick={() => navigator.clipboard.writeText(log.join("\n"))}>
                  <Copy className="h-3.5 w-3.5 mr-1" /> Copy Log
                </Button>
                <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => reset()}>
                  Dismiss
                </Button>
              </div>
            )}
          </div>
        </>
      )}

      <RemoteFileBrowser
        open={fileBrowserOpen}
        onClose={() => setFileBrowserOpen(false)}
        onSelect={(path) => {
          if (fileBrowserCallback) fileBrowserCallback(path);
          setFileBrowserOpen(false);
        }}
        mounts={workerMounts}
        mode={fileBrowserMode}
        fileFilter={
          fileBrowserMode === "file" ? INFERENCE_DATA_EXTENSIONS : undefined
        }
      />

      <InferenceConfigDialog
        open={configDialogOpen}
        onClose={() => setConfigDialogOpen(false)}
        showModelsTabs
        // Several skeletons: the open skeleton's pipeline (its PAF options show
        // only when it runs bottom-up), tracking and Kalman nodes.
        pipeline={configDialogPipeline(multiSkeleton, activeRun, pipeline)}
        tracking={activeRunSettings ? activeRunSettings.tracking : tracking}
        onTrackingChange={activeRunKey ? (t) => updateSkeletonSettings(activeRunKey, { tracking: t }) : setTracking}
        skeletonNodes={activeRun ? activeRun.skeleton.nodeNames : skeletonNodeNames}
        skeletonName={activeRun?.skeletonName}
        // The same tabs as the panel's: switching here switches there too.
        skeletonTabs={activeRun ? skeletonRuns.map((r) => ({ value: String(r.skeletonIndex), label: r.skeletonName })) : undefined}
        activeSkeleton={activeRun ? String(activeRun.skeletonIndex) : undefined}
        onSkeletonChange={activeRun ? setActiveSkeletonTab : undefined}
        // Desktop: the same Backend picker as the panel's Remote section.
        remoteEnabled={remoteEnabled}
        workerInfo={remoteEnabled ? activeWorkerInfo : undefined}
        onRemoteEnabledChange={isTauri ? setRemoteEnabled : undefined}
        subtitle={activeRun
          ? `${activeRun.pipeline ? SKELETON_PIPELINE_LABELS[activeRun.pipeline] : "No pipeline"}. Peak threshold, Max instances and Tracking apply to ${activeRun.skeletonName} only. Other settings apply to every skeleton.`
          : undefined}
        onResetDefaults={() => {
          if (activeRunKey) resetSkeletonSettings(activeRunKey);
          setPeakThreshold(DEFAULTS.peakThreshold);
          setMaxInstances(DEFAULTS.maxInstances); setNoMaxInstances(DEFAULTS.maxInstances === null);
          setIntegralRefinement(normalizeIntegralRefinement(DEFAULTS.integralRefinement));
          setIntegralPatchSize(DEFAULTS.integralPatchSize);
          setPrecision(DEFAULTS.precision ?? "32");
          setUploadBatches(DEFAULTS.uploadBatches ?? false);
          setFlipTest(DEFAULTS.flipTest ?? false);
          setRescore(DEFAULTS.rescore ?? false);
          setBboxNmsIou(DEFAULTS.bboxNmsIou ?? null);
          setRescoreThreshold(DEFAULTS.rescoreThreshold ?? null);
          setInferMaxHeight(DEFAULTS.inferMaxHeight ?? null);
          setInferMaxWidth(DEFAULTS.inferMaxWidth ?? null);
          setTrimInstances(DEFAULTS.trimInstances ?? true);
          setBoxScoreThreshold(DEFAULTS.boxScoreThreshold ?? 0);
          setBboxVisBeta(DEFAULTS.bboxVisBeta ?? 0);
          setProbposeThreshold(DEFAULTS.probposeThreshold ?? 0);
          setChiralityView(DEFAULTS.chiralityView ?? "auto");
          setPoseNmsOksThreshold(DEFAULTS.poseNmsOksThreshold ?? null);
          setPoseNmsBoxIou(DEFAULTS.poseNmsBoxIou ?? DEFAULT_POSE_NMS_BOX_IOU);
          setSlpVersion(DEFAULTS.slpVersion ?? "auto");
          setNPoints(DEFAULTS.nPoints);
          setMaxEdgeLengthRatio(DEFAULTS.maxEdgeLengthRatio);
          setDistPenaltyWeight(DEFAULTS.distPenaltyWeight);
          setMinLineScores(DEFAULTS.minLineScores);
          setTracking(DEFAULTS.tracking);
          setTrackerMethod(DEFAULTS.trackerMethod);
          setSimilarityMethod(DEFAULTS.similarityMethod);
          setMatchingMethod(DEFAULTS.matchingMethod);
          setTrackingWindowSize(DEFAULTS.trackingWindowSize);
          setMaxTracks(DEFAULTS.maxTracks); setNoMaxTracks(DEFAULTS.maxTracks === null);
          setConnectSingleBreaks(DEFAULTS.connectSingleBreaks);
          setRobust(DEFAULTS.robust);
          setMinMatchPoints(DEFAULTS.minMatchPoints);
          setMinNewTrackPoints(DEFAULTS.minNewTrackPoints);
          setScoringReduction(DEFAULTS.scoringReduction);
          setTrackingTargetInstanceCount(DEFAULTS.trackingTargetInstanceCount);
          setTrackingPreCullToTarget(DEFAULTS.trackingPreCullToTarget);
          setTrackingPreCullIouThreshold(DEFAULTS.trackingPreCullIouThreshold);
          setTrackingCleanInstanceCount(DEFAULTS.trackingCleanInstanceCount);
          setTrackingCleanIouThreshold(DEFAULTS.trackingCleanIouThreshold);
          setTrackerOptions({ ...TRACKER_OPTION_DEFAULTS });
          setFlowImgScale(DEFAULTS.flowImgScale);
          setFlowWindowSize(DEFAULTS.flowWindowSize);
          setFlowMaxLevels(DEFAULTS.flowMaxLevels);
          setKfTrackFeatures(DEFAULTS.kfTrackFeatures);
          setKfInitFrameCount(DEFAULTS.kfInitFrameCount);
          setKfNodeIndices(DEFAULTS.kfNodeIndices);
          setKfResetGapSize(DEFAULTS.kfResetGapSize);
          setEnsureChannels(DEFAULTS.ensureChannels);
          setFilterOverlapping(DEFAULTS.filterOverlapping);
          setFilterMethod(DEFAULTS.filterMethod);
          setFilterThreshold(DEFAULTS.filterThreshold);
          setFilterMinVisibleNodes(DEFAULTS.filterMinVisibleNodes);
          setFilterMinVisibleNodeFraction(DEFAULTS.filterMinVisibleNodeFraction);
          setFilterMinMeanNodeScore(DEFAULTS.filterMinMeanNodeScore);
          setFilterMinInstanceScore(DEFAULTS.filterMinInstanceScore);
          setFilterMinCentroidDistance(DEFAULTS.filterMinCentroidDistance);
        }}
        values={{
          peakThreshold, maxInstances: noMaxInstances ? null : maxInstances,
          integralRefinement, integralPatchSize,
          precision, uploadBatches, flipTest, rescore, bboxNmsIou,
          rescoreThreshold, inferMaxHeight, inferMaxWidth, trimInstances,
          bboxVisBeta, probposeThreshold, chiralityView, poseNmsOksThreshold, poseNmsBoxIou,
          slpVersion,
          nPoints, maxEdgeLengthRatio, distPenaltyWeight, minLineScores,
          trackerMethod, matchingMethod, // similarityMethod: below, as the run uses it
          trackingWindowSize, maxTracks: noMaxTracks ? null : maxTracks, connectSingleBreaks, robust,
          minMatchPoints, minNewTrackPoints, scoringReduction,
          trackingTargetInstanceCount, trackingPreCullToTarget, trackingPreCullIouThreshold,
          trackingCleanInstanceCount, trackingCleanIouThreshold,
          ...trackerOptions,
          flowImgScale, flowWindowSize, flowMaxLevels,
          kfTrackFeatures, kfInitFrameCount, kfNodeIndices, kfResetGapSize,
          ensureChannels, filterOverlapping, filterMethod, filterThreshold,
          filterMinVisibleNodes, filterMinVisibleNodeFraction, filterMinMeanNodeScore,
          filterMinInstanceScore, filterMinCentroidDistance,
          // Several skeletons: the open tab's own settings. Either way, the
          // similarity the run uses (a 1-node skeleton can't use OKS / IoU).
          ...(activeRunSettings && activeRun
            ? {
                ...skeletonRunSettings(activeRunSettings),
                // What the run will use (a 1-node skeleton can't use OKS/IoU).
                similarityMethod: similarityForNodeCount(activeRunSettings.similarityMethod, activeRun.skeleton.nodeNames.length),
                motSimilarity: motSimilarityForNodeCount(activeRunSettings.motSimilarity, activeRun.skeleton.nodeNames.length),
              }
            : configForNodeCount({ similarityMethod, motSimilarity: trackerOptions.motSimilarity }, skeleton?.nodes?.length)),
        }}
        onUpdate={(allUpdates) => {
          let updates = allUpdates;
          if (activeRunKey) {
            // Several skeletons: per-run settings go to the open tab.
            const perRun: Partial<SkeletonInferenceSettings> = {};
            const shared: typeof allUpdates = {};
            for (const [k, val] of Object.entries(allUpdates)) {
              if ((SKELETON_RUN_SETTING_KEYS as readonly string[]).includes(k)) {
                (perRun as Record<string, unknown>)[k] = val;
                if (k === "maxInstances") perRun.noMaxInstances = val === null;
                if (k === "maxTracks") perRun.noMaxTracks = val === null;
              } else {
                (shared as Record<string, unknown>)[k] = val;
              }
            }
            if (Object.keys(perRun).length > 0) updateSkeletonSettings(activeRunKey, perRun);
            updates = shared;
          }
          if ("peakThreshold" in updates) setPeakThreshold(updates.peakThreshold!);
          if ("maxInstances" in updates) { setMaxInstances(updates.maxInstances!); setNoMaxInstances(updates.maxInstances === null); }
          if ("integralRefinement" in updates) setIntegralRefinement(updates.integralRefinement!);
          if ("integralPatchSize" in updates) setIntegralPatchSize(updates.integralPatchSize!);
          if ("precision" in updates) setPrecision(updates.precision!);
          if ("uploadBatches" in updates) setUploadBatches(updates.uploadBatches!);
          if ("flipTest" in updates) setFlipTest(updates.flipTest!);
          if ("rescore" in updates) setRescore(updates.rescore!);
          if ("bboxNmsIou" in updates) setBboxNmsIou(updates.bboxNmsIou!);
          if ("rescoreThreshold" in updates) setRescoreThreshold((updates.rescoreThreshold as number | null | undefined) ?? null);
          if ("inferMaxHeight" in updates) setInferMaxHeight((updates.inferMaxHeight as number | null | undefined) ?? null);
          if ("inferMaxWidth" in updates) setInferMaxWidth((updates.inferMaxWidth as number | null | undefined) ?? null);
          if ("trimInstances" in updates) setTrimInstances((updates.trimInstances as boolean | undefined) ?? true);
          if ("bboxVisBeta" in updates) setBboxVisBeta(updates.bboxVisBeta!);
          if ("probposeThreshold" in updates) setProbposeThreshold(updates.probposeThreshold!);
          if ("chiralityView" in updates) setChiralityView(updates.chiralityView!);
          if ("poseNmsOksThreshold" in updates) setPoseNmsOksThreshold(updates.poseNmsOksThreshold!);
          if ("poseNmsBoxIou" in updates) setPoseNmsBoxIou(updates.poseNmsBoxIou!);
          if ("slpVersion" in updates) setSlpVersion(updates.slpVersion!);
          if ("nPoints" in updates) setNPoints(updates.nPoints!);
          if ("maxEdgeLengthRatio" in updates) setMaxEdgeLengthRatio(updates.maxEdgeLengthRatio!);
          if ("distPenaltyWeight" in updates) setDistPenaltyWeight(updates.distPenaltyWeight!);
          if ("minLineScores" in updates) setMinLineScores(updates.minLineScores!);
          if ("trackerMethod" in updates) setTrackerMethod(updates.trackerMethod!);
          if ("similarityMethod" in updates) setSimilarityMethod(updates.similarityMethod!);
          if ("matchingMethod" in updates) setMatchingMethod(updates.matchingMethod!);
          if ("trackingWindowSize" in updates) setTrackingWindowSize(updates.trackingWindowSize!);
          if ("maxTracks" in updates) { setMaxTracks(updates.maxTracks!); setNoMaxTracks(updates.maxTracks === null); }
          if ("connectSingleBreaks" in updates) setConnectSingleBreaks(updates.connectSingleBreaks!);
          if ("robust" in updates) setRobust(updates.robust!);
          if ("minMatchPoints" in updates) setMinMatchPoints(updates.minMatchPoints!);
          if ("minNewTrackPoints" in updates) setMinNewTrackPoints(updates.minNewTrackPoints!);
          if ("scoringReduction" in updates) setScoringReduction(updates.scoringReduction!);
          if ("trackingTargetInstanceCount" in updates) setTrackingTargetInstanceCount(updates.trackingTargetInstanceCount!);
          if ("trackingPreCullToTarget" in updates) setTrackingPreCullToTarget(updates.trackingPreCullToTarget!);
          if ("trackingPreCullIouThreshold" in updates) setTrackingPreCullIouThreshold(updates.trackingPreCullIouThreshold!);
          if ("trackingCleanInstanceCount" in updates) setTrackingCleanInstanceCount(updates.trackingCleanInstanceCount!);
          if ("trackingCleanIouThreshold" in updates) setTrackingCleanIouThreshold(updates.trackingCleanIouThreshold!);
          const trackerPatch = Object.fromEntries(
            Object.entries(updates).filter(([k]) => (TRACKER_OPTION_KEYS as readonly string[]).includes(k)),
          ) as Partial<TrackerOptions>;
          if (Object.keys(trackerPatch).length > 0) patchTrackerOptions(trackerPatch);
          if ("flowImgScale" in updates) setFlowImgScale(updates.flowImgScale!);
          if ("flowWindowSize" in updates) setFlowWindowSize(updates.flowWindowSize!);
          if ("flowMaxLevels" in updates) setFlowMaxLevels(updates.flowMaxLevels!);
          if ("kfTrackFeatures" in updates) setKfTrackFeatures(updates.kfTrackFeatures!);
          if ("kfInitFrameCount" in updates) setKfInitFrameCount(updates.kfInitFrameCount!);
          if ("kfNodeIndices" in updates) setKfNodeIndices(updates.kfNodeIndices!);
          if ("kfResetGapSize" in updates) setKfResetGapSize(updates.kfResetGapSize!);
          if ("ensureChannels" in updates) setEnsureChannels(updates.ensureChannels!);
          if ("filterOverlapping" in updates) setFilterOverlapping(updates.filterOverlapping!);
          if ("filterMethod" in updates) setFilterMethod(updates.filterMethod!);
          if ("filterThreshold" in updates) setFilterThreshold(updates.filterThreshold!);
          if ("filterMinVisibleNodes" in updates) setFilterMinVisibleNodes(updates.filterMinVisibleNodes!);
          if ("filterMinVisibleNodeFraction" in updates) setFilterMinVisibleNodeFraction(updates.filterMinVisibleNodeFraction!);
          if ("filterMinMeanNodeScore" in updates) setFilterMinMeanNodeScore(updates.filterMinMeanNodeScore!);
          if ("filterMinInstanceScore" in updates) setFilterMinInstanceScore(updates.filterMinInstanceScore!);
          if ("filterMinCentroidDistance" in updates) setFilterMinCentroidDistance(updates.filterMinCentroidDistance!);
        }}
      />
    </div>
  );
}
