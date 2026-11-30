/**
 * Main video player component.
 *
 * Contains:
 * - Video frame canvas (background layer)
 * - Skeleton overlay canvas (foreground layer with interaction)
 * - Seekbar for frame navigation
 *
 * Mirrors SLEAP's QtVideoPlayer.
 */

import { useRef, useEffect, useCallback, useState, useMemo } from "react";
import { PredictedBoundingBox, PredictedInstance, PredictedSegmentationMask } from "@talmolab/sleap-io.js";
import type { RGB } from "@/lib/colorPalettes";
import { useAppStore } from "../../stores/appStore";
import { debugFlags } from "../panels/DebugPanel";
import { Seekbar } from "./Seekbar";
import { ContextMenu } from "./ContextMenu";
import { SkeletonBuildBar } from "./SkeletonBuildBar";
import { AnchorPickBar } from "./AnchorPickBar";
import { TransposePickBar } from "./TransposePickBar";
import {
  renderInstances,
  hitTestNode,
  hitTestInstance,
  renderSelectedNodeHighlights,
  renderHoveredNodeHighlight,
  renderHoverInstanceBBox,
  renderQcFlags,
  renderAnchorCropPreview,
  instanceBBoxCropSize,
  findNodeIdxByName,
  renderMarqueeRect,
  renderRoiRect,
  nodesInRect,
  makeNodeKey,
  parseNodeKey,
  COMPLETE_COLOR,
  INCOMPLETE_COLOR,
  UNCOLORED_PREDICTED_NODE_COLOR,
  type RenderedInstance,
  type RenderedNode,
} from "../../canvas/SkeletonRenderer";
import { instanceVisible, instanceShowsNonVisible } from "@/lib/instanceVisibility";
import { formatShortcut } from "@/lib/formatShortcut";
import { eventMatchesAction } from "@/lib/shortcutPrefs";
import { useQcVisibility } from "@/hooks/useQcVisibility";
import { useQcFrameFlags } from "@/hooks/useQcFrameFlags";
import { useQcStore } from "@/stores/qcStore";
import { QcReviewFrame } from "./QcReviewFrame";
import { useModelOverlayFrame } from "@/hooks/useModelOverlayFrame";
import { renderModelOverlay, hitTestModelOverlay, hoverTestModelOverlay } from "@/canvas/modelOverlayRenderer";
import { useModelOverlayUiStore } from "@/stores/modelOverlayUiStore";
import { ModelPoseHoverLabel } from "./ModelPoseHoverLabel";
import { ModelOverlayLegend } from "./ModelOverlayLegend";
import { ModelPoseAcceptBar } from "./ModelPoseAcceptBar";
import { ModelTracesStrip } from "./ModelTracesStrip";
import { CompareReviewWindow } from "./compareReview/CompareReviewWindow";
import { pickModelPose, acceptModelPose, modelClickRoute } from "@/lib/modelOverlay/canvasActions";
import { useModelOverlayStore } from "@/stores/modelOverlayStore";
import {
  getPaletteColor,
  getInstanceColor,
  rgbToCSS,
  hasAssignedTracks,
  resolveColorTarget,
} from "../../lib/colorPalettes";
import { getActiveTrackOverrides } from "../../lib/trackColorOverrides";
import { COLORMAPS } from "../../lib/colormaps";
import { renderTrails } from "../../canvas/TrailRenderer";
import { bboxColor, buildRenderedBboxes, renderBboxes, renderBboxHandles, renderBboxPreview, type RenderedBbox } from "../../canvas/BboxRenderer";
import { buildRenderedCentroids, renderCentroids, type RenderedCentroid } from "../../canvas/CentroidRenderer";
import { buildRenderedMasks, maskColor, renderMasks, renderPolygonPreview, type RenderedMask } from "../../canvas/MaskRenderer";
import { dragRect, handleCursor, hitTestBbox, MIN_BBOX_SIZE, rectFromPoints, rectOfCorners, type BboxHandle } from "@/lib/bboxEditing";
import { AddBbox, DeleteBbox, SetBboxGeometry, posesToBboxes } from "@/commands/bboxCommands";
import { DeleteMask, EditMaskPolygon } from "@/commands/maskCommands";
import { AddRoi, DeleteRoi, SetRoiGeometry, staticRoisFor } from "@/commands/roiCommands";
import { buildRenderedRois, renderRois, withDraggedVertex, type RenderedRoi } from "../../canvas/RoiRenderer";
import {
  minVertices,
  moveVertex,
  parseRoiKey,
  removeVertex,
  roiKey,
  roiKeyAt,
  roiVertexAt,
  shapeGeometry,
  MIN_POLYLINE_VERTICES,
  type VertexHit,
} from "@/lib/roiGeometry";
import { roiToolHint } from "@/components/panels/RoiList";
import {
  MIN_POLYGON_POINTS,
  closesPolygon,
  dedupePolygon,
  instanceInsidePolygon,
  maskIndexAt,
  polygonAction,
  type Pt,
} from "@/lib/maskPolygon";
import { derivePoseBboxes } from "@/lib/poseBboxes";
import { instanceInsideRect } from "@/lib/bboxLinking";
import {
  commandContext,
  ConvertPredictionToInstance,
  AddMissingInstanceNodes,
  MarkInstanceComplete,
  BeginEdit,
  ToggleNodeVisibility,
  DeletePredictionsByArea,
  DuplicateInstance,
  AddNodeCommand,
  AddEdgeCommand,
  RenameNodeCommand,
} from "../../commands";
import {
  nodeClickAction,
  instanceDoubleClickAction,
  isPlacementClick,
  PLACE_CLICK_MAX_MOVE_PX,
} from "@/lib/canvasGestures";
import {
  isZoomBoxGesture,
  frameToRotated,
  isZoomBoxTooSmall,
  viewForZoomRect,
  type Rect as ZoomRect,
} from "@/lib/zoomBox";
import {
  buildBuilderRenderedInstance,
  renderPenStroke,
} from "@/canvas/skeletonBuilderRender";
import { nodesCrossedBySegment } from "@/lib/skeletonPenChain";
import { skeletonDisplayName } from "@/lib/multiSkeleton";
import { instanceGeometry } from "@/canvas/instanceGeometry";
import { isValidEdgeSelection } from "@/lib/skeletonEdgeEditing";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { toImageCoords, toSourceCoords } from "@/lib/cropTransform";
import { frameHasContent } from "@/lib/frameLabeling";
import { shouldPrefetch, shouldDecodeAhead } from "@/lib/videoPrefetch";
import { expandFrameBytesToRGBA, inferFrameChannels } from "@/lib/videoExport";
import { frameToCanvas } from "@/lib/frameCanvas";
import {
  FUTURE_TINT,
  LOUPE_STEP_MS,
  PAST_TINT,
  loupeOffsets,
  missingSideNote,
  neighborFrameIndices,
  offsetLabel,
  type NeighborPose,
} from "@/lib/temporalContext";
import {
  isVideoMissing,
  resolveVideoFile,
  videoIssue,
  ensureVideoBackend,
  relocateMissingImageFrames,
} from "../../lib/resolveVideos";
import { useVideoCheckStore } from "@/stores/videoCheckStore";
import { toast } from "@/lib/notify";
import { confirmDialog } from "@/stores/confirmStore";
import { predictionsInArea } from "@/lib/predictionDeletion";
import { hintIfPredictionsRemain, hintIfFirstNodeConfirm } from "@/lib/labelingHints";
import { setLabelsAutosaveInteracting } from "@/lib/labelsAutosave";
import { spacePanState } from "@/lib/spacePanTracking";
import { actualSizeView, fitPointsView, type CanvasFit, type CanvasView } from "@/lib/viewZoom";
import { useFollowSelection } from "@/hooks/useFollowSelection";
import { getPlatform, isTauri } from "@/platform/index";
import { spawnOverlayServe, killOverlayServe, detectGpu } from "@/platform/backend";
import { Film, Frame, Hand, ImageOff, MousePointer2, Pentagon, SquareDashed, Tag, ZoomIn } from "lucide-react";
import { renderProposalGhosts } from "@/canvas/proposalGhost";
import { useProposalGhosts } from "@/hooks/useProposalGhosts";

/**
 * First unused `node_${k}` name (k = 0, 1, 2, …) for a fresh builder node, so
 * placing nodes on a blank skeleton yields node_0, node_1, … without collisions.
 *
 * Exported for testing: the number restarts at `node_0` iff the passed node list
 * is empty, so it doubles as a regression check that a delete-and-restart truly
 * hands the builder an emptied `skeleton.nodes`.
 */
export function nextBuilderNodeName(nodes: { name: string }[]): string {
  const names = new Set(nodes.map((n) => n.name));
  let k = 0;
  while (names.has(`node_${k}`)) k++;
  return `node_${k}`;
}

/**
 * Label QC Review: place the selected instance's problem node (the placement
 * target) at scene (x, y), with an undo snapshot, then leave placement mode.
 * Review places on a click's release (see handleMouseUp); ordinary placement
 * places on press, in handleMouseDown, and moves on to the next unplaced node.
 */
export function placeQcReviewNode(x: number, y: number): void {
  const store = useAppStore.getState();
  const inst = store.instance;
  const targetIdx = store.placementNodeIdx;
  if (store.labelingMode !== "place" || !inst || "score" in inst) return;
  if (targetIdx === null || targetIdx < 0 || targetIdx >= inst.points.length) return;
  commandContext.execute(BeginEdit);
  // Click is in crop-local image space; store back in source coords.
  inst.points[targetIdx].xy = toSourceCoords(store.video, x, y);
  inst.points[targetIdx].visible = true;
  hintIfFirstNodeConfirm(inst.points[targetIdx].complete);
  inst.points[targetIdx].complete = true;
  store.markChanged();
  store.touchFrame();
  // Only the flag's own node: the hint said which one.
  store.exitPlacementMode();
  store.bumpOverlayVersion();
}

