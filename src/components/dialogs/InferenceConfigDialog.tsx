import { useRef, useCallback, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/NumberInput";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { Search, ChevronDown, ChevronRight, Check, RotateCcw } from "lucide-react";
import { HintBubble } from "@/components/HintBubble";
import { confirmDialog } from "@/stores/confirmStore";
import {
  normalizeIntegralRefinement,
  type ChiralityView,
  type InferencePrecision,
  type InferenceSlpVersion,
  type IntegralRefinementMethod,
  type PipelineType,
} from "@/stores/inferenceStore";
import { isBoxPipeline } from "@/platform/inferenceArgs";
import {
  CLASSIC_TRACKER_INFO,
  CLASSIC_TRACKER_METHODS,
  isAppearanceTracker,
  isMotTracker,
  MIN_SLEAP_NN_MOT_TRACKER_VERSION,
  MOT_PRESET_KEYS,
  MOT_TRACKER_INFO,
  MOT_TRACKERS,
  motSimilarityForNodeCount,
  TRACKER_METHOD_HINT,
  type TrackerMethod,
  type TrackerOptions,
} from "@/lib/trackerOptions";

export interface InferenceConfigValues extends TrackerOptions {
  peakThreshold: number;
  maxInstances: number | null;
  integralRefinement: IntegralRefinementMethod;
  integralPatchSize: number;
  precision: InferencePrecision;
  uploadBatches: boolean;
  flipTest: boolean;
  rescore: boolean;
  bboxNmsIou: number | null;
  bboxVisBeta: number;
  probposeThreshold: number;
  chiralityView: ChiralityView;
  poseNmsOksThreshold: number | null;
  poseNmsBoxIou: number;
  slpVersion: InferenceSlpVersion;
  nPoints: number;
  maxEdgeLengthRatio: number;
  distPenaltyWeight: number;
  minLineScores: number;
  trackerMethod: TrackerMethod;
  similarityMethod: "oks" | "iou" | "centroids" | "euclidean_dist";
  matchingMethod: "hungarian" | "greedy";
  trackingWindowSize: number;
  maxTracks: number | null;
  connectSingleBreaks: boolean;
  robust: number;
  minMatchPoints: number;
  minNewTrackPoints: number;
  scoringReduction: "mean" | "max" | "robust_quantile";
  trackingTargetInstanceCount: number | null;
  trackingPreCullToTarget: boolean;
  trackingPreCullIouThreshold: number;
  trackingCleanInstanceCount: number | null;
  trackingCleanIouThreshold: number;
  flowImgScale: number;
  flowWindowSize: number;
  flowMaxLevels: number;
  kfTrackFeatures: "centroid" | "keypoints";
  kfInitFrameCount: number;
  kfNodeIndices: number[];
  kfResetGapSize: number;
  ensureChannels: "auto" | "rgb" | "grayscale";
  filterOverlapping: boolean;
  filterMethod: "iou" | "oks";
  filterThreshold: number;
  filterMinVisibleNodes: number | null;
  filterMinVisibleNodeFraction: number | null;
  filterMinMeanNodeScore: number | null;
  filterMinInstanceScore: number | null;
  filterMinCentroidDistance: number | null;
}

interface InferenceConfigDialogProps {
  open: boolean;
  onClose: () => void;
  values: InferenceConfigValues;
  onUpdate: (updates: Partial<InferenceConfigValues>) => void;
  pipeline: string;
  tracking: boolean;
  onTrackingChange: (enabled: boolean) => void;
  skeletonNodes: string[];
  /** When provided, shows a "Reset to defaults…" footer action. */
  onResetDefaults?: () => void;
  /** A line under the title (several skeletons: which skeleton's settings are edited). */
  subtitle?: string;
  /** Several skeletons: the skeleton whose tab is being edited, shown as a green text by the title. */
  skeletonName?: string;
  /**
   * Several skeletons: one switcher tab per skeleton (the panel's tabs). With
   * `onSkeletonChange`, the header shows them in place of the plain name, and
   * picking one edits that skeleton's own settings.
   */
  skeletonTabs?: { value: string; label: string }[];
  /** The `skeletonTabs` value being edited. */
  activeSkeleton?: string;
  onSkeletonChange?: (value: string) => void;
}

const CATEGORIES = [
  { id: "inference", label: "Inference" },
  { id: "tracking", label: "Tracking" },
  { id: "mot", label: "MOT Tracker" },
  { id: "flow", label: "Optical Flow" },
  { id: "kalman", label: "Kalman Filter" },
  { id: "advanced", label: "Advanced" },
  { id: "postprocess", label: "Post-processing" },
] as const;

const SEARCHABLE_FIELDS: { label: string; section: string; fieldId: string; aliases?: string[] }[] = [
  { label: "Peak Threshold", section: "inference", fieldId: "field-peakthreshold" },
  { label: "Max Instances", section: "inference", fieldId: "field-maxinstances" },
  { label: "Ensure Channels", section: "inference", fieldId: "field-ensurechannels" },
  {
    label: "Tracker Method",
    section: "tracking",
    fieldId: "field-trackermethod",
    aliases: ["mot", ...[...CLASSIC_TRACKER_METHODS, ...MOT_TRACKERS].map((m) =>
      isMotTracker(m) ? MOT_TRACKER_INFO[m].label : CLASSIC_TRACKER_INFO[m].label)],
  },
  { label: "Similarity", section: "tracking", fieldId: "field-similarity" },
  { label: "Matching", section: "tracking", fieldId: "field-matching" },
  { label: "Window Size", section: "tracking", fieldId: "field-trackwindow" },
  { label: "Max Tracks", section: "tracking", fieldId: "field-maxtracks", aliases: ["number of animals"] },
  { label: "Identity Linking", section: "tracking", fieldId: "field-linktracklets", aliases: ["link tracklets", "re-identification"] },
  { label: "Candidates Method", section: "tracking", fieldId: "field-candidates", aliases: ["fixed window", "local queues"] },
  { label: "OKS Stddev", section: "tracking", fieldId: "field-oksstddev" },
  { label: "Appearance Weight", section: "tracking", fieldId: "field-appearanceweight", aliases: ["re-id", "embedding"] },
  { label: "Euclidean Scale", section: "tracking", fieldId: "field-euclideanscale" },
  { label: "Track Buffer", section: "mot", fieldId: "field-trackbuffer" },
  { label: "Min Hits", section: "mot", fieldId: "field-minhits" },
  { label: "High Score Threshold", section: "mot", fieldId: "field-trackhighthreshold" },
  { label: "Low Score Threshold", section: "mot", fieldId: "field-tracklowthreshold" },
  { label: "New Track Threshold", section: "mot", fieldId: "field-newtrackthreshold" },
  { label: "Min Match Similarity", section: "mot", fieldId: "field-minmatchsimilarity" },
  { label: "Appearance Threshold", section: "mot", fieldId: "field-appearancethreshold", aliases: ["re-id", "embedding"] },
  { label: "Robust (quantile)", section: "tracking", fieldId: "field-robust" },
  { label: "Connect Single-Frame Breaks", section: "tracking", fieldId: "field-connectbreaks" },
  { label: "Min Match Points", section: "tracking", fieldId: "field-minmatchpoints" },
  { label: "Min New Track Points", section: "tracking", fieldId: "field-minnewtrackpoints" },
  { label: "Scoring Reduction", section: "tracking", fieldId: "field-scoringreduction" },
  { label: "Target Instance Count", section: "tracking", fieldId: "field-targetinstancecount" },
  { label: "Pre-cull to Target", section: "tracking", fieldId: "field-precull" },
  { label: "Pre-cull IoU Threshold", section: "tracking", fieldId: "field-precull-iou" },
  { label: "Clean-up Instance Count", section: "tracking", fieldId: "field-cleaninstancecount" },
  { label: "Clean-up IoU Threshold", section: "tracking", fieldId: "field-cleaniou" },
  { label: "Image Scale", section: "flow", fieldId: "field-flowscale" },
  { label: "Flow Window Size", section: "flow", fieldId: "field-flowwindow" },
  { label: "Pyramid Levels", section: "flow", fieldId: "field-flowlevels" },
  { label: "Kalman Track Features", section: "kalman", fieldId: "field-kftrackfeatures" },
  { label: "Kalman Init Frame Count", section: "kalman", fieldId: "field-kfinitframecount" },
  { label: "Kalman Reset Gap Size", section: "kalman", fieldId: "field-kfresetgapsize" },
  { label: "Kalman Tracked Nodes", section: "kalman", fieldId: "field-kfnodeindices" },
  { label: "Integral Refinement", section: "advanced", fieldId: "field-integralrefinement" },
  { label: "Integral Patch Size", section: "advanced", fieldId: "field-integralpatch" },
  { label: "Precision", section: "advanced", fieldId: "field-precision" },
  { label: "Upload Batches to GPU", section: "advanced", fieldId: "field-uploadbatches" },
  { label: "Flip Test", section: "advanced", fieldId: "field-fliptest" },
  { label: "Rescore Instances", section: "advanced", fieldId: "field-rescore" },
  { label: "BBox NMS IoU", section: "advanced", fieldId: "field-bboxnmsi" },
  { label: "BBox Visibility Beta", section: "advanced", fieldId: "field-bboxvisbeta" },
  { label: "ProbPose Threshold", section: "advanced", fieldId: "field-probposethreshold" },
  { label: "Chirality View", section: "advanced", fieldId: "field-chiralityview" },
  { label: "Output SLP Format", section: "advanced", fieldId: "field-slpversion" },
  { label: "Sample Points", section: "advanced", fieldId: "field-npoints" },
  { label: "Max Edge Ratio", section: "advanced", fieldId: "field-maxedgeratio" },
  { label: "Distance Penalty", section: "advanced", fieldId: "field-distpenalty" },
  { label: "Min Line Scores", section: "advanced", fieldId: "field-minlinescores" },
  { label: "Filter Overlapping", section: "postprocess", fieldId: "field-filteroverlapping" },
  { label: "Filter Method", section: "postprocess", fieldId: "field-filtermethod" },
  { label: "Filter Threshold", section: "postprocess", fieldId: "field-filterthreshold" },
  { label: "Pose-NMS OKS Threshold", section: "postprocess", fieldId: "field-posenmsoksthreshold" },
  { label: "Pose-NMS Box IoU", section: "postprocess", fieldId: "field-posenmsboxiou" },
  { label: "Min Visible Nodes", section: "postprocess", fieldId: "field-filterminvisiblenodes" },
  { label: "Min Visible Node Fraction", section: "postprocess", fieldId: "field-filterminvisiblenodefraction" },
  { label: "Min Mean Node Score", section: "postprocess", fieldId: "field-filterminmeannodescore" },
  { label: "Min Instance Score", section: "postprocess", fieldId: "field-filterminstancescore" },
  { label: "Min Centroid Distance", section: "postprocess", fieldId: "field-filtermincentroiddistance" },
];

function Field({ label, id, hint, children }: { label: string; id?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div id={id} className="flex items-center gap-6 py-2.5 scroll-mt-4">
      <span className="text-sm text-muted-foreground shrink-0 flex items-center gap-1.5">
        {label}
        {hint && <HintBubble text={hint} />}
      </span>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

function Toggle({ label, id, hint, checked, onChange, disabled }: { label: string; id?: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <div id={id} className="flex items-center gap-6 py-2.5 scroll-mt-4">
      <span className="text-sm text-muted-foreground shrink-0 flex items-center gap-1.5">
        {label}
        {hint && <HintBubble text={hint} />}
      </span>
      <button
        className={`w-10 h-6 rounded-full relative transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
          checked ? "bg-primary" : "bg-zinc-700"
        }`}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span
          className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform ${
            checked ? "translate-x-4" : ""
          }`}
        />
      </button>
    </div>
  );
}

/** A Toggle that enables/disables an optional numeric filter, revealing its value field only when on. */
function ToggleNumberField({
  label,
  id,
  hint,
  valueLabel,
  value,
  onChange,
  defaultValue,
  min,
  max,
  step,
}: {
  label: string;
  id?: string;
  hint?: string;
  valueLabel: string;
  value: number | null;
  onChange: (v: number | null) => void;
  defaultValue: number;
  min?: number;
  max?: number;
  step?: number;
}) {
  return (
    <>
      <Toggle
        label={label}
        id={id}
        hint={hint}
        checked={value != null}
        onChange={(checked) => onChange(checked ? defaultValue : null)}
      />
      {value != null && (
        <Field label={valueLabel}>
          <NumberInput
            value={value}
            onCommit={(n) => onChange(n)}
            min={min}
            max={max}
            step={step}
            className="h-9 text-sm"
          />
        </Field>
      )}
    </>
  );
}

function SectionHeading({ id, label }: { id: string; label: string }) {
  return (
    <h3 id={id} className="text-base font-medium pt-6 pb-3 first:pt-0 scroll-mt-4">
      {label}
    </h3>
  );
}

function NodeMultiSelect({
  label,
  id,
  hint,
  nodes,
  selected,
  onChange,
}: {
  label: string;
  id?: string;
  hint?: string;
  nodes: string[];
  selected: number[];
  onChange: (indices: number[]) => void;
}) {
  const toggle = (i: number) => {
    onChange(
      selected.includes(i) ? selected.filter((x) => x !== i) : [...selected, i].sort((a, b) => a - b)
    );
  };
  return (
    <div id={id} className="flex items-start gap-6 py-2.5 scroll-mt-4">
      <span className="text-sm text-muted-foreground shrink-0 flex items-center gap-1.5 pt-1.5">
        {label}
        {hint && <HintBubble text={hint} />}
      </span>
      <div className="flex-1 min-w-0">
        {nodes.length === 0 ? (
          <p className="text-sm text-muted-foreground py-1.5">
            No skeleton loaded — leave unset to use all nodes.
          </p>
        ) : (
          <div className="border rounded-md max-h-40 overflow-y-auto p-2 space-y-1">
            {nodes.map((name, i) => (
              <label key={i} className="flex items-center gap-2 text-sm px-1 py-0.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={selected.includes(i)}
                  onChange={() => toggle(i)}
                  className="h-3.5 w-3.5"
                />
                {name}
              </label>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function InferenceConfigDialog({
  open,
  onClose,
  values: v,
  onUpdate,
  pipeline,
  tracking,
  onTrackingChange,
  skeletonNodes,
  onResetDefaults,
  subtitle,
  skeletonName,
  skeletonTabs,
  activeSkeleton,
  onSkeletonChange,
}: InferenceConfigDialogProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [showTrackingAdvanced, setShowTrackingAdvanced] = useState(false);

  const isBottomUp = pipeline === "bottom-up" || pipeline === "bottom-up-id";
  const mot = isMotTracker(v.trackerMethod);
  const motInfo = isMotTracker(v.trackerMethod) ? MOT_TRACKER_INFO[v.trackerMethod] : null;
  const methodHint = motInfo?.hint ?? CLASSIC_TRACKER_INFO[v.trackerMethod as keyof typeof CLASSIC_TRACKER_INFO]?.hint;
  const nodeCount = skeletonNodes.length > 0 ? skeletonNodes.length : undefined;
  // A MOT tracker with a known animal count links identities on its own.
  const linkingImplied = mot && v.maxTracks != null;
  const motPresetSet = MOT_PRESET_KEYS.some((k) => v[k] != null);

  const scrollTo = useCallback((id: string) => {
    const el = scrollRef.current?.querySelector(`#${id}`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const query = searchQuery.trim().toLowerCase();
  const searchResults = query
    ? SEARCHABLE_FIELDS.filter(
        (f) =>
          f.label.toLowerCase().includes(query) ||
          (f.aliases ?? []).some((a) => a.toLowerCase().includes(query)),
      )
    : [];

  const handleSearchSelect = (fieldId: string) => {
    setSearchQuery("");
    const el = scrollRef.current?.querySelector(`#${fieldId}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("ring-2", "ring-primary", "rounded");
      setTimeout(() => el.classList.remove("ring-2", "ring-primary", "rounded"), 1500);
    }
  };

  const handleResetDefaults = async () => {
    const ok = await confirmDialog({
      title: "Reset to defaults?",
      message: "This restores all inference parameters to their default values, discarding your edits.",
      confirmLabel: "Reset",
      destructive: true,
    });
    if (ok) onResetDefaults?.();
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) { onClose(); setSearchQuery(""); } }}>
      <DialogContent showCloseButton={false} className="w-[92vw] h-[90vh] min-w-[640px] min-h-[480px] max-w-[96vw] sm:max-w-[96vw] max-h-[94vh] resize overflow-hidden p-0 inset-0 translate-x-0 translate-y-0 m-auto flex flex-col" onKeyDown={(e) => e.stopPropagation()}>
        {/* Compact header: title (left) · saved indicator (right) */}
        <div className="relative flex items-center justify-between gap-4 px-6 py-2.5 border-b shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <DialogTitle className="text-base font-semibold">Inference Configuration</DialogTitle>
              {skeletonTabs && skeletonTabs.length > 0 && activeSkeleton !== undefined && onSkeletonChange ? (
                <div className="flex items-center gap-2 min-w-0" data-testid="inference-config-skeleton-switcher">
                  <span className="text-sm text-muted-foreground shrink-0">Skeleton:</span>
                  <Tabs value={activeSkeleton} onValueChange={onSkeletonChange}>
                    <TabsList className="h-7">
                      {skeletonTabs.map((t) => (
                        <TabsTrigger key={t.value} value={t.value}
                          className="text-xs h-6 px-3 data-[state=active]:font-semibold data-[state=active]:text-green-600 dark:data-[state=active]:text-green-400"
                          data-testid={`inference-config-skeleton-tab-${t.label}`}>
                          {t.label}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                </div>
              ) : skeletonName && (
                <span
                  className="truncate text-sm font-semibold text-green-600 dark:text-green-400"
                  data-testid="inference-config-skeleton"
                  title={`Editing the ${skeletonName} skeleton's settings`}
                >
                  Skeleton: {skeletonName}
                </span>
              )}
            </div>
            {subtitle && (
              <p className="text-xs text-muted-foreground truncate" data-testid="inference-config-subtitle">{subtitle}</p>
            )}
          </div>
          <span
            className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0"
            title="Edits are saved automatically as you type"
          >
            <Check className="h-3.5 w-3.5 text-emerald-500" />
            All changes saved
          </span>
        </div>

        {/* Field search — full-width row snug below the header */}
        <div className="relative px-6 py-2 border-b shrink-0">
          <Search className="absolute left-8 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
          <Input
            type="text"
            placeholder="Search parameters..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-9 text-sm pl-9"
          />
          {searchResults.length > 0 && (
            <div className="absolute top-full left-6 right-6 mt-1 bg-popover border rounded-md shadow-lg z-10 max-h-48 overflow-y-auto">
              {searchResults.map((r) => (
                <button
                  key={r.fieldId}
                  className="w-full text-left px-3 py-2 text-sm hover:bg-accent/50 flex items-center justify-between"
                  onClick={() => handleSearchSelect(r.fieldId)}
                >
                  <span>{r.label}</span>
                  <span className="text-xs text-muted-foreground">{CATEGORIES.find((c) => c.id === r.section)?.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-1 min-h-0">
          {/* Left nav — jump links */}
          <nav className="w-[180px] border-r bg-muted/30 py-3 shrink-0">
            {CATEGORIES.filter(
              (cat) =>
                (cat.id !== "mot" || (tracking && mot)) &&
                (cat.id !== "flow" || v.trackerMethod === "flow") &&
                (cat.id !== "kalman" || v.trackerMethod === "kalman")
            ).map((cat) => (
              <button
                key={cat.id}
                className="w-full text-left px-5 py-2.5 text-sm transition-colors text-muted-foreground hover:text-foreground hover:bg-accent/50"
                onClick={() => scrollTo(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </nav>

          {/* Scrollable content — all sections visible */}
          <div ref={scrollRef} className="flex-1 overflow-y-auto px-8 py-6">
            {/* ── Inference ── */}
            <SectionHeading id="inference" label="Inference Parameters" />
            <div className="space-y-2">
              <Field label="Peak Threshold" id="field-peakthreshold" hint="Minimum confidence score for a detected keypoint to be kept. Lower values detect more points but may include false positives.">
                <NumberInput
                  value={v.peakThreshold}
                  onCommit={(n) => onUpdate({ peakThreshold: n })}
                  min={0}
                  max={1}
                  step={0.05}
                  className="h-9 text-sm"
                />
              </Field>
              <Field label="Max Instances" id="field-maxinstances" hint="Maximum number of animal instances to detect per frame. Leave empty for no limit.">
                <NumberInput integer nullable
                  value={v.maxInstances}
                  onCommit={(n) => onUpdate({ maxInstances: n })}
                  min={1}
                  max={100}
                  className="h-9 text-sm"
                  placeholder="No limit"
                />
              </Field>
              <Field label="Ensure Channels" id="field-ensurechannels" hint="Convert input images to a specific channel format. Use RGB for pretrained backbones or Grayscale for single-channel videos.">
                <Select
                  value={v.ensureChannels}
                  onValueChange={(val) => onUpdate({ ensureChannels: val as typeof v.ensureChannels })}
                >
                  <SelectTrigger className="h-9 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto</SelectItem>
                    <SelectItem value="rgb">RGB</SelectItem>
                    <SelectItem value="grayscale">Grayscale</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>

            <Separator className="my-5" />

            {/* ── Tracking ── */}
            <SectionHeading id="tracking" label="Tracking" />
            <div className="space-y-2">
              <Toggle label="Enable Tracking" hint="Connect predicted instances across frames to maintain identity over time." checked={tracking} onChange={onTrackingChange} />
              {!tracking ? (
                <p className="text-sm text-muted-foreground">
                  Tracking is disabled. Enable it above to configure tracking settings.
                </p>
              ) : (
                <>
                  <Field label="Tracker Method" id="field-trackermethod" hint={TRACKER_METHOD_HINT}>
                    <Select
                      value={v.trackerMethod}
                      onValueChange={(val) => onUpdate({ trackerMethod: val as typeof v.trackerMethod })}
                    >
                      <SelectTrigger className="h-9 text-sm" data-testid="config-tracker-method">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectLabel>Classic tracker</SelectLabel>
                          {CLASSIC_TRACKER_METHODS.map((m) => (
                            <SelectItem key={m} value={m} title={CLASSIC_TRACKER_INFO[m].hint}>{CLASSIC_TRACKER_INFO[m].label}</SelectItem>
                          ))}
                        </SelectGroup>
                        <SelectSeparator />
                        <SelectGroup>
                          <SelectLabel>MOT trackers (sleap-nn ≥ {MIN_SLEAP_NN_MOT_TRACKER_VERSION})</SelectLabel>
                          {MOT_TRACKERS.map((m) => (
                            <SelectItem key={m} value={m} title={MOT_TRACKER_INFO[m].hint}>{MOT_TRACKER_INFO[m].label}</SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    {methodHint && <p className="text-xs text-muted-foreground pt-1.5">{methodHint}</p>}
                  </Field>
                  {mot ? (
                    <Field label="Similarity" id="field-similarity" hint="Geometric similarity for matching detections to tracks. Preset: IoU of the pose boxes (centroid distance for a 1-node skeleton). OKS uses keypoint positions; IoU the pose bounding boxes; Centroid the distance between centers.">
                      <Select
                        value={motSimilarityForNodeCount(v.motSimilarity, nodeCount)}
                        onValueChange={(val) => onUpdate({ motSimilarity: val as typeof v.motSimilarity })}
                      >
                        <SelectTrigger className="h-9 text-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="auto">Tracker preset</SelectItem>
                          <SelectItem value="oks" disabled={nodeCount === 1}>Object Keypoint Similarity</SelectItem>
                          <SelectItem value="iou" disabled={nodeCount === 1}>IoU (pose bounding box)</SelectItem>
                          <SelectItem value="centroid">Centroid distance</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                  ) : (
                    <Field label="Similarity" id="field-similarity" hint="Metric for comparing instances across frames. OKS uses keypoint positions, IoU uses bounding boxes, Centroids uses center distance.">
                      <Select
                        value={v.similarityMethod}
                        onValueChange={(val) => onUpdate({ similarityMethod: val as typeof v.similarityMethod })}
                      >
                        <SelectTrigger className="h-9 text-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="oks">Object Keypoint Similarity</SelectItem>
                          <SelectItem value="iou">IoU (bounding box)</SelectItem>
                          <SelectItem value="centroids">Centroid distance</SelectItem>
                          <SelectItem value="euclidean_dist">Euclidean distance</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                  )}
                  {!mot && (
                    <>
                      <Field label="Matching" id="field-matching" hint="Algorithm for assigning detections to tracks. Hungarian finds the globally optimal assignment; Greedy is faster but may be suboptimal.">
                        <Select
                          value={v.matchingMethod}
                          onValueChange={(val) => onUpdate({ matchingMethod: val as typeof v.matchingMethod })}
                        >
                          <SelectTrigger className="h-9 text-sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="hungarian">Hungarian</SelectItem>
                            <SelectItem value="greedy">Greedy</SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                      <Field label="Window Size" id="field-trackwindow" hint="Number of past frames used as matching candidates. Fixed Window (default) uses the last N frames; Local Queues (used automatically when Max Tracks is set) keeps the last N instances per track ID instead — more robust to track breaks and occlusions.">
                        <NumberInput integer
                          value={v.trackingWindowSize}
                          onCommit={(n) => onUpdate({ trackingWindowSize: n })}
                          min={1}
                          max={100}
                          className="h-9 text-sm"
                        />
                      </Field>
                    </>
                  )}
                  <Field
                    label={mot ? "Animals (Max Tracks)" : "Max Tracks"}
                    id="field-maxtracks"
                    hint={mot
                      ? "The known number of animals. Identity linking then runs at the end of each video and keeps at most this many tracks. Leave empty when the count varies."
                      : "Maximum number of simultaneous tracks. Leave empty for no limit; set to the number of animals if known. Setting this automatically switches matching to Local Queues, since Fixed Window ignores this cap."}
                  >
                    <NumberInput integer nullable
                      value={v.maxTracks}
                      onCommit={(n) => onUpdate({ maxTracks: n })}
                      min={1}
                      max={100}
                      className="h-9 text-sm"
                      placeholder="No limit"
                    />
                  </Field>
                  <Toggle
                    label="Identity Linking"
                    id="field-linktracklets"
                    hint={linkingImplied
                      ? "On: a MOT tracker with a known number of animals (Max Tracks) always links identities."
                      : `Runs at the end of each video: re-joins tracks broken by gaps or occlusions (by appearance where re-ID vectors allow, else by position) and fixes identity swaps at crossings. With Max Tracks set, keeps at most that many tracks per video. Needs sleap-nn ≥ ${MIN_SLEAP_NN_MOT_TRACKER_VERSION}.`}
                    checked={v.linkTracklets || linkingImplied}
                    onChange={(val) => onUpdate({ linkTracklets: val })}
                    disabled={linkingImplied}
                  />
                  {!mot && (
                  <>
                  <button
                    className="flex items-center gap-1 pt-2 text-sm text-muted-foreground hover:text-foreground"
                    onClick={() => setShowTrackingAdvanced((v) => !v)}
                  >
                    {showTrackingAdvanced ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    Advanced
                  </button>
                  {showTrackingAdvanced && (
                    <>
                      <Field label="Candidates Method" id="field-candidates" hint="Which past instances are match candidates. Fixed window: those of the last Window Size frames. Local queues: the last Window Size instances of each track, more robust to track breaks and occlusions. Auto: Local queues when Max Tracks is set, else Fixed window (with Max Tracks set, sleap-nn always uses Local queues).">
                        <Select
                          value={v.candidatesMethod}
                          onValueChange={(val) => onUpdate({ candidatesMethod: val as typeof v.candidatesMethod })}
                        >
                          <SelectTrigger className="h-9 text-sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto">Auto</SelectItem>
                            <SelectItem value="fixed_window">Fixed window</SelectItem>
                            <SelectItem value="local_queues">Local queues</SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                      {v.similarityMethod === "oks" && (
                        <Field label="OKS Stddev" id="field-oksstddev" hint="Per-keypoint spread of the OKS score: larger tolerates more movement between frames. Empty: sleap-nn's default for the classic tracker (0.025).">
                          <NumberInput nullable
                            value={v.oksStddev}
                            onCommit={(n) => onUpdate({ oksStddev: n })}
                            min={0}
                            step={0.005}
                            className="h-9 text-sm"
                            placeholder="0.025"
                          />
                        </Field>
                      )}
                      {v.trackerMethod === "simple" && (
                        <Field label="Appearance Weight" id="field-appearanceweight" hint="Blends appearance (re-ID vector cosine similarity) into the similarity score: 0 is geometry only, 0.15–0.5 uses appearance as a complementary cue, 1 is appearance only. Needs re-ID vectors from an embedding model on the detections, so only Track only on predictions that carry them can use it. Simple method only (sleap-nn ≥ 0.3.4).">
                          <NumberInput
                            value={v.appearanceWeight}
                            onCommit={(n) => onUpdate({ appearanceWeight: n })}
                            min={0}
                            max={1}
                            step={0.05}
                            className="h-9 text-sm"
                          />
                        </Field>
                      )}
                      {v.trackerMethod === "simple" && v.appearanceWeight > 0 && v.similarityMethod !== "iou" && (
                        <Field label="Euclidean Scale (px)" id="field-euclideanscale" hint="For the appearance blend on a distance similarity (Centroid / Euclidean, or a 1-node skeleton): the typical distance one animal moves between frames, in pixels. Required there; ignored by OKS.">
                          <NumberInput nullable
                            value={v.euclideanScale}
                            onCommit={(n) => onUpdate({ euclideanScale: n })}
                            min={0}
                            step={1}
                            className="h-9 text-sm"
                            placeholder={v.similarityMethod === "centroids" || v.similarityMethod === "euclidean_dist" || nodeCount === 1 ? "Required" : "Unset"}
                          />
                        </Field>
                      )}
                      <Field label="Robust (quantile)" id="field-robust" hint="If between 0 and 1 (exclusive), uses a robust quantile similarity score instead of the plain max across matched keypoints — 0.95 is a good starting value. Leave at 1 to use max similarity (non-robust).">
                        <NumberInput
                          value={v.robust}
                          onCommit={(n) => onUpdate({ robust: n })}
                          min={0}
                          max={1}
                          step={0.05}
                          className="h-9 text-sm"
                        />
                      </Field>
                      <Toggle
                        label="Connect single-frame breaks"
                        id="field-connectbreaks"
                        hint="When Max Tracks is set (Local Queues matching), reconnects a track break where exactly one track is lost and exactly one new track is spawned in the same frame — fixes brief detection dropouts without merging unrelated tracks."
                        checked={v.connectSingleBreaks}
                        onChange={(val) => onUpdate({ connectSingleBreaks: val })}
                      />
                      <Field label="Min Match Points" id="field-minmatchpoints" hint="Minimum number of non-missing keypoints an instance needs to be considered a valid match candidate.">
                        <NumberInput integer
                          value={v.minMatchPoints}
                          onCommit={(n) => onUpdate({ minMatchPoints: n })}
                          min={0}
                          className="h-9 text-sm"
                        />
                      </Field>
                      <Field label="Min New Track Points" id="field-minnewtrackpoints" hint="Minimum number of non-missing keypoints required before an unmatched instance is allowed to spawn a new track.">
                        <NumberInput integer
                          value={v.minNewTrackPoints}
                          onCommit={(n) => onUpdate({ minNewTrackPoints: n })}
                          min={0}
                          className="h-9 text-sm"
                        />
                      </Field>
                      <Field label="Scoring Reduction" id="field-scoringreduction" hint="How to combine multiple similarity scores when several detections could match the same track: Mean averages them, Max takes the best score, Robust quantile is tolerant of outlier scores.">
                        <Select
                          value={v.scoringReduction}
                          onValueChange={(val) => onUpdate({ scoringReduction: val as typeof v.scoringReduction })}
                        >
                          <SelectTrigger className="h-9 text-sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="mean">Mean</SelectItem>
                            <SelectItem value="max">Max</SelectItem>
                            <SelectItem value="robust_quantile">Robust quantile</SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                      <Field label="Target Instance Count" id="field-targetinstancecount" hint="Target number of instances to track per frame. Required by Kalman filtering and pre-cull; auto-derived from Max Tracks/Max Instances if left empty.">
                        <NumberInput integer nullable
                          value={v.trackingTargetInstanceCount}
                          onCommit={(n) => onUpdate({ trackingTargetInstanceCount: n })}
                          min={1}
                          max={100}
                          className="h-9 text-sm"
                          placeholder="Auto"
                        />
                      </Field>
                      <Toggle
                        label="Pre-cull to target"
                        id="field-precull"
                        hint="Before tracking, discard excess instances above the target instance count for that frame."
                        checked={v.trackingPreCullToTarget}
                        onChange={(val) => onUpdate({ trackingPreCullToTarget: val })}
                      />
                      {v.trackingPreCullToTarget && (
                        <Field label="Pre-cull IoU Threshold" id="field-precull-iou" hint="IoU threshold used to remove overlapping instances above the target count before tracking.">
                          <NumberInput
                            value={v.trackingPreCullIouThreshold}
                            onCommit={(n) => onUpdate({ trackingPreCullIouThreshold: n })}
                            min={0}
                            max={1}
                            step={0.05}
                            className="h-9 text-sm"
                          />
                        </Field>
                      )}
                      <Field label="Clean-up Instance Count" id="field-cleaninstancecount" hint="After tracking, cull instances above this target count per frame — unlike Pre-cull (which trims before tracking), this trims the tracked output. Leave empty to disable.">
                        <NumberInput integer nullable
                          value={v.trackingCleanInstanceCount}
                          onCommit={(n) => onUpdate({ trackingCleanInstanceCount: n })}
                          min={1}
                          max={100}
                          className="h-9 text-sm"
                          placeholder="Disabled"
                        />
                      </Field>
                      {v.trackingCleanInstanceCount != null && (
                        <Field label="Clean-up IoU Threshold" id="field-cleaniou" hint="IoU threshold used when culling instances above the clean-up target count after tracking.">
                          <NumberInput
                            value={v.trackingCleanIouThreshold}
                            onCommit={(n) => onUpdate({ trackingCleanIouThreshold: n })}
                            min={0}
                            max={1}
                            step={0.05}
                            className="h-9 text-sm"
                          />
                        </Field>
                      )}
                    </>
                  )}
                  </>
                  )}
                </>
              )}
            </div>

            <Separator className="my-5" />

            {tracking && motInfo && (
              <>
                {/* ── MOT tracker ── */}
                <SectionHeading id="mot" label={`MOT Tracker: ${motInfo.label}`} />
                <div className="space-y-2">
                  <p className="text-sm text-muted-foreground">
                    Empty fields use the {motInfo.label} preset (shown in grey). The classic tracker&apos;s
                    window, matching and clean-up options don&apos;t apply to it.
                  </p>
                  <Field label="Track Buffer" id="field-trackbuffer" hint="Frames a lost track is kept for re-association.">
                    <NumberInput integer nullable
                      value={v.trackBuffer}
                      onCommit={(n) => onUpdate({ trackBuffer: n })}
                      min={0}
                      className="h-9 text-sm"
                      placeholder={String(motInfo.preset.trackBuffer)}
                    />
                  </Field>
                  <Field label="Min Hits" id="field-minhits" hint="Matches before a new track is confirmed; its earlier detections are then labeled too.">
                    <NumberInput integer nullable
                      value={v.minHits}
                      onCommit={(n) => onUpdate({ minHits: n })}
                      min={1}
                      className="h-9 text-sm"
                      placeholder={String(motInfo.preset.minHits)}
                    />
                  </Field>
                  <Field label="High Score Threshold" id="field-trackhighthreshold" hint="Detection score (mean point confidence) above which a detection is high-confidence, 0–1.">
                    <NumberInput nullable
                      value={v.trackHighThreshold}
                      onCommit={(n) => onUpdate({ trackHighThreshold: n })}
                      min={0}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                      placeholder={String(motInfo.preset.trackHighThreshold)}
                    />
                  </Field>
                  <Field label="Low Score Threshold" id="field-tracklowthreshold" hint="Detections scoring at or below this are ignored, 0–1. Must not be above the high score threshold.">
                    <NumberInput nullable
                      value={v.trackLowThreshold}
                      onCommit={(n) => onUpdate({ trackLowThreshold: n })}
                      min={0}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                      placeholder={String(motInfo.preset.trackLowThreshold)}
                    />
                  </Field>
                  <Field label="New Track Threshold" id="field-newtrackthreshold" hint="Minimum score for an unmatched detection to start a track, 0–1.">
                    <NumberInput nullable
                      value={v.newTrackThreshold}
                      onCommit={(n) => onUpdate({ newTrackThreshold: n })}
                      min={0}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                      placeholder={String(motInfo.preset.newTrackThreshold)}
                    />
                  </Field>
                  <Field label="Min Match Similarity" id="field-minmatchsimilarity" hint="Minimum geometric similarity (IoU / OKS / centroid, 0–1) for a first-stage match.">
                    <NumberInput nullable
                      value={v.minMatchSimilarity}
                      onCommit={(n) => onUpdate({ minMatchSimilarity: n })}
                      min={0}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                      placeholder={String(motInfo.preset.minMatchSimilarity)}
                    />
                  </Field>
                  {isAppearanceTracker(v.trackerMethod) && (
                    <Field label="Appearance Threshold" id="field-appearancethreshold" hint="Minimum cosine similarity (-1 to 1) for appearance to support a match. Empty: Auto, calibrated per video; appearance isn't used where it doesn't tell the animals apart.">
                      <NumberInput nullable
                        value={typeof v.appearanceThreshold === "number" ? v.appearanceThreshold : null}
                        onCommit={(n) => onUpdate({ appearanceThreshold: n })}
                        min={-1}
                        max={1}
                        step={0.05}
                        className="h-9 text-sm"
                        placeholder="Auto"
                      />
                    </Field>
                  )}
                  {motSimilarityForNodeCount(v.motSimilarity, nodeCount) === "oks" && (
                    <Field label="OKS Stddev" id="field-oksstddev" hint="Per-keypoint spread of the OKS score: larger tolerates more movement between frames. Empty: sleap-nn's default for the MOT trackers (0.1).">
                      <NumberInput nullable
                        value={v.oksStddev}
                        onCommit={(n) => onUpdate({ oksStddev: n })}
                        min={0}
                        step={0.005}
                        className="h-9 text-sm"
                        placeholder="0.1"
                      />
                    </Field>
                  )}
                  <button
                    type="button"
                    className="flex items-center gap-1 pt-2 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:pointer-events-none"
                    onClick={() => onUpdate(Object.fromEntries(MOT_PRESET_KEYS.map((k) => [k, null])) as Partial<InferenceConfigValues>)}
                    disabled={!motPresetSet}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset to {motInfo.label} preset
                  </button>
                </div>

                <Separator className="my-5" />
              </>
            )}

            {v.trackerMethod === "flow" && (
              <>
                {/* ── Optical Flow ── */}
                <SectionHeading id="flow" label="Optical Flow" />
                <div className="space-y-2">
                  <Field label="Image Scale" id="field-flowscale" hint="Scale factor for images before computing optical flow. Lower values are faster but less precise.">
                    <NumberInput
                      value={v.flowImgScale}
                      onCommit={(n) => onUpdate({ flowImgScale: n })}
                      min={0.1}
                      max={2}
                      step={0.1}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <Field label="Window Size" id="field-flowwindow" hint="Size of the search window for optical flow computation. Larger windows handle faster motion but are slower.">
                    <NumberInput integer
                      value={v.flowWindowSize}
                      onCommit={(n) => onUpdate({ flowWindowSize: n })}
                      min={3}
                      max={99}
                      step={2}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <Field label="Pyramid Levels" id="field-flowlevels" hint="Number of image pyramid levels for multi-scale optical flow. More levels handle larger displacements.">
                    <NumberInput integer
                      value={v.flowMaxLevels}
                      onCommit={(n) => onUpdate({ flowMaxLevels: n })}
                      min={1}
                      max={10}
                      className="h-9 text-sm"
                    />
                  </Field>
                </div>

                <Separator className="my-5" />
              </>
            )}

            {v.trackerMethod === "kalman" && (
              <>
                {/* ── Kalman Filter ── */}
                <SectionHeading id="kalman" label="Kalman Filter" />
                <div className="space-y-2">
                  <p className="text-sm text-muted-foreground">
                    Poses are predicted with a per-track constant-velocity Kalman filter. Requires a
                    Target Instance Count (set above, or auto-derived from Max Tracks/Max Instances).
                  </p>
                  <Field label="Track Features" id="field-kftrackfeatures" hint="What the motion model tracks: Centroid is rigid and stable; Keypoints models per-node motion (noisier — pair with IoU scoring for best results).">
                    <Select
                      value={v.kfTrackFeatures}
                      onValueChange={(val) => onUpdate({ kfTrackFeatures: val as typeof v.kfTrackFeatures })}
                    >
                      <SelectTrigger className="h-9 text-sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="centroid">Centroid</SelectItem>
                        <SelectItem value="keypoints">Keypoints</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Init Frame Count" id="field-kfinitframecount" hint="Number of warm-up frames tracked with the base tracker before the Kalman filters are fit.">
                    <NumberInput integer
                      value={v.kfInitFrameCount}
                      onCommit={(n) => onUpdate({ kfInitFrameCount: n })}
                      min={1}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <Field label="Reset Gap Size" id="field-kfresetgapsize" hint="Number of consecutive missed frames after which a stale track's Kalman filter is reset.">
                    <NumberInput integer
                      value={v.kfResetGapSize}
                      onCommit={(n) => onUpdate({ kfResetGapSize: n })}
                      min={1}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <NodeMultiSelect
                    label="Tracked Nodes"
                    id="field-kfnodeindices"
                    hint="Skeleton nodes to track with the motion model. Leave all unchecked to use every node."
                    nodes={skeletonNodes}
                    selected={v.kfNodeIndices}
                    onChange={(indices) => onUpdate({ kfNodeIndices: indices })}
                  />
                </div>

                <Separator className="my-5" />
              </>
            )}

            {/* ── Advanced ── */}
            <SectionHeading id="advanced" label="Advanced" />
            <div className="space-y-2">
              <Field
                label="Integral Refinement"
                id="field-integralrefinement"
                hint="Sub-pixel peak refinement method (sleap-nn 0.4). Auto uses DARK for top-down keypoints and integral regression for other models; None returns grid-aligned peaks."
              >
                <Select
                  value={normalizeIntegralRefinement(v.integralRefinement)}
                  onValueChange={(val) => onUpdate({ integralRefinement: val as IntegralRefinementMethod })}
                >
                  <SelectTrigger className="h-9 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto (DARK for top-down)</SelectItem>
                    <SelectItem value="dark">DARK</SelectItem>
                    <SelectItem value="integral">Integral</SelectItem>
                    <SelectItem value="local">Local</SelectItem>
                    <SelectItem value="none">None (grid-aligned)</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {(normalizeIntegralRefinement(v.integralRefinement) === "integral" ||
                normalizeIntegralRefinement(v.integralRefinement) === "auto") && (
                <Field label="Patch Size" id="field-integralpatch" hint="Size of the local patch around each peak used for integral regression refinement. Larger patches are more robust but slower.">
                  <NumberInput integer
                    value={v.integralPatchSize}
                    onCommit={(n) => onUpdate({ integralPatchSize: n })}
                    min={3}
                    max={15}
                    step={2}
                    className="h-9 text-sm"
                  />
                </Field>
              )}
              <Field
                label="Precision"
                id="field-precision"
                hint="Forward-pass autocast precision on CUDA GPUs (sleap-nn 0.4 checkpoints). bf16-encoder runs the encoder in bf16 while keeping decoders/heads in fp32."
              >
                <Select
                  value={v.precision}
                  onValueChange={(val) => onUpdate({ precision: val as InferencePrecision })}
                >
                  <SelectTrigger className="h-9 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="32">32 (fp32)</SelectItem>
                    <SelectItem value="bf16-encoder">bf16-encoder</SelectItem>
                    <SelectItem value="bf16">bf16</SelectItem>
                    <SelectItem value="fp16">fp16</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Toggle
                label="Upload Batches to GPU"
                id="field-uploadbatches"
                hint="Copy each batch of frames to CUDA before resizing and cropping (--upload_batches). Faster on NVIDIA GPUs; ignored on CPU/MPS."
                checked={v.uploadBatches}
                onChange={(val) => onUpdate({ uploadBatches: val })}
              />
              <Toggle
                label="Flip Test"
                id="field-fliptest"
                hint="Top-down centered-instance test-time augmentation: average predictions on horizontally mirrored crops using skeleton symmetries (--flip_test)."
                checked={v.flipTest}
                onChange={(val) => onUpdate({ flipTest: val })}
              />
              <Toggle
                label="Rescore Instances"
                id="field-rescore"
                hint="COCO/mmpose instance rescoring: multiply stage-1 score by mean visible keypoint score (--rescore)."
                checked={v.rescore}
                onChange={(val) => onUpdate({ rescore: val })}
              />
              {/* Box detectors only: the value isn't sent for other pipelines. */}
              {isBoxPipeline(pipeline as PipelineType) && (
                <Field
                  label="BBox NMS IoU"
                  id="field-bboxnmsi"
                  hint="Class-wise IoU NMS threshold for bounding-box detectors (--bbox_nms_iou). Leave empty to use the model's default (0.45 for SSD, off for CenterNet/DETR)."
                >
                  <NumberInput
                    nullable
                    value={v.bboxNmsIou}
                    onCommit={(n) => onUpdate({ bboxNmsIou: n })}
                    min={0}
                    max={1}
                    step={0.05}
                    placeholder="Model default"
                    className="h-9 text-sm"
                  />
                </Field>
              )}
              <Field
                label="BBox Visibility Beta"
                id="field-bboxvisbeta"
                hint="Visibility rescoring exponent for keypoint DETR detectors (--bbox_vis_beta, sleap-nn >= 0.4.0a2). Rescales detection scores by mean(kpt_vis) ** beta before thresholding and NMS. Leave at 0 to disable."
              >
                <NumberInput
                  value={v.bboxVisBeta}
                  onCommit={(n) => onUpdate({ bboxVisBeta: n })}
                  min={0}
                  step={0.1}
                  className="h-9 text-sm"
                />
              </Field>
              <Field
                label="ProbPose Threshold"
                id="field-probposethreshold"
                hint="Minimum ProbPose in-crop probability to retain predicted keypoints (--probpose_threshold, sleap-nn >= 0.4.0a2). Leave at 0 to disable."
              >
                <NumberInput
                  value={v.probposeThreshold}
                  onCommit={(n) => onUpdate({ probposeThreshold: n })}
                  min={0}
                  max={1}
                  step={0.05}
                  className="h-9 text-sm"
                />
              </Field>
              <Field
                label="Chirality View"
                id="field-chiralityview"
                hint="Handedness prior for view-factored chirality pose models (--chirality_view, sleap-nn >= 0.4.0a2). Auto uses the model's predicted chirality; Positive or Negative fixes the view prior."
              >
                <Select
                  value={v.chiralityView}
                  onValueChange={(val) => onUpdate({ chiralityView: val as ChiralityView })}
                >
                  <SelectTrigger className="h-9 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto (predicted)</SelectItem>
                    <SelectItem value="positive">Positive</SelectItem>
                    <SelectItem value="negative">Negative</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field
                label="Output SLP Format"
                id="field-slpversion"
                hint="Output .slp file layout written by sleap-nn (--slp_version). Auto uses 2.x when content fits and 3.0 when needed."
              >
                <Select
                  value={v.slpVersion}
                  onValueChange={(val) => onUpdate({ slpVersion: val as InferenceSlpVersion })}
                >
                  <SelectTrigger className="h-9 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto</SelectItem>
                    <SelectItem value="v2">SLP 2.x (v2)</SelectItem>
                    <SelectItem value="v3">SLP 3.0 (v3)</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {isBottomUp && (
                <>
                  <Separator className="my-4" />
                  <h4 className="text-sm font-medium text-muted-foreground mb-3">PAF Matching</h4>
                  <Field label="Sample Points" id="field-npoints" hint="Number of points sampled along each edge for PAF scoring. More points give better accuracy but are slower.">
                    <NumberInput integer
                      value={v.nPoints}
                      onCommit={(n) => onUpdate({ nPoints: n })}
                      min={1}
                      max={50}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <Field label="Max Edge Ratio" id="field-maxedgeratio" hint="Maximum edge length as a fraction of image size. Edges longer than this are discarded during PAF matching.">
                    <NumberInput
                      value={v.maxEdgeLengthRatio}
                      onCommit={(n) => onUpdate({ maxEdgeLengthRatio: n })}
                      min={0}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <Field label="Distance Penalty" id="field-distpenalty" hint="Weight for penalizing long edges during PAF grouping. Higher values prefer shorter connections between keypoints.">
                    <NumberInput
                      value={v.distPenaltyWeight}
                      onCommit={(n) => onUpdate({ distPenaltyWeight: n })}
                      min={0}
                      max={10}
                      step={0.1}
                      className="h-9 text-sm"
                    />
                  </Field>
                  <Field label="Min Line Scores" id="field-minlinescores" hint="Minimum PAF score for an edge to be considered valid. Lower values are more permissive.">
                    <NumberInput
                      value={v.minLineScores}
                      onCommit={(n) => onUpdate({ minLineScores: n })}
                      min={-1}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                    />
                  </Field>
                </>
              )}
            </div>

            <Separator className="my-5" />

            {/* ── Post-processing ── */}
            <SectionHeading id="postprocess" label="Post-processing" />
            <div className="space-y-2">
              <Toggle
                label="Filter Overlapping Instances"
                id="field-filteroverlapping"
                hint="Remove duplicate detections that overlap significantly, using greedy non-max suppression. Applied independently of tracking, after node-count and confidence filters."
                checked={v.filterOverlapping}
                onChange={(val) => onUpdate({ filterOverlapping: val })}
              />
              {v.filterOverlapping && (
                <>
                  <Field label="Method" id="field-filtermethod" hint="Metric for measuring overlap. IoU uses bounding box intersection; OKS uses keypoint similarity.">
                    <Select
                      value={v.filterMethod}
                      onValueChange={(val) => onUpdate({ filterMethod: val as typeof v.filterMethod })}
                    >
                      <SelectTrigger className="h-9 text-sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="iou">IoU</SelectItem>
                        <SelectItem value="oks">OKS</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Threshold" id="field-filterthreshold" hint="Overlap score above which instances are considered duplicates and the lower-scoring one is removed. Lower is more aggressive (~0.3), higher is more permissive (0.8 default).">
                    <NumberInput
                      value={v.filterThreshold}
                      onCommit={(n) => onUpdate({ filterThreshold: n })}
                      min={0}
                      max={1}
                      step={0.05}
                      className="h-9 text-sm"
                    />
                  </Field>
                </>
              )}

              <Separator className="my-4" />

              <Field
                label="Pose-NMS OKS Threshold"
                id="field-posenmsoksthreshold"
                hint="Stage-2 Pose-OKS duplicate NMS threshold in [0, 1] for top-down inference (--pose_nms_oks_threshold, sleap-nn >= 0.4.0a2). Leave empty to disable."
              >
                <NumberInput
                  nullable
                  value={v.poseNmsOksThreshold}
                  onCommit={(n) => onUpdate({ poseNmsOksThreshold: n })}
                  min={0}
                  max={1}
                  step={0.05}
                  placeholder="Off"
                  className="h-9 text-sm"
                />
              </Field>
              <Field
                label="Pose-NMS Box IoU"
                id="field-posenmsboxiou"
                hint="Box-IoU threshold in [0, 1] for unconditional duplicate suppression when Pose-NMS is enabled (--pose_nms_box_iou, sleap-nn >= 0.4.0a2). Default: 0.6."
              >
                <NumberInput
                  value={v.poseNmsBoxIou}
                  onCommit={(n) => onUpdate({ poseNmsBoxIou: n })}
                  min={0}
                  max={1}
                  step={0.05}
                  className="h-9 text-sm"
                />
              </Field>

              <Separator className="my-4" />

              <ToggleNumberField
                label="Min Visible Nodes"
                id="field-filterminvisiblenodes"
                hint="Minimum number of visible (non-missing) keypoints an instance must have to be kept."
                valueLabel="Minimum nodes"
                value={v.filterMinVisibleNodes}
                onChange={(val) => onUpdate({ filterMinVisibleNodes: val })}
                defaultValue={1}
                min={0}
              />
              <ToggleNumberField
                label="Min Visible Node Fraction"
                id="field-filterminvisiblenodefraction"
                hint="Minimum fraction of skeleton nodes that must be visible, e.g. 0.5 requires at least half."
                valueLabel="Minimum fraction"
                value={v.filterMinVisibleNodeFraction}
                onChange={(val) => onUpdate({ filterMinVisibleNodeFraction: val })}
                defaultValue={0.5}
                min={0}
                max={1}
                step={0.05}
              />
              <ToggleNumberField
                label="Min Mean Node Score"
                id="field-filterminmeannodescore"
                hint="Minimum mean confidence score across an instance's visible nodes. Instances scoring lower are removed."
                valueLabel="Minimum score"
                value={v.filterMinMeanNodeScore}
                onChange={(val) => onUpdate({ filterMinMeanNodeScore: val })}
                defaultValue={0.3}
                min={0}
                max={1}
                step={0.05}
              />
              <ToggleNumberField
                label="Min Instance Score"
                id="field-filterminstancescore"
                hint="Minimum overall instance confidence score. Instances scoring lower are removed. Meaning differs by pipeline: for Top-Down this is centroid confidence; for Bottom-Up it's derived from PAF grouping quality."
                valueLabel="Minimum score"
                value={v.filterMinInstanceScore}
                onChange={(val) => onUpdate({ filterMinInstanceScore: val })}
                defaultValue={0.3}
                min={0}
                max={1}
                step={0.05}
              />
              <ToggleNumberField
                label="Min Centroid Distance"
                id="field-filtermincentroiddistance"
                hint="Centroid-only de-duplication radius in pixels: drops any predicted centroid within this distance of a higher-scored kept centroid. Use this instead of Filter Overlapping for centroid-only output (single-point pipelines), since bounding-box IoU/OKS are degenerate for single points."
                valueLabel="Distance (px)"
                value={v.filterMinCentroidDistance}
                onChange={(val) => onUpdate({ filterMinCentroidDistance: val })}
                defaultValue={10}
                min={0}
                step={1}
              />
            </div>
          </div>
        </div>

        {/* Footer: reset (left) · Done (right) */}
        <div className="flex items-center justify-between px-6 py-3 border-t shrink-0">
          {onResetDefaults ? (
            <button
              type="button"
              onClick={handleResetDefaults}
              className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset to defaults…
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            onClick={() => { onClose(); setSearchQuery(""); }}
            className="px-4 h-8 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90"
          >
            Done
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