export function VideoPlayer() {
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const insetCanvasRef = useRef<HTMLCanvasElement>(null);
  // Model-output overlay (confidence-map heatmap) layer — above the video image,
  // below the skeleton overlay. Fed by the warm sleap-nn overlay sidecar.
  const heatmapCanvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const crosshairRef = useRef<HTMLDivElement>(null);

  // State from store
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // Re-read the current frame when a background scrub-proxy build hot-swaps the
  // backend (scrub-proxy v2 Thread C); frame-exact so the same frameIdx repaints
  // seamlessly from the proxy.
  const backendSwapNonce = useAppStore((s) => s.backendSwapNonce);
  const labels = useAppStore((s) => s.labels);
  const selectedInstance = useAppStore((s) => s.instance);
  const showInstances = useAppStore((s) => s.showInstances);
  const showLabels = useAppStore((s) => s.showLabels);
  const showEdges = useAppStore((s) => s.showEdges);
  const showBboxes = useAppStore((s) => s.showBboxes);
  const showCentroids = useAppStore((s) => s.showCentroids);
  const showPoseBboxes = useAppStore((s) => s.showPoseBboxes);
  const poseBboxPadding = useAppStore((s) => s.poseBboxPadding);
  const poseBboxIncludePredicted = useAppStore((s) => s.poseBboxIncludePredicted);
  const showMasks = useAppStore((s) => s.showMasks);
  const maskOpacity = useAppStore((s) => s.maskOpacity);
  const showNonVisibleNodes = useAppStore((s) => s.showNonVisibleNodes);
  const hiddenInstances = useAppStore((s) => s.hiddenInstances);
  const viewOnlyInstance = useAppStore((s) => s.viewOnlyInstance);
  const showNonVisibleOverride = useAppStore((s) => s.showNonVisibleOverride);
  const colorPredicted = useAppStore((s) => s.colorPredicted);
  const showTrackScore = useAppStore((s) => s.showTrackScore);
  const fit = useAppStore((s) => s.fit);
  const edgeStyle = useAppStore((s) => s.edgeStyle);
  const markerSize = useAppStore((s) => s.markerSize);
  const poseOpacity = useAppStore((s) => s.poseOpacity);
  const nodeLabelSize = useAppStore((s) => s.nodeLabelSize);
  const palette = useAppStore((s) => s.palette);
  const trackColorOverrides = useAppStore((s) =>
    getActiveTrackOverrides(s.trackColorOverrides, s.projectPath, s.filename),
  );
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const editSeq = useAppStore((s) => s.editSeq);
  const distinctlyColor = useAppStore((s) => s.distinctlyColor);
  // Live "auto" color-mode input: recomputed whenever a new project loads
  // (labels identity change) or any edit lands (editSeq bump, e.g. a track
  // gets assigned/unassigned) — see resolveColorTarget().
  const projectHasTracks = useMemo(
    () => hasAssignedTracks(labels),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, editSeq]
  );
  const trailLength = useAppStore((s) => s.trailLength);
  const trailNode = useAppStore((s) => s.trailNode);
  const trailAlpha = useAppStore((s) => s.trailAlpha);
  const trailFade = useAppStore((s) => s.trailFade);
  const trailWidth = useAppStore((s) => s.trailWidth);
  const boldLines = useAppStore((s) => s.boldLines);
  const lutMin = useAppStore((s) => s.lutMin);
  const lutMax = useAppStore((s) => s.lutMax);
  const colormap = useAppStore((s) => s.colormap);
  const rotation = useAppStore((s) => s.rotation);
  const overlayModelOutputs = useAppStore((s) => s.overlayModelOutputs);
  const overlayModelPaths = useAppStore((s) => s.overlayModelPaths);
  const defaultToPan = useAppStore((s) => s.defaultToPan);
  const fitSelection = useAppStore((s) => s.fitSelection);
  const followSelection = useAppStore((s) => s.followSelection);
  const actualSize = useAppStore((s) => s.actualSize);
  const qcOverlay = useQcFrameFlags();
  // Claude's pending fixes on this frame (QC Review), drawn as ghost poses.
  const proposalGhosts = useProposalGhosts();
  // Compare Model Predictions: other models' poses on this frame (view only).
  const modelOverlay = useModelOverlayFrame();
  const modelLayers = modelOverlay.layers;
  // Click handlers read the latest overlay without re-binding on every frame.
  const modelOverlayRef = useRef(modelOverlay);
  modelOverlayRef.current = modelOverlay;
  const selectedModelId = useModelOverlayUiStore((s) => s.selectedModelId);
  const modelHover = useModelOverlayUiStore((s) => s.hover);
  /**
   * Hover over model poses (Compare Model Predictions): node first, else body,
   * tested like project instances. Returns the hover (or null) for the UI
   * store. Hover only — clicks are routed separately (Alt+click for models).
   */
  const hoverModelPose = useCallback(
    (x: number, y: number, nodeThreshold: number, bodyThreshold: number, clientX: number, clientY: number) => {
      const { layers } = modelOverlayRef.current;
      if (layers.length === 0) return null;
      const st = useAppStore.getState();
      const hit = hoverTestModelOverlay(
        layers,
        st.skeleton?.edgeIndices ?? [],
        x,
        y,
        nodeThreshold,
        bodyThreshold,
        (sx, sy) => toImageCoords(st.video, sx, sy)
      );
      return hit ? { modelId: layers[hit.layer].modelId, pose: hit.pose, node: hit.node, clientX, clientY } : null;
    },
    []
  );
  /** The model node under scene point (x, y), or null (none shown / none near). */
  const hitModelPose = useCallback((x: number, y: number, threshold: number) => {
    const { layers } = modelOverlayRef.current;
    if (layers.length === 0) return null;
    const v = useAppStore.getState().video;
    return hitTestModelOverlay(layers, x, y, threshold, (sx, sy) => toImageCoords(v, sx, sy));
  }, []);
  const resetViewNonce = useAppStore((s) => s.resetViewNonce);
  const userViewNonce = useAppStore((s) => s.userViewNonce);
  const areaDeleteMode = useAppStore((s) => s.areaDeleteMode);
  const bboxDrawMode = useAppStore((s) => s.bboxDrawMode);
  const selectedBboxIdx = useAppStore((s) => s.selectedBboxIdx);
  const polygonToolMode = useAppStore((s) => s.polygonToolMode);
  const selectedMaskIdx = useAppStore((s) => s.selectedMaskIdx);
  const hoveredMaskIdx = useAppStore((s) => s.hoveredMaskIdx);
  const showRois = useAppStore((s) => s.showRois);
  const selectedRoiKey = useAppStore((s) => s.selectedRoiKey);
  const hoveredRoiKey = useAppStore((s) => s.hoveredRoiKey);
  const roiShape = useAppStore((s) => s.roiShape);
  const roiWholeVideo = useAppStore((s) => s.roiWholeVideo);
  const bboxPosePreviewPadding = useAppStore((s) => s.bboxPosePreviewPadding);
  const bboxPosePreviewIncludePredicted = useAppStore((s) => s.bboxPosePreviewIncludePredicted);
  const showCrosshair = useAppStore((s) => s.showCrosshair);
  // Image-features ROI crop tool (shared with the Suggestions panel).
  const imageFeatureRoiDrawActive = useAppStore((s) => s.imageFeatureRoiDrawActive);
  const setImageFeatureRoi = useAppStore((s) => s.setImageFeatureRoi);
  const imageFeatureRois = useAppStore((s) => s.imageFeatureRois);
  // Visual skeleton builder (2-stage place/connect). Every branch that reads
  // these is guarded by `skeletonBuildMode`, so normal interactions are
  // byte-identical when the builder is off.
  const skeleton = useAppStore((s) => s.skeleton);
  const skeletonBuildMode = useAppStore((s) => s.skeletonBuildMode);
  const skeletonBuildStage = useAppStore((s) => s.skeletonBuildStage);
  const builderPositions = useAppStore((s) => s.builderPositions);
  // Top-down anchor-part picker (Training panel): click a node to select it.
  const pickingAnchor = useAppStore((s) => s.pickingAnchor);
  // Multi-instance transpose picker: click instances to select the pair to swap.
  const instanceSequencePick = useAppStore((s) => s.instanceSequencePick);
  // Persistent anchor crop preview (Training panel "Preview" toggle) — shown
  // independently of pick mode/hover, for every instance on the current frame.
  const anchorPreviewActive = useAppStore((s) => s.anchorPreviewActive);
  const anchorPreviewNode = useAppStore((s) => s.anchorPreviewNode);
  const anchorPreviewCropSize = useAppStore((s) => s.anchorPreviewCropSize);

  // Local zoom/pan state
  const [zoom, setZoom] = useState(1);
  const [panX, setPanX] = useState(0);
  const [panY, setPanY] = useState(0);

  // Ref tracks latest zoom/pan for synchronous access in wheel handler,
  // avoiding stale closures and React batching issues with nested setState.
  const viewRef = useRef({ zoom: 1, panX: 0, panY: 0 });
  viewRef.current = { zoom, panX, panY };
  const [isDragging, setIsDragging] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [isSpaceHeld, setIsSpaceHeld] = useState(false);
  const [isCmdHeld, setIsCmdHeld] = useState(false);
  const [isShiftHeld, setIsShiftHeld] = useState(false);
  const [isZoomDragging, setIsZoomDragging] = useState(false);
  // XOR: defaultToPan reverses the meaning of space for pan vs select
  const shouldPan = defaultToPan !== isSpaceHeld;
  const zoomDragStart = useRef<{
    clientX: number; clientY: number;
    zoom: number; panX: number; panY: number;
    anchorX: number; anchorY: number;
  } | null>(null);
  const [panStart, setPanStart] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragNodeInfo, setDragNodeInfo] = useState<{
    instanceIdx: number;
    nodeIdx: number;
  } | null>(null);

  // Multi-node selection state (local/ephemeral)
  const [selectedNodes, setSelectedNodes] = useState<Set<string>>(new Set());
  const [interactionMode, setInteractionMode] = useState<"idle" | "marquee" | "dragging" | "roi" | "zoomBox">("idle");
  const [marqueeStart, setMarqueeStart] = useState<{ x: number; y: number } | null>(null);
  const [marqueeEnd, setMarqueeEnd] = useState<{ x: number; y: number } | null>(null);
  // Alt+drag zoom box (PyQt SLEAP), in video-frame coords while it is drawn.
  const [zoomBox, setZoomBox] = useState<ZoomRect | null>(null);
  // Image-features ROI rubber-band (image-pixel coords; live only while drawing).
  const [roiStart, setRoiStart] = useState<{ x: number; y: number } | null>(null);
  const [roiEnd, setRoiEnd] = useState<{ x: number; y: number } | null>(null);
  // Area-delete rectangle state
  const [areaDeleteStart, setAreaDeleteStart] = useState<{ x: number; y: number } | null>(null);
  const [areaDeleteEnd, setAreaDeleteEnd] = useState<{ x: number; y: number } | null>(null);
  const [isAreaDeleting, setIsAreaDeleting] = useState(false);
  const [hoveredNode, setHoveredNode] = useState<{
    instanceIdx: number;
    nodeIdx: number;
    clientX: number;
    clientY: number;
  } | null>(null);
  /**
   * Hovering an instance's body (near its centroid) without landing precisely
   * on one of its nodes (#346) — a lighter-weight sibling to `hoveredNode`'s
   * detailed per-node tooltip. Only tracked when `hoveredNode` is null; the
   * caption it drives ("User Instance" / "Predicted Instance") would be
   * redundant with the "predicted"/"user" line already in that tooltip.
   */
  const [hoveredInstanceIdx, setHoveredInstanceIdx] = useState<{
    idx: number;
    clientX: number;
    clientY: number;
  } | null>(null);
  const shiftHeldOnMouseDown = useRef(false);

  // Skeleton builder (place stage): inline rename overlay for a double-clicked
  // node. Scene coords (not client) so the input tracks the node across pan/zoom.
  const [renamingNode, setRenamingNode] = useState<{
    nodeIdx: number;
    x: number;
    y: number;
  } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (renamingNode) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
    // Only refocus/reselect when the node being renamed changes, not on
    // every keystroke (renameValue) or pan/zoom (renamingNode.x/y).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renamingNode?.nodeIdx]);

  const commitNodeRename = useCallback(() => {
    if (!renamingNode || !skeleton) {
      setRenamingNode(null);
      return;
    }
    const trimmed = renameValue.trim();
    const current = skeleton.nodes[renamingNode.nodeIdx]?.name ?? "";
    const isDuplicate = skeleton.nodes.some(
      (n, i) => n.name === trimmed && i !== renamingNode.nodeIdx
    );
    if (trimmed && !isDuplicate && trimmed !== current) {
      commandContext.execute(RenameNodeCommand, {
        nodeIdx: renamingNode.nodeIdx,
        newName: trimmed,
      });
      // Repaint so the renamed label shows immediately (RenameNode does not
      // bump overlayVersion itself, unlike AddNode/AddEdge).
      useAppStore.getState().bumpOverlayVersion();
    }
    setRenamingNode(null);
  }, [renamingNode, renameValue, skeleton]);

  const cancelNodeRename = useCallback(() => {
    setRenamingNode(null);
  }, []);

  // Track the last scene position during drag for delta calculations (alt-drag)
  const lastDragPos = useRef<{ x: number; y: number } | null>(null);

  // Skeleton-builder transient gesture state (refs so mid-gesture updates don't
  // churn React; redraws are triggered via bumpOverlayVersion).
  const builderDragIdxRef = useRef<number | null>(null); // node being repositioned (place)
  const penStrokeRef = useRef<{ x: number; y: number }[]>([]); // live connect pen path
  const penLastRef = useRef<number | null>(null); // last node the pen touched
  const penActiveRef = useRef<boolean>(false); // a pen stroke is in progress
  const builderHoverIdxRef = useRef<number | null>(null); // builder node under cursor

  // Track drag-start screen position for anchoring tooltip + inset
  const dragStartClient = useRef<{ clientX: number; clientY: number } | null>(null);
  // A press in Label QC Review's placement mode: places the node on release if
  // it was a click (not a drag, which pans, or a long press). `moved` =
  // farthest it went (px).
  const pendingPlace = useRef<{
    clientX: number;
    clientY: number;
    t: number;
    x: number;
    y: number;
    moved: number;
  } | null>(null);

  // Track cursor scene position for placement-mode inset
  const cursorScene = useRef<{ x: number; y: number } | null>(null);

  // Track whether an undo snapshot has been taken for the current rotation gesture
  const rotationSnapshotTaken = useRef(false);

  // Double-tap spacebar zoom cycle
  const lastSpaceDownTime = useRef(0);
  const zoomMode = useRef<"free" | "fit-content" | "fit-frame">("free");
  const savedFreeView = useRef({ zoom: 1, panX: 0, panY: 0 });

  // Track frame canvas dimensions so overlay can sync after async frame load
  const [frameDims, setFrameDims] = useState<[number, number]>([0, 0]);
  // Counter to trigger frame canvas re-render when a new bitmap is loaded (even same dims)
  const [bitmapVersion, setBitmapVersion] = useState(0);
  // Model-output overlay heatmap: the latest confidence-map bitmap + a version
  // counter to trigger the draw effect. (Render spike: sidecar URL hardcoded to
  // the standalone overlay-serve prototype; Phase-1 will get the port from the
  // Rust-spawned sidecar instead.)
  const overlayBitmapRef = useRef<ImageBitmap | null>(null);
  const [overlayHeatmapVersion, setOverlayHeatmapVersion] = useState(0);
  // Neighboring frames in the magnifier (temporal loupe): the ±temporalWindow
  // frames around the current one, kept per video and shared across a step to
  // the next frame (whose window mostly overlaps).
  const temporalLoupe = useAppStore((s) => s.temporalLoupe);
  const temporalWindow = useAppStore((s) => s.temporalWindow);
  const neighborFramesEarlier = useAppStore((s) => s.neighborFramesEarlier);
  const neighborFramesLater = useAppStore((s) => s.neighborFramesLater);
  const isPlaying = useAppStore((s) => s.isPlaying);
  const isScrubbing = useAppStore((s) => s.isScrubbing);
  const neighborFramesRef = useRef<{
    video: unknown;
    frames: Map<number, OffscreenCanvas>;
  }>({ video: null, frames: new Map() });
  const [neighborVersion, setNeighborVersion] = useState(0);
  // Offset of the frame the magnifier shows (0 = the current frame).
  const [loupeOffset, setLoupeOffset] = useState(0);
  // Loopback port of the Rust-spawned overlay-serve sidecar (null until ready).
  const [overlaySidecarPort, setOverlaySidecarPort] = useState<number | null>(null);
  // The current frame's image couldn't be read (resolved backend, but this one
  // frame's file is missing/unreadable). Drives a non-blocking per-frame
  // placeholder; distinct from a wholly-missing video (see isVideoMissing).
  const [frameImageMissing, setFrameImageMissing] = useState(false);
  // Frame indices whose image failed to read for the CURRENT video, accumulated
  // as the user navigates. "Locate Image…" relocates exactly these against a
  // picked folder — never re-probing the frames that already resolved. Reset
  // whenever the video changes.
  const missingFramesRef = useRef<Set<number>>(new Set());
  const [relocating, setRelocating] = useState(false);
  // Bumped to force the current frame to re-read after a relocation (frameIdx is
  // unchanged, so the read effect wouldn't otherwise re-run).
  const [readNonce, setReadNonce] = useState(0);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    /** Scene/frame coordinates of the click, for "Add Instance" placement. */
    sceneLocation: [number, number];
    instanceIdx: number | null;
    nodeIdx: number | null;
  } | null>(null);

  // Rendered instances cache
  const renderedInstancesRef = useRef<RenderedInstance[]>([]);
  // Bounding boxes as last drawn (image coords), for hit-testing.
  const renderedBboxesRef = useRef<RenderedBbox[]>([]);
  // In-progress box gesture: drawing a new box, or moving/resizing one.
  const bboxGestureRef = useRef<
    | { kind: "draw"; start: { x: number; y: number } }
    | { kind: "edit"; start: { x: number; y: number }; index: number; handle: BboxHandle; corners: [number, number][] }
    | null
  >(null);
  // Live outline of that gesture (image coords), and the hover cursor over a box.
  const [bboxPreview, setBboxPreview] = useState<[number, number][] | null>(null);
  const [bboxHoverCursor, setBboxHoverCursor] = useState<string | null>(null);
  // Mask polygon tool: the polygon being drawn (image coords), whether it will
  // cut from (Alt held at its first click) or add to (Shift) the selected mask
  // rather than become a new mask, and the cursor for the rubber band.
  const [maskPolygon, setMaskPolygonState] = useState<{ points: Pt[]; cut: boolean; add: boolean } | null>(null);
  const maskPolygonRef = useRef<typeof maskPolygon>(null);
  const setMaskPolygon = useCallback((next: typeof maskPolygon) => {
    maskPolygonRef.current = next;
    setMaskPolygonState(next);
  }, []);
  const [polygonCursor, setPolygonCursor] = useState<Pt | null>(null);
  const renderedMasksRef = useRef<RenderedMask[]>([]);
  // Set every render (see below): closes the polygon and runs the command.
  const commitMaskPolygonRef = useRef<() => void>(() => {});
  // ROIs as last drawn (image coords), for hit-testing; a vertex being dragged
  // (live position, image coords); the vertex under the pointer; and the
  // coordinate tip shown next to it (container px + source coords).
  const renderedRoisRef = useRef<RenderedRoi[]>([]);
  const roiDragRef = useRef<(VertexHit & { at: [number, number]; start: [number, number] }) | null>(null);
  const [roiDrag, setRoiDrag] = useState<(VertexHit & { at: [number, number] }) | null>(null);
  const [roiHoverVertex, setRoiHoverVertexState] = useState<VertexHit | null>(null);
  const roiHoverVertexRef = useRef<VertexHit | null>(null);
  const setRoiHoverVertex = useCallback((v: VertexHit | null) => {
    const prev = roiHoverVertexRef.current;
    if (prev?.key === v?.key && prev?.ring === v?.ring && prev?.vertex === v?.vertex) return;
    roiHoverVertexRef.current = v;
    setRoiHoverVertexState(v);
  }, []);
  const [vertexTip, setVertexTip] = useState<{ left: number; top: number; text: string } | null>(null);
  // Show an ROI vertex's source coordinates next to the pointer (labelroi's node tooltip).
  const showVertexTip = useCallback((clientX: number, clientY: number, ix: number, iy: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const v = useAppStore.getState().video;
    if (!rect || !v) return;
    const [sx, sy] = toSourceCoords(v, ix, iy);
    setVertexTip({ left: clientX - rect.left + 12, top: clientY - rect.top + 12, text: `(${sx.toFixed(1)}, ${sy.toFixed(1)})` });
  }, []);

  // Store frame as ImageBitmap so we can re-draw with transforms
  const frameBitmapRef = useRef<OffscreenCanvas | null>(null);
  // Frame index frameBitmapRef holds (it lags frameIdx while a read is in flight).
  const frameBitmapIdxRef = useRef<number | null>(null);

  // Previous requested frame index, so the load effect can measure the jump
  // distance and disable read-ahead prefetch on large discrete jumps (which
  // otherwise fire wasted 8-ahead/2-behind reads on a slow mount). null until
  // the first frame is requested. `lastVideoRef` lets us reset it on a video
  // switch so the new video's first frame counts as a fresh first-load.
  const prevFrameIdxRef = useRef<number | null>(null);
  const lastVideoRef = useRef<typeof video>(null);

  // Track container dimensions for fit-to-window rendering
  const [containerSize, setContainerSize] = useState<[number, number]>([0, 0]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ro = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      const w = Math.round(width);
      const h = Math.round(height);
      setContainerSize((prev) => (prev[0] === w && prev[1] === h ? prev : [w, h]));
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // Track spacebar hold for pan mode + double-tap zoom cycle
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat) {
        // Don't hijack space when typing in an input/textarea
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        e.preventDefault();

        const now = performance.now();
        const elapsed = now - lastSpaceDownTime.current;
        lastSpaceDownTime.current = now;

        if (elapsed < 300) {
          // Double-tap detected: cycle zoom modes
          const currentMode = zoomMode.current;

          if (currentMode === "free") {
            // Save current view before cycling
            savedFreeView.current = { ...viewRef.current };

            // fit-content: zoom to fit all visible instance nodes
            const instances = renderedInstancesRef.current;
            const allNodes = instances.flatMap((inst) =>
              inst.nodes.filter((n) => n.visible)
            );
            if (allNodes.length > 0) {
              const container = containerRef.current;
              if (container) {
                const cRect = container.getBoundingClientRect();
                const cw = cRect.width;
                const ch = cRect.height;
                const fw = frameBitmapRef.current?.width ?? 0;
                const fh = frameBitmapRef.current?.height ?? 0;
                if (fw > 0 && fh > 0) {
                  const bs = Math.min(cw / fw, ch / fh);
                  const ox = (cw - fw * bs) / 2;
                  const oy = (ch - fh * bs) / 2;

                  const xs = allNodes.map((n) => n.x);
                  const ys = allNodes.map((n) => n.y);
                  const pad = 50;
                  const minX = Math.min(...xs) - pad;
                  const maxX = Math.max(...xs) + pad;
                  const minY = Math.min(...ys) - pad;
                  const maxY = Math.max(...ys) + pad;
                  const bboxW = maxX - minX;
                  const bboxH = maxY - minY;

                  if (bboxW > 0 && bboxH > 0) {
                    const newZoom = Math.min(cw / (bboxW * bs), ch / (bboxH * bs), 10);
                    const centerX = (minX + maxX) / 2;
                    const centerY = (minY + maxY) / 2;
                    const newPanX = cw / 2 - ox - centerX * bs * newZoom;
                    const newPanY = ch / 2 - oy - centerY * bs * newZoom;

                    viewRef.current = { zoom: newZoom, panX: newPanX, panY: newPanY };
                    setZoom(newZoom);
                    setPanX(newPanX);
                    setPanY(newPanY);
                    zoomMode.current = "fit-content";
                  }
                }
              }
            }
          } else if (currentMode === "fit-content") {
            // fit-frame: reset to zoom=1, centered
            viewRef.current = { zoom: 1, panX: 0, panY: 0 };
            setZoom(1);
            setPanX(0);
            setPanY(0);
            zoomMode.current = "fit-frame";
          } else {
            // fit-frame -> free: restore saved view
            const saved = savedFreeView.current;
            viewRef.current = { ...saved };
            setZoom(saved.zoom);
            setPanX(saved.panX);
            setPanY(saved.panY);
            zoomMode.current = "free";
          }
          return;
        }

        // Fresh press (not the double-tap case above): reset the drag flag so
        // the pending Space-release suggestion-jump (useKeyboardShortcuts.ts)
        // starts this hold with a clean slate.
        spacePanState.draggedWhileHeld = false;
        setIsSpaceHeld(true);
      }
      if (e.key === "Meta" || e.key === "Control") {
        setIsCmdHeld(true);
      }
      if (e.key === "Shift" && !e.repeat) {
        setIsShiftHeld(true);
        useAppStore.getState().bumpOverlayVersion();
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        setIsSpaceHeld(false);
      }
      if (e.key === "Meta" || e.key === "Control") {
        setIsCmdHeld(false);
      }
      if (e.key === "Shift") {
        setIsShiftHeld(false);
        useAppStore.getState().bumpOverlayVersion();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, []);

  // Shift+A: select every node of the selected instance, so dragging any one
  // moves them all (this was double-click, which now adds missing nodes, as in
  // legacy SLEAP). Honors the instance's own show-non-visible state (#2782), so
  // the selection matches what the canvas draws.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!eventMatchesAction(e, "select instance nodes")) return; // Shift+A unless changed
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.target as HTMLElement)?.isContentEditable) return;

      const { instance, labeledFrame } = useAppStore.getState();
      if (!instance || !labeledFrame) return;
      const instanceIdx = labeledFrame.instances.indexOf(instance);
      const rendered = renderedInstancesRef.current[instanceIdx];
      if (instanceIdx < 0 || !rendered || rendered.isPredicted) return;

      e.preventDefault();
      const keys = new Set<string>();
      rendered.nodes.forEach((n, nIdx) => {
        if (n.visible || rendered.showNonVisible) keys.add(makeNodeKey(instanceIdx, nIdx));
      });
      setSelectedNodes(keys);
      useAppStore.getState().bumpOverlayVersion();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Toggle node visibility with 'v' key
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Plain V unless changed: Shift+V is "show non-visible nodes" (useKeyboardShortcuts).
      if (!eventMatchesAction(e, "toggle node visibility")) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      const lf = useAppStore.getState().labeledFrame;
      if (!lf) return;

      if (selectedNodes.size > 0) {
        // Toggle selected nodes
        e.preventDefault();
        commandContext.execute(ToggleNodeVisibility, {
          nodes: [...selectedNodes].map(parseNodeKey),
        });
      } else if (hoveredNode) {
        // Toggle hovered node
        e.preventDefault();
        commandContext.execute(ToggleNodeVisibility, {
          nodes: [{ instanceIdx: hoveredNode.instanceIdx, nodeIdx: hoveredNode.nodeIdx }],
        });
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [selectedNodes, hoveredNode]);

  // Delete/Backspace: delete instances when all their visible nodes are selected
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (e.metaKey || e.ctrlKey) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      // A selected bounding box takes Delete/Backspace first.
      const selBox = useAppStore.getState().selectedBboxIdx;
      if (selBox !== null) {
        e.preventDefault();
        commandContext.execute(DeleteBbox, { index: selBox });
        return;
      }
      // Then a selected ROI.
      const selRoi = useAppStore.getState().selectedRoiKey;
      if (selRoi !== null) {
        e.preventDefault();
        commandContext.execute(DeleteRoi, { key: selRoi });
        return;
      }
      // Then a selected mask.
      const selMask = useAppStore.getState().selectedMaskIdx;
      if (selMask !== null) {
        e.preventDefault();
        commandContext.execute(DeleteMask, { index: selMask });
        return;
      }
      if (selectedNodes.size === 0) return;

      const lf = useAppStore.getState().labeledFrame;
      if (!lf) return;

      const selectedByInstance = new Map<number, Set<number>>();
      for (const key of selectedNodes) {
        const { instanceIdx, nodeIdx } = parseNodeKey(key);
        if (!selectedByInstance.has(instanceIdx)) {
          selectedByInstance.set(instanceIdx, new Set());
        }
        selectedByInstance.get(instanceIdx)!.add(nodeIdx);
      }

      const instancesToDelete: number[] = [];
      for (const [instanceIdx, selectedNodeIdxs] of selectedByInstance) {
        const instance = lf.instances[instanceIdx];
        if (!instance) continue;

        let visibleCount = 0;
        for (const point of instance.points) {
          if (!isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
            visibleCount++;
          }
        }

        if (visibleCount > 0 && selectedNodeIdxs.size >= visibleCount) {
          instancesToDelete.push(instanceIdx);
        }
      }

      if (instancesToDelete.length === 0) return;

      e.preventDefault();
      commandContext.execute(BeginEdit);

      instancesToDelete.sort((a, b) => b - a);
      for (const idx of instancesToDelete) {
        lf.instances.splice(idx, 1);
      }

      setSelectedNodes(new Set());
      const store = useAppStore.getState();
      if (store.instance && !lf.instances.includes(store.instance)) {
        store.setInstance(null);
      }
      store.setLabeledFrame(frameHasContent(lf) ? lf : null);
      store.markChanged();
      store.touchFrame();
      store.bumpOverlayVersion();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [selectedNodes]);

  // Compute fit-to-window base scale and centering offsets
  const [cw, ch] = containerSize;
  const [fw, fh] = frameDims;
  // For 90/270 rotation, swap effective dimensions for fitting
  const isRotated90 = rotation === 90 || rotation === 270;
  const displayW = isRotated90 ? fh : fw;
  const displayH = isRotated90 ? fw : fh;
  const baseScale = displayW > 0 && displayH > 0 ? Math.min(cw / displayW, ch / displayH) : 1;
  const offsetX = displayW > 0 && displayH > 0 ? (cw - displayW * baseScale) / 2 : 0;
  const offsetY = displayW > 0 && displayH > 0 ? (ch - displayH * baseScale) / 2 : 0;
  const canvasFit: CanvasFit = { cw, ch, baseScale, offsetX, offsetY };
  /** Jump to a computed view (no-op for null). */
  const applyView = (v: CanvasView | null) => {
    if (!v) return;
    viewRef.current = v;
    setZoom(v.zoom);
    setPanX(v.panX);
    setPanY(v.panY);
  };

  // The in-progress builder skeleton as a RenderedInstance, reusing the same
  // machinery as real instances for draw + hit-test. `overlayVersion` is a dep
  // because AddNode/AddEdge mutate skeleton.nodes/edges in place (same object
  // identity) and bump it — so the memo recomputes after those edits.
  const builderRI = useMemo(
    () =>
      skeletonBuildMode && skeleton
        ? buildBuilderRenderedInstance(skeleton, builderPositions)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [skeletonBuildMode, skeleton, builderPositions, overlayVersion]
  );

  // Keep the store's `visibleSceneRect` in sync with the current viewport, in
  // frame/scene pixel coordinates -- the JS port of PyQt's
  // `QtVideoPlayer.getVisibleRect()`. Transforms the canvas's four corners
  // with the same inverse pan/zoom/rotation math as `canvasToScene` (defined
  // below) and takes their axis-aligned bounding box. `AddInstance`'s random
  // placement reads this so a new instance lands within view.
  useEffect(() => {
    if (cw <= 0 || ch <= 0 || fw <= 0 || fh <= 0) {
      useAppStore.getState().set("visibleSceneRect", null);
      return;
    }
    const toScene = (cx: number, cy: number): [number, number] => {
      let sx = (cx - offsetX - panX) / (baseScale * zoom);
      let sy = (cy - offsetY - panY) / (baseScale * zoom);
      if (rotation === 90) {
        const fx = sy, fy = fh - sx;
        sx = fx; sy = fy;
      } else if (rotation === 180) {
        sx = fw - sx; sy = fh - sy;
      } else if (rotation === 270) {
        const fx = fw - sy, fy = sx;
        sx = fx; sy = fy;
      }
      return [sx, sy];
    };
    const corners = [toScene(0, 0), toScene(cw, 0), toScene(0, ch), toScene(cw, ch)];
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    useAppStore.getState().set("visibleSceneRect", [
      Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys),
    ]);
  }, [cw, ch, fw, fh, baseScale, offsetX, offsetY, panX, panY, zoom, rotation]);

  // Load the current frame (convert to ImageBitmap, trigger dimension update)
  useEffect(() => {
    if (!video) {
      // Release the scrub gate even when we can't read, so the seekbar loop
      // never jams waiting on a read that will never happen.
      useAppStore.getState().set("frameLoading", false);
      return;
    }

    let cancelled = false;
    // Abort-preempt (scrub-proxy v2, Thread B): a SCRUB read aborts its in-flight
    // backend decode when a newer cursor position supersedes it, so the decode
    // chases the cursor instead of finishing frames the user already dragged past.
    // Scoped to scrub reads (captured here) — playback/stepping keep today's
    // run-to-completion behavior (usually a cache hit anyway). Backends that
    // ignore the signal (ImageVideo/HDF5) are unaffected; only the mp4 backend
    // acts on it, in concert with the Seekbar's chase-newest scrub loop.
    const abortController = new AbortController();
    const abortOnSupersede = useAppStore.getState().isScrubbing;
    const t0 = performance.now();
    if (debugFlags.logSeeking) console.debug(`[seek] requesting frame ${frameIdx}`);

    // A video switch starts a fresh sequential-viewing session: drop the stale
    // previous index so this first frame is a first-load (prefetch ON), not a
    // giant jump measured against the old video's frame index.
    if (lastVideoRef.current !== video) {
      lastVideoRef.current = video;
      prevFrameIdxRef.current = null;
      // New video: forget the previous one's per-frame "missing" indices.
      missingFramesRef.current = new Set();
    }

    // Read-ahead prefetch decision (see shouldPrefetch): ON for sequential
    // stepping/playback (jump within a couple of frames), OFF for a scrub or a
    // large discrete jump (Next/Prev Suggestion, Next/Prev Labeled Frame,
    // Go-to-frame) whose read-ahead frames are never viewed. Record this
    // request as the baseline for the next one's jump-distance measurement.
    const prevFrameIdx = prevFrameIdxRef.current;
    prevFrameIdxRef.current = frameIdx;
    const prefetch = shouldPrefetch({
      prev: prevFrameIdx,
      next: frameIdx,
      isScrubbing: useAppStore.getState().isScrubbing,
    });

    (async () => {
      try {
        // Fresh read: clear any prior per-frame "image missing" flag; the catch
        // below re-raises it if this frame's image can't be read.
        setFrameImageMissing(false);
        // Lazy video backends: the decoder is deferred at load (open one video,
        // not all N). Open it on first view, then read. ensureVideoBackend clears
        // lazyPath after opening, so this whole block is skipped from then on.
        // Capture the frame count as the seekbar currently sees it BEFORE opening
        // the backend: a lazy/transcoded backend sets video.shape[0] during
        // ensureVideoBackend (not via getFrame), so reading it afterwards would
        // miss the null→real transition and never markVideoUpdated() — leaving the
        // Seekbar's memoized totalFrames stuck (e.g. at 0 → hover always "Frame 1").
        const framesBefore = video.shape?.[0] ?? null;
        if (!video.backend) {
          const meta = video.backendMetadata as
            | Record<string, unknown>
            | undefined;
          if (typeof meta?.lazyPath === "string") {
            // Opens by byte-range internally (RangeSource) — no whole-file read.
            await ensureVideoBackend(video);
          }
          if (cancelled) return;
          if (!video.backend) {
            // No usable backend (missing file, failed lazy open, unsupported
            // codec) — blank the canvas instead of leaving the previously
            // viewed video's frame on screen, which reads as "nothing
            // happened" when a Locate-video placeholder is the only cue.
            frameBitmapRef.current = null;
            frameBitmapIdxRef.current = null;
            setFrameDims((prev) => (prev[0] === 0 && prev[1] === 0 ? prev : [0, 0]));
            setBitmapVersion((v) => v + 1);
            useAppStore.getState().set("frameLoading", false);
            return;
          }
        }
        // scrub: skip the backend's forward lookahead for scrub reads (decode
        // only keyframe→target) — the dragged-past lookahead is never seen. Built
        // as a variable (extra `scrub` field) so it stays assignable to whatever
        // GetFrameOptions the pinned sleap-io exposes (structural, no excess-prop
        // check on a variable) — works before/after the pin bump, no cast.
        const getFrameOpts: {
          prefetch: boolean;
          signal: AbortSignal;
          scrub?: boolean;
        } = { prefetch, signal: abortController.signal, scrub: abortOnSupersede };
        const frame = await video.getFrame(frameIdx, getFrameOpts);
        // The frame count can become known here two ways: a deferred embedded
        // backend corrects video.shape[0] on this first getFrame, or a lazy/
        // transcoded backend set it during ensureVideoBackend above. Either way,
        // if it changed from what the seekbar last saw, nudge the store so the
        // seekbar/status bar re-read the real extent (not the JSON-seeded stand-in).
        if ((video.shape?.[0] ?? null) !== framesBefore) {
          useAppStore.getState().markVideoUpdated();
        }
        if (debugFlags.logSeeking) console.debug(`[seek] getFrame(${frameIdx}) returned ${frame?.constructor?.name ?? "null"} in ${(performance.now() - t0).toFixed(1)}ms`);
        if (cancelled || !frame) {
          if (debugFlags.logSeeking && cancelled) console.debug(`[seek] frame ${frameIdx} cancelled`);
          return;
        }

        // Copy the backend's frame into an OffscreenCanvas we own via a fast GPU
        // blit (drawImage) / putImageData — NOT createImageBitmap(). The MP4
        // backend caches & reuses the returned ImageBitmap, so we can't hold or
        // close it; the old defensive `createImageBitmap(frame)` clone did that
        // but is pathologically slow in WKWebView (~300 ms for a 1280x1024 frame,
        // which dominated every seek). A drawImage into our own canvas is ~1-5 ms
        // and leaves the backend's cache untouched.
        let bmp: OffscreenCanvas;

        if (frame instanceof ImageBitmap) {
          bmp = new OffscreenCanvas(frame.width, frame.height);
          bmp.getContext("2d")?.drawImage(frame, 0, 0);
        } else if (frame instanceof ImageData) {
          bmp = new OffscreenCanvas(frame.width, frame.height);
          bmp.getContext("2d")?.putImageData(frame, 0, 0);
        } else if (frame instanceof ArrayBuffer || frame instanceof Uint8Array) {
          // Raw decoder output may be grayscale (1ch), RGB (3ch), or RGBA
          // (4ch) — infer the real channel count (parity with the export
          // pipeline's decodeExportFrame) instead of assuming 4, which throws
          // a RangeError for anything else.
          const bytes =
            frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame;
          const shape = video.shape;
          if (!shape) return;
          const [, h, w] = shape;
          const channels = inferFrameChannels(bytes.length, w, h, shape[3]);
          const rgba = expandFrameBytesToRGBA(bytes, w, h, channels);
          const imageData = new ImageData(rgba, w, h);
          bmp = new OffscreenCanvas(w, h);
          bmp.getContext("2d")?.putImageData(imageData, 0, 0);
        } else if (
          frame &&
          typeof frame === "object" &&
          "data" in frame &&
          "width" in frame &&
          "height" in frame
        ) {
          // A plain-object RawFrame (sleap-io.js's GrayscaleVideoBackend /
          // CropVideoBackend can return this for a non-ImageData source):
          // {data, width, height, channels}. Never 4-channel-tight-packed, so
          // it must go through the same RGBA expansion as the raw-bytes case
          // above rather than the final else-branch's silent no-op.
          const raw = frame as {
            data: Uint8Array | Uint8ClampedArray;
            width: number;
            height: number;
            channels?: number;
          };
          const bytes =
            raw.data instanceof Uint8ClampedArray
              ? new Uint8Array(raw.data)
              : raw.data;
          const rgba = expandFrameBytesToRGBA(
            bytes,
            raw.width,
            raw.height,
            raw.channels ?? 1
          );
          const imageData = new ImageData(rgba, raw.width, raw.height);
          bmp = new OffscreenCanvas(raw.width, raw.height);
          bmp.getContext("2d")?.putImageData(imageData, 0, 0);
        } else {
          return;
        }

        if (cancelled) {
          if (debugFlags.logSeeking) console.debug(`[seek] frame ${frameIdx} cancelled after decode`);
          return;
        }

        // Histogram is computed OFF this path — see the debounced effect below.
        // It needs a full-frame getImageData (a GPU->CPU readback that costs
        // ~200-340ms in WKWebView); running it here blocked every seek. The frame
        // now paints immediately and the histogram catches up when nav settles.
        frameBitmapRef.current = bmp;
        frameBitmapIdxRef.current = frameIdx;
        setFrameDims((prev) => (prev[0] === bmp.width && prev[1] === bmp.height ? prev : [bmp.width, bmp.height]));
        setBitmapVersion((v) => v + 1);
        if (debugFlags.logSeeking) console.debug(`[seek] frame ${frameIdx} rendered (${bmp.width}x${bmp.height}) total ${(performance.now() - t0).toFixed(1)}ms`);

        // Proactive decode-ahead (scrub-proxy v2, Thread A): while playing, keep
        // the backend decoding ahead of the playhead so the next getFrame is a
        // cache hit instead of a blocking keyframe→+lookahead decode (the ~2 s
        // periodic play-freeze). Fire-and-forget; the backend coalesces repeat
        // calls and a demand read/seek preempts it. Feature-detected so it's a
        // no-op on backends (or an older sleap-io pin) without the method — the
        // cast keeps typecheck green against the currently-pinned 0.5.12 types.
        if (
          shouldDecodeAhead({
            isPlaying: useAppStore.getState().isPlaying,
            isScrubbing: useAppStore.getState().isScrubbing,
          })
        ) {
          (
            video.backend as {
              decodeAhead?: (fromFrame: number) => void;
            } | null
          )?.decodeAhead?.(frameIdx);
        }
      } catch (err) {
        console.error("Failed to render frame:", err);
        // A resolved backend whose individual frame file can't be read (e.g. one
        // missing image in an otherwise-located sequence). Blank the canvas —
        // don't leave the previously-viewed frame up, which reads as "nothing
        // happened" — and flag the per-frame placeholder. This is the lazy,
        // at-view-time discovery that replaces the old eager load-time per-frame
        // existence sweep.
        if (!cancelled) {
          frameBitmapRef.current = null;
          frameBitmapIdxRef.current = null;
          setFrameDims((prev) => (prev[0] === 0 && prev[1] === 0 ? prev : [0, 0]));
          setBitmapVersion((v) => v + 1);
          setFrameImageMissing(true);
          // Remember this frame so a later "Locate Image…" can relocate it (and
          // any other frames found missing) without re-probing the whole list.
          missingFramesRef.current.add(frameIdx);
        }
      } finally {
        // Release the scrub serialization gate so the seekbar drag loop can
        // issue the next frame. Set unconditionally: during a scrub only one
        // read is in flight at a time (the loop won't issue while loading), and
        // for non-scrub seeks this is a harmless no-op.
        useAppStore.getState().set("frameLoading", false);
      }
    })();

    return () => {
      cancelled = true;
      // Superseded by a newer frame: for a scrub read, abort the in-flight decode
      // so the newer position decodes now instead of behind stale work.
      if (abortOnSupersede) abortController.abort();
    };
  }, [video, frameIdx, readNonce, backendSwapNonce]);

  // Frame histogram, computed OFF the seek path. A full-frame getImageData is a
  // GPU->CPU readback (~200-340ms in WKWebView) — doing it inline blocked every
  // jump. Keyed on bitmapVersion and debounced, so rapid arrow/scrub navigation
  // pays it once (when nav settles), never per intermediate frame. Skipped while
  // scrubbing. `bmp` is now an OffscreenCanvas we own, so we read straight from
  // its context (no extra canvas/drawImage).
  useEffect(() => {
    if (useAppStore.getState().isScrubbing) return;
    const id = setTimeout(() => {
      const bmp = frameBitmapRef.current;
      const offCtx = bmp?.getContext("2d");
      if (!bmp || !offCtx) return;
      const d = offCtx.getImageData(0, 0, bmp.width, bmp.height).data;
      const hist = new Uint32Array(256);
      for (let i = 0; i < d.length; i += 4) hist[d[i + 1]]++;
      useAppStore.getState().set("frameHistogram", hist);
    }, 150);
    return () => clearTimeout(id);
  }, [bitmapVersion]);

  // Spawn/kill the warm overlay-serve sidecar with the toggle (desktop-only). The
  // returned loopback port feeds the compute effect below; the model loads once in
  // the sidecar, so per-frame requests are just a forward pass.
  useEffect(() => {
    if (!overlayModelOutputs || !isTauri || overlayModelPaths.length === 0) {
      setOverlaySidecarPort(null);
      return;
    }
    let cancelled = false;
    setOverlaySidecarPort(null);
    (async () => {
      try {
        // Detect the accelerator (cuda/mps/cpu) so overlays work beyond Apple
        // Silicon; the sidecar itself also falls back to cpu if that device
        // fails to build.
        const device = await detectGpu().catch(() => "cpu");
        const port = await spawnOverlayServe(overlayModelPaths, device);
        if (cancelled) {
          await killOverlayServe();
          return;
        }
        setOverlaySidecarPort(port);
      } catch (err) {
        console.error("[overlay] failed to start overlay-serve sidecar:", err);
      }
    })();
    return () => {
      cancelled = true;
      void killOverlayServe();
    };
  }, [overlayModelOutputs, overlayModelPaths]);

  // Model-output overlay (confidence map). Desktop-only, computed OFF the seek
  // path like the histogram: on frame-settle (debounced, skipped while scrubbing)
  // read back the current frame's pixels, POST them to the warm sleap-nn overlay
  // sidecar, and build a colormapped heatmap bitmap the draw effect composites.
  // Cleared when the toggle is off or the sidecar isn't ready/reachable.
  useEffect(() => {
    if (!overlayModelOutputs || overlaySidecarPort === null) {
      if (overlayBitmapRef.current) {
        overlayBitmapRef.current.close?.();
        overlayBitmapRef.current = null;
        setOverlayHeatmapVersion((v) => v + 1);
      }
      return;
    }
    if (useAppStore.getState().isScrubbing) return;
    let cancelled = false;
    const id = setTimeout(async () => {
      const bmp = frameBitmapRef.current;
      const offCtx = bmp?.getContext("2d");
      if (!bmp || !offCtx) return;
      try {
        const w = bmp.width, h = bmp.height;
        // Grayscale channel from the RGBA readback (R=G=B for a grayscale video).
        const rgba = offCtx.getImageData(0, 0, w, h).data;
        const gray = new Uint8Array(w * h);
        for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = rgba[i];
        const header = new TextEncoder().encode(
          JSON.stringify({ w, h, ch: 1, dtype: "uint8" }) + "\n",
        );
        const body = new Uint8Array(header.length + gray.length);
        body.set(header, 0);
        body.set(gray, header.length);
        const resp = await fetch(`http://127.0.0.1:${overlaySidecarPort}/infer`, {
          method: "POST",
          body,
        });
        if (!resp.ok || cancelled) return;
        const [ho, wo] = (resp.headers.get("X-Shape") || "0,0").split(",").map(Number);
        const cm = new Uint8Array(await resp.arrayBuffer());
        if (!ho || !wo || cm.length !== ho * wo) return;
        // Hot ramp; alpha = confidence so low-confidence areas stay transparent.
        const img = new ImageData(wo, ho);
        const px = img.data;
        for (let k = 0, p = 0; k < cm.length; k++, p += 4) {
          const v = cm[k];
          px[p] = Math.min(255, v * 3);
          px[p + 1] = Math.max(0, Math.min(255, v * 3 - 255));
          px[p + 2] = Math.max(0, Math.min(255, v * 3 - 510));
          px[p + 3] = v;
        }
        const bitmap = await createImageBitmap(img);
        if (cancelled) { bitmap.close(); return; }
        overlayBitmapRef.current?.close?.();
        overlayBitmapRef.current = bitmap;
        setOverlayHeatmapVersion((v) => v + 1);
      } catch {
        // Sidecar down / fetch failed — keep whatever's on screen, try next frame.
      }
    }, 200);
    return () => { cancelled = true; clearTimeout(id); };
  }, [bitmapVersion, overlayModelOutputs, overlaySidecarPort]);

  // Draw the model-output heatmap: a layer above the video image, below the
  // skeleton overlay. Same fit + zoom/pan + rotation transform as the frame, so
  // the confmap (at output stride/scale) upscales to align with the frame pixels.
  useEffect(() => {
    const canvas = heatmapCanvasRef.current;
    if (!canvas) return;
    const [cw, ch] = containerSize;
    if (cw === 0 || ch === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = cw * dpr;
    canvas.height = ch * dpr;
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cw, ch);
    const bitmap = overlayBitmapRef.current;
    if (!overlayModelOutputs || !bitmap || fw === 0 || fh === 0) return;
    ctx.save();
    ctx.translate(offsetX + panX, offsetY + panY);
    ctx.scale(baseScale * zoom, baseScale * zoom);
    if (rotation === 90) {
      ctx.translate(fh, 0);
      ctx.rotate(Math.PI / 2);
    } else if (rotation === 180) {
      ctx.translate(fw, fh);
      ctx.rotate(Math.PI);
    } else if (rotation === 270) {
      ctx.translate(0, fw);
      ctx.rotate((3 * Math.PI) / 2);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = 0.6;
    ctx.drawImage(bitmap, 0, 0, fw, fh);
    ctx.restore();
  }, [overlayHeatmapVersion, overlayModelOutputs, frameDims, containerSize, zoom, panX, panY, baseScale, offsetX, offsetY, rotation]);

  // Temporal context: read the neighbor frames once navigation settles (never
  // while playing or scrubbing), nearest first, keeping the ones already read
  // for the previous frame's window. Keyed on the shown frame (bitmapVersion),
  // not frameIdx, so the reads start only after the current frame is on screen
  // and rerun once a missing or lazily opened video's backend comes up.
  useEffect(() => {
    const store = neighborFramesRef.current;
    if (store.video !== video) {
      store.video = video;
      store.frames = new Map();
    }
    if (!temporalLoupe && store.frames.size > 0) {
      store.frames = new Map();
      setNeighborVersion((v) => v + 1);
    }
    const centerIdx = frameBitmapIdxRef.current;
    if (!temporalLoupe || !video || isPlaying || isScrubbing || centerIdx === null) return;

    const wanted = neighborFrameIndices(
      centerIdx,
      temporalWindow,
      video.shape?.[0] ?? null,
      { earlier: neighborFramesEarlier, later: neighborFramesLater }
    );
    for (const idx of [...store.frames.keys()]) {
      if (!wanted.includes(idx)) store.frames.delete(idx);
    }
    let cancelled = false;
    const id = setTimeout(async () => {
      for (const idx of wanted) {
        if (cancelled) return;
        if (store.frames.has(idx)) continue;
        try {
          const frame = await video.getFrame(idx, { prefetch: false });
          const canvas = await frameToCanvas(frame, video.shape);
          if (cancelled || store.video !== video) return;
          if (canvas) store.frames.set(idx, canvas);
        } catch {
          // An unreadable neighbor is just left out of the context.
        }
      }
      if (!cancelled) setNeighborVersion((v) => v + 1);
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [video, bitmapVersion, temporalLoupe, temporalWindow, neighborFramesEarlier, neighborFramesLater, isPlaying, isScrubbing]);

  // Render the frame with fit-to-window base transform + user zoom/pan
  useEffect(() => {
    const canvas = frameCanvasRef.current;
    const bmp = frameBitmapRef.current;
    if (!canvas) return;

    const [cw, ch] = containerSize;
    if (cw === 0 || ch === 0) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = cw * dpr;
    canvas.height = ch * dpr;
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;

    if (!bmp) {
      // No frame to show (e.g. the current video's backend failed to
      // resolve) — clear rather than leave the last-drawn video's frame up.
      const clearCtx = canvas.getContext("2d");
      clearCtx?.scale(dpr, dpr);
      clearCtx?.clearRect(0, 0, cw, ch);
      return;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cw, ch);
    ctx.save();
    ctx.translate(offsetX + panX, offsetY + panY);
    ctx.scale(baseScale * zoom, baseScale * zoom);
    // Apply virtual rotation
    if (rotation === 90) {
      ctx.translate(fh, 0);
      ctx.rotate(Math.PI / 2);
    } else if (rotation === 180) {
      ctx.translate(fw, fh);
      ctx.rotate(Math.PI);
    } else if (rotation === 270) {
      ctx.translate(0, fw);
      ctx.rotate((3 * Math.PI) / 2);
    }
    ctx.imageSmoothingEnabled = baseScale * zoom <= 2;
    try {
      const needsLUT = lutMin > 0 || lutMax < 255;
      const cmapLUT = COLORMAPS[colormap] ?? null;
      if (needsLUT || cmapLUT) {
        const offscreen = new OffscreenCanvas(bmp.width, bmp.height);
        const offCtx = offscreen.getContext("2d")!;
        offCtx.drawImage(bmp, 0, 0);
        const imgData = offCtx.getImageData(0, 0, bmp.width, bmp.height);
        const d = imgData.data;
        const range = lutMax - lutMin || 1;
        for (let i = 0; i < d.length; i += 4) {
          let r = d[i], g = d[i + 1], b = d[i + 2];
          if (needsLUT) {
            r = Math.max(0, Math.min(255, ((r - lutMin) / range) * 255));
            g = Math.max(0, Math.min(255, ((g - lutMin) / range) * 255));
            b = Math.max(0, Math.min(255, ((b - lutMin) / range) * 255));
          }
          if (cmapLUT) {
            // Use luminance of the (possibly LUT-adjusted) pixel to index colormap
            const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
            const c = cmapLUT[Math.max(0, Math.min(255, lum))];
            r = c[0]; g = c[1]; b = c[2];
          }
          d[i] = r; d[i + 1] = g; d[i + 2] = b;
        }
        offCtx.putImageData(imgData, 0, 0);
        ctx.drawImage(offscreen, 0, 0);
      } else {
        ctx.drawImage(bmp, 0, 0);
      }
    } catch {
      // Bitmap was closed (detached) by a racing frame load — skip, next frame will redraw
    }
    ctx.restore();
  }, [frameDims, containerSize, zoom, panX, panY, baseScale, offsetX, offsetY, bitmapVersion, lutMin, lutMax, colormap, rotation]);

  // Find the current labeled frame and update store
  useEffect(() => {
    if (!labels || !video) {
      useAppStore.getState().setLabeledFrame(null);
      return;
    }

    const frames = labels.find({ video, frameIdx });
    const lf = frames.length > 0 ? frames[0] : null;
    useAppStore.getState().setLabeledFrame(lf);
  }, [labels, video, frameIdx]);

  // Render skeleton overlay
  const labeledFrame = useAppStore((s) => s.labeledFrame);

  // Drive QC display modes: reactively write per-instance visibility flags into
  // the transient store based on the current frame's instances. Manual mode is a
  // no-op, leaving the per-instance columns in control.
  useQcVisibility(labeledFrame?.instances ?? []);

  // Clear multi-node selection on frame change
  useEffect(() => {
    setSelectedNodes(new Set());
    setHoveredNode(null);
    setHoveredInstanceIdx(null);
    setInteractionMode("idle");
    setMarqueeStart(null);
    setMarqueeEnd(null);
  }, [frameIdx, labeledFrame]);

  // Label QC Review: select the node behind the flag once its instance is on
  // screen (after the frame-change clear above, which runs first).
  const qcNodeFocus = useQcStore((s) => s.nodeFocus);
  useEffect(() => {
    if (!qcNodeFocus || !labeledFrame) return;
    const instanceIdx = labeledFrame.instances.indexOf(qcNodeFocus.instance);
    if (instanceIdx < 0) return;
    useQcStore.setState({ nodeFocus: null });
    setSelectedNodes(new Set([makeNodeKey(instanceIdx, qcNodeFocus.node)]));
    useAppStore.getState().bumpOverlayVersion();
  }, [qcNodeFocus, labeledFrame]);

  // Keep the scratch `builderPositions` index-aligned with the skeleton node
  // list while building. AddNode also syncs inline, but this catches node-count
  // changes from undo/redo (which mutate skeleton.nodes without going through
  // the place path). Guarded by build mode; only writes when lengths diverge, so
  // it can't loop (builderPositions is not a dep).
  useEffect(() => {
    if (!skeletonBuildMode) return;
    const n = skeleton?.nodes.length ?? 0;
    if (useAppStore.getState().builderPositions.length !== n) {
      useAppStore.getState().syncBuilderPositions();
    }
  }, [skeletonBuildMode, skeleton, overlayVersion]);

  // Rendered-instance geometry (image-pixel coords + colors). Memoized so a mere
  // hover / zoom / pan / node-selection change does NOT rebuild it — the build
  // reads every point through sleap-io's proxy-point getters (a fresh PointView[]
  // per instance + a new xy array per read), which was the dominant cost of the
  // per-hover overlay re-run on dense predicted / fromPredicted frames. Recomputes
  // only when the frame, its instances (overlayVersion), the video crop, colors,
  // or visibility actually change.
  const renderedInstances = useMemo<RenderedInstance[]>(() => {
    if (!labeledFrame || !showInstances) return [];
    const tracks = labels?.tracks ?? [];
    const frameInstanceTracks = labeledFrame.instances.map((i) => i.track);
    const resolvedColorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    const vis = { showInstances, hiddenInstances, viewOnlyInstance, showNonVisibleOverride };
    return labeledFrame.instances.map((inst, idx) => {
      const isPredicted = inst instanceof PredictedInstance;
      const skeleton = inst.skeleton;
      const color = getInstanceColor(
        palette, distinctlyColor, idx, inst.track, tracks, isPredicted, colorPredicted, projectHasTracks, frameInstanceTracks, trackColorOverrides
      );

      // Per-node colors when (resolved) distinctlyColor === "node"
      const nodeColors = resolvedColorTarget === "node" && !(isPredicted && !colorPredicted)
        ? skeleton.nodes.map((_, nIdx) => getPaletteColor(palette, nIdx))
        : undefined;

      // Per-edge colors when (resolved) distinctlyColor === "edge"
      const edgeIndices = skeleton.edgeIndices;
      const edgeColors = resolvedColorTarget === "edge" && !(isPredicted && !colorPredicted)
        ? edgeIndices.map((_, eIdx) => getPaletteColor(palette, eIdx))
        : undefined;

      // Nodes/edges from the instance's own skeleton (several per project).
      const { nodes, edges } = instanceGeometry(inst, video);

      return {
        nodes,
        edges,
        color,
        nodeColors,
        edgeColors,
        isPredicted,
        isSelected: inst === selectedInstance,
        trackName: inst.track?.name ?? null,
        score: isPredicted ? inst.score : undefined,
        visible: instanceVisible(vis, inst),
        showNonVisible: instanceShowsNonVisible(vis, inst, showNonVisibleNodes),
      };
    });
  }, [
    labeledFrame,
    showInstances,
    labels,
    distinctlyColor,
    projectHasTracks,
    palette,
    trackColorOverrides,
    colorPredicted,
    selectedInstance,
    hiddenInstances,
    viewOnlyInstance,
    showNonVisibleOverride,
    showNonVisibleNodes,
    video,
    overlayVersion,
  ]);

  // Bounding boxes on this frame, in image coordinates. A box linked to a pose
  // instance on the frame takes that instance's color; otherwise it's colored
  // like an instance would be (by track, else by position among the boxes).
  const renderedBboxes = useMemo<RenderedBbox[]>(() => {
    if (!labeledFrame || !showInstances || !showBboxes || !video) return [];
    const boxes = labeledFrame.bboxes ?? [];
    if (boxes.length === 0) return [];
    const tracks = labels?.tracks ?? [];
    const instanceColor = new Map<unknown, RGB>();
    labeledFrame.instances.forEach((inst, i) => {
      const ri = renderedInstances[i];
      if (ri) instanceColor.set(inst, ri.color);
    });
    const colorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    const boxTrack = (b: (typeof boxes)[number]) => b.track ?? b.instance?.track ?? null;
    return buildRenderedBboxes(boxes, {
      selected: selectedBboxIdx !== null ? boxes[selectedBboxIdx] ?? null : null,
      toImage: (x, y) => toImageCoords(video, x, y),
      colorFor: (box, idx) =>
        bboxColor({
          index: idx,
          isPredicted: box instanceof PredictedBoundingBox,
          colorPredicted,
          colorTarget,
          linkedInstanceColor: box.instance ? instanceColor.get(box.instance) ?? null : null,
          track: boxTrack(box),
          tracks,
          palette,
          trackColorOverrides,
        }),
    });
  }, [
    labeledFrame,
    showInstances,
    showBboxes,
    video,
    labels,
    renderedInstances,
    palette,
    distinctlyColor,
    colorPredicted,
    projectHasTracks,
    trackColorOverrides,
    overlayVersion,
    selectedBboxIdx,
  ]);
  renderedBboxesRef.current = renderedBboxes;

  // Segmentation masks on this frame, placed in image coordinates and colored
  // like the poses they cover (linked instance, else track, else position).
  // Hidden with the instances, like boxes.
  const renderedMasks = useMemo<RenderedMask[]>(() => {
    if (!labeledFrame || !showInstances || !showMasks || !video) return [];
    const masks = labeledFrame.masks ?? [];
    if (masks.length === 0) return [];
    const tracks = labels?.tracks ?? [];
    const instanceColor = new Map<unknown, RGB>();
    labeledFrame.instances.forEach((inst, i) => {
      const ri = renderedInstances[i];
      if (ri) instanceColor.set(inst, ri.color);
    });
    const colorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    return buildRenderedMasks(masks, {
      selected: selectedMaskIdx !== null ? masks[selectedMaskIdx] ?? null : null,
      hovered: hoveredMaskIdx !== null ? masks[hoveredMaskIdx] ?? null : null,
      toImage: (x, y) => toImageCoords(video, x, y),
      colorFor: (mask, idx) =>
        maskColor({
          index: idx,
          isPredicted: mask instanceof PredictedSegmentationMask,
          colorPredicted,
          colorTarget,
          linkedInstanceColor: mask.instance ? instanceColor.get(mask.instance) ?? null : null,
          track: mask.track ?? mask.instance?.track ?? null,
          tracks,
          palette,
          trackColorOverrides,
        }),
    });
  }, [
    labeledFrame,
    showInstances,
    showMasks,
    video,
    labels,
    renderedInstances,
    palette,
    distinctlyColor,
    colorPredicted,
    projectHasTracks,
    trackColorOverrides,
    overlayVersion,
    selectedMaskIdx,
    hoveredMaskIdx,
  ]);
  renderedMasksRef.current = renderedMasks;

  // Vector ROIs: the video's static ROIs (on every frame, as in labelroi) and
  // this frame's own, colored like masks (linked instance, else track, else
  // position). Drawn on frames with no labels too, and kept when instances
  // are hidden (an arena isn't an instance); View ▸ Show ROIs hides them.
  const renderedRois = useMemo<RenderedRoi[]>(() => {
    if (!showRois || !video || !labels) return [];
    const entries = [
      ...staticRoisFor(labels, video).map(({ roi, index }) => ({
        key: roiKey({ static: true, index }),
        roi,
        isStatic: true,
      })),
      ...(labeledFrame?.rois ?? []).map((roi, index) => ({
        key: roiKey({ static: false, index }),
        roi,
        isStatic: false,
      })),
    ];
    if (entries.length === 0) return [];
    const instanceColor = new Map<unknown, RGB>();
    labeledFrame?.instances.forEach((inst, i) => {
      const ri = renderedInstances[i];
      if (ri) instanceColor.set(inst, ri.color);
    });
    const colorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    return buildRenderedRois(entries, {
      selectedKey: selectedRoiKey,
      hoveredKey: hoveredRoiKey,
      toImage: (x, y) => toImageCoords(video, x, y),
      colorFor: (roi, position) =>
        maskColor({
          index: position,
          isPredicted: roi.isPredicted,
          colorPredicted,
          colorTarget,
          linkedInstanceColor: roi.instance ? instanceColor.get(roi.instance) ?? null : null,
          track: roi.track ?? roi.instance?.track ?? null,
          tracks: labels.tracks,
          palette,
          trackColorOverrides,
        }),
    });
  }, [
    labeledFrame,
    showRois,
    video,
    labels,
    renderedInstances,
    palette,
    distinctlyColor,
    colorPredicted,
    projectHasTracks,
    trackColorOverrides,
    overlayVersion,
    selectedRoiKey,
    hoveredRoiKey,
  ]);
  renderedRoisRef.current = renderedRois;

  // Publish the displayed frame's size (the ROI list fills a mask on that grid).
  useEffect(() => {
    const prev = useAppStore.getState().displayedFrameSize;
    if (prev[0] !== frameDims[0] || prev[1] !== frameDims[1]) {
      useAppStore.getState().set("displayedFrameSize", [frameDims[0], frameDims[1]]);
    }
  }, [frameDims]);

  // The drawn ROIs changed (frame change, undo, an edit) outside a drag: the
  // hovered vertex and its coordinate tip may be stale; the next move redoes them.
  useEffect(() => {
    if (roiDragRef.current) return;
    setRoiHoverVertex(null);
    setVertexTip(null);
  }, [renderedRois, setRoiHoverVertex]);

  // Publish each ROI's canvas color for the ROI list's swatches.
  useEffect(() => {
    const swatches: Record<string, [number, number, number]> = {};
    for (const r of renderedRois) swatches[r.key] = r.color;
    const st = useAppStore.getState();
    const prev = st.roiSwatches;
    const keys = Object.keys(swatches);
    const same =
      keys.length === Object.keys(prev).length &&
      keys.every((k) => prev[k] && prev[k].join() === swatches[k].join());
    if (!same) st.set("roiSwatches", swatches);
  }, [renderedRois]);

  // Publish each mask's canvas color for the Masks list's swatches.
  useEffect(() => {
    const n = labeledFrame?.masks.length ?? 0;
    const swatches: ([number, number, number] | null)[] = new Array(n).fill(null);
    for (const m of renderedMasks) if (m.index < n) swatches[m.index] = m.color;
    const st = useAppStore.getState();
    const prev = st.maskSwatches;
    const same =
      prev.length === swatches.length &&
      prev.every((c, i) => (c === null ? swatches[i] === null : !!swatches[i] && c.join() === swatches[i]!.join()));
    if (!same) st.set("maskSwatches", swatches);
  }, [renderedMasks, labeledFrame]);

  // A mask selection and an unfinished polygon belong to one frame.
  const selectionVideoRef = useRef(video);
  useEffect(() => {
    const st = useAppStore.getState();
    st.set("selectedMaskIdx", null);
    // A static ROI stays selected across frames of its video; a frame's doesn't.
    const sameVideo = selectionVideoRef.current === video;
    selectionVideoRef.current = video;
    if (!sameVideo || !parseRoiKey(st.selectedRoiKey)?.static) st.set("selectedRoiKey", null);
    st.set("hoveredRoiKey", null);
    setMaskPolygon(null);
    setPolygonCursor(null);
  }, [frameIdx, video, setMaskPolygon]);

  // One drawing tool at a time: turning on the polygon tool turns off the box
  // tool and vice versa. Leaving the polygon tool drops an unfinished polygon.
  useEffect(() => {
    if (!polygonToolMode) {
      setMaskPolygon(null);
      setPolygonCursor(null);
      return;
    }
    const st = useAppStore.getState();
    if (st.bboxDrawMode) st.set("bboxDrawMode", false);
  }, [polygonToolMode, setMaskPolygon]);
  useEffect(() => {
    const st = useAppStore.getState();
    if (bboxDrawMode && st.polygonToolMode) st.set("polygonToolMode", false);
  }, [bboxDrawMode]);

  // Finish the shape being drawn. As in labelroi, each shape is its own ROI
  // (see below); with a mask selected, a polygon drawn with Alt cuts from /
  // Shift adds to that mask instead. One undo step.
  commitMaskPolygonRef.current = () => {
    const poly = maskPolygonRef.current;
    setMaskPolygon(null);
    setPolygonCursor(null);
    const st = useAppStore.getState();
    if (!poly || !st.video) return;
    const video = st.video;
    const pts = dedupePolygon(poly.points, 0.5);
    const polyline = st.roiShape === "polyline";
    if (pts.length < (polyline ? MIN_POLYLINE_VERTICES : MIN_POLYGON_POINTS)) return;
    const src = pts.map(([x, y]) => toSourceCoords(video, x, y) as Pt);
    const lf = st.labeledFrame;
    const sel = st.selectedMaskIdx;
    // A polyline is always a new ROI; a polygon may add to / cut from the
    // selected mask (Shift / Alt at its first click).
    const action = polyline ? { kind: "new" as const } : polygonAction(poly, sel !== null && lf?.masks[sel] ? sel : null);
    if (action.kind === "needsSelection") {
      toast.info("Select a mask first (click it), then hold Alt as you start the polygon to cut from it.");
      return;
    }
    if (action.kind === "edit") {
      commandContext.execute(EditMaskPolygon, { index: action.index, points: src, op: action.op });
      return;
    }
    // Otherwise a new vector ROI, as in labelroi: on the whole video (shown on
    // every frame) or on this frame only, linked to the pose a frame polygon
    // encloses (if exactly one).
    const geometry = shapeGeometry(st.roiShape, src);
    if (!geometry) return;
    const wholeVideo = st.roiWholeVideo;
    const inside =
      wholeVideo || polyline ? [] : (lf?.instances ?? []).filter((inst) => instanceInsidePolygon(inst, src));
    commandContext.execute(AddRoi, {
      geometry,
      static: wholeVideo,
      instance: inside.length === 1 ? inside[0] : null,
    });
  };

  // Polygon tool keys while a polygon is being drawn: Enter closes it,
  // Backspace / Delete removes the last point. (Esc is handled below.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const poly = maskPolygonRef.current;
      if (!poly) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        commitMaskPolygonRef.current();
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        e.stopImmediatePropagation();
        const points = poly.points.slice(0, -1);
        setMaskPolygon(points.length ? { ...poly, points } : null);
      }
    };
    // Capture phase, so it runs before the Delete-instance / Delete-box handler.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [setMaskPolygon]);

  // Centroids on this frame (a Centroid Only run's predictions, for one),
  // colored like boxes: by track, yellow when predicted and "Color predicted"
  // is off, else bright blue.
  const renderedCentroids = useMemo<RenderedCentroid[]>(() => {
    if (!labeledFrame || !showInstances || !showCentroids || !video) return [];
    const centroids = labeledFrame.centroids ?? [];
    if (centroids.length === 0) return [];
    const tracks = labels?.tracks ?? [];
    const colorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    return buildRenderedCentroids(centroids, {
      toImage: (x, y) => toImageCoords(video, x, y),
      colorFor: (c, idx) =>
        bboxColor({
          index: idx,
          isPredicted: c.isPredicted,
          colorPredicted,
          colorTarget,
          track: c.track ?? c.instance?.track ?? null,
          tracks,
          palette,
          trackColorOverrides,
        }),
    });
  }, [
    labeledFrame,
    showInstances,
    showCentroids,
    video,
    labels,
    palette,
    distinctlyColor,
    colorPredicted,
    projectHasTracks,
    trackColorOverrides,
    overlayVersion,
  ]);

  // View ▸ Show Boxes Around Poses: the box around each visible pose, in its
  // color, as sleap-nn would derive it. Drawn only: never saved, and kept out
  // of renderedBboxesRef so they can't be clicked or selected.
  const renderedPoseBboxes = useMemo<RenderedBbox[]>(() => {
    if (!labeledFrame || !showInstances || !showPoseBboxes || !video) return [];
    const derived = derivePoseBboxes(labeledFrame, {
      padding: poseBboxPadding,
      includePredicted: poseBboxIncludePredicted,
    });
    if (derived.length === 0) return [];
    const indexOf = new Map(labeledFrame.instances.map((inst, i) => [inst, i]));
    const tracks = labels?.tracks ?? [];
    const colorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    const out: RenderedBbox[] = [];
    for (const { instance, box } of derived) {
      const idx = indexOf.get(instance) ?? -1;
      const ri = renderedInstances[idx];
      if (!ri || !ri.visible) continue;
      // Colored like a stored box linked to this instance (its track's color,
      // yellow for an uncolored prediction, bright blue when untracked), so
      // it stays visible where an untracked pose's grey would not.
      const [rb] = buildRenderedBboxes([box], {
        toImage: (x, y) => toImageCoords(video, x, y),
        colorFor: () =>
          bboxColor({
            index: idx,
            isPredicted: box instanceof PredictedBoundingBox,
            colorPredicted,
            colorTarget,
            linkedInstanceColor: ri.color,
            track: instance.track ?? null,
            tracks,
            palette,
            trackColorOverrides,
          }),
      });
      if (rb) out.push({ ...rb, index: -1, label: null, isDerived: true });
    }
    return out;
  }, [
    labeledFrame,
    showInstances,
    showPoseBboxes,
    poseBboxPadding,
    poseBboxIncludePredicted,
    video,
    labels,
    renderedInstances,
    distinctlyColor,
    projectHasTracks,
    colorPredicted,
    palette,
    trackColorOverrides,
    overlayVersion,
  ]);

  // A box selection belongs to one frame.
  useEffect(() => {
    useAppStore.getState().set("selectedBboxIdx", null);
  }, [frameIdx, video]);

  // Esc leaves the box tool, else drops the box selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const st = useAppStore.getState();
      if (maskPolygonRef.current) {
        // First Esc drops the unfinished polygon; the next leaves the tool.
        setMaskPolygon(null);
        setPolygonCursor(null);
      } else if (st.polygonToolMode) {
        st.set("polygonToolMode", false);
      } else if (st.bboxDrawMode) {
        st.set("bboxDrawMode", false);
        bboxGestureRef.current = null;
        setBboxPreview(null);
      } else if (st.selectedBboxIdx !== null) {
        st.set("selectedBboxIdx", null);
      } else if (st.selectedRoiKey !== null) {
        st.set("selectedRoiKey", null);
      } else if (st.selectedMaskIdx !== null) {
        st.set("selectedMaskIdx", null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setMaskPolygon]);

  // Neighbor-frame poses for the magnifier: each neighbor frame's poses,
  // colored the way that frame would color them, drawn by the loupe over the
  // frame it is showing. A frame with user instances shows only those (its
  // predictions are usually the same animals again); otherwise its
  // predictions. Hidden instances stay hidden here too.
  const neighborPoses = useMemo<NeighborPose[]>(() => {
    if (!temporalLoupe || !showInstances || !labels || !video) return [];
    const tracks = labels.tracks ?? [];
    const vis = { showInstances, hiddenInstances, viewOnlyInstance, showNonVisibleOverride };
    const numFrames = video.shape?.[0] ?? null;
    const poses: NeighborPose[] = [];
    const directions = { earlier: neighborFramesEarlier, later: neighborFramesLater };
    for (const idx of neighborFrameIndices(frameIdx, temporalWindow, numFrames, directions)) {
      const lf = labels.find({ video, frameIdx: idx })[0];
      if (!lf) continue;
      const frameInstanceTracks = lf.instances.map((i) => i.track);
      const hasUser = lf.instances.some((i) => !(i instanceof PredictedInstance));
      lf.instances.forEach((inst, instIdx) => {
        const isPredicted = inst instanceof PredictedInstance;
        if (hasUser && isPredicted) return;
        if (!instanceVisible(vis, inst)) return;
        const color = getInstanceColor(
          palette, distinctlyColor, instIdx, inst.track, tracks, isPredicted, colorPredicted, projectHasTracks, frameInstanceTracks, trackColorOverrides
        );
        const nodes: RenderedNode[] = inst.points.map((point, nIdx) => {
          const [nx, ny] = toImageCoords(video, point.xy[0], point.xy[1]);
          return {
            x: nx,
            y: ny,
            visible: point.visible && !isNaN(point.xy[0]),
            complete: point.complete,
            name: inst.skeleton.nodes[nIdx]?.name ?? `node_${nIdx}`,
          };
        });
        const edges = inst.skeleton.edgeIndices.map(([srcIdx, dstIdx]) => ({ srcIdx, dstIdx }));
        poses.push({
          offset: idx - frameIdx,
          instance: {
            nodes,
            edges,
            color,
            isPredicted,
            isSelected: false,
            trackName: null,
            visible: true,
            showNonVisible: false,
          },
        });
      });
    }
    return poses;
  }, [
    temporalLoupe,
    showInstances,
    labels,
    video,
    frameIdx,
    temporalWindow,
    neighborFramesEarlier,
    neighborFramesLater,
    hiddenInstances,
    viewOnlyInstance,
    showNonVisibleOverride,
    palette,
    distinctlyColor,
    colorPredicted,
    projectHasTracks,
    trackColorOverrides,
    overlayVersion,
  ]);

  useEffect(() => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;

    // Use container dimensions for canvas size
    const [cw, ch] = containerSize;
    if (cw === 0 || ch === 0) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = cw * dpr;
    canvas.height = ch * dpr;
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cw, ch);

    // Apply the fit + zoom/pan + rotation transform (image-pixel space). Shared
    // so the ROI overlay can be drawn on the early-return path too.
    const applyImageTransform = () => {
      ctx.translate(offsetX + panX, offsetY + panY);
      ctx.scale(baseScale * zoom, baseScale * zoom);
      if (rotation === 90) {
        ctx.translate(fh, 0);
        ctx.rotate(Math.PI / 2);
      } else if (rotation === 180) {
        ctx.translate(fw, fh);
        ctx.rotate(Math.PI);
      } else if (rotation === 270) {
        ctx.translate(0, fw);
        ctx.rotate((3 * Math.PI) / 2);
      }
    };
    // Image-features ROI overlay (persisted region + live rubber-band). Drawn
    // whenever ROI-draw mode is active — independent of instances, so it must
    // render on unlabeled frames / when instances are hidden too. Assumes the
    // image transform is already applied.
    const paintRoi = () => {
      // The persisted region stays visible whenever it exists — even after
      // draw-mode auto-exits once a rectangle is set — so the user can keep it
      // on screen while working on the canvas. It is cleared only when the Image
      // Features view is left (SuggestionsPanel resetImageFeatureRoi).
      const persisted = video ? imageFeatureRois.get(video) : undefined;
      if (persisted) {
        renderRoiRect(
          ctx,
          persisted.x,
          persisted.y,
          persisted.x + persisted.width,
          persisted.y + persisted.height,
          baseScale * zoom
        );
      }
      // The live rubber-band only shows during an active draw.
      if (imageFeatureRoiDrawActive && roiStart && roiEnd) {
        renderRoiRect(ctx, roiStart.x, roiStart.y, roiEnd.x, roiEnd.y, baseScale * zoom);
      }
    };

    // Visual skeleton builder overlay: draw the scratch skeleton (never inserted
    // into labels), the hovered-node highlight, and the live connect pen stroke.
    // Independent of labeled instances, so it must render on the early-return
    // path too. Assumes the image transform is already applied.
    const paintBuilder = () => {
      if (!skeletonBuildMode || !skeleton) return;
      const ri = buildBuilderRenderedInstance(skeleton, builderPositions);
      const bOpts = {
        markerSize,
        nodeLabelSize,
        edgeStyle,
        showInstances: true,
        showLabels: true,
        showEdges: true,
        showNonVisibleNodes: true,
        colorPredicted: false,
        showTrackScore: false,
        poseOpacity: 1,
        zoom: baseScale * zoom,
      };
      renderInstances(ctx, [ri], bOpts);
      const hoverIdx = builderHoverIdxRef.current;
      if (hoverIdx !== null && hoverIdx >= 0) {
        renderHoveredNodeHighlight(ctx, [ri], 0, hoverIdx, bOpts);
      }
      if (skeletonBuildStage === "connect") {
        renderPenStroke(ctx, penStrokeRef.current);
      }
    };

    // The mask polygon being drawn (polygon tool). Needs no instances.
    const paintMaskPolygon = () => {
      if (!maskPolygon) return;
      renderPolygonPreview(ctx, maskPolygon.points, {
        zoom: baseScale * zoom,
        cursor: polygonCursor,
        cut: maskPolygon.cut && roiShape !== "polyline",
        open: roiShape === "polyline",
        canClose:
          !!polygonCursor && closesPolygon(maskPolygon.points, polygonCursor, 8 / (baseScale * zoom)),
      });
    };

    // Vector ROIs (static ones show on every frame, so this needs no
    // instances), with a vertex being dragged drawn where it is now.
    const paintRois = () => {
      renderRois(ctx, withDraggedVertex(renderedRois, roiDrag), {
        zoom: baseScale * zoom,
        fillOpacity: maskOpacity / 100,
        outlineOpacity: poseOpacity / 100,
        showLabels,
        activeVertex: roiDrag ?? roiHoverVertex,
      });
    };

    // Alt+drag zoom box, drawn like the selection box. Needs no instances.
    const paintZoomBox = () => {
      if (zoomBox) renderMarqueeRect(ctx, zoomBox.x1, zoomBox.y1, zoomBox.x2, zoomBox.y2, baseScale * zoom);
    };

    // Compare Model Predictions: each loaded model's poses in its own colour,
    // behind the project's instances. Drawn even with instances hidden, so the
    // models can be compared on their own. Assumes the image transform is applied.
    const paintModelOverlay = () => {
      if (modelLayers.length === 0) return;
      renderModelOverlay(ctx, modelLayers, skeleton?.edgeIndices ?? [], {
        markerSize,
        poseOpacity: poseOpacity / 100,
        showEdges,
        edgeStyle,
        zoom: baseScale * zoom,
        toImage: (x, y) => toImageCoords(video, x, y),
      }, {
        selected: modelOverlay.selected,
        disagreements: modelOverlay.disagreements,
        selectedModelId,
        hover: (() => {
          if (!modelHover) return null;
          const layer = modelLayers.findIndex((l) => l.modelId === modelHover.modelId);
          return layer >= 0 ? { layer, pose: modelHover.pose, node: modelHover.node } : null;
        })(),
      });
    };

    if (!labeledFrame || !showInstances) {
      renderedInstancesRef.current = [];
      // The ROI + builder overlays are independent of instance rendering — still
      // draw them (persisted region / live rubber-band / scratch skeleton).
      const hasRoi = video ? imageFeatureRois.has(video) : false;
      if (imageFeatureRoiDrawActive || hasRoi || skeletonBuildMode || zoomBox || modelLayers.length > 0 || bboxPreview || maskPolygon || renderedRois.length > 0) {
        ctx.save();
        applyImageTransform();
        // Static ROIs on a frame with no labels, or with instances hidden.
        paintRois();
        paintModelOverlay();
        paintRoi();
        paintBuilder();
        paintZoomBox();
        // A box being drawn on a frame with no labels yet (e.g. a new video).
        if (bboxPreview) renderBboxPreview(ctx, bboxPreview, baseScale * zoom);
        // A mask polygon being drawn on a frame with no labels yet.
        paintMaskPolygon();
        ctx.restore();
      }
      return;
    }

    // Geometry is memoized (see `renderedInstances` above) — hover/zoom/pan
    // re-runs of this effect repaint from the cache instead of rebuilding.
    const instances = renderedInstances;
    renderedInstancesRef.current = instances;

    // Apply fit-to-window base transform + user zoom/pan + rotation
    ctx.save();
    ctx.translate(offsetX + panX, offsetY + panY);
    ctx.scale(baseScale * zoom, baseScale * zoom);
    if (rotation === 90) {
      ctx.translate(fh, 0);
      ctx.rotate(Math.PI / 2);
    } else if (rotation === 180) {
      ctx.translate(fw, fh);
      ctx.rotate(Math.PI);
    } else if (rotation === 270) {
      ctx.translate(0, fw);
      ctx.rotate((3 * Math.PI) / 2);
    }

    // Render motion trails before skeleton instances (behind)
    if (trailLength > 0 && labels && video) {
      renderTrails(
        ctx,
        labels,
        frameIdx,
        video,
        trailLength,
        labels.tracks,
        palette,
        // Total scale, so the trail width stays in screen pixels (PyQt's cosmetic pen).
        baseScale * zoom,
        trackColorOverrides,
        { node: trailNode, alpha: trailAlpha, fade: trailFade, width: trailWidth }
      );
    }

    // Masks sit behind the boxes and poses on them.
    renderMasks(ctx, renderedMasks, {
      zoom: baseScale * zoom,
      fillOpacity: maskOpacity / 100,
      outlineOpacity: poseOpacity / 100,
      showLabels,
    });

    // ROIs over the masks (an ROI can become a mask), behind boxes and poses.
    paintRois();

    // Bounding boxes sit behind the poses they enclose; boxes drawn around
    // poses (not stored) sit behind the stored ones.
    renderBboxes(ctx, renderedPoseBboxes, {
      zoom: baseScale * zoom,
      opacity: poseOpacity / 100,
      showLabels: false,
    });
    renderBboxes(ctx, renderedBboxes, {
      zoom: baseScale * zoom,
      opacity: poseOpacity / 100,
      showLabels,
    });
    const selectedRb = renderedBboxes.find((b) => b.isSelected);
    if (selectedRb && !selectedRb.isRotated && !bboxPreview) {
      renderBboxHandles(ctx, rectOfCorners(selectedRb.corners), selectedRb.color, baseScale * zoom);
    }
    if (bboxPreview) renderBboxPreview(ctx, bboxPreview, baseScale * zoom);
    paintMaskPolygon();
    renderCentroids(ctx, renderedCentroids, {
      zoom: baseScale * zoom,
      opacity: poseOpacity / 100,
      showLabels,
    });
    // Boxes from Poses dialog: preview the boxes it would add on this frame.
    if (bboxPosePreviewPadding !== null && labeledFrame && video) {
      for (const b of posesToBboxes(labeledFrame, bboxPosePreviewPadding, bboxPosePreviewIncludePredicted)) {
        renderBboxPreview(ctx, b.corners.map(([cx, cy]) => toImageCoords(video, cx, cy)), baseScale * zoom);
      }
    }
    paintModelOverlay();

    const renderOpts = {
      markerSize,
      poseOpacity: poseOpacity / 100,
      nodeLabelSize,
      edgeStyle,
      showInstances,
      showLabels,
      showEdges,
      showNonVisibleNodes,
      colorPredicted,
      showTrackScore,
      boldLines,
      zoom: baseScale * zoom,
    };

    // Label QC: with a flagged instance selected, dim the poses around it.
    const qcFocus = qcOverlay.focusIdx !== null ? instances[qcOverlay.focusIdx] : null;
    renderInstances(ctx, instances, { ...renderOpts, focusInstance: qcFocus });

    // Label QC: dashed boxes around flagged instances, circles on their nodes.
    if (qcOverlay.flags.length > 0) renderQcFlags(ctx, instances, qcOverlay.flags, renderOpts);

    // Claude's proposed fixes: the pose after each, dashed, over the instance.
    if (proposalGhosts.length > 0) renderProposalGhosts(ctx, instances, proposalGhosts, renderOpts);

    // Compute effective selection (includes live marquee preview)
    let effectiveSelection = selectedNodes;
    if (marqueeStart && marqueeEnd) {
      const marqueeHits = nodesInRect(instances, marqueeStart.x, marqueeStart.y, marqueeEnd.x, marqueeEnd.y);
      if (marqueeHits.size > 0 || selectedNodes.size > 0) {
        effectiveSelection = new Set([...selectedNodes, ...marqueeHits]);
      }
    }

    // Render multi-node selection highlights
    if (effectiveSelection.size > 0) {
      renderSelectedNodeHighlights(ctx, instances, effectiveSelection, renderOpts);
    }

    // Render hover highlights
    if (hoveredNode && instances[hoveredNode.instanceIdx]) {
      renderHoverInstanceBBox(ctx, instances[hoveredNode.instanceIdx], renderOpts);
      renderHoveredNodeHighlight(ctx, instances, hoveredNode.instanceIdx, hoveredNode.nodeIdx, renderOpts);

      // Anchor-part picker: preview the top-down crop centered on the
      // hovered node, sized off that instance's own bbox (no configured crop
      // size is available here — this is a rough visual guide, not the exact
      // final crop).
      if (pickingAnchor) {
        const hoveredInstance = instances[hoveredNode.instanceIdx];
        renderAnchorCropPreview(
          ctx, instances, hoveredNode.instanceIdx, hoveredNode.nodeIdx,
          instanceBBoxCropSize(hoveredInstance), renderOpts
        );
      }
    }

    // Persistent anchor crop preview (Training panel "Preview" toggle,
    // independent of pick mode/hover): every instance on this frame that has
    // the configured anchor node. `anchorPreviewNode === null` previews
    // "Auto" (bbox center) instead of a specific node.
    if (anchorPreviewActive) {
      for (let i = 0; i < instances.length; i++) {
        const inst = instances[i];
        let nodeIdx: number | null = null;
        if (anchorPreviewNode !== null) {
          nodeIdx = findNodeIdxByName(inst, anchorPreviewNode);
          if (nodeIdx === null) continue; // this instance's skeleton lacks the node
        }
        renderAnchorCropPreview(ctx, instances, i, nodeIdx, anchorPreviewCropSize ?? instanceBBoxCropSize(inst), renderOpts);
      }
    }

    // Render marquee selection rectangle
    if (marqueeStart && marqueeEnd) {
      renderMarqueeRect(ctx, marqueeStart.x, marqueeStart.y, marqueeEnd.x, marqueeEnd.y, baseScale * zoom);
    }
    paintZoomBox();

    // Image-features ROI overlay (also drawn on the early-return path above).
    paintRoi();

    // Render area-delete rectangle (red dashed)
    if (areaDeleteStart && areaDeleteEnd) {
      const adx1 = areaDeleteStart.x;
      const ady1 = areaDeleteStart.y;
      const adx2 = areaDeleteEnd.x;
      const ady2 = areaDeleteEnd.y;
      ctx.save();
      ctx.strokeStyle = "rgba(255, 60, 60, 0.9)";
      ctx.lineWidth = 2 / (baseScale * zoom);
      ctx.setLineDash([6 / (baseScale * zoom), 4 / (baseScale * zoom)]);
      ctx.fillStyle = "rgba(255, 60, 60, 0.1)";
      ctx.beginPath();
      ctx.rect(
        Math.min(adx1, adx2),
        Math.min(ady1, ady2),
        Math.abs(adx2 - adx1),
        Math.abs(ady2 - ady1)
      );
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Skeleton builder overlay (scratch skeleton + hover + pen), on top of the
    // real instances but within the same image transform.
    paintBuilder();

    ctx.restore();
  }, [
    renderedInstances,
    renderedBboxes,
    renderedCentroids,
    renderedMasks,
    maskOpacity,
    maskPolygon,
    polygonCursor,
    renderedRois,
    roiDrag,
    roiHoverVertex,
    roiShape,
    bboxPreview,
    bboxPosePreviewPadding,
    bboxPosePreviewIncludePredicted,
    renderedPoseBboxes,
    labeledFrame,
    selectedInstance,
    showInstances,
    showLabels,
    showEdges,
    showNonVisibleNodes,
    hiddenInstances,
    viewOnlyInstance,
    showNonVisibleOverride,
    colorPredicted,
    showTrackScore,
    edgeStyle,
    markerSize,
    poseOpacity,
    nodeLabelSize,
    palette,
    trackColorOverrides,
    distinctlyColor,
    projectHasTracks,
    trailLength,
    trailNode,
    trailAlpha,
    trailFade,
    trailWidth,
    boldLines,
    zoom,
    panX,
    panY,
    frameDims,
    containerSize,
    baseScale,
    offsetX,
    offsetY,
    overlayVersion,
    selectedNodes,
    hoveredNode,
    pickingAnchor,
    anchorPreviewActive,
    anchorPreviewNode,
    anchorPreviewCropSize,
    marqueeStart,
    marqueeEnd,
    zoomBox,
    roiStart,
    roiEnd,
    imageFeatureRoiDrawActive,
    imageFeatureRois,
    video,
    areaDeleteStart,
    areaDeleteEnd,
    labels,
    video,
    frameIdx,
    rotation,
    skeletonBuildMode,
    skeletonBuildStage,
    builderPositions,
    skeleton,
    qcOverlay,
    proposalGhosts,
    modelLayers,
    modelOverlay,
    selectedModelId,
    modelHover,
  ]);

  // Check if we're in explicit placement mode
  const labelingMode = useAppStore((s) => s.labelingMode);
  const placementNodeIdx = useAppStore((s) => s.placementNodeIdx);
  const isPlacingNodes = labelingMode === "place" && selectedInstance !== null;
  const INSET_SIZE = useAppStore((s) => s.insetSize);
  const INSET_ZOOM = useAppStore((s) => s.insetZoom);
  const showInset = useAppStore((s) => s.showInset);

  // Temporal loupe: while the magnifier is up to look (hold-Shift or node
  // placement, not while dragging a node), step it through the neighbor frames
  // in a loop. Keypoints are hidden on the other frames, so nothing is ever
  // placed against the wrong frame's pixels.
  const loupeActive =
    temporalLoupe &&
    showInset &&
    (isShiftHeld || isPlacingNodes) &&
    !(interactionMode === "dragging" && !!dragNodeInfo);
  useEffect(() => {
    const center = frameBitmapIdxRef.current;
    const available =
      center === null
        ? []
        : [...neighborFramesRef.current.frames.keys()]
            .map((idx) => idx - center)
            .filter(
              (o) =>
                o !== 0 &&
                Math.abs(o) <= temporalWindow &&
                (o < 0 ? neighborFramesEarlier : neighborFramesLater)
            );
    const offsets = loupeActive ? loupeOffsets(available) : [0];
    setLoupeOffset(0);
    if (offsets.length <= 1) return;
    let step = 0;
    const id = setInterval(() => {
      step = (step + 1) % offsets.length;
      setLoupeOffset(offsets[step]);
    }, LOUPE_STEP_MS);
    return () => clearInterval(id);
  }, [loupeActive, neighborVersion, bitmapVersion, temporalWindow, neighborFramesEarlier, neighborFramesLater]);

  // Render zoomed inset during node drag or placement mode
  useEffect(() => {
    const inset = insetCanvasRef.current;
    if (!inset) return;

    const hideInset = () => {
      inset.style.display = "none";
      inset.style.left = "";
      inset.style.top = "";
      inset.style.right = "";
    };

    if (!showInset) {
      hideInset();
      return;
    }

    const isDragInset = interactionMode === "dragging" && !!dragNodeInfo;
    const isPlaceInset = isPlacingNodes && !!cursorScene.current;
    const isHoldInset = isShiftHeld && !!cursorScene.current;
    if (!isDragInset && !isPlaceInset && !isHoldInset) {
      hideInset();
      return;
    }

    // Temporal loupe: a neighbor frame's pixels in place of this frame's.
    const loupeFrame =
      loupeOffset !== 0 && frameBitmapIdxRef.current !== null
        ? neighborFramesRef.current.frames.get(
            frameBitmapIdxRef.current + loupeOffset
          ) ?? null
        : null;
    const bmp = loupeFrame ?? frameBitmapRef.current;
    if (!bmp) {
      hideInset();
      return;
    }

    const instances = renderedInstancesRef.current;

    // Determine center point and overlay instance
    let centerX: number, centerY: number;
    let overlayInst: (typeof instances)[number] | null = null;
    let skipNodeIdx = -1;

    if (isDragInset) {
      const inst = instances[dragNodeInfo!.instanceIdx];
      const node = inst?.nodes[dragNodeInfo!.nodeIdx];
      if (!inst || !node) { hideInset(); return; }
      centerX = node.x;
      centerY = node.y;
      overlayInst = inst;
      skipNodeIdx = dragNodeInfo!.nodeIdx;
    } else {
      centerX = cursorScene.current!.x;
      centerY = cursorScene.current!.y;
      // Hold-Shift / placement: overlay ALL instances (see the draw loop below)
      // so hovering shows the keypoints of whatever is under the cursor — not
      // only the selected instance (which previously left the loupe empty when
      // nothing was selected or the cursor was over another instance).
    }

    inset.style.display = "block";

    // Pin the loupe to the top-right corner in every mode (drag, placement,
    // hold-Shift) so it never occludes the point being placed — matches the
    // hold-Shift magnifier the drag case used to diverge from.
    inset.style.top = "12px";
    inset.style.right = "12px";
    inset.style.left = "auto";

    const dpr = window.devicePixelRatio || 1;
    inset.width = INSET_SIZE * dpr;
    inset.height = INSET_SIZE * dpr;
    inset.style.width = `${INSET_SIZE}px`;
    inset.style.height = `${INSET_SIZE}px`;

    const ctx = inset.getContext("2d");
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, INSET_SIZE, INSET_SIZE);

    // Draw magnified frame region centered on the target point
    // Inset zoom is relative to the current viewport zoom level
    const effectiveZoom = INSET_ZOOM * zoom;
    const srcSize = INSET_SIZE / effectiveZoom;
    const sx = centerX - srcSize / 2;
    const sy = centerY - srcSize / 2;

    ctx.imageSmoothingEnabled = false;
    try {
      ctx.drawImage(bmp, sx, sy, srcSize, srcSize, 0, 0, INSET_SIZE, INSET_SIZE);
    } catch {
      // Bitmap may be closed
    }

    // Draw nearby edges from the overlay instance
    const toInset = (px: number, py: number) => ({
      ix: (px - sx) * effectiveZoom,
      iy: (py - sy) * effectiveZoom,
    });

    // For a node drag, overlay just the dragged instance (and skip the node
    // being dragged — the crosshair marks it). Otherwise (hold-Shift / node
    // placement) overlay ALL instances, so hovering shows the keypoints of
    // whatever is under the cursor. Nodes outside the magnified region are
    // clipped out below, so only nearby keypoints actually draw.
    // These keypoints belong to the current frame, so none over a neighbor's
    // pixels; the loupe draws that frame's own poses below instead.
    const insetInstances = loupeFrame
      ? []
      : isDragInset && overlayInst
        ? [overlayInst]
        : instances;
    for (const inst of insetInstances) {
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = 0.7;
      for (const edge of inst.edges) {
        const src = inst.nodes[edge.srcIdx];
        const dst = inst.nodes[edge.dstIdx];
        if (!src?.visible || !dst?.visible) continue;
        const s = toInset(src.x, src.y);
        const d = toInset(dst.x, dst.y);
        const edgeColor = inst.edgeColors
          ? inst.edgeColors[inst.edges.indexOf(edge)]
          : inst.color;
        ctx.strokeStyle = rgbToCSS(edgeColor);
        ctx.beginPath();
        ctx.moveTo(s.ix, s.iy);
        ctx.lineTo(d.ix, d.iy);
        ctx.stroke();
      }

      // Draw visible nodes as small dots (skip only the dragged node).
      ctx.globalAlpha = 0.6;
      for (let nIdx = 0; nIdx < inst.nodes.length; nIdx++) {
        if (inst === overlayInst && nIdx === skipNodeIdx) continue;
        const n = inst.nodes[nIdx];
        if (!n.visible) continue;
        const { ix, iy } = toInset(n.x, n.y);
        if (ix < -10 || ix > INSET_SIZE + 10 || iy < -10 || iy > INSET_SIZE + 10) continue;
        const nodeColor = inst.nodeColors ? inst.nodeColors[nIdx] : inst.color;
        ctx.fillStyle = rgbToCSS(nodeColor);
        ctx.beginPath();
        ctx.arc(ix, iy, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // Temporal loupe on a neighbor frame: that frame's own poses, so the
    // keypoints match the pixels shown. Their markers (earlier filled, later
    // rings) say these aren't the current frame's, and can't be edited.
    if (loupeFrame) {
      for (const { offset, instance: inst } of neighborPoses) {
        if (offset !== loupeOffset) continue;
        ctx.lineWidth = 1.5;
        ctx.globalAlpha = 0.7;
        inst.edges.forEach((edge, eIdx) => {
          const src = inst.nodes[edge.srcIdx];
          const dst = inst.nodes[edge.dstIdx];
          if (!src?.visible || !dst?.visible) return;
          const s = toInset(src.x, src.y);
          const d = toInset(dst.x, dst.y);
          ctx.strokeStyle = rgbToCSS(inst.edgeColors?.[eIdx] ?? inst.color);
          ctx.beginPath();
          ctx.moveTo(s.ix, s.iy);
          ctx.lineTo(d.ix, d.iy);
          ctx.stroke();
        });
        ctx.globalAlpha = 0.9;
        ctx.lineWidth = 2;
        for (let nIdx = 0; nIdx < inst.nodes.length; nIdx++) {
          const n = inst.nodes[nIdx];
          if (!n.visible) continue;
          const { ix, iy } = toInset(n.x, n.y);
          if (ix < -10 || ix > INSET_SIZE + 10 || iy < -10 || iy > INSET_SIZE + 10) continue;
          const css = rgbToCSS(inst.nodeColors?.[nIdx] ?? inst.color);
          ctx.beginPath();
          ctx.arc(ix, iy, 3.5, 0, Math.PI * 2);
          if (offset < 0) {
            ctx.fillStyle = css;
            ctx.fill();
          } else {
            ctx.strokeStyle = css;
            ctx.stroke();
          }
        }
        ctx.globalAlpha = 1;
      }
    }

    // Draw crosshair spanning full inset
    const cx = INSET_SIZE / 2;
    const cy = INSET_SIZE / 2;

    ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, cy);
    ctx.lineTo(INSET_SIZE, cy);
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, INSET_SIZE);
    ctx.stroke();

    // Node-name label at the top of the loupe, if a specific node is in view.
    let labelName: string | null = null;
    if (isDragInset) {
      labelName = overlayInst?.nodes[skipNodeIdx]?.name ?? `node_${skipNodeIdx}`;
    } else if (isPlaceInset && placementNodeIdx !== null) {
      // Name from the placed instance's own skeleton (a project can hold
      // several); the active skeleton is the fallback.
      const placeSkeleton = selectedInstance?.skeleton ?? skeleton;
      labelName =
        placeSkeleton?.nodes[placementNodeIdx]?.name ?? `node_${placementNodeIdx}`;
    } else if (isHoldInset && hoveredNode) {
      const hoverSkeleton =
        labeledFrame?.instances[hoveredNode.instanceIdx]?.skeleton ?? skeleton;
      labelName =
        hoverSkeleton?.nodes[hoveredNode.nodeIdx]?.name ??
        `node_${hoveredNode.nodeIdx}`;
    }

    // Which frame the loupe shows: red for earlier, blue for later.
    if (loupeActive) {
      // On the current frame, also say when a chosen side has no frames (at
      // the start or end of the video), or the loop looks like it's broken.
      let text = offsetLabel(loupeFrame ? loupeOffset : 0);
      if (!loupeFrame) {
        const directions = { earlier: neighborFramesEarlier, later: neighborFramesLater };
        const center = frameBitmapIdxRef.current ?? frameIdx;
        const indices = neighborFrameIndices(center, temporalWindow, video?.shape?.[0] ?? null, directions);
        const note = missingSideNote(
          directions,
          indices.some((i) => i < center),
          indices.some((i) => i > center)
        );
        if (note) text = `${text} \u00b7 ${note}`;
      }
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      const boxWidth = ctx.measureText(text).width + 12;
      const boxHeight = 16;
      const boxX = (INSET_SIZE - boxWidth) / 2;
      const boxY = INSET_SIZE - boxHeight - 6;
      const tint = !loupeFrame ? null : loupeOffset < 0 ? PAST_TINT : FUTURE_TINT;
      ctx.fillStyle = tint ? `rgb(${tint[0]}, ${tint[1]}, ${tint[2]})` : "rgba(0, 0, 0, 0.6)";
      ctx.beginPath();
      ctx.roundRect(boxX, boxY, boxWidth, boxHeight, 4);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, INSET_SIZE / 2, boxY + boxHeight / 2);
    }

    if (labelName) {
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      const paddingX = 6;
      const boxHeight = 16;
      const boxWidth = ctx.measureText(labelName).width + paddingX * 2;
      const boxX = (INSET_SIZE - boxWidth) / 2;
      const boxY = 6;
      const radius = 4;

      ctx.beginPath();
      ctx.moveTo(boxX + radius, boxY);
      ctx.arcTo(boxX + boxWidth, boxY, boxX + boxWidth, boxY + boxHeight, radius);
      ctx.arcTo(boxX + boxWidth, boxY + boxHeight, boxX, boxY + boxHeight, radius);
      ctx.arcTo(boxX, boxY + boxHeight, boxX, boxY, radius);
      ctx.arcTo(boxX, boxY, boxX + boxWidth, boxY, radius);
      ctx.closePath();
      // Highlighted (accent-orange) pill, matching the app's primary accent
      // color, so the label pops against the video frame behind it.
      ctx.fillStyle = "#f97316";
      ctx.fill();

      ctx.fillStyle = "#1c1006";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(labelName, INSET_SIZE / 2, boxY + boxHeight / 2);
    }
  }, [
    interactionMode,
    dragNodeInfo,
    overlayVersion,
    bitmapVersion,
    isPlacingNodes,
    isShiftHeld,
    INSET_SIZE,
    INSET_ZOOM,
    zoom,
    skeleton,
    selectedInstance,
    labeledFrame,
    placementNodeIdx,
    hoveredNode,
    showInset,
    loupeActive,
    loupeOffset,
    neighborPoses,
    neighborFramesEarlier,
    neighborFramesLater,
    temporalWindow,
    frameIdx,
    video,
  ]);

  // Fit view to instances when 'fit' is enabled and frame/labels change
  // Only re-fit when fit is toggled on or the labeled frame changes,
  // not on container resize or other incidental triggers.
  useEffect(() => {
    if (!fit || !labeledFrame) return;
    const [cw, ch] = containerSize;
    if (cw === 0 || ch === 0) return;
    const [fw, fh] = frameDims;
    if (fw === 0 || fh === 0) return;

    const instances = renderedInstancesRef.current;
    const allNodes = instances.flatMap((inst) =>
      inst.nodes.filter((n) => n.visible)
    );
    if (allNodes.length === 0) return;

    const xs = allNodes.map((n) => n.x);
    const ys = allNodes.map((n) => n.y);
    const pad = 50;
    const minX = Math.min(...xs) - pad;
    const maxX = Math.max(...xs) + pad;
    const minY = Math.min(...ys) - pad;
    const maxY = Math.max(...ys) + pad;

    const bboxW = maxX - minX;
    const bboxH = maxY - minY;
    if (bboxW <= 0 || bboxH <= 0) return;

    // Zoom relative to baseScale so bbox fills the container
    const newZoom = Math.min(cw / (bboxW * baseScale), ch / (bboxH * baseScale), 10);

    // Center the bounding box
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const newPanX = cw / 2 - offsetX - centerX * baseScale * newZoom;
    const newPanY = ch / 2 - offsetY - centerY * baseScale * newZoom;

    viewRef.current = { zoom: newZoom, panX: newPanX, panY: newPanY };
    setZoom(newZoom);
    setPanX(newPanX);
    setPanY(newPanY);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fit, labeledFrame]);

  // Fit view to selected instance (one-shot action): zooms and pans so the
  // selected instance's visible-node bounding box (+ padding) fills the
  // viewport. Triggered from View ▸ Zoom to Selection, the Shift+Up/Down
  // cycle-instance shortcut, clicking an instance in the Instances panel,
  // and Label QC.
  useEffect(() => {
    if (!fitSelection || !selectedInstance) return;
    // Jumping to another frame and selecting there (Label QC's F) sets this
    // before the new frame's instances render: wait for them, then fit.
    if (!labeledFrame?.instances.includes(selectedInstance)) return;
    // Reset the flag immediately so this is a one-shot action
    useAppStore.getState().set("fitSelection", false);

    // Find the rendered instance matching the selected instance
    const selectedRendered = renderedInstances.find((ri) => ri.isSelected);
    if (!selectedRendered) return;
    applyView(fitPointsView(selectedRendered.nodes.filter((n) => n.visible), canvasFit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitSelection, renderedInstances]);

  // View ▸ Fit View to Selection (toggle): fit on frame change only, never
  // mid-drag (see useFollowSelection).
  useFollowSelection({
    followSelection,
    selectedTrackName: selectedInstance?.track?.name ?? null,
    hasSelection: !!selectedInstance,
    frame: labeledFrame,
    renderedInstances,
    onFit: (ri) => applyView(fitPointsView(ri.nodes.filter((n) => n.visible), canvasFit)),
  });

  // View ▸ Actual Size (1:1): one video pixel per screen pixel. Re-applied when
  // the canvas resizes, since that changes the fit-to-window base scale.
  useEffect(() => {
    if (!actualSize || frameDims[0] === 0 || frameDims[1] === 0) return;
    applyView(actualSizeView(viewRef.current, canvasFit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actualSize, baseScale]);

  // Opening or closing the Label QC Review window resizes the canvas: zoom
  // back to the instance under review.
  useEffect(() => {
    if (useQcStore.getState().reviewOpen && useAppStore.getState().instance)
      useAppStore.getState().set("fitSelection", true);
  }, [containerSize]);

  // Reset the view to default (zoom=1, no pan, fit-frame) on demand. Driven by a
  // one-shot nonce bumped from the toolbar button / 'R' hotkey — mirrors the
  // `fit`/`fitSelection` store-signal pattern (the toolbar/hotkey live
  // outside this component and can't call setZoom/setPan directly). The initial
  // nonce of 0 is skipped so a fresh mount doesn't fire a spurious reset.
  useEffect(() => {
    if (resetViewNonce === 0) return;
    viewRef.current = { zoom: 1, panX: 0, panY: 0 };
    setZoom(1);
    setPanX(0);
    setPanY(0);
    // Restart the double-tap-space zoom cycle from a clean "free" state so the
    // next cycle behaves predictably after an explicit reset.
    zoomMode.current = "free";
    savedFreeView.current = { zoom: 1, panX: 0, panY: 0 };
  }, [resetViewNonce]);

  // Apply a view the user set by hand (Alt+drag zoom box) through
  // `setViewFromUser`, which also turns off zoom modes that would undo it.
  useEffect(() => {
    const view = useAppStore.getState().userView;
    if (userViewNonce === 0 || !view) return;
    viewRef.current = { ...view };
    setZoom(view.zoom);
    setPanX(view.panX);
    setPanY(view.panY);
    zoomMode.current = "free";
  }, [userViewNonce]);

  // Mouse handlers for interaction
  const canvasToScene = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = overlayCanvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      const cx = clientX - rect.left;
      const cy = clientY - rect.top;
      // Convert to rotated scene coordinates
      let sx = (cx - offsetX - panX) / (baseScale * zoom);
      let sy = (cy - offsetY - panY) / (baseScale * zoom);
      // Apply inverse rotation to get frame coordinates
      if (rotation === 90) {
        const fx = sy, fy = fh - sx;
        sx = fx; sy = fy;
      } else if (rotation === 180) {
        sx = fw - sx; sy = fh - sy;
      } else if (rotation === 270) {
        const fx = fw - sy, fy = sx;
        sx = fx; sy = fy;
      }
      return { x: sx, y: sy };
    },
    [zoom, panX, panY, baseScale, offsetX, offsetY, rotation, fw, fh]
  );

  // Inverse of canvasToScene: scene (frame) coords -> client (viewport) pixels.
  const sceneToClient = useCallback(
    (x: number, y: number) => {
      const canvas = overlayCanvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      // Apply forward rotation to get rotated-scene coordinates
      let sx = x, sy = y;
      if (rotation === 90) {
        const fx = fh - sy, fy = sx;
        sx = fx; sy = fy;
      } else if (rotation === 180) {
        sx = fw - sx; sy = fh - sy;
      } else if (rotation === 270) {
        const fx = sy, fy = fw - sx;
        sx = fx; sy = fy;
      }
      const cx = sx * baseScale * zoom + offsetX + panX;
      const cy = sy * baseScale * zoom + offsetY + panY;
      return { x: cx + rect.left, y: cy + rect.top };
    },
    [zoom, panX, panY, baseScale, offsetX, offsetY, rotation, fw, fh]
  );

  // Constrain pan so at least 25% of the video remains visible
  const constrainPan = useCallback(
    (px: number, py: number, z: number) => {
      const [cw, ch] = containerSize;
      if (displayW === 0 || displayH === 0) return { x: px, y: py };
      const scaledW = displayW * baseScale * z;
      const scaledH = displayH * baseScale * z;
      const minVisible = 0.25;
      const minVisibleX = scaledW * minVisible;
      const minVisibleY = scaledH * minVisible;
      const minPX = minVisibleX - scaledW - offsetX;
      const maxPX = cw - minVisibleX - offsetX;
      const minPY = minVisibleY - scaledH - offsetY;
      const maxPY = ch - minVisibleY - offsetY;
      return {
        x: Math.max(minPX, Math.min(maxPX, px)),
        y: Math.max(minPY, Math.min(maxPY, py)),
      };
    },
    [containerSize, frameDims, baseScale, offsetX, offsetY]
  );

  // Auto-exit placement mode when instance is deselected or frame changes
  useEffect(() => {
    if (labelingMode !== "place") return;
    if (!selectedInstance) {
      useAppStore.getState().exitPlacementMode();
      return;
    }
    // Label QC Review picks its own target (the flag's node): keep it while
    // it is unplaced. Otherwise reset to the first unplaced node of the new
    // instance.
    if (useQcStore.getState().reviewOpen) {
      const target = useAppStore.getState().placementNodeIdx;
      const targetXy = target !== null ? selectedInstance.points[target]?.xy : undefined;
      if (targetXy && (isNaN(targetXy[0]) || isNaN(targetXy[1]))) return;
    }
    // Reset placement target to first unplaced node of new instance
    const firstNaN = selectedInstance.points.findIndex(
      (p) => isNaN(p.xy[0]) || isNaN(p.xy[1])
    );
    if (firstNaN === -1) {
      // No unplaced nodes — exit
      useAppStore.getState().exitPlacementMode();
    } else {
      useAppStore.getState().set("placementNodeIdx", firstNaN);
    }
  }, [selectedInstance, frameIdx, labelingMode]);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      // Middle-click panning
      if (e.button === 1) {
        e.preventDefault();
        setIsPanning(true);
        setPanStart({ x: e.clientX - panX, y: e.clientY - panY });
        return;
      }

      if (e.button !== 0) return; // Only left-click for interaction

      // Visual skeleton builder owns left-clicks first, before all normal
      // (pan / place / marquee) logic. Positions live only in `builderPositions`
      // — the scratch skeleton is never inserted into `labels`.
      if (skeletonBuildMode && skeleton) {
        e.preventDefault();
        const p = canvasToScene(e.clientX, e.clientY);
        // Match the existing node hit-test: scene-space threshold + [instances].
        const threshold = (markerSize * 2) / (baseScale * zoom);
        const store = useAppStore.getState();
        const ri =
          builderRI ?? buildBuilderRenderedInstance(skeleton, store.builderPositions);
        if (store.skeletonBuildStage === "place") {
          const hit = hitTestNode([ri], p.x, p.y, threshold);
          if (hit) {
            // Grab an existing node to reposition it.
            builderDragIdxRef.current = hit.nodeIdx;
          } else {
            // Empty space: append a new node and drop it here (source coords).
            commandContext.execute(AddNodeCommand, {
              name: nextBuilderNodeName(skeleton.nodes),
            });
            store.syncBuilderPositions();
            const newIdx = skeleton.nodes.length - 1;
            // Builder positions are scratch image-space coords (never saved), so
            // store `p` directly — no source/crop round-trip (correct on cropped
            // pkg.slp videos too, since builderRI renders in this same space).
            store.setBuilderPosition(newIdx, { x: p.x, y: p.y });
          }
        } else {
          // connect stage: begin a pen stroke from the node under the cursor.
          penActiveRef.current = true;
          penStrokeRef.current = [p];
          penLastRef.current = hitTestNode([ri], p.x, p.y, threshold)?.nodeIdx ?? null;
        }
        return;
      }

      // Anchor-part picker (Training panel): clicking any instance's node
      // resolves the pick with that node's name. A miss is a no-op — stay in
      // pick mode so the user can navigate to a better frame and try again.
      if (pickingAnchor) {
        e.preventDefault();
        const p = canvasToScene(e.clientX, e.clientY);
        const instances = renderedInstancesRef.current;
        const threshold = (markerSize * 2) / (baseScale * zoom);
        const hit = hitTestNode(instances, p.x, p.y, threshold);
        const nodeName = hit ? instances[hit.instanceIdx]?.nodes[hit.nodeIdx]?.name : null;
        if (nodeName) useAppStore.getState().resolveAnchorPick(nodeName);
        return;
      }

      // Multi-instance transpose picker: clicking an instance (by centroid)
      // advances the pick. A miss is a no-op — stay in pick mode. See
      // requestTranspose in trackCommands.ts.
      if (instanceSequencePick) {
        e.preventDefault();
        const p = canvasToScene(e.clientX, e.clientY);
        const instances = renderedInstancesRef.current;
        const threshold = 30 / (baseScale * zoom);
        const instHit = hitTestInstance(instances, p.x, p.y, threshold);
        const lf = useAppStore.getState().labeledFrame;
        if (instHit !== null && lf) {
          useAppStore.getState().pushInstanceSequencePick(lf.instances[instHit]);
        }
        return;
      }

      // A left-click while Space is held means the user is using this Space
      // press to drag/pan, not to tap for the next-suggestion shortcut --
      // suppress that shortcut's jump when Space is released (see
      // spacePanTracking.ts).
      if (isSpaceHeld) spacePanState.draggedWhileHeld = true;

      // Image-features ROI draw mode takes priority: drag to set the crop region.
      if (imageFeatureRoiDrawActive) {
        e.preventDefault();
        const p = canvasToScene(e.clientX, e.clientY);
        setInteractionMode("roi");
        setRoiStart(p);
        setRoiEnd(p);
        return;
      }

      // Cmd/Ctrl+pan-mode+left-click: zoom-drag mode
      if (shouldPan && (isCmdHeld || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        const rect = containerRef.current?.getBoundingClientRect();
        const anchorX = rect ? e.clientX - rect.left - offsetX : 0;
        const anchorY = rect ? e.clientY - rect.top - offsetY : 0;
        setIsZoomDragging(true);
        zoomDragStart.current = {
          clientX: e.clientX, clientY: e.clientY,
          zoom, panX, panY, anchorX, anchorY,
        };
        return;
      }

      const { x, y } = canvasToScene(e.clientX, e.clientY);

      // Bounding boxes (#488): the box tool draws a new box; otherwise a press
      // on a box's border (or the selected box's handles/inside) selects it and
      // starts a move/resize. Nodes win over box borders.
      {
        const st = useAppStore.getState();
        // Mask polygon tool: each click adds a point; a click on the first
        // point, a double-click, or Enter closes the polygon.
        if (st.polygonToolMode && st.labels && st.video) {
          e.preventDefault();
          const p: Pt = [x, y];
          const poly = maskPolygonRef.current;
          if (!poly) {
            setMaskPolygon({ points: [p], cut: e.altKey, add: e.shiftKey });
          } else if (
            e.detail >= 2 ||
            (st.roiShape !== "polyline" && closesPolygon(poly.points, p, 8 / (baseScale * zoom)))
          ) {
            commitMaskPolygonRef.current();
          } else {
            setMaskPolygon({ ...poly, points: [...poly.points, p] });
          }
          setPolygonCursor(p);
          return;
        }
        if (st.bboxDrawMode && st.labels && st.video) {
          e.preventDefault();
          bboxGestureRef.current = { kind: "draw", start: { x, y } };
          setBboxPreview(null);
          return;
        }
        const nodeHit = hitTestNode(
          renderedInstancesRef.current, x, y, (markerSize * 2) / (baseScale * zoom)
        );
        const boxHit = nodeHit
          ? null
          : hitTestBbox(renderedBboxesRef.current, x, y, 6 / (baseScale * zoom), st.selectedBboxIdx);
        if (boxHit) {
          e.preventDefault();
          const rb = renderedBboxesRef.current.find((b) => b.index === boxHit.index)!;
          st.set("selectedBboxIdx", boxHit.index);
          bboxGestureRef.current = {
            kind: "edit",
            start: { x, y },
            index: boxHit.index,
            handle: rb.isRotated ? "move" : boxHit.handle,
            corners: rb.corners,
          };
          return;
        }
        if (st.selectedBboxIdx !== null) st.set("selectedBboxIdx", null);
        // ROIs (drawn over masks; nodes win over both): a press on a vertex
        // selects its ROI and drags the vertex, as in labelroi; a press inside
        // or on an ROI selects it and carries on, as over masks.
        let roiHit: string | null = null;
        if (!nodeHit && renderedRoisRef.current.length > 0) {
          const scale = baseScale * zoom;
          const v = roiVertexAt(renderedRoisRef.current, x, y, 8 / scale, st.selectedRoiKey);
          const rr = v ? renderedRoisRef.current.find((r) => r.key === v.key) : null;
          const at = rr?.rings[v!.ring]?.points[v!.vertex];
          if (v && at) {
            e.preventDefault();
            st.set("selectedRoiKey", v.key);
            if (st.selectedMaskIdx !== null) st.set("selectedMaskIdx", null);
            roiDragRef.current = { ...v, at: [at[0], at[1]], start: [at[0], at[1]] };
            setRoiDrag({ ...v, at: [at[0], at[1]] });
            return;
          }
          roiHit = roiKeyAt(renderedRoisRef.current, x, y, 4 / scale, st.selectedRoiKey);
        }
        if (!nodeHit && roiHit !== st.selectedRoiKey) st.set("selectedRoiKey", roiHit);
        // A press inside a drawn mask selects it (and carries on, so poses and
        // marquee selection still work over masks); elsewhere drops the selection.
        if (roiHit) {
          if (st.selectedMaskIdx !== null) st.set("selectedMaskIdx", null);
        } else if (!nodeHit && renderedMasksRef.current.length > 0 && st.labeledFrame && st.video) {
          const [sx, sy] = toSourceCoords(st.video, x, y);
          const shown = new Set(renderedMasksRef.current.map((m) => m.index));
          const hit = maskIndexAt(st.labeledFrame.masks, sx, sy, st.selectedMaskIdx);
          const next = hit !== null && shown.has(hit) ? hit : null;
          if (next !== st.selectedMaskIdx) st.set("selectedMaskIdx", next);
        } else if (st.selectedMaskIdx !== null && !nodeHit) {
          st.set("selectedMaskIdx", null);
        }
      }

      // In pan mode, check for node hits first so nodes are still draggable
      if (shouldPan && !areaDeleteMode) {
        const instances = renderedInstancesRef.current;
        const nt = (markerSize * 2) / (baseScale * zoom);
        const hit = hitTestNode(
          instances, x, y, nt,
          showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
        );
        if (hit && !instances[hit.instanceIdx]?.isPredicted) {
          // Node hit in pan mode — fall through to normal node drag handling below
        } else if (isZoomBoxGesture(e)) {
          // Alt+drag off a node draws a zoom box in pan mode too (PyQt).
          e.preventDefault();
          setInteractionMode("zoomBox");
          setZoomBox({ x1: x, y1: y, x2: x, y2: y });
          return;
        } else {
          e.preventDefault();
          setIsPanning(true);
          setPanStart({ x: e.clientX - panX, y: e.clientY - panY });
          return;
        }
      }

      // Area-delete mode: start drawing the delete rectangle
      if (areaDeleteMode) {
        e.preventDefault();
        setIsAreaDeleting(true);
        setAreaDeleteStart({ x, y });
        setAreaDeleteEnd({ x, y });
        return;
      }

      const currentInstance = useAppStore.getState().instance;
      shiftHeldOnMouseDown.current = e.shiftKey;

      // Node placement mode: place the target node (with undo snapshot)
      const store = useAppStore.getState();
      if (store.labelingMode === "place" && currentInstance && !("score" in currentInstance)) {
        const targetIdx = store.placementNodeIdx;
        if (targetIdx !== null && targetIdx >= 0 && targetIdx < currentInstance.points.length) {
          // Label QC Review places on a click's release (placeQcReviewNode): a
          // drag pans instead, and a long press does nothing.
          if (useQcStore.getState().reviewOpen) {
            e.preventDefault();
            pendingPlace.current = { clientX: e.clientX, clientY: e.clientY, t: performance.now(), x, y, moved: 0 };
            setIsPanning(true);
            setPanStart({ x: e.clientX - panX, y: e.clientY - panY });
            return;
          }
          commandContext.execute(BeginEdit);
          // Click is in crop-local image space; store back in source coords.
          currentInstance.points[targetIdx].xy = toSourceCoords(
            useAppStore.getState().video,
            x,
            y
          );
          currentInstance.points[targetIdx].visible = true;
          hintIfFirstNodeConfirm(currentInstance.points[targetIdx].complete);
          currentInstance.points[targetIdx].complete = true;
          store.markChanged();
          store.touchFrame();

          // Auto-advance to next unplaced node (search forward, then wrap)
          const pts = currentInstance.points;
          const count = pts.length;
          let nextUnplaced = -1;
          for (let offset = 1; offset < count; offset++) {
            const i = (targetIdx + offset) % count;
            if (isNaN(pts[i].xy[0]) || isNaN(pts[i].xy[1])) {
              nextUnplaced = i;
              break;
            }
          }
          if (nextUnplaced !== -1) {
            store.set("placementNodeIdx", nextUnplaced);
          } else {
            // All nodes placed — exit placement mode.
            store.exitPlacementMode();
          }

          store.bumpOverlayVersion();
          return;
        }
      }

      const instances = renderedInstancesRef.current;
      const nodeThreshold = (markerSize * 2) / (baseScale * zoom);
      const instanceThreshold = 30 / (baseScale * zoom);

      // Ctrl+click-and-drag on a user instance clones it and immediately
      // starts dragging the copy, mirroring PyQt SLEAP's
      // QtInstance.mousePressEvent (Ctrl+click -> duplicate_instance()).
      // Returns true (and starts the drag) if `hitInstanceIdx` was a
      // ctrl-clicked, non-predicted instance; false otherwise, so callers can
      // fall through to their normal hit-handling.
      const tryBeginDuplicateDrag = (hitInstanceIdx: number): boolean => {
        if (!e.ctrlKey || instances[hitInstanceIdx]?.isPredicted) return false;
        const lf = useAppStore.getState().labeledFrame;
        const sourceInstance = lf?.instances[hitInstanceIdx];
        if (!lf || !sourceInstance) return false;

        commandContext.execute(DuplicateInstance, { instance: sourceInstance });
        const newInstance = useAppStore.getState().instance;
        const newLf = useAppStore.getState().labeledFrame;
        if (!newInstance || !newLf) return false;
        const newIdx = newLf.instances.indexOf(newInstance);

        const keys = new Set<string>();
        newInstance.points.forEach((p, pIdx) => {
          if (!isNaN(p.xy[0]) && !isNaN(p.xy[1])) {
            keys.add(makeNodeKey(newIdx, pIdx));
            // Dragging the clone into place is a deliberate confirm of each
            // point, same as a plain single-node click/drag — previously
            // these silently kept whatever `complete` they inherited from
            // the source instance (clonePoints copies it verbatim), so a
            // clone of an unconfirmed instance stayed red even after being
            // positioned.
            hintIfFirstNodeConfirm(p.complete);
            p.complete = true;
          }
        });
        setSelectedNodes(keys);
        setDragNodeInfo({ instanceIdx: newIdx, nodeIdx: 0 });
        setIsDragging(true);
        setInteractionMode("dragging");
        lastDragPos.current = { x, y };
        dragStartClient.current = { clientX: e.clientX, clientY: e.clientY };
        useAppStore.getState().bumpOverlayVersion();
        return true;
      };

      // Try to hit a node first (marker or, if shown, its name label)
      const nodeHit = hitTestNode(
        instances, x, y, nodeThreshold,
        showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
      );
      // Compare Model Predictions: Alt+click on a model's node picks that pose
      // for Accept. Plain clicks stay with the project's instances, predictions
      // included (see canvasActions.ts for the routing).
      if (e.altKey) {
        const ovHit = hitModelPose(x, y, nodeThreshold);
        const projectHit = nodeHit ? (instances[nodeHit.instanceIdx]?.isPredicted ? "predicted" : "user") : null;
        if (ovHit && modelClickRoute(e, true, projectHit) === "model") {
          pickModelPose(modelOverlayRef.current.layers, ovHit.layer, ovHit.pose);
          return;
        }
      }
      if (useModelOverlayStore.getState().selected) useModelOverlayStore.getState().setSelected(null);

      if (nodeHit) {
        if (tryBeginDuplicateDrag(nodeHit.instanceIdx)) return;
        const key = makeNodeKey(nodeHit.instanceIdx, nodeHit.nodeIdx);
        const lf = useAppStore.getState().labeledFrame;

        const clickAction = nodeClickAction(e);
        if (clickAction === "toggle-selection") {
          // Alt+Shift+click: toggle node in selection (was Shift+click, which
          // went back to legacy SLEAP's "mark instance complete" below).
          setSelectedNodes((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
          });
          if (lf) useAppStore.getState().setInstance(lf.instances[nodeHit.instanceIdx]);
          return;
        }

        if (clickAction === "mark-instance-complete") {
          // Shift+click: mark every node of the instance complete, as legacy
          // SLEAP does (QtNode.mousePressEvent with Shift). No drag.
          const clicked = lf?.instances[nodeHit.instanceIdx];
          if (clicked) {
            useAppStore.getState().setInstance(clicked);
            if (!instances[nodeHit.instanceIdx]?.isPredicted) {
              commandContext.execute(MarkInstanceComplete, { instance: clicked });
            }
          }
          return;
        }

        // No shift: check if node is already selected
        const alreadySelected = selectedNodes.has(key);
        if (!alreadySelected) {
          setSelectedNodes(new Set([key]));
        }

        if (lf) useAppStore.getState().setInstance(lf.instances[nodeHit.instanceIdx]);

        // Start dragging if it's a user instance
        const inst = instances[nodeHit.instanceIdx];
        if (!inst.isPredicted) {
          commandContext.execute(BeginEdit);
          // Clicking a node marks it "complete" (confirmed by the user), same
          // as PyQt SLEAP's QtNode.mousePressEvent -- turns its label green.
          // When this click is the start of a GROUP drag (e.g. after
          // Shift+A selected every node in the instance), every
          // selected node moves together via handleMouseMove's group-drag
          // branch -- mark all of them confirmed, not just the one clicked,
          // or the others would keep moving while staying red. `selectedNodes`
          // (the pre-click set) is the right source here when the clicked key
          // was already in it; `setSelectedNodes` above hasn't landed yet for
          // a fresh single-node click, so fall back to just `key` then.
          const workingKeys = alreadySelected ? selectedNodes : new Set([key]);
          for (const wKey of workingKeys) {
            const { instanceIdx: wInstIdx, nodeIdx: wNodeIdx } = parseNodeKey(wKey);
            const wPoint = lf?.instances[wInstIdx]?.points[wNodeIdx];
            if (wPoint) {
              hintIfFirstNodeConfirm(wPoint.complete);
              wPoint.complete = true;
            }
          }
          setDragNodeInfo(nodeHit);
          setIsDragging(true);
          setInteractionMode("dragging");
          lastDragPos.current = { x, y };
          dragStartClient.current = { clientX: e.clientX, clientY: e.clientY };
          useAppStore.getState().markChanged();
          useAppStore.getState().touchFrame();
          useAppStore.getState().bumpOverlayVersion();
        }
        return;
      }

      // Try to hit an instance (by centroid)
      const instHit = hitTestInstance(instances, x, y, instanceThreshold);
      if (instHit !== null) {
        if (tryBeginDuplicateDrag(instHit)) return;
        const lf = useAppStore.getState().labeledFrame;
        if (lf) {
          useAppStore.getState().setInstance(lf.instances[instHit]);
          // Select all nodes in this instance
          const inst = instances[instHit];
          const keys = new Set<string>();
          inst.nodes.forEach((n, nIdx) => {
            if (n.visible) keys.add(makeNodeKey(instHit, nIdx));
          });
          if (e.shiftKey) {
            setSelectedNodes((prev) => new Set([...prev, ...keys]));
          } else {
            setSelectedNodes(keys);
          }
        }
        return;
      }

      // No hit + Alt: draw a zoom box (PyQt SLEAP's Alt+drag zoom). Alt+drag
      // on a node still moves the whole instance (handled above).
      if (isZoomBoxGesture(e)) {
        setInteractionMode("zoomBox");
        setZoomBox({ x1: x, y1: y, x2: x, y2: y });
        return;
      }

      // No hit: start marquee or deselect
      if (!e.shiftKey) {
        setSelectedNodes(new Set());
        const store = useAppStore.getState();
        hintIfPredictionsRemain(store.instance, store.labeledFrame);
        store.setInstance(null);
      }
      setInteractionMode("marquee");
      setMarqueeStart({ x, y });
      setMarqueeEnd({ x, y });
    },
    [canvasToScene, markerSize, nodeLabelSize, showLabels, panX, panY, zoom, baseScale, shouldPan, isCmdHeld, isSpaceHeld, offsetX, offsetY, selectedNodes, areaDeleteMode, imageFeatureRoiDrawActive, skeletonBuildMode, skeleton, builderRI, pickingAnchor, instanceSequencePick, hitModelPose, setMaskPolygon]
  );

  // Node-drag perf (#329): coalesce the overlay redraw to one per frame and
  // commit the edit once on mouse-up (see handleMouseMove/Up).
  const dragRafRef = useRef<number | null>(null);
  const dragMovedRef = useRef(false);
  useEffect(
    () => () => {
      if (dragRafRef.current != null) cancelAnimationFrame(dragRafRef.current);
      setLabelsAutosaveInteracting(false);
    },
    []
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      // Skeleton builder owns the move gesture in build mode (no fall-through to
      // pan/marquee/hover). Refs hold transient state; redraws via overlayVersion.
      if (skeletonBuildMode && skeleton) {
        const store = useAppStore.getState();
        const p = canvasToScene(e.clientX, e.clientY);
        const threshold = (markerSize * 2) / (baseScale * zoom);
        // place: drag a grabbed node to reposition it (source coords).
        if (store.skeletonBuildStage === "place" && builderDragIdxRef.current !== null) {
          // Scratch image-space coords (never saved) — store `p` directly, no
          // source/crop round-trip (keeps the node under the cursor on cropped
          // videos too).
          store.setBuilderPosition(builderDragIdxRef.current, { x: p.x, y: p.y });
          return;
        }
        // connect: extend the pen and emit an edge for each freshly-crossed node.
        if (store.skeletonBuildStage === "connect" && penActiveRef.current) {
          const stroke = penStrokeRef.current;
          const prev = stroke[stroke.length - 1] ?? p;
          stroke.push(p);
          // Same scene-space threshold as hit-testing so a fast stroke can't skip
          // a small node between move samples (segment test, not point sampling).
          const crossed = nodesCrossedBySegment(
            store.builderPositions,
            threshold,
            prev,
            p
          );
          for (const n of crossed) {
            const last = penLastRef.current;
            if (n === last) continue;
            if (
              last !== null &&
              isValidEdgeSelection(
                skeleton.nodes,
                skeleton.edges,
                skeleton.nodes[last].name,
                skeleton.nodes[n].name
              )
            ) {
              commandContext.execute(AddEdgeCommand, {
                srcName: skeleton.nodes[last].name,
                dstName: skeleton.nodes[n].name,
              });
            }
            penLastRef.current = n;
          }
          store.bumpOverlayVersion();
          return;
        }
        // idle: highlight the builder node under the cursor.
        const ri =
          builderRI ?? buildBuilderRenderedInstance(skeleton, store.builderPositions);
        const hit = hitTestNode([ri], p.x, p.y, threshold);
        const nextHover = hit ? hit.nodeIdx : null;
        if (nextHover !== builderHoverIdxRef.current) {
          builderHoverIdxRef.current = nextHover;
          store.bumpOverlayVersion();
        }
        return;
      }

      // Handle zoom-drag (Cmd+Space+drag)
      if (isZoomDragging && zoomDragStart.current) {
        const start = zoomDragStart.current;
        const dx = e.clientX - start.clientX;
        const dy = e.clientY - start.clientY;
        // Drag right/down = zoom in, drag left/up = zoom out
        const dragDistance = dx - dy;
        const sensitivity = 0.005;
        const newZoom = Math.max(0.1, Math.min(50, start.zoom * Math.exp(dragDistance * sensitivity)));

        // Keep zoom centered on the initial click point
        const ratio = newZoom / start.zoom;
        const newPanX = start.anchorX - (start.anchorX - start.panX) * ratio;
        const newPanY = start.anchorY - (start.anchorY - start.panY) * ratio;

        viewRef.current = { zoom: newZoom, panX: newPanX, panY: newPanY };
        setZoom(newZoom);
        setPanX(newPanX);
        setPanY(newPanY);
        return;
      }

      // Handle panning
      if (isPanning) {
        // A placement press only pans once it moves past the click threshold.
        const pend = pendingPlace.current;
        if (pend) {
          pend.moved = Math.max(pend.moved, Math.hypot(e.clientX - pend.clientX, e.clientY - pend.clientY));
          if (pend.moved <= PLACE_CLICK_MAX_MOVE_PX) return;
        }
        const rawPx = e.clientX - panStart.x;
        const rawPy = e.clientY - panStart.y;
        const constrained = constrainPan(rawPx, rawPy, zoom);
        viewRef.current.panX = constrained.x;
        viewRef.current.panY = constrained.y;
        setPanX(constrained.x);
        setPanY(constrained.y);
        return;
      }

      // Polygon tool: the rubber-band edge follows the cursor.
      if (maskPolygonRef.current) {
        const p = canvasToScene(e.clientX, e.clientY);
        setPolygonCursor([p.x, p.y]);
      }

      // ROI vertex drag: the vertex follows the cursor, its coordinates shown.
      const vdrag = roiDragRef.current;
      if (vdrag) {
        const p = canvasToScene(e.clientX, e.clientY);
        roiDragRef.current = { ...vdrag, at: [p.x, p.y] };
        setRoiDrag({ key: vdrag.key, ring: vdrag.ring, vertex: vdrag.vertex, at: [p.x, p.y] });
        showVertexTip(e.clientX, e.clientY, p.x, p.y);
        return;
      }

      // Bounding boxes: update the live outline of a draw / move / resize.
      const boxGesture = bboxGestureRef.current;
      if (boxGesture) {
        const p = canvasToScene(e.clientX, e.clientY);
        if (boxGesture.kind === "draw") {
          const r = rectFromPoints(boxGesture.start, p);
          setBboxPreview([[r.x1, r.y1], [r.x2, r.y1], [r.x2, r.y2], [r.x1, r.y2]]);
        } else {
          const dx = p.x - boxGesture.start.x;
          const dy = p.y - boxGesture.start.y;
          if (boxGesture.handle === "move") {
            setBboxPreview(boxGesture.corners.map(([cx, cy]) => [cx + dx, cy + dy] as [number, number]));
          } else {
            const r = dragRect(rectOfCorners(boxGesture.corners), boxGesture.handle, dx, dy);
            setBboxPreview([[r.x1, r.y1], [r.x2, r.y1], [r.x2, r.y2], [r.x1, r.y2]]);
          }
        }
        return;
      }
      // Hovering a box: show the move/resize cursor for what a press would grab.
      if (!isDragging && !isPanning) {
        const st = useAppStore.getState();
        // An ROI vertex under the pointer: grow it, show its coordinates, and
        // a move cursor (a press drags it; a right-click removes it).
        const vp = renderedRoisRef.current.length > 0 && !st.bboxDrawMode && !st.polygonToolMode
          ? canvasToScene(e.clientX, e.clientY)
          : null;
        const vhit = vp ? roiVertexAt(renderedRoisRef.current, vp.x, vp.y, 8 / (baseScale * zoom), st.selectedRoiKey) : null;
        const hadVertex = roiHoverVertexRef.current !== null;
        setRoiHoverVertex(vhit);
        if (vhit) {
          const at = renderedRoisRef.current.find((r) => r.key === vhit.key)?.rings[vhit.ring]?.points[vhit.vertex];
          if (at) showVertexTip(e.clientX, e.clientY, at[0], at[1]);
        } else if (hadVertex) {
          setVertexTip(null);
        }
        if (st.bboxDrawMode || st.polygonToolMode) {
          if (bboxHoverCursor !== "crosshair") setBboxHoverCursor("crosshair");
        } else if (vhit) {
          if (bboxHoverCursor !== "move") setBboxHoverCursor("move");
        } else if (renderedBboxesRef.current.length > 0) {
          const p = canvasToScene(e.clientX, e.clientY);
          const hit = hitTestBbox(renderedBboxesRef.current, p.x, p.y, 6 / (baseScale * zoom), st.selectedBboxIdx);
          const cursor = hit ? handleCursor(hit.handle) : null;
          if (cursor !== bboxHoverCursor) setBboxHoverCursor(cursor);
        } else if (bboxHoverCursor !== null) {
          setBboxHoverCursor(null);
        }
      }

      // Area-delete mode: update end point
      if (isAreaDeleting && areaDeleteStart) {
        const { x, y } = canvasToScene(e.clientX, e.clientY);
        setAreaDeleteEnd({ x, y });
        useAppStore.getState().bumpOverlayVersion();
        return;
      }

      // ROI-draw mode: update the region rubber-band.
      if (interactionMode === "roi") {
        setRoiEnd(canvasToScene(e.clientX, e.clientY));
        useAppStore.getState().bumpOverlayVersion();
        return;
      }

      // Zoom box: update the corner under the pointer.
      if (interactionMode === "zoomBox") {
        const { x, y } = canvasToScene(e.clientX, e.clientY);
        setZoomBox((box) => (box ? { ...box, x2: x, y2: y } : box));
        return;
      }

      // Marquee mode: update end point
      if (interactionMode === "marquee") {
        const { x, y } = canvasToScene(e.clientX, e.clientY);
        setMarqueeEnd({ x, y });
        useAppStore.getState().bumpOverlayVersion();
        return;
      }

      // Dragging mode: group drag selected nodes
      if (interactionMode === "dragging" && isDragging && dragNodeInfo) {
        const { x, y } = canvasToScene(e.clientX, e.clientY);
        const lf = useAppStore.getState().labeledFrame;
        if (!lf) return;

        const prev = lastDragPos.current;
        if (!prev) {
          lastDragPos.current = { x, y };
          return;
        }

        const dx = x - prev.x;
        const dy = y - prev.y;

        if (e.altKey && selectedNodes.size === 0) {
          // Alt+Drag with no selection: move entire instance
          const instance = lf.instances[dragNodeInfo.instanceIdx];
          if (instance) {
            for (const point of instance.points) {
              if (!isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
                point.xy = [point.xy[0] + dx, point.xy[1] + dy];
              }
            }
          }
        } else if (selectedNodes.size > 1 || e.altKey) {
          // Group drag: move all selected nodes by delta
          for (const key of selectedNodes) {
            const { instanceIdx, nodeIdx } = parseNodeKey(key);
            const inst = lf.instances[instanceIdx];
            if (!inst) continue;
            const point = inst.points[nodeIdx];
            if (point && !isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
              point.xy = [point.xy[0] + dx, point.xy[1] + dy];
            }
          }
        } else {
          // Single node drag. Visibility is untouched -- matches PyQt SLEAP's
          // QtNode.updatePoint(), which only updates x/y on drag; visibility
          // only changes via the explicit toggle action.
          const instance = lf.instances[dragNodeInfo.instanceIdx];
          const point = instance?.points[dragNodeInfo.nodeIdx];
          if (point) {
            // Drag position is crop-local; store back in source coords.
            point.xy = toSourceCoords(useAppStore.getState().video, x, y);
          }
        }

        // Pin the hover tooltip ONCE (at drag-start position). It was set every
        // move, which re-rendered VideoPlayer and re-ran the overlay effect
        // (hoveredNode is a dep) on top of the redraw below — pure per-move waste
        // since the pin never changes during the gesture.
        if (!dragMovedRef.current) {
          setHoveredNode({
            instanceIdx: dragNodeInfo.instanceIdx,
            nodeIdx: dragNodeInfo.nodeIdx,
            clientX: dragStartClient.current?.clientX ?? e.clientX,
            clientY: dragStartClient.current?.clientY ?? e.clientY,
          });
          dragMovedRef.current = true;
          // Suspend autosave for the gesture so a drag longer than the debounce
          // can't trigger a mid-drag project serialization (#329).
          setLabelsAutosaveInteracting(true);
        }

        lastDragPos.current = { x, y };
        // Coalesce the (potentially O(instances×nodes)) overlay rebuild to at
        // most one per animation frame — a high-Hz pointer otherwise rebuilds on
        // every event. markChanged/touchFrame are deferred to mouse-up so the
        // ~10 editSeq/frame-stack subscribers don't re-render per move and
        // autosave can't serialize the whole project mid-drag (#329).
        if (dragRafRef.current == null) {
          dragRafRef.current = requestAnimationFrame(() => {
            dragRafRef.current = null;
            useAppStore.getState().bumpOverlayVersion();
          });
        }
        return;
      }

      // Idle mode: hover detection
      const { x, y } = canvasToScene(e.clientX, e.clientY);
      cursorScene.current = { x, y };

      // Bump overlay version to update inset on every move
      if (isPlacingNodes || isShiftHeld) {
        useAppStore.getState().bumpOverlayVersion();
      }

      const instances = renderedInstancesRef.current;
      const nodeThreshold = (markerSize * 2) / (baseScale * zoom);
      const hit = hitTestNode(
        instances, x, y, nodeThreshold,
        showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
      );

      if (hit) {
        // Hover no longer bumps overlayVersion: that fanned a re-render storm to
        // ~6 unrelated subscribers (Seekbar/MenuBar/TrainingPanel/…). The overlay
        // effect already redraws the hover highlight via its `hoveredNode` dep,
        // and geometry is memoized, so this repaints from cache — no rebuild.
        setHoveredNode({
          instanceIdx: hit.instanceIdx,
          nodeIdx: hit.nodeIdx,
          clientX: e.clientX,
          clientY: e.clientY,
        });
        if (hoveredInstanceIdx) setHoveredInstanceIdx(null);
        if (useModelOverlayUiStore.getState().hover) useModelOverlayUiStore.getState().setHover(null);
      } else {
        if (hoveredNode) {
          setHoveredNode(null);
        }
        // #346: not on a node, but maybe still on the instance's body — same
        // centroid-distance test used for click-to-select (instanceThreshold
        // elsewhere in this file).
        const instanceThreshold = 30 / (baseScale * zoom);
        const instHit = hitTestInstance(instances, x, y, instanceThreshold);
        // Compare Model Predictions: a model's node beats a project body; a
        // project body beats a model's body (project nodes win above).
        const modelHit = hoverModelPose(x, y, nodeThreshold, instanceThreshold, e.clientX, e.clientY);
        const ui = useModelOverlayUiStore.getState();
        if (modelHit && (modelHit.node !== null || instHit === null)) {
          ui.setHover(modelHit);
          if (hoveredInstanceIdx) setHoveredInstanceIdx(null);
        } else {
          if (ui.hover) ui.setHover(null);
          if (instHit !== null) {
            setHoveredInstanceIdx({ idx: instHit, clientX: e.clientX, clientY: e.clientY });
          } else if (hoveredInstanceIdx) {
            setHoveredInstanceIdx(null);
          }
        }
      }
    },
    [bboxHoverCursor, isDragging, isPanning, isZoomDragging, dragNodeInfo, canvasToScene, panStart, constrainPan, zoom, baseScale, interactionMode, selectedNodes, markerSize, nodeLabelSize, showLabels, hoveredNode, hoveredInstanceIdx, offsetX, offsetY, isPlacingNodes, isShiftHeld, isAreaDeleting, areaDeleteStart, skeletonBuildMode, skeleton, builderRI, hoverModelPose, showVertexTip, setRoiHoverVertex]
  );

  const handleMouseUp = useCallback(() => {
    // Skeleton builder: end any place-drag or connect-pen gesture.
    if (useAppStore.getState().skeletonBuildMode) {
      builderDragIdxRef.current = null;
      penActiveRef.current = false;
      penStrokeRef.current = [];
      penLastRef.current = null;
      useAppStore.getState().bumpOverlayVersion();
      return;
    }

    // Label QC Review placement: a click (not a drag or long press) places the node.
    const pend = pendingPlace.current;
    pendingPlace.current = null;
    if (pend && isPlacementClick(pend.moved, performance.now() - pend.t)) placeQcReviewNode(pend.x, pend.y);

    // ROI vertex drag: commit the move as one undo step (a click just selects).
    const vdrag = roiDragRef.current;
    if (vdrag) {
      roiDragRef.current = null;
      setRoiDrag(null);
      setVertexTip(null);
      const st = useAppStore.getState();
      const rr = renderedRoisRef.current.find((r) => r.key === vdrag.key);
      if (!st.video || !rr) return;
      if (Math.hypot(vdrag.at[0] - vdrag.start[0], vdrag.at[1] - vdrag.start[1]) < 0.5) return;
      const geometry = moveVertex(
        rr.roi.geometry,
        vdrag.ring,
        vdrag.vertex,
        toSourceCoords(st.video, vdrag.at[0], vdrag.at[1]) as Pt,
      );
      if (geometry) commandContext.execute(SetRoiGeometry, { key: vdrag.key, geometry });
      return;
    }

    // Bounding boxes: commit a draw / move / resize as one undo step.
    const boxGesture = bboxGestureRef.current;
    if (boxGesture) {
      bboxGestureRef.current = null;
      const preview = bboxPreview;
      setBboxPreview(null);
      const st = useAppStore.getState();
      if (!preview || !st.video) return;
      const r = rectOfCorners(preview);
      const [sx1, sy1] = toSourceCoords(st.video, r.x1, r.y1);
      const [sx2, sy2] = toSourceCoords(st.video, r.x2, r.y2);
      if (boxGesture.kind === "draw") {
        if (r.x2 - r.x1 < MIN_BBOX_SIZE || r.y2 - r.y1 < MIN_BBOX_SIZE) return;
        // Link the box to the pose instance it encloses, if exactly one does.
        const inside = (st.labeledFrame?.instances ?? []).filter((inst) =>
          instanceInsideRect(inst, { x1: sx1, y1: sy1, x2: sx2, y2: sy2 })
        );
        commandContext.execute(AddBbox, {
          x1: sx1, y1: sy1, x2: sx2, y2: sy2,
          instance: inside.length === 1 ? inside[0] : null,
        });
        return;
      }
      const box = st.labeledFrame?.bboxes[boxGesture.index];
      if (!box) return;
      const orig = rectOfCorners(boxGesture.corners);
      const dx = r.x1 - orig.x1;
      const dy = r.y1 - orig.y1;
      if (boxGesture.handle === "move") {
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return; // a click just selects
        commandContext.execute(SetBboxGeometry, {
          index: boxGesture.index,
          x1: box.x1 + dx, y1: box.y1 + dy, x2: box.x2 + dx, y2: box.y2 + dy,
        });
      } else {
        if (r.x2 - r.x1 < MIN_BBOX_SIZE || r.y2 - r.y1 < MIN_BBOX_SIZE) return;
        commandContext.execute(SetBboxGeometry, { index: boxGesture.index, x1: sx1, y1: sy1, x2: sx2, y2: sy2 });
      }
      return;
    }

    // Area-delete mode: execute the delete command
    if (isAreaDeleting && areaDeleteStart && areaDeleteEnd) {
      // Require minimum drag distance (5px in scene coords) to avoid accidental deletes
      const dx = Math.abs(areaDeleteEnd.x - areaDeleteStart.x);
      const dy = Math.abs(areaDeleteEnd.y - areaDeleteStart.y);
      if (dx > 5 && dy > 5) {
        // The box applies to every frame of the current video (as in PyQt),
        // so say how many predictions that is and ask first.
        const box = {
          x1: areaDeleteStart.x,
          y1: areaDeleteStart.y,
          x2: areaDeleteEnd.x,
          y2: areaDeleteEnd.y,
        };
        const { labels: lbls, video: vid } = useAppStore.getState();
        const count = lbls && vid ? predictionsInArea(lbls, vid, box).length : 0;
        if (count === 0) {
          toast.info("No predictions in this video lie inside the selected area.");
        } else {
          void confirmDialog({
            title: "Delete predictions from area",
            message: `There are ${count} predicted instances inside this area, across every frame of this video, which would be deleted. Delete them?`,
            confirmLabel: "Delete",
            destructive: true,
          }).then((ok) => {
            if (ok) commandContext.execute(DeletePredictionsByArea, box);
          });
        }
      }
      setIsAreaDeleting(false);
      setAreaDeleteStart(null);
      setAreaDeleteEnd(null);
      useAppStore.getState().set("areaDeleteMode", false);
      useAppStore.getState().bumpOverlayVersion();
      return;
    }

    if (isZoomDragging) {
      setIsZoomDragging(false);
      zoomDragStart.current = null;
      return;
    }

    if (isPanning) {
      setIsPanning(false);
    }

    if (interactionMode === "roi" && roiStart && roiEnd) {
      const x = Math.min(roiStart.x, roiEnd.x);
      const y = Math.min(roiStart.y, roiEnd.y);
      const width = Math.abs(roiEnd.x - roiStart.x);
      const height = Math.abs(roiEnd.y - roiStart.y);
      const currentVideo = useAppStore.getState().video;
      // Ignore an accidental click / tiny drag (preserve any existing region).
      if (currentVideo && width > 2 && height > 2) {
        setImageFeatureRoi(currentVideo, { x, y, width, height });
        // One-shot: exit draw-mode once a region is committed so the canvas is
        // immediately usable again (labeling/panning). The rectangle stays
        // visible (painted from the persisted region) and is cleared only when
        // the Image Features view is left.
        useAppStore.getState().setImageFeatureRoiDrawActive(false);
      }
      setRoiStart(null);
      setRoiEnd(null);
      setInteractionMode("idle");
      useAppStore.getState().bumpOverlayVersion();
      return;
    }

    // Zoom box: zoom so the drawn box fills the view; a click or a sliver of a
    // box does nothing (PyQt ignores an empty rectangle too).
    if (interactionMode === "zoomBox") {
      if (zoomBox) {
        const a = frameToRotated(zoomBox.x1, zoomBox.y1, rotation, fw, fh);
        const b = frameToRotated(zoomBox.x2, zoomBox.y2, rotation, fw, fh);
        const rect = { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
        const view = isZoomBoxTooSmall(rect, baseScale * zoom)
          ? null
          : viewForZoomRect(rect, containerSize[0], containerSize[1], baseScale, offsetX, offsetY);
        if (view) useAppStore.getState().setViewFromUser(view);
      }
      setZoomBox(null);
      setInteractionMode("idle");
      return;
    }

    if (interactionMode === "marquee" && marqueeStart && marqueeEnd) {
      const instances = renderedInstancesRef.current;
      const newSelection = nodesInRect(instances, marqueeStart.x, marqueeStart.y, marqueeEnd.x, marqueeEnd.y);
      if (shiftHeldOnMouseDown.current) {
        setSelectedNodes((prev) => new Set([...prev, ...newSelection]));
      } else {
        setSelectedNodes(newSelection);
      }
      setMarqueeStart(null);
      setMarqueeEnd(null);
      setInteractionMode("idle");
      useAppStore.getState().bumpOverlayVersion();
      return;
    }

    if (interactionMode === "dragging" || isDragging) {
      setIsDragging(false);
      setDragNodeInfo(null);
      lastDragPos.current = null;
      dragStartClient.current = null;
      setInteractionMode("idle");
      setLabelsAutosaveInteracting(false);
      // Flush the coalesced redraw and commit the gesture's edit ONCE (deferred
      // from per-move). markChanged here arms autosave a single time, after the
      // gesture — never mid-drag (#329).
      if (dragRafRef.current != null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      if (dragMovedRef.current) {
        dragMovedRef.current = false;
        const s = useAppStore.getState();
        s.markChanged();
        s.touchFrame();
        s.bumpOverlayVersion();
      }
    }
  }, [bboxPreview, isDragging, isPanning, isZoomDragging, interactionMode, marqueeStart, marqueeEnd, zoomBox, rotation, fw, fh, baseScale, zoom, containerSize, offsetX, offsetY, isAreaDeleting, areaDeleteStart, areaDeleteEnd, roiStart, roiEnd, setImageFeatureRoi]);

  // Zoom with mouse wheel (towards pointer), Alt+Scroll for rotation
  // Use native event listener with { passive: false } so preventDefault() works
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();

      // Alt+Scroll: rotate selected instance
      if (e.altKey) {
        const currentInstance = useAppStore.getState().instance;
        if (currentInstance && !("score" in currentInstance)) {
          // Take undo snapshot on first rotation tick of a gesture
          if (!rotationSnapshotTaken.current) {
            commandContext.execute(BeginEdit);
            rotationSnapshotTaken.current = true;
          }

          const angle = (e.deltaY > 0 ? 5 : -5) * (Math.PI / 180); // 5 degrees per tick

          // Compute centroid
          const visible = currentInstance.points.filter(
            (p: { xy: number[] }) => !isNaN(p.xy[0]) && !isNaN(p.xy[1])
          );
          if (visible.length > 0) {
            const cx = visible.reduce((s: number, p: { xy: number[] }) => s + p.xy[0], 0) / visible.length;
            const cy = visible.reduce((s: number, p: { xy: number[] }) => s + p.xy[1], 0) / visible.length;
            const cos = Math.cos(angle);
            const sin = Math.sin(angle);

            for (const point of currentInstance.points) {
              if (isNaN(point.xy[0]) || isNaN(point.xy[1])) continue;
              const dx = point.xy[0] - cx;
              const dy = point.xy[1] - cy;
              point.xy = [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
            }

            useAppStore.getState().markChanged();
            useAppStore.getState().touchFrame();
            useAppStore.getState().bumpOverlayVersion();
          }
        }
        return;
      }

      // Reset rotation snapshot tracking when not using alt
      rotationSnapshotTaken.current = false;

      // Decide the gesture — ZOOM or PAN (#278/#282). Plain scroll PANS (mouse
      // wheel and trackpad two-finger alike); only Ctrl+scroll ZOOMS. Fully
      // deterministic and device-agnostic — no trying to tell a mouse wheel from
      // a trackpad pan. A trackpad *pinch* also zooms because the browser
      // synthesizes ctrlKey for it.
      if (!e.ctrlKey) {
        // Pan by the raw scroll delta (mouse wheel / side wheel / trackpad
        // two-finger). Reuse constrainPan so the image can't be flung
        // off-canvas, matching click-drag panning.
        const prev = viewRef.current;
        const constrained = constrainPan(
          prev.panX - e.deltaX,
          prev.panY - e.deltaY,
          prev.zoom
        );
        viewRef.current = {
          zoom: prev.zoom,
          panX: constrained.x,
          panY: constrained.y,
        };
        setPanX(constrained.x);
        setPanY(constrained.y);
        return;
      }

      // ZOOM (Ctrl+scroll or trackpad pinch), anchored at the cursor.
      // Normalize deltaY for different input devices
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 40; // line mode
      delta = Math.max(-100, Math.min(100, delta)); // Clamp
      const zoomFactor = Math.exp(-delta * 0.004);

      const rect = container.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;

      // Read latest zoom/pan from ref (avoids stale closures with rapid events)
      const prev = viewRef.current;
      const newZoom = Math.max(0.1, Math.min(50, prev.zoom * zoomFactor));
      const ratio = newZoom / prev.zoom;

      // Zoom towards cursor: keep the scene point under the cursor fixed
      const anchorX = mx - offsetX;
      const anchorY = my - offsetY;
      const newPanX = anchorX - (anchorX - prev.panX) * ratio;
      const newPanY = anchorY - (anchorY - prev.panY) * ratio;

      // Eagerly update ref so next wheel event (before React commits) sees latest values
      viewRef.current = { zoom: newZoom, panX: newPanX, panY: newPanY };

      // Update state for rendering (no nested setState, no constrainPan interference)
      setZoom(newZoom);
      setPanX(newPanX);
      setPanY(newPanY);
    };

    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => container.removeEventListener("wheel", handleWheel);
  }, [offsetX, offsetY, constrainPan]);

  // Double-click: convert predicted instance, or reset zoom/pan
  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      // Skeleton builder (place stage): double-click a placed node to rename
      // it inline (floating input anchored over the node), via the undoable
      // RenameNodeCommand.
      if (skeletonBuildMode && skeleton) {
        const store = useAppStore.getState();
        if (store.skeletonBuildStage === "place") {
          const p = canvasToScene(e.clientX, e.clientY);
          const threshold = (markerSize * 2) / (baseScale * zoom);
          const ri =
            builderRI ?? buildBuilderRenderedInstance(skeleton, store.builderPositions);
          const hit = hitTestNode([ri], p.x, p.y, threshold);
          if (hit) {
            const node = ri.nodes[hit.nodeIdx];
            setRenameValue(skeleton.nodes[hit.nodeIdx]?.name ?? "");
            setRenamingNode({ nodeIdx: hit.nodeIdx, x: node.x, y: node.y });
          }
        }
        return;
      }

      const { x, y } = canvasToScene(e.clientX, e.clientY);
      const instances = renderedInstancesRef.current;

      // Scale hit test thresholds by 1/zoom
      const nodeThreshold = (markerSize * 2) / (baseScale * zoom);
      const instanceThreshold = 30 / (baseScale * zoom);

      // Check if double-clicking on a node (marker or, if shown, its name label)
      const nodeHit = hitTestNode(
        instances, x, y, nodeThreshold,
        showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
      );
      // Compare Model Predictions: Alt+double-click on a model's node accepts
      // that pose (replacing the matching prediction). A plain double-click on
      // a prediction still converts it, as without models shown.
      if (e.altKey) {
        const ovHit = hitModelPose(x, y, nodeThreshold);
        const projectHit = nodeHit ? (instances[nodeHit.instanceIdx]?.isPredicted ? "predicted" : "user") : null;
        if (ovHit && modelClickRoute(e, true, projectHit) === "model") {
          const layer = modelOverlayRef.current.layers[ovHit.layer];
          if (layer) void acceptModelPose(layer.modelId, ovHit.pose);
          return;
        }
      }

      if (nodeHit) {
        const inst = instances[nodeHit.instanceIdx];
        // Predicted: convert to user instance; Shift+double-click also marks
        // every node complete (legacy SLEAP).
        const dblAction = instanceDoubleClickAction(!!inst?.isPredicted, e);
        if (dblAction !== "add-missing-nodes") {
          commandContext.execute(ConvertPredictionToInstance, {
            instanceIdx: nodeHit.instanceIdx,
            markComplete: dblAction === "accept-prediction-complete",
          });
          useAppStore.getState().bumpOverlayVersion();
          return;
        }
        // User instance: add its missing nodes, as legacy SLEAP does. (Selecting
        // every node of the instance moved to Shift+A.)
        const lf = useAppStore.getState().labeledFrame;
        const userInstance = lf?.instances[nodeHit.instanceIdx];
        if (userInstance) {
          commandContext.execute(AddMissingInstanceNodes, { instance: userInstance });
        }
        return;
      }

      // Double-clicking an instance's body (by centroid): same as its nodes.
      const instHit = hitTestInstance(instances, x, y, instanceThreshold);
      const bodyAction =
        instHit !== null ? instanceDoubleClickAction(!!instances[instHit]?.isPredicted, e) : null;
      if (instHit !== null && bodyAction !== "add-missing-nodes") {
        commandContext.execute(ConvertPredictionToInstance, {
          instanceIdx: instHit,
          markComplete: bodyAction === "accept-prediction-complete",
        });
        useAppStore.getState().bumpOverlayVersion();
        return;
      }
      if (instHit !== null) {
        const userInstance = useAppStore.getState().labeledFrame?.instances[instHit];
        if (userInstance) {
          commandContext.execute(AddMissingInstanceNodes, { instance: userInstance });
        }
        return;
      }

      // Alt+double-click on empty canvas: reset the zoom in any mode (PyQt
      // SLEAP's clearZoom), through the store so zoom modes turn off too.
      if (isZoomBoxGesture(e)) {
        useAppStore.getState().setViewFromUser(null);
        return;
      }

      // No prediction hit - reset zoom/pan only in pan mode
      if (shouldPan) {
        viewRef.current = { zoom: 1, panX: 0, panY: 0 };
        setZoom(1);
        setPanX(0);
        setPanY(0);
      }
    },
    [canvasToScene, markerSize, nodeLabelSize, showLabels, zoom, baseScale, shouldPan, skeletonBuildMode, skeleton, builderRI, hitModelPose]
  );

  // Right-click context menu
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();

      // On macOS, Ctrl+left-click is indistinguishable from a real right-click
      // at the DOM level -- both fire "contextmenu". But Ctrl+click-and-drag is
      // reserved for the clone-and-drag gesture (handled on mousedown, above),
      // so treat a Ctrl-modified contextmenu as a no-op here: a genuine
      // right-click (mouse button / trackpad two-finger tap) never has
      // e.ctrlKey set, since no keyboard modifier was held.
      if (e.ctrlKey) return;

      // Polygon tool: a right-click finishes the shape being drawn (labelroi
      // finishes a polyline this way).
      if (maskPolygonRef.current) {
        commitMaskPolygonRef.current();
        return;
      }

      const { x, y } = canvasToScene(e.clientX, e.clientY);
      const sceneLocation = toSourceCoords(useAppStore.getState().video, x, y);
      const instances = renderedInstancesRef.current;

      // Check if right-clicking on a node
      const nodeHit = hitTestNode(
        instances, x, y, (markerSize * 2) / (baseScale * zoom),
        showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
      );
      if (nodeHit) {
        const lf = useAppStore.getState().labeledFrame;
        const inst = lf?.instances[nodeHit.instanceIdx];
        if (inst) {
          useAppStore.getState().setInstance(inst);
        }

        // Right-click directly toggles a single node's visibility, mirroring
        // legacy sleap — no menu pops up for this click. Predicted instances
        // can't be edited, and a node that's part of a multi-node selection
        // keeps going through the menu so the "toggle N selected" action
        // stays reachable.
        const nodeKey = makeNodeKey(nodeHit.instanceIdx, nodeHit.nodeIdx);
        const isMultiSelected = selectedNodes.size > 1 && selectedNodes.has(nodeKey);
        if (inst && !(inst instanceof PredictedInstance) && !isMultiSelected) {
          if (inst.points[nodeHit.nodeIdx]) {
            commandContext.execute(ToggleNodeVisibility, {
              nodes: [{ instanceIdx: nodeHit.instanceIdx, nodeIdx: nodeHit.nodeIdx }],
            });
          }
          return;
        }

        setContextMenu({
          x: e.clientX,
          y: e.clientY,
          sceneLocation,
          instanceIdx: nodeHit.instanceIdx,
          nodeIdx: nodeHit.nodeIdx,
        });
        return;
      }

      // Right-click on an ROI vertex removes it, as in labelroi (a polygon
      // keeps at least 3 vertices, a polyline 2).
      const vhit = roiVertexAt(
        renderedRoisRef.current, x, y, 8 / (baseScale * zoom), useAppStore.getState().selectedRoiKey,
      );
      const vroi = vhit ? renderedRoisRef.current.find((r) => r.key === vhit.key) : null;
      if (vhit && vroi) {
        const geometry = removeVertex(vroi.roi.geometry, vhit.ring, vhit.vertex);
        if (geometry) {
          commandContext.execute(SetRoiGeometry, { key: vhit.key, geometry });
          setRoiHoverVertex(null);
          setVertexTip(null);
        } else {
          const closed = vroi.rings[vhit.ring]?.closed ?? true;
          toast.info(`Can't remove that vertex: a ${closed ? "polygon" : "polyline"} needs at least ${minVertices(closed)}.`);
        }
        return;
      }

      // Check if right-clicking on an instance
      const instHit = hitTestInstance(instances, x, y, 30 / (baseScale * zoom));
      if (instHit !== null) {
        const lf = useAppStore.getState().labeledFrame;
        if (lf) {
          useAppStore.getState().setInstance(lf.instances[instHit]);
        }
        setContextMenu({
          x: e.clientX,
          y: e.clientY,
          sceneLocation,
          instanceIdx: instHit,
          nodeIdx: null,
        });
        return;
      }

      // Right-click on empty space
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        sceneLocation,
        instanceIdx: null,
        nodeIdx: null,
      });
    },
    [canvasToScene, markerSize, nodeLabelSize, showLabels, zoom, baseScale, selectedNodes, setRoiHoverVertex]
  );

  // Full-canvas crosshair while zoomed (View ▸ "Crosshair When Zoomed"). Only
  // meaningful zoomed in, where precise keypoint placement matters. Positioned by
  // writing CSS vars straight to the DOM on move — no per-move React re-render.
  const crosshairActive = showCrosshair && zoom > 1;

  const handleCrosshairMove = (e: React.MouseEvent) => {
    const el = crosshairRef.current;
    const cont = containerRef.current;
    if (!el || !cont) return;
    const rect = cont.getBoundingClientRect();
    el.style.setProperty("--cx", `${e.clientX - rect.left}px`);
    el.style.setProperty("--cy", `${e.clientY - rect.top}px`);
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Canvas container, framed as a window while Label QC Review is open */}
      <QcReviewFrame>
      <div
        ref={containerRef}
        className={cn(
          "flex-1 relative overflow-hidden bg-background min-h-0",
          pickingAnchor ? "cursor-crosshair" : instanceSequencePick ? "cursor-crosshair" : skeletonBuildMode ? (skeletonBuildStage === "connect" ? "cursor-crosshair" : "cursor-cell") : imageFeatureRoiDrawActive ? "cursor-crosshair" : isPanning ? "cursor-grabbing" : isZoomDragging ? "cursor-zoom-in" : (shouldPan && isCmdHeld) ? "cursor-zoom-in" : shouldPan ? "cursor-grab" : isDragging ? "cursor-grabbing" : areaDeleteMode ? "cursor-crosshair" : interactionMode === "marquee" ? "cursor-crosshair" : interactionMode === "zoomBox" ? "cursor-zoom-in" : isPlacingNodes ? "cursor-cell" : hoveredNode ? "cursor-pointer" : "cursor-default"
        )}
        style={bboxHoverCursor && !isPanning && !shouldPan ? { cursor: bboxHoverCursor } : undefined}
        onMouseMove={crosshairActive ? handleCrosshairMove : undefined}
        onMouseLeave={
          crosshairActive
            ? () => {
                const el = crosshairRef.current;
                el?.style.setProperty("--cx", "-9999px");
                el?.style.setProperty("--cy", "-9999px");
              }
            : undefined
        }
      >
        {/* Video frame layer */}
        <canvas
          ref={frameCanvasRef}
          className="absolute inset-0"
        />
        {/* Model-output overlay (confidence-map heatmap) — above video, below skeleton */}
        <canvas
          ref={heatmapCanvasRef}
          className="absolute inset-0 pointer-events-none"
        />
        {/* Skeleton overlay layer */}
        <canvas
          ref={overlayCanvasRef}
          className="absolute inset-0"
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={() => { pendingPlace.current = null; handleMouseUp(); setHoveredNode(null); setHoveredInstanceIdx(null); useModelOverlayUiStore.getState().setHover(null); cursorScene.current = null; }}
          onDoubleClick={handleDoubleClick}
          onContextMenu={handleContextMenu}
        />

        {/* Negative (background) frame marker, like SLEAP's NegativeFrameOverlay:
            a border inset 1.2% of the frame, with a caption at its top-left.
            Screen-space, so it follows zoom/pan/rotation and stays a fixed
            thickness. Red, matching this app's seekbar ticks for negative frames. */}
        {labeledFrame?.isNegative && displayW > 0 && (() => {
          const w = displayW * baseScale * zoom;
          const h = displayH * baseScale * zoom;
          const inset = 0.012 * Math.min(w, h);
          return (
            <div
              data-testid="negative-frame-marker"
              className="absolute z-10 pointer-events-none border-[6px] border-red-500"
              style={{ left: offsetX + panX + inset, top: offsetY + panY + inset, width: w - 2 * inset, height: h - 2 * inset }}
            >
              <span className="absolute left-0 top-0 bg-red-500 px-2 py-0.5 text-[14px] font-bold text-white">
                Negative Frame
              </span>
            </div>
          );
        })()}


        {/* Zoomed inset during node drag */}
        <canvas
          ref={insetCanvasRef}
          className="absolute z-30 pointer-events-none rounded-lg border-2 border-white/30 shadow-lg"
          style={{ display: "none", width: INSET_SIZE, height: INSET_SIZE }}
        />

        {/* An ROI vertex's source coordinates, next to the pointer while it's
            hovered or dragged (labelroi's node tooltip). */}
        {vertexTip && (
          <div
            className="pointer-events-none absolute z-30 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white"
            style={{ left: vertexTip.left, top: vertexTip.top }}
            data-testid="roi-vertex-tip"
          >
            {vertexTip.text}
          </div>
        )}

        {/* Full-canvas crosshair guide (screen-space, follows cursor). Lines are
            positioned via the --cx/--cy CSS vars written on mousemove; starts
            offscreen until the first move. */}
        {crosshairActive && (
          <div
            ref={crosshairRef}
            className="absolute inset-0 z-20 pointer-events-none"
            style={
              { "--cx": "-9999px", "--cy": "-9999px" } as React.CSSProperties
            }
          >
            <div
              className="absolute left-0 right-0 h-px bg-primary/70"
              style={{ top: "var(--cy)" }}
            />
            <div
              className="absolute top-0 bottom-0 w-px bg-primary/70"
              style={{ left: "var(--cx)" }}
            />
          </div>
        )}
        {/* Skeleton builder: inline node-rename input, anchored over the node
            (tracks pan/zoom since position is recomputed from scene coords). */}
        {renamingNode && skeleton && (() => {
          const containerRect = containerRef.current?.getBoundingClientRect();
          if (!containerRect) return null;
          const { x: clientX, y: clientY } = sceneToClient(
            renamingNode.x,
            renamingNode.y
          );
          const isDuplicate =
            renameValue.trim() !== "" &&
            skeleton.nodes.some(
              (n, i) => n.name === renameValue.trim() && i !== renamingNode.nodeIdx
            );
          return (
            <div
              className="absolute z-30"
              style={{
                left: clientX - containerRect.left + 12,
                top: clientY - containerRect.top - 10,
              }}
            >
              <input
                ref={renameInputRef}
                className={cn(
                  "text-xs px-1 py-0.5 rounded border bg-background shadow-lg outline-none w-32",
                  isDuplicate
                    ? "border-destructive text-destructive"
                    : "border-primary"
                )}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onBlur={commitNodeRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitNodeRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelNodeRename();
                  }
                  e.stopPropagation();
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
              />
              {isDuplicate && (
                <div className="text-[10px] text-destructive bg-background/90 px-1 rounded-b">
                  Duplicate name
                </div>
              )}
            </div>
          );
        })()}
        {/* Node hover tooltip */}
        {hoveredNode && labeledFrame && (() => {
          const lfInst = labeledFrame.instances[hoveredNode.instanceIdx];
          if (!lfInst) return null;
          const point = lfInst.points[hoveredNode.nodeIdx];
          if (!point) return null;
          const nodeName = lfInst.skeleton.nodes[hoveredNode.nodeIdx]?.name ?? `node_${hoveredNode.nodeIdx}`;
          const containerRect = containerRef.current?.getBoundingClientRect();
          if (!containerRect) return null;
          const tipX = hoveredNode.clientX - containerRect.left + 16;
          const tipY = hoveredNode.clientY - containerRect.top - 8;
          const nodeScore = point.score;
          const instScore = lfInst instanceof PredictedInstance ? lfInst.score : undefined;
          const isPredicted = lfInst instanceof PredictedInstance;
          const isDragActive = interactionMode === "dragging" && selectedNodes.size > 1;
          // #341: color this line to match the same convention the canvas
          // node/label itself uses — yellow (predicted), red (unconfirmed),
          // green (confirmed) — so the tooltip text reads as a direct
          // translation of what's on screen, not just a separate caption.
          const statusColor = isPredicted
            ? UNCOLORED_PREDICTED_NODE_COLOR
            : point.complete
              ? COMPLETE_COLOR
              : INCOMPLETE_COLOR;
          return (
            <div
              className="absolute pointer-events-none bg-black/80 text-white text-xs rounded shadow-lg px-2 py-1.5 z-20 leading-relaxed"
              style={{ left: tipX, top: tipY }}
            >
              <div className="font-medium">{nodeName}</div>
              <div style={{ color: rgbToCSS(statusColor) }}>
                <strong>{isPredicted ? "predicted" : "user"}</strong> · {point.visible ? "visible" : "not visible"}
                {/* #341: translate the red/green node-color convention inline,
                    here rather than a one-shot toast, so it's discoverable
                    every time — not just once, and not just if the toast
                    happened to be caught. Doesn't apply to predicted points,
                    which are always yellow regardless of `complete`. */}
                {!isPredicted && ` · ${point.complete ? "confirmed" : "unconfirmed"}`}
              </div>
              <div className="text-white/70">
                x: {point.xy[0].toFixed(1)}, y: {point.xy[1].toFixed(1)}
              </div>
              {/* #341: same reasoning as above — teach the right-click-to-toggle
                  mechanic wherever it's actually relevant (any hidden node on a
                  user instance, not just ones auto-hidden by converting a
                  prediction with missing detections). */}
              {!isPredicted && !point.visible && (
                <div className="text-white/40 text-[10px] mt-0.5">
                  right-click to toggle visible
                </div>
              )}
              {nodeScore !== undefined && (
                <div className="text-white/70">conf: {nodeScore.toFixed(3)}</div>
              )}
              {isDragActive && (
                <div className="text-blue-300 mt-0.5">moving {selectedNodes.size} nodes</div>
              )}
              {lfInst.track?.name && (
                <div className="text-white/50 mt-0.5">
                  {lfInst.track.name}
                  {instScore !== undefined && ` (${instScore.toFixed(2)})`}
                </div>
              )}
            </div>
          );
        })()}

        {/* Instance hover caption (#346): a subtle "User Instance" / "Predicted
            Instance" translation of the color coding, shown when hovering an
            instance's body without landing precisely on one of its nodes (the
            more detailed node tooltip above already says "predicted"/"user"
            when it's showing, so this is skipped whenever that one is). */}
        {!hoveredNode && hoveredInstanceIdx && labeledFrame && (() => {
          const lfInst = labeledFrame.instances[hoveredInstanceIdx.idx];
          if (!lfInst) return null;
          const containerRect = containerRef.current?.getBoundingClientRect();
          if (!containerRect) return null;
          const tipX = hoveredInstanceIdx.clientX - containerRect.left + 16;
          const tipY = hoveredInstanceIdx.clientY - containerRect.top - 8;
          const isPredicted = lfInst instanceof PredictedInstance;
          return (
            <div
              className="absolute pointer-events-none bg-black/70 text-white/90 text-[11px] rounded shadow px-1.5 py-1 z-20"
              style={{ left: tipX, top: tipY }}
            >
              {isPredicted ? "Predicted Instance" : "User Instance"}
              {/* Several skeletons in the project: say which one this is
                  (instances of differently named skeletons only; a cheap
                  check, since this re-renders on every hover move). */}
              {labels && labels.skeletons.length > 1 &&
                new Set(labels.skeletons.map((s) => s.name)).size > 1 &&
                ` · ${skeletonDisplayName(lfInst.skeleton, labels.skeletons)}`}
            </div>
          );
        })()}

        {/* Compare Model Predictions: hover label for a model pose. */}
        {!hoveredNode && !hoveredInstanceIdx && <ModelPoseHoverLabel containerRef={containerRef} />}

        {/* View controls overlay: reset-view button + zoom-level readout. The
            frame counter lives in the status bar only (was previously
            duplicated here and beside the seekbar). */}
        <div className="absolute bottom-2 left-2 z-20 flex items-center gap-1.5">
          {/* These use the Radix Tooltip, not a `title` attribute: native
              title tooltips don't reliably render in the Tauri desktop
              WebView, so the buttons showed no hint there. */}
          <TooltipProvider delayDuration={300}>
            {/* Node-name label toggle (leftmost). Flips `showLabels` (the same
                View → Show Labels state), so node names show/hide next to the
                keypoints. Dimmed when off. Press T to toggle (see shortcuts). */}
            {/* Box tool (B): drag on the canvas to draw a bounding box. */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className={cn(
                    "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                    bboxDrawMode ? "text-white ring-1 ring-white/70" : "text-white/40",
                  )}
                  aria-label="Box tool"
                  aria-pressed={bboxDrawMode}
                  onClick={() => useAppStore.getState().toggle("bboxDrawMode")}
                >
                  <SquareDashed />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>{bboxDrawMode ? "Box tool on: drag to draw a box (B or Esc to stop)" : "Draw bounding boxes (B)"}</p>
              </TooltipContent>
            </Tooltip>
            {/* Polygon tool (L): click points to draw a vector ROI (polygon or polyline). */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className={cn(
                    "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                    polygonToolMode ? "text-white ring-1 ring-white/70" : "text-white/40",
                  )}
                  aria-label="Polygon tool"
                  aria-pressed={polygonToolMode}
                  onClick={() => useAppStore.getState().toggle("polygonToolMode")}
                >
                  <Pentagon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>
                  {polygonToolMode ? roiToolHint(roiShape, roiWholeVideo) : "Draw ROIs: polygons and polylines (L)"}
                </p>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className={cn(
                    "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                    showLabels ? "text-white" : "text-white/40",
                  )}
                  aria-label="Toggle node name labels"
                  aria-pressed={showLabels}
                  onClick={() => useAppStore.getState().toggle("showLabels")}
                >
                  <Tag />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>{showLabels ? "Hide node names (T)" : "Show node names (T)"}</p>
              </TooltipContent>
            </Tooltip>
            {/* Magnifier toggle. Flips `showInset` (the same View → Magnifier
                When Moving Nodes state). Dimmed when off. */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className={cn(
                    "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                    showInset ? "text-white" : "text-white/40",
                  )}
                  aria-label="Toggle magnifier"
                  aria-pressed={showInset}
                  onClick={() => useAppStore.getState().toggle("showInset")}
                >
                  <ZoomIn />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>{showInset ? "Hide magnifier" : "Show magnifier"}</p>
              </TooltipContent>
            </Tooltip>
            {/* Pan vs. Select interaction-mode toggle. Sits immediately left of
                Reset view so this commonly-used control is visible on the canvas.
                Press P to toggle (see shortcuts). */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className="pointer-events-auto rounded-md bg-black/60 text-white/80 border-none hover:bg-black/70 hover:text-white"
                  aria-label={
                    defaultToPan
                      ? "Pan mode (P to switch to Select)"
                      : "Select mode (P to switch to Pan)"
                  }
                  aria-pressed={defaultToPan}
                  onClick={() => useAppStore.getState().toggle("defaultToPan")}
                >
                  {defaultToPan ? <Hand /> : <MousePointer2 />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>
                  {defaultToPan
                    ? "Pan mode: dragging moves the view. Hold Space to select points; press P to switch."
                    : "Select mode: click and drag points. Hold Space to pan; press P to switch."}
                </p>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className="pointer-events-auto rounded-md bg-black/60 text-white/80 border-none hover:bg-black/70 hover:text-white"
                  aria-label="Reset view (R)"
                  onClick={() => useAppStore.getState().resetView()}
                >
                  <Frame />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>Reset zoom and pan (R)</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          {zoom !== 1 && (
            <Badge
              variant="secondary"
              className="pointer-events-none rounded-md bg-black/60 text-white/80 border-none"
            >
              {(zoom * 100).toFixed(0)}%
            </Badge>
          )}
        </div>

        {/* Area-delete mode indicator */}
        {areaDeleteMode && (
          <Badge
            variant="destructive"
            className="absolute top-2 left-1/2 -translate-x-1/2 pointer-events-none rounded-md"
          >
            Delete Area: Draw a rectangle to delete predictions inside it on every frame of this video · Esc to cancel
          </Badge>
        )}

        {/* Node placement indicator */}
        {isPlacingNodes && selectedInstance && placementNodeIdx !== null && (
          <Badge
            variant="default"
            className="absolute top-2 left-1/2 -translate-x-1/2 pointer-events-none rounded-md"
          >
            Place: {
              selectedInstance.skeleton.nodes[placementNodeIdx]?.name ?? `node ${placementNodeIdx}`
            }
            {" "}[{placementNodeIdx + 1}/{selectedInstance.points.length}]
            {" "}({selectedInstance.points.filter((p) => !isNaN(p.xy[0])).length} placed)
            {` · ${formatShortcut("Tab")}/${formatShortcut("Shift+Tab")} to cycle · Esc to exit`}
          </Badge>
        )}

        {/* Selection count indicator */}
        {selectedNodes.size > 0 && !isPlacingNodes && (
          <Badge
            variant="secondary"
            className="absolute bottom-2 right-2 pointer-events-none rounded-md bg-black/60 text-white/80 border-none"
          >
            {selectedNodes.size} node{selectedNodes.size !== 1 ? "s" : ""} selected
          </Badge>
        )}

        {/* Missing / unsupported-codec video placeholder */}
        {video && isVideoMissing(video) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none z-10">
            <div className="flex flex-col items-center gap-3 pointer-events-auto max-w-md px-4 text-center">
              <Film className="h-12 w-12 text-muted-foreground/40" />
              {videoIssue(video) === "unsupported-codec" ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    Unsupported video codec
                  </p>
                  <p className="text-xs text-muted-foreground/70">
                    {video.backendError?.message
                      ? `${video.backendError.message}. `
                      : ""}
                    This codec (e.g. 10-bit HEVC) can&apos;t be decoded here.
                    Transcode to H.264, e.g.{" "}
                    <code className="rounded bg-muted px-1 py-0.5">
                      ffmpeg -i in.mp4 -c:v libx264 -pix_fmt yuv420p out.mp4
                    </code>
                  </p>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Video file not found
                </p>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  const ok = await resolveVideoFile(video, labels ?? undefined);
                  // Re-render either way: on success to show the video, on
                  // failure so a newly recorded backendError (e.g. unsupported
                  // codec) updates this placeholder's message.
                  useAppStore.getState().bumpOverlayVersion();
                  if (ok) {
                    // resolveVideoFile just set video.shape[0] to the true
                    // source frame count (in place). Bump videoRevision so the
                    // seekbar + status-bar frame-total memos re-read it and
                    // re-extend the timeline to the full video (otherwise it
                    // stays clamped to the last labeled frame).
                    useAppStore.getState().markVideoUpdated();
                    useAppStore.getState().setFrameIdx(frameIdx);
                  }
                }}
              >
                Locate Video
              </Button>
              {videoIssue(video) === "unsupported-codec" && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => useVideoCheckStore.getState().openDialog(video)}
                >
                  Re-encode…
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Per-frame image-missing placeholder: the video itself resolved, but
            THIS frame's image file couldn't be read (e.g. a single deleted image
            in an otherwise-located sequence). Non-blocking + informational; a
            surgical per-frame "Locate…" action is a follow-up. */}
        {video && !isVideoMissing(video) && frameImageMissing && (
          <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none z-10">
            <div className="flex flex-col items-center gap-2 max-w-md px-4 text-center pointer-events-auto">
              <ImageOff className="h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm text-muted-foreground">
                Frame image not found
              </p>
              <p className="text-xs text-muted-foreground/70">
                This frame&apos;s image file couldn&apos;t be read. Other frames
                are unaffected.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={relocating}
                  onClick={async () => {
                    if (!video) return;
                    // A video-backed frame (e.g. a transcoded AVI whose cached MP4
                    // was cleared) reads as a missing frame image — but the fix is
                    // to re-specify the VIDEO, not hunt for one image.
                    // resolveVideoFile re-points THIS video's backend (re-
                    // transcoding a legacy codec on desktop), keeping labels aligned
                    // (same Video, frame-exact). Mirrors "Locate Video" above.
                    const ok = await resolveVideoFile(video, labels ?? undefined);
                    useAppStore.getState().bumpOverlayVersion();
                    if (ok) {
                      useAppStore.getState().markVideoUpdated();
                      missingFramesRef.current.clear();
                      setFrameImageMissing(false);
                      setReadNonce((n) => n + 1);
                      useAppStore.getState().setFrameIdx(frameIdx);
                    }
                  }}
                >
                  Replace Video…
                </Button>
              {isTauri && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={relocating}
                  onClick={async () => {
                    if (!video) return;
                    setRelocating(true);
                    try {
                      const platform = await getPlatform();
                      const folder = await platform.showOpenDialog({
                        directory: true,
                        multiple: false,
                      });
                      if (typeof folder !== "string") return;
                      // The current frame + any others already found missing;
                      // relocate ONLY these against the picked folder (never the
                      // frames that already resolved).
                      missingFramesRef.current.add(frameIdx);
                      const { located } = await relocateMissingImageFrames(
                        video,
                        [...missingFramesRef.current],
                        folder,
                        platform.exists,
                      );
                      if (located.length === 0) {
                        toast.error("No matching images found in that folder");
                        return;
                      }
                      for (const i of located)
                        missingFramesRef.current.delete(i);
                      useAppStore.getState().markVideoUpdated();
                      setFrameImageMissing(false);
                      setReadNonce((n) => n + 1); // re-read the current frame
                      toast.success(
                        `Located ${located.length} image${located.length > 1 ? "s" : ""}`,
                      );
                    } catch (err) {
                      console.error("[video] Locate frame image failed:", err);
                    } finally {
                      setRelocating(false);
                    }
                  }}
                >
                  {relocating ? "Locating…" : "Locate Image…"}
                </Button>
              )}
              </div>
            </div>
          </div>
        )}

        {/* Compare Model Predictions legend (self-guards to loaded models). */}
        <ModelOverlayLegend disagreementCount={modelOverlay.disagreements.length} />
        {/* Accept bar for a model pose picked on the canvas (self-guards). */}
        <ModelPoseAcceptBar />
        {/* Compare Models: Review disagreements window (self-guards to open). */}
        <CompareReviewWindow />
        {/* Visual skeleton builder control bar (self-guards to build mode). */}
        <SkeletonBuildBar />
        {/* Anchor-part picker prompt (self-guards to pick mode). */}
        <AnchorPickBar />
        {/* Multi-instance transpose picker prompt (self-guards to pick mode). */}
        <TransposePickBar />
      </div>
      </QcReviewFrame>

      {/* Compare Model Predictions: per-node traces (self-guards to open). */}
      <ModelTracesStrip />

      {/* Seekbar */}
      <Seekbar />

      {/* Context menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          sceneLocation={contextMenu.sceneLocation}
          instanceIdx={contextMenu.instanceIdx}
          nodeIdx={contextMenu.nodeIdx}
          selectedNodes={selectedNodes}
          onToggleSelectedNodesVisibility={() => {
            if (!useAppStore.getState().labeledFrame) return;
            commandContext.execute(ToggleNodeVisibility, {
              nodes: [...selectedNodes].map(parseNodeKey),
            });
          }}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}
