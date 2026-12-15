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

import { useRef, useEffect, useLayoutEffect, useCallback, useState, useMemo } from "react";
import { PredictedBoundingBox, PredictedInstance, PredictedSegmentationMask } from "@talmolab/sleap-io.js";
import type { RGB } from "@/lib/colorPalettes";
import { useAppStore } from "../../stores/appStore";
import { useShallow } from "zustand/react/shallow";
import { pickPoseStyle, poseStyleRenderOptions } from "@/lib/poseStyle";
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
  OCCLUDED_STATUS_COLOR,
  UNCOLORED_PREDICTED_NODE_COLOR,
  UNLABELED_NODE_COLOR,
  type RenderedInstance,
  type RenderedNode,
} from "../../canvas/SkeletonRenderer";
import { instanceVisible, instanceShowsNonVisible, focusedInstance } from "@/lib/instanceVisibility";
import { formatShortcut } from "@/lib/formatShortcut";
import { currentShortcut, eventMatchesAction } from "@/lib/shortcutPrefs";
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
import {
  AdjustedFrameCache,
  WINDOW_8BIT,
  computeHistogram,
  defaultIntensityWindow,
  histogramFromRgba,
  histogramRange,
  isIdentityAdjust,
  windowOnVideoSwitch,
} from "../../lib/intensity";
import type { PixelDtype, RawPixelFrame, Video } from "@talmolab/sleap-io.js";
import { NativeFrameReader } from "../../lib/nativeFrames";
import { LatestFrameLoader } from "../../lib/latestFrameLoader";
import { dropStaleMarkOnRequest, staleFrameStyle } from "../../lib/staleFrameImage";
import { followTiffFrameCount } from "../../lib/tiffFrameCount";
import { renderTrails } from "../../canvas/TrailRenderer";
import { bboxColor, buildRenderedBboxes, renderBboxes, renderBboxHandles, renderBboxPreview, type RenderedBbox } from "../../canvas/BboxRenderer";
import { buildRenderedCentroids, renderCentroids, type RenderedCentroid } from "../../canvas/CentroidRenderer";
import { NOTHING_HELD, reconcileWithMouse, type HeldKeys } from "@/lib/heldKeys";
import { bboxAtPoint, dragRect, handleCursor, hitTestBbox, MIN_BBOX_SIZE, rectFromPoints, rectOfCorners, type BboxHandle, type Rect } from "@/lib/bboxEditing";
import { SCALE_HANDLE_HALF_PX, SELECTION_BOX_PAD_PX, dragScaleCorner, hitTestScaleCorner, scaleCornerCursor, scalePoint, selectionBoxRect, type ScaleCorner } from "@/lib/instanceScaling";
import { buildRenderedMasks, maskColor, renderBrushPreview, renderMasks, renderPolygonPreview, type RenderedMask } from "../../canvas/MaskRenderer";
import { AcceptBbox, AddBbox, DeleteBbox, SetBboxGeometry, posesToBboxes } from "@/commands/bboxCommands";
import { AddMaskPolygon, DeleteMask, EditMaskPolygon, PaintMask } from "@/commands/maskCommands";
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
import { usedPredictedBoxes, usedPredictions } from "@/lib/usedPredictions";
import { categoryColor, hexToRgb, ignoreCategory } from "@/lib/boxCategories";
import { derivePoseBboxes, poseBoxesUseLabeledPoints } from "@/lib/poseBboxes";
import { derivePoseMasks, maskGridFor } from "@/lib/poseMasks";
import { instanceInsideRect } from "@/lib/bboxLinking";
import {
  commandContext,
  AddInstance,
  ConvertPredictionToInstance,
  AddMissingInstanceNodes,
  MarkInstanceComplete,
  BeginEdit,
  ToggleNodeVisibility,
  SetPointState,
  DeletePredictionsByArea,
  DuplicateInstance,
  AddNodeCommand,
  AddEdgeCommand,
  RenameNodeCommand,
} from "../../commands";
import {
  nodeClickAction,
  nodeDragKind,
  instanceDoubleClickAction,
  isPlacementClick,
  PLACE_CLICK_MAX_MOVE_PX,
  type NodeDragKind,
} from "@/lib/canvasGestures";
import {
  PAN_CLICK_MAX_MOVE_PX,
  panModePress,
  type PanModePress,
  resolveWheelGesture,
  wheelZoomFactor,
} from "@/lib/canvasNavigation";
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
import { shouldPrefetch, shouldDecodeAhead, backendDropsStaleReads } from "@/lib/videoPrefetch";
import { expandFrameBytesToRGBA, inferFrameChannels } from "@/lib/videoExport";
import { frameToCanvas, releaseCanvas } from "@/lib/frameCanvas";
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
  isVideoDeferred,
  isVideoReopening,
  withOpenVideo,
  VideoReopenError,
  relocateMissingImageFrames,
  frameReadFailure,
  EMPTY_FRAME_READ,
} from "../../lib/resolveVideos";
import { useVideoCheckStore } from "@/stores/videoCheckStore";
import { toast } from "@/lib/notify";
import { confirmDialog } from "@/stores/confirmStore";
import { predictionsInArea } from "@/lib/predictionDeletion";
import { hintIfPredictionsRemain, hintIfFirstNodeConfirm } from "@/lib/labelingHints";
import { setLabelsAutosaveInteracting } from "@/lib/labelsAutosave";
import { hasReopenFailed, holdVideoBackend, reopenWaitMs } from "@/lib/videoBackendPool";
import { spacePanState } from "@/lib/spacePanTracking";
import { classifySpacePress } from "@/lib/spaceTap";
import { actualSizeView, fitPointsView, type CanvasFit, type CanvasView } from "@/lib/viewZoom";
import { useFollowSelection } from "@/hooks/useFollowSelection";
import { useSkeletonStyles } from "@/hooks/useSkeletonStyles";
import { SkeletonLegend } from "./SkeletonLegend";
import { getPlatform, isTauri } from "@/platform/index";
import { spawnOverlayServe, killOverlayServe, detectGpu } from "@/platform/backend";
import { Circle, Eraser, Film, Frame, Hand, ImageOff, Lasso, MousePointer2, Paintbrush, Pentagon, Plus, Square, SquareDashed, Tag, WandSparkles, ZoomIn } from "lucide-react";
import { togglePolygonTool } from "@/lib/polygonTools";
import { maskPolygonHint, maskToolHint } from "@/lib/maskToolHints";
import { MaskCategorySelect, startNewMaskInstance } from "@/components/video/MaskCategorySelect";
import { segmentBoxWithSam, setDisplayedFrameSource } from "@/lib/sam/segmentBox";
import { useSamQueueStore } from "@/lib/sam/samQueue";
import { renderProposalGhosts } from "@/canvas/proposalGhost";
import { useProposalGhosts } from "@/hooks/useProposalGhosts";
import { hitGhostNode, renderNewInstanceGhosts } from "@/canvas/newInstanceGhost";
import { useAiChangeStore } from "@/stores/aiChangeStore";
import { useAiInstanceProposals } from "@/hooks/useAiInstanceProposals";
import { refuseEditIfViewOnly } from "@/lib/slpAccess";
import { isUnlabeledPoint, isViewOnlyLabels, markPointLabeled } from "@/lib/slpFormat";
import {
  getPointState,
  hasPointCoords,
  nextCyclePointState,
  nextUnplacedNodeForward,
  POINT_STATE_DESCRIPTIONS,
  type PointState,
} from "@/lib/pointState";
import {
  computeTooltipPlacement,
  getInsetRect,
  INSET_MARGIN,
} from "@/lib/tooltipPlacement";
import { resolveEmptyCanvasDoubleClick } from "@/lib/canvasDoubleClick";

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
  if (refuseEditIfViewOnly()) return;
  commandContext.execute(BeginEdit);
  // Click is in crop-local image space; store back in source coords.
  inst.points[targetIdx].xy = toSourceCoords(store.video, x, y);
  inst.points[targetIdx].visible = true;
  // Placing a node labels it (it may have been not labelled in the file).
  markPointLabeled(inst.points[targetIdx]);
  hintIfFirstNodeConfirm(inst.points[targetIdx].complete);
  inst.points[targetIdx].complete = true;
  store.markChanged();
  store.touchFrame();
  // Only the flag's own node: the hint said which one.
  store.exitPlacementMode();
  store.bumpOverlayVersion();
}

/** What one viewer frame read produced, ready to paint. */
type LoadedFrame =
  /** No usable backend: blank the canvas. */
  | { kind: "blank" }
  | {
      kind: "frame";
      video: Video;
      bmp: OffscreenCanvas;
      /** 8-bit pixels already in hand (no canvas readback needed to adjust them). */
      frameImageData: ImageData | null;
      rawFrame: RawPixelFrame | null;
      rawInverted: boolean;
      dtype: PixelDtype;
      /** Set when the read was for a video whose intensity window isn't settled yet. */
      defaultWindow: [number, number] | null;
      /** When the read was requested (for the logSeeking timing). */
      t0: number;
    };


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
  const showOnlySelectedInstance = useAppStore((s) => s.showOnlySelectedInstance);
  const nonVisibleNodesScope = useAppStore((s) => s.nonVisibleNodesScope);
  const colorPredicted = useAppStore((s) => s.colorPredicted);
  const showTrackScore = useAppStore((s) => s.showTrackScore);
  const showTrackNames = useAppStore((s) => s.showTrackNames);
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
  // Marker and edge style for labels and predictions (Preferences ▸ Display).
  const poseStyle = useAppStore(useShallow(pickPoseStyle));
  const lutMin = useAppStore((s) => s.lutMin);
  const lutMax = useAppStore((s) => s.lutMax);
  const lutGamma = useAppStore((s) => s.lutGamma);
  const lutInvert = useAppStore((s) => s.lutInvert);
  const intensityDtype = useAppStore((s) => s.intensityDtype);
  const intensityDefault = useAppStore((s) => s.intensityDefault);
  const colormap = useAppStore((s) => s.colormap);
  const rotation = useAppStore((s) => s.rotation);
  const overlayModelOutputs = useAppStore((s) => s.overlayModelOutputs);
  const overlayModelPaths = useAppStore((s) => s.overlayModelPaths);
  const defaultToPan = useAppStore((s) => s.defaultToPan);
  const fitSelection = useAppStore((s) => s.fitSelection);
  const followSelection = useAppStore((s) => s.followSelection);
  const actualSize = useAppStore((s) => s.actualSize);
  const qcOverlay = useQcFrameFlags();
  // the AI app's pending fixes on this frame (QC Review), drawn as ghost poses.
  const proposalGhosts = useProposalGhosts();
  // New instances AI apps proposed for this frame, drawn as ghosts (reviewed in the AI labeling panel).
  const { ghosts: aiInstanceGhosts } = useAiInstanceProposals();
  // For the mouse handlers, without adding to their dependencies.
  const aiGhostsRef = useRef(aiInstanceGhosts);
  aiGhostsRef.current = aiInstanceGhosts;
  // The proposed node being dragged to correct it, before it is accepted.
  const ghostDragRef = useRef<{ id: string; node: string } | null>(null);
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
  const samForBoxes = useAppStore((s) => s.samForBoxes);
  const samPendingBoxes = useSamQueueStore((s) => s.pending);
  const selectedBboxIdx = useAppStore((s) => s.selectedBboxIdx);
  const polygonToolMode = useAppStore((s) => s.polygonToolMode);
  const polygonDrawsMasks = useAppStore((s) => s.polygonDrawsMasks);
  const maskPolygonOn = polygonToolMode && polygonDrawsMasks;
  const roiToolOn = polygonToolMode && !polygonDrawsMasks;
  const maskPaintTool = useAppStore((s) => s.maskPaintTool);
  const brushSize = useAppStore((s) => s.brushSize);
  const brushShape = useAppStore((s) => s.brushShape);
  const selectedMaskIdx = useAppStore((s) => s.selectedMaskIdx);
  const hoveredMaskIdx = useAppStore((s) => s.hoveredMaskIdx);
  const showRois = useAppStore((s) => s.showRois);
  const selectedRoiKey = useAppStore((s) => s.selectedRoiKey);
  const hoveredRoiKey = useAppStore((s) => s.hoveredRoiKey);
  const roiShape = useAppStore((s) => s.roiShape);
  const roiWholeVideo = useAppStore((s) => s.roiWholeVideo);
  const bboxPosePreviewPadding = useAppStore((s) => s.bboxPosePreviewPadding);
  const bboxPosePreviewIncludePredicted = useAppStore((s) => s.bboxPosePreviewIncludePredicted);
  const maskPosePreview = useAppStore((s) => s.maskPosePreview);
  const maskPosePreviewIncludePredicted = useAppStore((s) => s.maskPosePreviewIncludePredicted);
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
  const [interactionMode, setInteractionMode] = useState<"idle" | "marquee" | "dragging" | "roi" | "zoomBox" | "scaling">("idle");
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
  // What the current node drag moves, decided at the press (nodeDragKind).
  const nodeDragKindRef = useRef<NodeDragKind>("node");
  // Scaling the selected instance by a corner of its selection box: the box
  // and the points (image coords; null = unplaced) when the drag began.
  const scaleDragRef = useRef<{
    instanceIdx: number;
    corner: ScaleCorner;
    rect: Rect;
    points: ([number, number] | null)[];
  } | null>(null);

  // Skeleton-builder transient gesture state (refs so mid-gesture updates don't
  // churn React; redraws are triggered via bumpOverlayVersion).
  const builderDragIdxRef = useRef<number | null>(null); // node being repositioned (place)
  const penStrokeRef = useRef<{ x: number; y: number }[]>([]); // live connect pen path
  const penLastRef = useRef<number | null>(null); // last node the pen touched
  const penActiveRef = useRef<boolean>(false); // a pen stroke is in progress
  const builderHoverIdxRef = useRef<number | null>(null); // builder node under cursor

  // Track drag-start and live screen positions for anchoring tooltip + inset
  const dragStartClient = useRef<{ clientX: number; clientY: number } | null>(null);
  const lastDragClientRef = useRef<{ clientX: number; clientY: number } | null>(null);
  // Timestamp of the last placement-mode click so a rapid final click that exits
  // placement mode doesn't immediately trigger empty-canvas double-click add.
  const lastPlacementClickAtRef = useRef(0);
  // Measured node-hover tooltip box size for non-overlapping placement.
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [tooltipSize, setTooltipSize] = useState({ width: 220, height: 105 });
  useLayoutEffect(() => {
    const el = tooltipRef.current;
    if (!el || !hoveredNode) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (w > 0 && h > 0) {
      setTooltipSize((prev) =>
        Math.abs(prev.width - w) > 1 || Math.abs(prev.height - h) > 1
          ? { width: w, height: h }
          : prev
      );
    }
  }, [hoveredNode, overlayVersion, interactionMode, selectedNodes.size]);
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

  // A pan-mode press off a user node: a drag pans, a click (no movement past
  // PAN_CLICK_MAX_MOVE_PX) selects on release, as in select mode. x/y = scene.
  const panClickRef = useRef<{
    clientX: number;
    clientY: number;
    x: number;
    y: number;
    shiftKey: boolean;
    moved: boolean;
  } | null>(null);

  // Track cursor scene position for placement-mode inset
  const cursorScene = useRef<{ x: number; y: number } | null>(null);

  // Track whether an undo snapshot has been taken for the current rotation gesture
  const rotationSnapshotTaken = useRef(false);

  // Double-tap spacebar zoom cycle (double taps: classifySpacePress)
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
  const [frameFailure, setFrameFailure] = useState(() => frameReadFailure(null));
  // The image on screen is not the current frame's: that frame's read came back
  // empty on every attempt, so the last painted frame of this video is kept and
  // shown washed out (lib/staleFrameImage.ts) until a frame is painted again.
  const [frameImageStale, setFrameImageStale] = useState(false);
  // When that mark was raised (performance.now()), null while there is none.
  const frameImageStaleSinceRef = useRef<number | null>(null);
  const clearFrameImageStale = () => {
    frameImageStaleSinceRef.current = null;
    setFrameImageStale(false);
  };
  // Frame indices whose image failed to read for the CURRENT video, accumulated
  // as the user navigates. "Locate Image…" relocates exactly these against a
  // picked folder — never re-probing the frames that already resolved. Reset
  // whenever the video changes.
  const missingFramesRef = useRef<Set<number>>(new Set());
  const [relocating, setRelocating] = useState(false);
  // Bumped to force the current frame to re-read after a relocation (frameIdx is
  // unchanged, so the read effect wouldn't otherwise re-run).
  const [readNonce, setReadNonce] = useState(0);
  // The next attempt at a video that didn't open again (see reopenWaitMs).
  const reopenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryReopenLater = (ms: number) => {
    reopenTimerRef.current ??= setTimeout(() => {
      reopenTimerRef.current = null;
      setReadNonce((n) => n + 1);
    }, ms);
  };
  useEffect(
    () => () => {
      if (reopenTimerRef.current) clearTimeout(reopenTimerRef.current);
      reopenTimerRef.current = null;
    },
    [video]
  );

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    /** Scene/frame coordinates of the click, for "Add Instance" placement. */
    sceneLocation: [number, number];
    instanceIdx: number | null;
    nodeIdx: number | null;
    /** Fading out: still mounted until ContextMenu reports `onClosed`. */
    closing?: boolean;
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
  // Mask brush / eraser: the stroke being painted (image coords), the mask it
  // paints (null: a new one), and the pointer, for the brush-size ring.
  const [brushStroke, setBrushStrokeState] = useState<Pt[] | null>(null);
  const brushStrokeRef = useRef<Pt[] | null>(null);
  const brushTargetRef = useRef<number | null>(null);
  const setBrushStroke = useCallback((next: Pt[] | null) => {
    brushStrokeRef.current = next;
    setBrushStrokeState(next);
  }, []);
  const [brushCursor, setBrushCursor] = useState<Pt | null>(null);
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

  // The shown frame, in a canvas we own, so we can re-draw with transforms.
  // Every frame canvas is freed (releaseCanvas) the moment nothing draws from
  // it (replaced, superseded, unmounted): its pixel memory is not left for
  // garbage collection to find (#658).
  const frameBitmapRef = useRef<OffscreenCanvas | null>(null);
  // Frame index frameBitmapRef holds (it lags frameIdx while a read is in flight).
  const frameBitmapIdxRef = useRef<number | null>(null);
  // Video that frame belongs to: another video's image is never kept as a
  // stand-in for a frame of this one.
  const frameBitmapVideoRef = useRef<unknown>(null);
  // SAM (lib/sam) reads the shown frame's pixels through this.
  useEffect(
    () =>
      setDisplayedFrameSource(() => {
        const image = frameBitmapRef.current;
        const frameIdx = frameBitmapIdxRef.current;
        const video = frameBitmapVideoRef.current as Video | null;
        return image && frameIdx !== null && video ? { image, video, frameIdx } : null;
      }),
    [],
  );
  // Intensity display (lib/intensity.ts). The shown frame's native pixels (deep
  // videos only), the backend's ImageData when it gave one (8-bit pixels with
  // no canvas readback), and a version that changes with every new frame: the
  // adjusted-frame cache's key, so pan/zoom redraws never recompute.
  const frameRawRef = useRef<RawPixelFrame | null>(null);
  // Whether the decoded frame shows those native pixels inverted (MinIsWhite).
  const frameInvertRef = useRef(false);
  const nativeFramesRef = useRef<NativeFrameReader | null>(null);
  const frameImageDataRef = useRef<ImageData | null>(null);
  const frameVersionRef = useRef(0);
  const frameRgbaRef = useRef<{ version: number; data: Uint8ClampedArray | null } | null>(null);
  const adjustCacheRef = useRef<AdjustedFrameCache<OffscreenCanvas> | null>(null);
  // What the main canvas last drew (the adjusted frame when adjustments are on),
  // so the magnifier shows the same look.
  const displayFrameRef = useRef<CanvasImageSource | null>(null);
  // The video whose intensity defaults are in the store.
  const intensityVideoRef = useRef<unknown>(null);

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
    // What this effect last set, so a change is applied once (and Shift's
    // magnifier redraws only when it really changes).
    let held: HeldKeys = NOTHING_HELD;
    const setHeld = (next: HeldKeys) => {
      if (next.space !== held.space) setIsSpaceHeld(next.space);
      if (next.cmd !== held.cmd) setIsCmdHeld(next.cmd);
      const shiftChanged = next.shift !== held.shift;
      held = next;
      if (shiftChanged) {
        setIsShiftHeld(next.shift);
        useAppStore.getState().bumpOverlayVersion();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat) {
        // Don't hijack space when typing in an input/textarea
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        e.preventDefault();

        // One classifier (lib/spaceTap.ts) decides double taps for both this
        // zoom cycle and the Space Play/Pause tap, so one gesture never gets
        // a zoom from one and a play toggle from the other. Only a plain Space
        // outside dialogs/menus counts; anything else still pans when held.
        if (classifySpacePress(e) === "double") {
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
        setHeld({ ...held, space: true });
      }
      if (e.key === "Meta" || e.key === "Control") {
        setHeld({ ...held, cmd: true });
      }
      if (e.key === "Shift" && !e.repeat) {
        setHeld({ ...held, shift: true });
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        setHeld({ ...held, space: false });
      }
      if (e.key === "Meta" || e.key === "Control") {
        setHeld({ ...held, cmd: false });
      }
      if (e.key === "Shift") {
        setHeld({ ...held, shift: false });
      }
    };
    // A keyup the page never gets (⌘⇧4's screenshot tool, switching windows)
    // would leave a key held, e.g. the Shift magnifier stuck on: a mouse event
    // says which modifiers are really down, and losing focus releases all.
    const handleMouse = (e: MouseEvent) => setHeld(reconcileWithMouse(held, e));
    const handleBlur = () => setHeld(NOTHING_HELD);
    const handleVisibility = () => {
      if (document.hidden) setHeld(NOTHING_HELD);
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("mousemove", handleMouse, true);
    window.addEventListener("mousedown", handleMouse, true);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("mousemove", handleMouse, true);
      window.removeEventListener("mousedown", handleMouse, true);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibility);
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

  // Mark node Unlabeled (U) or Absent (Shift+U) — works in both active node
  // placement mode (mark current target and advance forward) and normal
  // selection/hover mode (mark selected or hovered user nodes).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      let targetState: PointState | null = null;
      if (eventMatchesAction(e, "mark node unlabeled")) {
        targetState = "unlabeled";
      } else if (eventMatchesAction(e, "mark node absent")) {
        targetState = "absent";
      }
      if (!targetState) return;

      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.target as HTMLElement)?.isContentEditable) return;

      const store = useAppStore.getState();
      const lf = store.labeledFrame;
      if (!lf) return;

      // Active placement mode: mark the active placement node and step forward.
      if (
        store.labelingMode === "place" &&
        store.instance &&
        !(store.instance instanceof PredictedInstance) &&
        store.placementNodeIdx !== null
      ) {
        const instanceIdx = lf.instances.indexOf(store.instance);
        const nodeIdx = store.placementNodeIdx;
        if (instanceIdx < 0 || nodeIdx < 0 || nodeIdx >= store.instance.points.length) return;
        e.preventDefault();
        const blocked = isViewOnlyLabels(store.labels);
        void commandContext.execute(SetPointState, {
          nodes: [{ instanceIdx, nodeIdx }],
          state: targetState,
        });
        if (blocked) return;
        const nextIdx = nextUnplacedNodeForward(store.instance.points, nodeIdx);
        if (nextIdx !== -1) {
          store.set("placementNodeIdx", nextIdx);
        } else {
          store.exitPlacementMode();
        }
        return;
      }

      // Normal mode: selected nodes first, else hovered node.
      const resolveDirectTargetState = (
        targets: { instanceIdx: number; nodeIdx: number }[],
      ): PointState => {
        if (targetState !== "unlabeled") return targetState;
        const placedUserPts = targets
          .map(({ instanceIdx, nodeIdx }) => {
            const inst = lf.instances[instanceIdx];
            if (!inst || inst instanceof PredictedInstance) return undefined;
            return inst.points[nodeIdx];
          })
          .filter((p): p is NonNullable<typeof p> => p !== undefined && hasPointCoords(p));
        // Pressing U on already-unlabeled placed node(s) toggles them back to visible.
        if (
          placedUserPts.length > 0 &&
          placedUserPts.every((p) => getPointState(p) === "unlabeled")
        ) {
          return "visible";
        }
        return "unlabeled";
      };

      if (selectedNodes.size > 0) {
        e.preventDefault();
        const targets = [...selectedNodes].map(parseNodeKey);
        const nextState = resolveDirectTargetState(targets);
        void commandContext.execute(SetPointState, {
          nodes: targets,
          state: nextState,
        });
        if (nextState === "absent" && !isViewOnlyLabels(store.labels)) {
          setSelectedNodes(new Set());
        }
      } else if (hoveredNode) {
        e.preventDefault();
        const targets = [{ instanceIdx: hoveredNode.instanceIdx, nodeIdx: hoveredNode.nodeIdx }];
        const nextState = resolveDirectTargetState(targets);
        void commandContext.execute(SetPointState, {
          nodes: targets,
          state: nextState,
        });
        if (nextState === "absent" && !isViewOnlyLabels(store.labels)) {
          setHoveredNode(null);
        }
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
      if (refuseEditIfViewOnly()) return;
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
  /** Zoom and pan so these drawn boxes (their rotated corners, + padding) fill the view. */
  const fitBoxes = (boxes: object[]) => {
    const pts = boxes.flatMap((b) =>
      ((b as { corners?: number[][] }).corners ?? []).map(([x, y]) => ({ x, y })),
    );
    applyView(fitPointsView(pts, canvasFit));
  };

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

  // Take the shown frame's canvas off screen and free it. The magnifier must
  // not keep drawing from it (a freed canvas can't be drawn).
  const dropShownFrame = (next: OffscreenCanvas | null) => {
    const prev = frameBitmapRef.current;
    frameBitmapRef.current = next;
    if (!prev || prev === next) return;
    if (displayFrameRef.current === prev) displayFrameRef.current = next;
    releaseCanvas(prev);
  };

  // The current frame has no image to show and nothing can stand in for it
  // (its read threw, or came back empty with no earlier frame of this video on
  // screen). Blank the canvas — don't leave the previously-viewed frame up,
  // which reads as "nothing happened" — and flag the per-frame placeholder
  // with what went wrong.
  const showFrameImageMissing = (failure: { title: string; detail: string }) => {
    dropShownFrame(null);
    frameBitmapIdxRef.current = null;
    frameBitmapVideoRef.current = null;
    clearFrameImageStale();
    // Keep the video's frame size when it is known rather than collapse it to
    // 0x0: with no size the overlays are drawn unscaled from the corner, so
    // this frame's poses would jump away from where they sit on every other
    // frame.
    const shape = lastVideoRef.current?.shape;
    const w = shape?.[2] ?? 0;
    const h = shape?.[1] ?? 0;
    setFrameDims((prev) => (prev[0] === w && prev[1] === h ? prev : [w, h]));
    setBitmapVersion((v) => v + 1);
    setFrameFailure(failure);
    setFrameImageMissing(true);
  };

  // Frame reads, latest frame wins (see lib/latestFrameLoader.ts). A read per
  // frameIdx change that ran to completion let reads pile up behind a slow
  // backend: the background froze while the overlays kept moving, and the
  // frame you stopped on appeared only once every stale read before it had
  // finished. The loader never paints an older frame over a newer one, skips
  // frames asked for while a non-mp4 read is busy, aborts a scrub read the
  // moment a newer position supersedes it, and re-reads the final frame if its
  // read comes back empty, so the frame shown always ends up matching frameIdx
  // (or, when every re-read is empty too, the last painted frame stays up
  // washed out: see `empty`).
  const [frameLoader] = useState(
    () =>
      new LatestFrameLoader<LoadedFrame>({
        commit: (idx, loaded) => {
          // Whatever is painted now is this frame's own: no longer a stand-in.
          clearFrameImageStale();
          if (loaded.kind === "blank") {
            // No usable backend (missing file, failed lazy open, unsupported
            // codec) — blank the canvas instead of leaving the previously
            // viewed video's frame on screen, which reads as "nothing
            // happened" when a Locate-video placeholder is the only cue.
            dropShownFrame(null);
            frameBitmapIdxRef.current = null;
            frameBitmapVideoRef.current = null;
            setFrameDims((prev) => (prev[0] === 0 && prev[1] === 0 ? prev : [0, 0]));
            setBitmapVersion((v) => v + 1);
            return;
          }
          const { video: v, bmp } = loaded;
          // New video: settle its dtype + default window, resetting the window
          // when the native domain changed (windowOnVideoSwitch).
          if (intensityVideoRef.current !== v && loaded.defaultWindow) {
            const st = useAppStore.getState();
            const prev =
              intensityVideoRef.current === null
                ? null
                : { dtype: st.intensityDtype, defaultWindow: st.intensityDefault };
            const next = { dtype: loaded.dtype, defaultWindow: loaded.defaultWindow };
            const [lo, hi] = windowOnVideoSwitch(prev, next, [st.lutMin, st.lutMax]);
            intensityVideoRef.current = v;
            useAppStore.setState({
              intensityDtype: loaded.dtype,
              intensityDefault: next.defaultWindow,
              lutMin: lo,
              lutMax: hi,
            });
          }
          frameRawRef.current = loaded.rawFrame;
          frameInvertRef.current = loaded.rawInverted;
          frameImageDataRef.current = loaded.frameImageData;
          frameVersionRef.current += 1;

          // Histogram is computed OFF this path — see the debounced effect below.
          // It needs a full-frame getImageData (a GPU->CPU readback that costs
          // ~200-340ms in WKWebView); running it here blocked every seek. The frame
          // now paints immediately and the histogram catches up when nav settles.
          dropShownFrame(bmp);
          frameBitmapIdxRef.current = idx;
          frameBitmapVideoRef.current = v;
          setFrameDims((prev) => (prev[0] === bmp.width && prev[1] === bmp.height ? prev : [bmp.width, bmp.height]));
          setBitmapVersion((n) => n + 1);
          if (debugFlags.logSeeking) console.debug(`[seek] frame ${idx} rendered (${bmp.width}x${bmp.height}) total ${(performance.now() - loaded.t0).toFixed(1)}ms`);

          // Proactive decode-ahead (scrub-proxy v2, Thread A): while playing, keep
          // the backend decoding ahead of the playhead so the next getFrame is a
          // cache hit instead of a blocking keyframe→+lookahead decode (the ~2 s
          // periodic play-freeze). Fire-and-forget; the backend coalesces repeat
          // calls and a demand read/seek preempts it. Feature-detected so it's a
          // no-op on backends (or an older sleap-io pin) without the method.
          // From the playhead, not the frame just painted: an older read landing
          // late must not start decoding a stretch the playhead already passed.
          const st = useAppStore.getState();
          // Off in Preferences ▸ Navigation & playback ▸ Decode ahead while playing.
          if (st.decodeAheadOnPlay && shouldDecodeAhead({ isPlaying: st.isPlaying, isScrubbing: st.isScrubbing })) {
            (
              v.backend as {
                decodeAhead?: (fromFrame: number) => void;
              } | null
            )?.decodeAhead?.(st.frameIdx);
          }
        },
        fail: (idx, err) => {
          // A video that didn't open again was logged when it was tried; this
          // comes back for every frame asked for until the next attempt.
          const notReopened = err instanceof VideoReopenError;
          if (!notReopened) console.error("Failed to render frame:", err);
          // A resolved backend whose individual frame file can't be read (e.g. one
          // missing image in an otherwise-located sequence). This is the lazy,
          // at-view-time discovery that replaces the old eager load-time per-frame
          // existence sweep.
          showFrameImageMissing(frameReadFailure(err));
          // Remember this frame so a later "Locate Image…" can relocate it (and
          // any other frames found missing) without re-probing the whole list.
          if (!notReopened) missingFramesRef.current.add(idx);
        },
        // The read of the frame the viewer is on gave no image, even after the
        // loader's re-reads (a decoder that produces nothing for this frame).
        // The image on screen belongs to another frame while the overlays,
        // seekbar and status bar already show this one. Blanking it is jarring
        // when moving quickly through a video with many such frames, so it
        // stays up, washed out so it is not taken for this frame's own image.
        // Nothing is recorded in missingFramesRef: no image file is missing.
        empty: (idx) => {
          const shown = frameBitmapRef.current ? frameBitmapIdxRef.current : null;
          if (shown !== null && frameBitmapVideoRef.current === lastVideoRef.current) {
            console.warn(
              `[video] frame ${idx}: the read returned no image; keeping frame ${shown}'s image, washed out`
            );
            // Not restarted by a second empty frame in a row: the mark is
            // already showing.
            frameImageStaleSinceRef.current ??= performance.now();
            setFrameImageStale(true);
            return;
          }
          // Nothing of this video to keep (its first read, or the view is
          // already blank): say so instead of leaving an unexplained empty view
          // or another video's image.
          console.warn(`[video] frame ${idx}: the read returned no image; blanking the view`);
          showFrameImageMissing(EMPTY_FRAME_READ);
        },
        // Release the scrub serialization gate so the seekbar drag loop can
        // issue the next frame. The gated (non-mp4) scrub loop only issues
        // while no read is loading, so there is nothing in flight to race.
        settled: () => useAppStore.getState().set("frameLoading", false),
        // A frame that was read but will never be painted (superseded while
        // loading, or older than what is on screen): free its canvas.
        discard: (loaded) => {
          if (loaded.kind === "frame") releaseCanvas(loaded.bmp);
        },
      })
  );
  useEffect(
    () => () => {
      // Unmount: free the frame canvases now. Reads still in flight free
      // theirs through the loader's discard hook when they land.
      frameLoader.cancel();
      dropShownFrame(null);
      displayFrameRef.current = null;
      const neighbors = neighborFramesRef.current;
      for (const c of neighbors.frames.values()) releaseCanvas(c);
      neighbors.frames = new Map();
    },
    [frameLoader]
  );
  // What the last read was for, to tell a forced re-read (new video, readNonce,
  // backend swap) from an ordinary frame change.
  const readKeyRef = useRef<{ video: unknown; readNonce: number; backendSwapNonce: number } | null>(null);

  // Load the current frame (convert to ImageBitmap, trigger dimension update)
  useEffect(() => {
    if (!video) {
      frameLoader.cancel();
      readKeyRef.current = null;
      // Release the scrub gate even when we can't read, so the seekbar loop
      // never jams waiting on a read that will never happen.
      useAppStore.getState().set("frameLoading", false);
      return;
    }

    const prevKey = readKeyRef.current;
    const force =
      prevKey === null ||
      prevKey.video !== video ||
      prevKey.readNonce !== readNonce ||
      prevKey.backendSwapNonce !== backendSwapNonce;
    readKeyRef.current = { video, readNonce, backendSwapNonce };

    // Moving on before the stale-image mark has started to show (a held arrow
    // key, playback): drop it unseen rather than pulse it over every frame
    // that has no image. Once showing, it stays until a frame is painted.
    if (dropStaleMarkOnRequest(frameImageStaleSinceRef.current, performance.now())) {
      frameImageStaleSinceRef.current = null;
      setFrameImageStale(false);
    }

    // Abort-preempt (scrub-proxy v2, Thread B): a SCRUB read is aborted when a
    // newer cursor position supersedes it, so the decode chases the cursor
    // instead of finishing frames the user already dragged past. Playback and
    // stepping reads are never aborted (see `concurrent` below for how they
    // overlap). Backends that ignore the signal (ImageVideo/HDF5) are
    // unaffected; the mp4 backend acts on it, in concert with the Seekbar's
    // chase-newest scrub loop.
    const isScrubbing = useAppStore.getState().isScrubbing;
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
      nativeFramesRef.current?.clear();
    }

    // Read-ahead prefetch decision (see shouldPrefetch): ON for sequential
    // stepping/playback (jump within a couple of frames), OFF for a scrub or a
    // large discrete jump (Next/Prev Suggestion, Next/Prev Labeled Frame,
    // Go-to-frame) whose read-ahead frames are never viewed. Record this
    // request as the baseline for the next one's jump-distance measurement.
    const prevFrameIdx = prevFrameIdxRef.current;
    prevFrameIdxRef.current = frameIdx;
    // Off altogether in Preferences ▸ Navigation & playback ▸ Read ahead.
    const prefetch =
      useAppStore.getState().imageReadAhead &&
      shouldPrefetch({
        prev: prevFrameIdx,
        next: frameIdx,
        isScrubbing,
      });

    const readFrame = async (signal: AbortSignal): Promise<LoadedFrame | null> => {
      // Fresh read: clear any prior per-frame "image missing" flag; a failed
      // read re-raises it (the loader's fail hook). The notice of a video that
      // didn't open again stays up until it does, rather than blink per frame.
      if (!hasReopenFailed(video)) setFrameImageMissing(false);
      // Lazy video backends: the decoder is deferred at load (open one video,
      // not all N), and closed again once the user has moved on to other videos
      // (videoBackendPool.ts). Open it when it is viewed, then read.
      // Capture the frame count as the seekbar currently sees it BEFORE opening
      // the backend: a lazy/transcoded backend sets video.shape[0] during
      // ensureVideoBackend (not via getFrame), so reading it afterwards would
      // miss the null→real transition and never markVideoUpdated() — leaving the
      // Seekbar's memoized totalFrames stuck (e.g. at 0 → hover always "Frame 1").
      const framesBefore = video.shape?.[0] ?? null;
      if (!video.backend || isVideoReopening(video)) {
        // Opens by byte-range internally (RangeSource) — no whole-file read.
        // Nothing to open from (a missing video): the view stays blank.
        const wait = reopenWaitMs(video);
        const ok = await ensureVideoBackend(video);
        // The user went on meanwhile: nothing to report here.
        const now = useAppStore.getState();
        if (signal.aborted || now.video !== video) return null;
        if (!ok) {
          // Too soon after a failed attempt for another one: make it once the
          // wait is over, so the frame stopped on is not left without one.
          if (wait > 0) retryReopenLater(wait);
          if (now.frameIdx !== frameIdx) return null;
          // Its file is there but it didn't open: say so.
          if (isVideoDeferred(video)) throw new VideoReopenError(video.backendError?.message);
          return { kind: "blank" };
        }
        setFrameImageMissing(false);
        if (!video.backend) return null; // closed again already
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
      } = { prefetch, signal, scrub: isScrubbing };
      const frame = await video.getFrame(frameIdx, getFrameOpts);
      followTiffFrameCount(video, framesBefore);
      // The frame count can become known here two ways: a deferred embedded
      // backend corrects video.shape[0] on this first getFrame, or a lazy/
      // transcoded backend set it during ensureVideoBackend above. Either way,
      // if it changed from what the seekbar last saw, nudge the store so the
      // seekbar/status bar re-read the real extent (not the JSON-seeded stand-in).
      if ((video.shape?.[0] ?? null) !== framesBefore) {
        useAppStore.getState().markVideoUpdated();
      }
      if (debugFlags.logSeeking) console.debug(`[seek] getFrame(${frameIdx}) returned ${frame?.constructor?.name ?? "null"} in ${(performance.now() - t0).toFixed(1)}ms`);
      if (signal.aborted || !frame) {
        if (debugFlags.logSeeking && signal.aborted) console.debug(`[seek] frame ${frameIdx} cancelled`);
        return null;
      }

      // Copy the backend's frame into an OffscreenCanvas we own via a fast GPU
      // blit (drawImage) / putImageData — NOT createImageBitmap(). The MP4
      // backend caches & reuses the returned ImageBitmap, so we can't hold or
      // close it; the old defensive `createImageBitmap(frame)` clone did that
      // but is pathologically slow in WKWebView (~300 ms for a 1280x1024 frame,
      // which dominated every seek). A drawImage into our own canvas is ~1-5 ms
      // and leaves the backend's cache untouched. The canvas must be freed on
      // every path that doesn't return it to the loader.
      let bmp: OffscreenCanvas;
      // 8-bit pixels already in hand (no canvas readback needed to adjust them).
      let frameImageData: ImageData | null = null;

      if (frame instanceof ImageBitmap) {
        bmp = new OffscreenCanvas(frame.width, frame.height);
        bmp.getContext("2d")?.drawImage(frame, 0, 0);
      } else if (frame instanceof ImageData) {
        bmp = new OffscreenCanvas(frame.width, frame.height);
        bmp.getContext("2d")?.putImageData(frame, 0, 0);
        frameImageData = frame;
      } else if (frame instanceof ArrayBuffer || frame instanceof Uint8Array) {
        // Raw decoder output may be grayscale (1ch), RGB (3ch), or RGBA
        // (4ch) — infer the real channel count (parity with the export
        // pipeline's decodeExportFrame) instead of assuming 4, which throws
        // a RangeError for anything else.
        const bytes =
          frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame;
        const shape = video.shape;
        if (!shape) return null;
        const [, h, w] = shape;
        const channels = inferFrameChannels(bytes.length, w, h, shape[3]);
        const rgba = expandFrameBytesToRGBA(bytes, w, h, channels);
        const imageData = new ImageData(rgba, w, h);
        bmp = new OffscreenCanvas(w, h);
        bmp.getContext("2d")?.putImageData(imageData, 0, 0);
        frameImageData = imageData;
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
        frameImageData = imageData;
      } else {
        return null;
      }

      // Superseded from here on: the canvas is freed, not handed to the loader.
      const dropFrame = (): null => {
        releaseCanvas(bmp);
        return null;
      };
      if (signal.aborted) {
        if (debugFlags.logSeeking) console.debug(`[seek] frame ${frameIdx} cancelled after decode`);
        return dropFrame();
      }

      // A deep (>8-bit) video's native pixels: the intensity window, its
      // histogram and Auto work in native units (lib/intensity.ts). The 8-bit
      // frame above stays what everything else (export, embedding, ...) reads.
      // TIFF stacks cache the raw frame getFrame just decoded, so this is
      // normally a cache hit; image sequences decode it once more.
      const dtype = video.dtype ?? "uint8";
      let rawFrame: RawPixelFrame | null = null;
      let rawInverted = false;
      if (dtype !== "uint8") {
        try {
          nativeFramesRef.current ??= new NativeFrameReader();
          const native = await nativeFramesRef.current.read(video, frameIdx, {
            signal,
            prefetch: false,
          });
          rawFrame = native?.raw ?? null;
          rawInverted = native?.inverted ?? false;
        } catch (err) {
          console.warn("[intensity] native frame read failed:", err);
        }
        if (signal.aborted) return dropFrame();
      }
      // A new video's default intensity window (applied on paint).
      let defaultWindow: [number, number] | null = null;
      if (intensityVideoRef.current !== video) {
        let w: readonly number[];
        try {
          w =
            dtype === "uint8"
              ? WINDOW_8BIT
              : await defaultIntensityWindow(video.backend, rawFrame);
        } catch (err) {
          dropFrame();
          throw err;
        }
        if (signal.aborted) return dropFrame();
        defaultWindow = [w[0], w[1]];
      }
      return {
        kind: "frame",
        video,
        bmp,
        frameImageData,
        rawFrame,
        rawInverted,
        dtype,
        defaultWindow,
        t0,
      };
    };

    // The mp4 backends (detected by decodeAhead, as the Seekbar does) drop
    // stale queued reads themselves and serve frames their running decode has
    // already produced from cache, so their reads overlap. The others (HDF5,
    // image sequences, TIFF) work through every read they're given, so they
    // get one at a time, newest first. Looks through the grayscale / crop
    // wrappers (`inner`), which pass every read straight to the mp4 backend.
    const concurrent = backendDropsStaleReads(video.backend);
    frameLoader.request({
      frame: frameIdx,
      preempt: isScrubbing,
      concurrent,
      force,
      // Held for the whole read: going through videos quickly must not close
      // this one under it.
      load: async (signal) => {
        const release = holdVideoBackend(video);
        try {
          return await readFrame(signal);
        } finally {
          release();
        }
      },
    });
  }, [video, frameIdx, readNonce, backendSwapNonce, frameLoader]);

  /**
   * The shown frame's 8-bit RGBA pixels: the backend's ImageData when it gave
   * one, else ONE canvas readback per frame (shared by the histogram and the
   * adjusted-frame cache). Reads refs only.
   */
  function frameRgba(): Uint8ClampedArray | null {
    const version = frameVersionRef.current;
    const cached = frameRgbaRef.current;
    if (cached && cached.version === version) return cached.data;
    const bmp = frameBitmapRef.current;
    let data: Uint8ClampedArray | null = frameImageDataRef.current?.data ?? null;
    if (!data && bmp) {
      data = bmp.getContext("2d")?.getImageData(0, 0, bmp.width, bmp.height).data ?? null;
    }
    frameRgbaRef.current = { version, data };
    return data;
  }

  // Frame histogram, computed OFF the seek path. A full-frame getImageData is a
  // GPU->CPU readback (~200-340ms in WKWebView) — doing it inline blocked every
  // jump. Keyed on bitmapVersion and debounced, so rapid arrow/scrub navigation
  // pays it once (when nav settles), never per intermediate frame. Skipped while
  // scrubbing. `bmp` is now an OffscreenCanvas we own, so we read straight from
  // its context (no extra canvas/drawImage).
  //
  // A deep video's histogram comes from its native pixels over their own range
  // (lib/intensity.ts); an 8-bit frame's from its pixels: the backend's
  // ImageData when it gave one, else one shared readback per frame.
  useEffect(() => {
    if (useAppStore.getState().isScrubbing) return;
    const id = setTimeout(() => {
      const st = useAppStore.getState();
      const raw = frameRawRef.current;
      if (st.intensityDtype !== "uint8" && raw) {
        const [lo, hi] = histogramRange(raw, st.intensityDefault);
        st.set("frameHistogram", computeHistogram(raw, lo, hi));
        return;
      }
      const d = frameRgba();
      if (!d) return;
      st.set("frameHistogram", histogramFromRgba(d));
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
    // A neighbor canvas that leaves the store is freed at once, not left for
    // garbage collection.
    const dropNeighbors = () => {
      for (const c of store.frames.values()) releaseCanvas(c);
      store.frames = new Map();
    };
    if (store.video !== video) {
      store.video = video;
      dropNeighbors();
    }
    if (!temporalLoupe && store.frames.size > 0) {
      dropNeighbors();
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
    for (const [idx, canvas] of [...store.frames]) {
      if (wanted.includes(idx)) continue;
      store.frames.delete(idx);
      releaseCanvas(canvas);
    }
    let cancelled = false;
    const id = setTimeout(async () => {
      for (const idx of wanted) {
        if (cancelled) return;
        if (store.frames.has(idx)) continue;
        try {
          // pinned: a background read. Unpinned, the mp4 backend takes it as
          // the newest demand read and drops the viewer's still-queued read
          // of the current frame, so that frame would never be painted.
          const canvas = await withOpenVideo(video, async () =>
            frameToCanvas(
              await video.getFrame(idx, { prefetch: false, pinned: true }),
              video.shape
            )
          );
          if (cancelled || store.video !== video) {
            releaseCanvas(canvas);
            return;
          }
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
      // Intensity window / gamma / invert / colormap: one composed lookup, one
      // pass, cached per (frame version, adjustment), so a pan/zoom/resize
      // redraw only blits the cached frame (lib/intensity.ts). Untouched
      // settings draw the frame as decoded (zero cost). A deep frame whose
      // native pixels couldn't be read is drawn as decoded rather than adjusted
      // in the wrong units.
      const adj = { lo: lutMin, hi: lutMax, gamma: lutGamma, invert: lutInvert, colormap };
      const deep = intensityDtype !== "uint8";
      const raw = deep ? frameRawRef.current : null;
      let src: CanvasImageSource = bmp;
      if (!isIdentityAdjust(adj, intensityDefault) && (!deep || raw)) {
        adjustCacheRef.current ??= new AdjustedFrameCache<OffscreenCanvas>((rgba, w, h, prev) => {
          const out = prev && prev.width === w && prev.height === h ? prev : new OffscreenCanvas(w, h);
          out.getContext("2d")?.putImageData(new ImageData(rgba, w, h), 0, 0);
          return out;
        });
        const adjusted = adjustCacheRef.current.get(
          {
            version: frameVersionRef.current,
            width: bmp.width,
            height: bmp.height,
            raw,
            rgba: frameRgba,
          },
          raw && frameInvertRef.current ? { ...adj, invert: !adj.invert } : adj
        );
        if (adjusted) src = adjusted;
      }
      displayFrameRef.current = src;
      ctx.drawImage(src, 0, 0);
    } catch {
      // Bitmap was closed (detached) by a racing frame load — skip, next frame will redraw
    }
    ctx.restore();
  }, [frameDims, containerSize, zoom, panX, panY, baseScale, offsetX, offsetY, bitmapVersion, lutMin, lutMax, lutGamma, lutInvert, intensityDtype, intensityDefault, colormap, rotation]);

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
  // Several skeletons (mice + pellets): each gets its own colour / marker
  // shape. Empty on single-skeleton projects, which draw exactly as before.
  const skeletonStyleMap = useSkeletonStyles();
  const renderedInstances = useMemo<RenderedInstance[]>(() => {
    if (!labeledFrame || !showInstances) return [];
    const tracks = labels?.tracks ?? [];
    const frameInstanceTracks = labeledFrame.instances.map((i) => i.track);
    const resolvedColorTarget = resolveColorTarget(distinctlyColor, projectHasTracks);
    const vis = {
      showInstances, hiddenInstances, viewOnlyInstance, showNonVisibleOverride,
      showOnlySelectedInstance, nonVisibleNodesScope,
      focusInstance: focusedInstance(selectedInstance, labeledFrame.instances),
    };
    // An accepted prediction stays on the frame, hidden behind its label (as
    // in PyQt SLEAP): not drawn, not hit.
    const used = usedPredictions(labeledFrame);
    return labeledFrame.instances.map((inst, idx) => {
      const isPredicted = inst instanceof PredictedInstance;
      const skeleton = inst.skeleton;
      const skStyle = skeletonStyleMap.get(skeleton);
      // A skeleton colour replaces the instance/track colour (predictions keep
      // their grey unless "color predicted" is on, as for any colour).
      const skColor = skStyle?.color && !(isPredicted && !colorPredicted) ? skStyle.color : null;
      const color = skColor ?? getInstanceColor(
        palette, distinctlyColor, idx, inst.track, tracks, isPredicted, colorPredicted, projectHasTracks, frameInstanceTracks, trackColorOverrides
      );

      // Per-node colors when (resolved) distinctlyColor === "node"
      const nodeColors = !skColor && resolvedColorTarget === "node" && !(isPredicted && !colorPredicted)
        ? skeleton.nodes.map((_, nIdx) => getPaletteColor(palette, nIdx, skeleton.nodes.length))
        : undefined;

      // Per-edge colors when (resolved) distinctlyColor === "edge"
      const edgeIndices = skeleton.edgeIndices;
      const edgeColors = !skColor && resolvedColorTarget === "edge" && !(isPredicted && !colorPredicted)
        ? edgeIndices.map((_, eIdx) => getPaletteColor(palette, eIdx, edgeIndices.length))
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
        visible: instanceVisible(vis, inst) && !used.has(inst as PredictedInstance),
        showNonVisible: instanceShowsNonVisible(vis, inst, showNonVisibleNodes),
        markerShape: skStyle?.shape,
      };
    });
  }, [
    skeletonStyleMap,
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
    showOnlySelectedInstance,
    nonVisibleNodesScope,
    video,
    overlayVersion,
  ]);
  renderedInstancesRef.current = renderedInstances;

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
    const ignore = ignoreCategory(labels);
    const catColors = new Map<string, RGB | null>();
    const catColor = (name: string) => {
      if (!catColors.has(name)) catColors.set(name, hexToRgb(categoryColor(labels, name)));
      return catColors.get(name) ?? null;
    };
    return buildRenderedBboxes(boxes, {
      // An accepted prediction stays on the frame, hidden behind its label.
      hidden: usedPredictedBoxes(labeledFrame),
      selected: selectedBboxIdx !== null ? boxes[selectedBboxIdx] ?? null : null,
      pending: samPendingBoxes,
      toImage: (x, y) => toImageCoords(video, x, y),
      ignoreCategory: ignore,
      colorFor: (box, idx) =>
        bboxColor({
          isIgnore: !!ignore && box.category === ignore,
          categoryColor: box.category ? catColor(box.category) : null,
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
    samPendingBoxes,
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

  // Masks from Poses dialog: the masks it would add on this frame, in their
  // instance's color, dashed. Recomputed as its sliders move.
  const renderedPoseMaskPreview = useMemo<RenderedMask[]>(() => {
    if (!maskPosePreview || !labeledFrame || !video || !showInstances) return [];
    const grid = maskGridFor(video, frameDims);
    if (!grid) return [];
    const made = derivePoseMasks(labeledFrame, maskPosePreview, grid, {
      includePredicted: maskPosePreviewIncludePredicted,
    });
    if (made.length === 0) return [];
    const instanceColor = new Map<unknown, RGB>();
    labeledFrame.instances.forEach((inst, i) => {
      const ri = renderedInstances[i];
      if (ri) instanceColor.set(inst, ri.color);
    });
    return buildRenderedMasks(
      made.map((m) => m.mask),
      {
        toImage: (x, y) => toImageCoords(video, x, y),
        // The color the mask will have once added (linked instance, else track, else position).
        colorFor: (mask, idx) =>
          maskColor({
            index: (labeledFrame.masks?.length ?? 0) + idx,
            isPredicted: mask instanceof PredictedSegmentationMask,
            colorPredicted,
            colorTarget: resolveColorTarget(distinctlyColor, projectHasTracks),
            linkedInstanceColor: mask.instance ? instanceColor.get(mask.instance) ?? null : null,
            track: mask.track ?? mask.instance?.track ?? null,
            tracks: labels?.tracks ?? [],
            palette,
            trackColorOverrides,
          }),
      },
    ).map((m) => ({ ...m, isPreview: true }));
  }, [
    maskPosePreview,
    maskPosePreviewIncludePredicted,
    labeledFrame,
    video,
    showInstances,
    frameDims,
    renderedInstances,
    labels,
    palette,
    distinctlyColor,
    colorPredicted,
    projectHasTracks,
    trackColorOverrides,
    overlayVersion,
  ]);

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

  // One drawing tool at a time (box, polygon, mask brush / eraser): turning
  // one on turns the others off. Leaving the polygon tool drops an unfinished
  // polygon; leaving the brush, an unfinished stroke.
  useEffect(() => {
    if (!polygonToolMode) {
      setMaskPolygon(null);
      setPolygonCursor(null);
      return;
    }
    const st = useAppStore.getState();
    if (st.bboxDrawMode) st.set("bboxDrawMode", false);
    if (st.maskPaintTool) st.set("maskPaintTool", null);
  }, [polygonToolMode, setMaskPolygon]);
  // Switching between the mask polygon (L) and the ROI tool (O) drops a
  // polygon half drawn with the other.
  useEffect(() => {
    setMaskPolygon(null);
    setPolygonCursor(null);
  }, [polygonDrawsMasks, setMaskPolygon]);
  useEffect(() => {
    if (!bboxDrawMode) return;
    const st = useAppStore.getState();
    if (st.polygonToolMode) st.set("polygonToolMode", false);
    if (st.maskPaintTool) st.set("maskPaintTool", null);
  }, [bboxDrawMode]);
  useEffect(() => {
    if (!maskPaintTool) {
      setBrushStroke(null);
      setBrushCursor(null);
      return;
    }
    const st = useAppStore.getState();
    if (st.bboxDrawMode) st.set("bboxDrawMode", false);
    if (st.polygonToolMode) st.set("polygonToolMode", false);
  }, [maskPaintTool, setBrushStroke]);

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
    const polyline = st.roiShape === "polyline" && !st.polygonDrawsMasks;
    if (pts.length < (polyline ? MIN_POLYLINE_VERTICES : MIN_POLYGON_POINTS)) return;
    const src = pts.map(([x, y]) => toSourceCoords(video, x, y) as Pt);
    const lf = st.labeledFrame;
    const sel = st.selectedMaskIdx;
    // A polyline is always a new ROI; a polygon may add to / cut from the
    // selected mask (Shift / Alt at its first click).
    // Only the mask polygon edits masks (Shift adds, Alt cuts); the ROI tool
    // always draws a new ROI.
    const action =
      polyline || !st.polygonDrawsMasks
        ? { kind: "new" as const }
        : polygonAction(poly, sel !== null && lf?.masks[sel] ? sel : null);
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
    // "Polygons Make Masks": a new mask on this frame instead of an ROI.
    if (st.polygonDrawsMasks) {
      const inside = (lf?.instances ?? []).filter((inst) => instanceInsidePolygon(inst, src));
      const [w, h] = st.displayedFrameSize;
      commandContext.execute(AddMaskPolygon, {
        points: src,
        height: h,
        width: w,
        offset: toSourceCoords(video, 0, 0),
        instance: inside.length === 1 ? inside[0] : null,
        category: st.maskCategory,
      });
      return;
    }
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

  // Brush / eraser / mask polygon: Enter finishes the current instance
  // (deselects it, the tool stays on), so the next stroke off every mask, or
  // the next tool's, starts a new one. While a polygon is being drawn, Enter
  // closes it instead (the capture-phase handler below takes it first).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey) return;
      const st = useAppStore.getState();
      const maskPolygonOn = st.polygonToolMode && st.polygonDrawsMasks;
      if (!(st.maskPaintTool || maskPolygonOn) || brushStrokeRef.current) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return;
      e.preventDefault();
      startNewMaskInstance();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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
      labeledPoints: poseBoxesUseLabeledPoints(labels),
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

  // Label QC: select a flagged box once its frame is on screen (after the
  // frame-change clear above, which runs first), and zoom to it (with a
  // duplicate's partner box in view too).
  const qcBboxFocus = useQcStore((s) => s.bboxFocus);
  useEffect(() => {
    if (!qcBboxFocus || !labeledFrame) return;
    const boxes = labeledFrame.bboxes ?? [];
    const idx = boxes.indexOf(qcBboxFocus.box as never);
    if (idx < 0) return;
    useQcStore.setState({ bboxFocus: null });
    useAppStore.getState().set("selectedBboxIdx", idx);
    const also = qcBboxFocus.also && boxes.includes(qcBboxFocus.also as never) ? [qcBboxFocus.also] : [];
    fitBoxes([qcBboxFocus.box, ...also]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qcBboxFocus, labeledFrame]);

  // Esc leaves the box tool, else drops the box selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const st = useAppStore.getState();
      if (brushStrokeRef.current) {
        // First Esc drops the stroke being painted; the next leaves the tool.
        setBrushStroke(null);
      } else if (st.maskPaintTool) {
        st.set("maskPaintTool", null);
      } else if (maskPolygonRef.current) {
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
  }, [setMaskPolygon, setBrushStroke]);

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
          // Nodes not labelled are never drawn (see instanceGeometry).
          const [nx, ny] = isUnlabeledPoint(point)
            ? [Number.NaN, Number.NaN]
            : toImageCoords(video, point.xy[0], point.xy[1]);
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
        cut: maskPolygon.cut && polygonDrawsMasks,
        open: roiShape === "polyline" && !polygonDrawsMasks,
        canClose:
          !!polygonCursor && closesPolygon(maskPolygon.points, polygonCursor, 8 / (baseScale * zoom)),
      });
    };

    // Mask brush / eraser: the stroke being painted and the brush-size ring.
    const paintBrush = () => {
      if (!maskPaintTool) return;
      renderBrushPreview(ctx, brushStroke, brushCursor, brushSize / 2, {
        zoom: baseScale * zoom,
        erase: maskPaintTool === "eraser",
        square: brushShape === "square",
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
        poseStyle: poseStyleRenderOptions(poseStyle),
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
      if (
        imageFeatureRoiDrawActive ||
        hasRoi ||
        skeletonBuildMode ||
        zoomBox ||
        modelLayers.length > 0 ||
        bboxPreview ||
        aiInstanceGhosts.length > 0 ||
        maskPolygon ||
        renderedRois.length > 0
      ) {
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
        // New instances AI apps proposed here (usually a frame with no labels yet).
        if (aiInstanceGhosts.length > 0) renderNewInstanceGhosts(ctx, aiInstanceGhosts, { zoom: baseScale * zoom, markerSize, showLabels, nodeLabelSize });
        // A mask polygon or brush stroke on a frame with no labels yet.
        paintMaskPolygon();
        paintBrush();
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

    // Masks from Poses dialog: preview the masks it would add.
    renderMasks(ctx, renderedPoseMaskPreview, {
      zoom: baseScale * zoom,
      fillOpacity: maskOpacity / 100,
      outlineOpacity: poseOpacity / 100,
      showLabels: false,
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
    if (selectedRb && !selectedRb.isRotated && !selectedRb.isPredicted && !bboxPreview) {
      renderBboxHandles(ctx, rectOfCorners(selectedRb.corners), selectedRb.color, baseScale * zoom);
    }
    if (bboxPreview) renderBboxPreview(ctx, bboxPreview, baseScale * zoom);
    paintMaskPolygon();
    paintBrush();
    renderCentroids(ctx, renderedCentroids, {
      zoom: baseScale * zoom,
      opacity: poseOpacity / 100,
      showLabels,
    });
    // Boxes from Poses dialog: preview the boxes it would add on this frame.
    if (bboxPosePreviewPadding !== null && labeledFrame && video) {
      for (const b of posesToBboxes(labeledFrame, bboxPosePreviewPadding, bboxPosePreviewIncludePredicted, poseBoxesUseLabeledPoints(labels))) {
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
      showTrackNames,
      ...poseStyleRenderOptions(poseStyle),
      zoom: baseScale * zoom,
    };

    // Label QC: with a flagged instance selected, dim the poses around it.
    const qcFocus = qcOverlay.focusIdx !== null ? instances[qcOverlay.focusIdx] : null;
    renderInstances(ctx, instances, { ...renderOpts, focusInstance: qcFocus });

    // Label QC: dashed boxes around flagged instances, circles on their nodes.
    if (qcOverlay.flags.length > 0) renderQcFlags(ctx, instances, qcOverlay.flags, renderOpts);

    // the AI app's proposed fixes: the pose after each, dashed, over the instance.
    if (proposalGhosts.length > 0) renderProposalGhosts(ctx, instances, proposalGhosts, renderOpts);

    // New instances AI apps proposed here: ghosts, with the unsure nodes marked.
    if (aiInstanceGhosts.length > 0) renderNewInstanceGhosts(ctx, aiInstanceGhosts, renderOpts);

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
    renderedPoseMaskPreview,
    maskOpacity,
    maskPolygon,
    polygonCursor,
    polygonDrawsMasks,
    maskPaintTool,
    brushStroke,
    brushCursor,
    brushSize,
    brushShape,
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
    showTrackNames,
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
    poseStyle,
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
    aiInstanceGhosts,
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
    // The current frame as the main canvas shows it (adjusted look included).
    const bmp =
      loupeFrame ??
      (frameBitmapRef.current ? displayFrameRef.current ?? frameBitmapRef.current : null);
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
    inset.style.top = `${INSET_MARGIN}px`;
    inset.style.right = `${INSET_MARGIN}px`;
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
  // back to the instance (or flagged box) under review.
  useEffect(() => {
    if (!useQcStore.getState().reviewOpen) return;
    const st = useAppStore.getState();
    if (st.instance) st.set("fitSelection", true);
    else if (st.selectedBboxIdx !== null) {
      const box = labeledFrame?.bboxes?.[st.selectedBboxIdx];
      if (box) fitBoxes([box]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  // Track prior (instance, frameIdx) so entering placement mode with an
  // explicit target node (e.g. "Place on canvas" in InstancesPanel) keeps that
  // target instead of overwriting it with the first NaN node.
  const prevPlacementContextRef = useRef<{ instance: unknown; frameIdx: number }>({
    instance: null,
    frameIdx: -1,
  });

  // Auto-exit placement mode when instance is deselected or frame changes
  useEffect(() => {
    const prev = prevPlacementContextRef.current;
    const contextChanged = prev.instance !== selectedInstance || prev.frameIdx !== frameIdx;
    prevPlacementContextRef.current = { instance: selectedInstance, frameIdx };

    if (labelingMode !== "place") return;
    if (!selectedInstance) {
      useAppStore.getState().exitPlacementMode();
      return;
    }
    const target = useAppStore.getState().placementNodeIdx;
    // Label QC Review picks its own target (the flag's node): keep it while
    // it is unplaced. Likewise keep an explicit target chosen on the same
    // instance & frame (e.g. clicking "Place on canvas" in InstancesPanel).
    if (useQcStore.getState().reviewOpen) {
      const targetXy = target !== null ? selectedInstance.points[target]?.xy : undefined;
      if (targetXy && (isNaN(targetXy[0]) || isNaN(targetXy[1]))) return;
    } else if (
      !contextChanged &&
      target !== null &&
      target >= 0 &&
      target < selectedInstance.points.length
    ) {
      return;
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

  /** The selected user instance's selection-box corner under (x, y), if any. */
  const scaleCornerAt = useCallback(
    (x: number, y: number) => {
      // View only: nothing scales (as with dragging a node).
      if (isViewOnlyLabels(useAppStore.getState().labels)) return null;
      const instances = renderedInstancesRef.current;
      // A hidden instance (Instances panel) can stay selected: it isn't drawn, so it can't be scaled.
      const instanceIdx = instances.findIndex((i) => i.isSelected && !i.isPredicted && i.visible);
      if (instanceIdx < 0) return null;
      const z = baseScale * zoom;
      const inst = instances[instanceIdx];
      const rect = selectionBoxRect(inst.nodes, SELECTION_BOX_PAD_PX / z, inst.showNonVisible);
      if (!rect) return null;
      const corner = hitTestScaleCorner(rect, x, y, (SCALE_HANDLE_HALF_PX + 2) / z);
      return corner ? { instanceIdx, corner, rect } : null;
    },
    [baseScale, zoom]
  );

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

      // An AI app's proposed pose: grab one of its nodes to move it before accepting.
      if (!isSpaceHeld && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && aiGhostsRef.current.length > 0) {
        const p = canvasToScene(e.clientX, e.clientY);
        const hit = hitGhostNode(aiGhostsRef.current, p.x, p.y, (markerSize * 2) / (baseScale * zoom));
        if (hit) {
          e.preventDefault();
          ghostDragRef.current = hit;
          useAiChangeStore.getState().setHover(hit);
          return;
        }
      }

      // Image-features ROI draw mode takes priority: drag to set the crop region.
      if (imageFeatureRoiDrawActive) {
        e.preventDefault();
        const p = canvasToScene(e.clientX, e.clientY);
        setInteractionMode("roi");
        setRoiStart(p);
        setRoiEnd(p);
        return;
      }

      // Pan mode: route the press (panModePress). Cmd/Ctrl+drag zooms on empty
      // canvas; on an instance it falls through to the select-mode handling, so
      // Ctrl+drag clones in both modes.
      let panPress: PanModePress | null = null;
      if (shouldPan) {
        const p = canvasToScene(e.clientX, e.clientY);
        const instances = renderedInstancesRef.current;
        const nt = (markerSize * 2) / (baseScale * zoom);
        const hit = hitTestNode(
          instances, p.x, p.y, nt,
          showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
        );
        const st = useAppStore.getState();
        const modified = e.altKey || e.ctrlKey || e.metaKey || e.shiftKey;
        panPress = panModePress({
          onEditHandle:
            (!!hit && !instances[hit.instanceIdx]?.isPredicted) ||
            (!modified && scaleCornerAt(p.x, p.y) !== null),
          onAnnotation:
            !!hit ||
            hitTestInstance(instances, p.x, p.y, 30 / (baseScale * zoom)) !== null ||
            hitTestBbox(renderedBboxesRef.current, p.x, p.y, 6 / (baseScale * zoom), st.selectedBboxIdx) !== null ||
            (e.altKey && hitModelPose(p.x, p.y, nt) !== null),
          // Placement clicks place nodes in pan mode too.
          placingNodes: st.labelingMode === "place" && !!st.instance && !("score" in st.instance),
          zoomDragModifier: isCmdHeld || e.metaKey || e.ctrlKey,
          zoomBoxGesture: isZoomBoxGesture(e),
        });
      }

      // Cmd/Ctrl+drag on empty canvas, pan mode: zoom-drag
      if (panPress === "zoom-drag") {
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
        // Mask brush / eraser: a stroke that starts on a mask works on that
        // mask (it becomes the selected one: click an instance to extend it);
        // one that starts off every mask works on the selected mask; with
        // none selected, the brush starts a new instance. One undo step per
        // stroke (on release).
        if (st.maskPaintTool && st.labels && st.video) {
          e.preventDefault();
          // preventDefault keeps focus where it was: release a form field
          // (e.g. the category picker), so Enter and the tool keys reach the
          // canvas after the stroke.
          const active = document.activeElement;
          if (active instanceof HTMLInputElement || active instanceof HTMLSelectElement || active instanceof HTMLTextAreaElement) {
            active.blur();
          }
          const masks = st.labeledFrame?.masks ?? [];
          const [sx, sy] = toSourceCoords(st.video, x, y);
          const selected = st.selectedMaskIdx !== null && masks[st.selectedMaskIdx] ? st.selectedMaskIdx : null;
          const target = maskIndexAt(masks, sx, sy, selected) ?? selected;
          if (st.maskPaintTool === "eraser" && target === null) {
            toast.info("Nothing to erase here: select a mask, or start on one.");
            return;
          }
          brushTargetRef.current = target;
          setBrushStroke([[x, y]]);
          setBrushCursor([x, y]);
          return;
        }
        if (st.polygonToolMode && st.labels && st.video) {
          e.preventDefault();
          const p: Pt = [x, y];
          const poly = maskPolygonRef.current;
          if (!poly) {
            setMaskPolygon({ points: [p], cut: e.altKey, add: e.shiftKey });
          } else if (
            e.detail >= 2 ||
            ((st.roiShape !== "polyline" || st.polygonDrawsMasks) &&
              closesPolygon(poly.points, p, 8 / (baseScale * zoom)))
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
          // A predicted box is the model's, like a predicted pose: it selects
          // but doesn't move until accepted (double-click, or ✓ in the Boxes list).
          if (rb.isPredicted) return;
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

      // Pan mode: a plain drag off a user node pans (routed above).
      if (panPress && !areaDeleteMode) {
        if (panPress === "zoom-box") {
          // Alt+drag off a node draws a zoom box in pan mode too (PyQt).
          e.preventDefault();
          setInteractionMode("zoomBox");
          setZoomBox({ x1: x, y1: y, x2: x, y2: y });
          return;
        }
        if (panPress === "pan") {
          e.preventDefault();
          setIsPanning(true);
          setPanStart({ x: e.clientX - panX, y: e.clientY - panY });
          // Released without moving, it's a click: handleMouseUp selects.
          panClickRef.current = { clientX: e.clientX, clientY: e.clientY, x, y, shiftKey: e.shiftKey, moved: false };
          return;
        }
        // "default": a user node or scale corner (drag it), a placement click,
        // or a modified press on an annotation (Ctrl+drag clones), handled
        // below as in select mode.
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
            lastPlacementClickAtRef.current = Date.now();
            pendingPlace.current = { clientX: e.clientX, clientY: e.clientY, t: performance.now(), x, y, moved: 0 };
            setIsPanning(true);
            setPanStart({ x: e.clientX - panX, y: e.clientY - panY });
            return;
          }
          if (refuseEditIfViewOnly()) return;
          lastPlacementClickAtRef.current = Date.now();
          commandContext.execute(BeginEdit);
          // Click is in crop-local image space; store back in source coords.
          currentInstance.points[targetIdx].xy = toSourceCoords(
            useAppStore.getState().video,
            x,
            y
          );
          currentInstance.points[targetIdx].visible = true;
          // Placing a node labels it (it may have been not labelled in the file).
          markPointLabeled(currentInstance.points[targetIdx]);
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

      // A corner of the selected user instance's box: drag it to scale the
      // whole instance, as in legacy SLEAP (VisibleBoundingBox).
      const scaleHit = e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ? null : scaleCornerAt(x, y);
      const scaleTarget = scaleHit ? useAppStore.getState().labeledFrame?.instances[scaleHit.instanceIdx] : undefined;
      if (scaleHit && scaleTarget) {
        e.preventDefault();
        const video = useAppStore.getState().video;
        commandContext.execute(BeginEdit);
        scaleDragRef.current = {
          ...scaleHit,
          points: scaleTarget.points.map((p) => {
            if (isNaN(p.xy[0]) || isNaN(p.xy[1])) return null;
            const q = toImageCoords(video, p.xy[0], p.xy[1]);
            return [q[0], q[1]];
          }),
        };
        setInteractionMode("scaling");
        return;
      }

      // Ctrl+click-and-drag on a user instance clones it and immediately
      // starts dragging the copy, mirroring PyQt SLEAP's
      // QtInstance.mousePressEvent (Ctrl+click -> duplicate_instance()).
      // Returns true (and starts the drag) if `hitInstanceIdx` was a
      // ctrl-clicked, non-predicted instance; false otherwise, so callers can
      // fall through to their normal hit-handling.
      const tryBeginDuplicateDrag = (hitInstanceIdx: number): boolean => {
        if (!e.ctrlKey || instances[hitInstanceIdx]?.isPredicted) return false;
        // View only: no clone; fall through to plain selection.
        if (refuseEditIfViewOnly()) return false;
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
        nodeDragKindRef.current = "selection";
        setDragNodeInfo({ instanceIdx: newIdx, nodeIdx: 0 });
        setIsDragging(true);
        setInteractionMode("dragging");
        lastDragPos.current = { x, y };
        dragStartClient.current = { clientX: e.clientX, clientY: e.clientY };
        lastDragClientRef.current = { clientX: e.clientX, clientY: e.clientY };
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

        // Start dragging if it's a user instance (never in a View only
        // project: the node is selected, nothing moves).
        const inst = instances[nodeHit.instanceIdx];
        if (!inst.isPredicted && !refuseEditIfViewOnly({ quiet: true })) {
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
          // Alt+drag moves (and so confirms) every node of the instance,
          // whatever was selected.
          const dragKind = nodeDragKind(e, alreadySelected, selectedNodes.size);
          nodeDragKindRef.current = dragKind;
          const workingKeys =
            dragKind === "instance"
              ? new Set((lf?.instances[nodeHit.instanceIdx]?.points ?? []).map((_, i) => makeNodeKey(nodeHit.instanceIdx, i)))
              : alreadySelected ? selectedNodes : new Set([key]);
          for (const wKey of workingKeys) {
            const { instanceIdx: wInstIdx, nodeIdx: wNodeIdx } = parseNodeKey(wKey);
            const wPoint = lf?.instances[wInstIdx]?.points[wNodeIdx];
            if (wPoint && !isUnlabeledPoint(wPoint)) {
              hintIfFirstNodeConfirm(wPoint.complete);
              wPoint.complete = true;
            }
          }
          setDragNodeInfo(nodeHit);
          setIsDragging(true);
          setInteractionMode("dragging");
          lastDragPos.current = { x, y };
          dragStartClient.current = { clientX: e.clientX, clientY: e.clientY };
          lastDragClientRef.current = { clientX: e.clientX, clientY: e.clientY };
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
    [canvasToScene, markerSize, nodeLabelSize, showLabels, panX, panY, zoom, baseScale, shouldPan, isCmdHeld, isSpaceHeld, offsetX, offsetY, selectedNodes, areaDeleteMode, imageFeatureRoiDrawActive, skeletonBuildMode, skeleton, builderRI, pickingAnchor, instanceSequencePick, hitModelPose, scaleCornerAt, setMaskPolygon, setBrushStroke]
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
      // Dragging a proposed node: it follows the pointer (frame pixels in the proposal).
      const ghostDrag = ghostDragRef.current;
      if (ghostDrag) {
        const p = canvasToScene(e.clientX, e.clientY);
        const st = useAppStore.getState();
        const xy = toSourceCoords(st.video, p.x, p.y);
        useAiChangeStore.getState().moveProposalNode(ghostDrag.id, ghostDrag.node, [xy[0], xy[1]]);
        return;
      }
      // Over a proposed node: point at it in the AI labeling panel too.
      if (aiGhostsRef.current.length > 0) {
        const p = canvasToScene(e.clientX, e.clientY);
        useAiChangeStore.getState().setHover(hitGhostNode(aiGhostsRef.current, p.x, p.y, (markerSize * 2) / (baseScale * zoom)));
      }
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
        // A press only starts panning once it moves past the click threshold,
        // so a click or double-click never nudges the view.
        const click = panClickRef.current;
        if (click && !click.moved) {
          if (Math.hypot(e.clientX - click.clientX, e.clientY - click.clientY) <= PAN_CLICK_MAX_MOVE_PX) return;
          click.moved = true;
        }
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

      // Mask brush / eraser: the size ring follows the pointer; a stroke in
      // progress extends (points closer than an eighth of the brush skipped).
      if (useAppStore.getState().maskPaintTool) {
        const p = canvasToScene(e.clientX, e.clientY);
        setBrushCursor([p.x, p.y]);
        const stroke = brushStrokeRef.current;
        if (stroke) {
          const last = stroke[stroke.length - 1];
          const step = Math.max(0.5, useAppStore.getState().brushSize / 8);
          if (Math.hypot(p.x - last[0], p.y - last[1]) >= step) setBrushStroke([...stroke, [p.x, p.y]]);
          return;
        }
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
        const vp = renderedRoisRef.current.length > 0 && !st.bboxDrawMode && !st.polygonToolMode && !st.maskPaintTool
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
        if (st.bboxDrawMode || st.polygonToolMode || st.maskPaintTool) {
          if (bboxHoverCursor !== "crosshair") setBboxHoverCursor("crosshair");
        } else if (vhit) {
          if (bboxHoverCursor !== "move") setBboxHoverCursor("move");
        } else {
          const p = canvasToScene(e.clientX, e.clientY);
          const hit = renderedBboxesRef.current.length > 0
            ? hitTestBbox(renderedBboxesRef.current, p.x, p.y, 6 / (baseScale * zoom), st.selectedBboxIdx)
            : null;
          const corner = hit || interactionMode !== "idle" ? null : scaleCornerAt(p.x, p.y)?.corner;
          // A predicted box only selects (see the press handler): no move/resize cursor.
          const lockedBox = hit ? renderedBboxesRef.current.find((b) => b.index === hit.index)?.isPredicted : false;
          const cursor = hit ? (lockedBox ? "pointer" : handleCursor(hit.handle)) : corner ? scaleCornerCursor(corner) : null;
          if (cursor !== bboxHoverCursor) setBboxHoverCursor(cursor);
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

      // Scaling: stretch the instance to the dragged box, from where it began.
      if (interactionMode === "scaling" && scaleDragRef.current) {
        const drag = scaleDragRef.current;
        const { x, y } = canvasToScene(e.clientX, e.clientY);
        const st = useAppStore.getState();
        const instance = st.labeledFrame?.instances[drag.instanceIdx];
        if (!instance) return;
        const minSize = (2 * SELECTION_BOX_PAD_PX + 2 * SCALE_HANDLE_HALF_PX) / (baseScale * zoom);
        const to = dragScaleCorner(drag.rect, drag.corner, x, y, fw, fh, minSize);
        drag.points.forEach((p, i) => {
          const point = instance.points[i];
          if (!p || !point) return;
          const [sx, sy] = scalePoint(p, drag.rect, to, drag.corner, fw, fh);
          point.xy = toSourceCoords(st.video, sx, sy);
        });
        if (!dragMovedRef.current) {
          dragMovedRef.current = true;
          setLabelsAutosaveInteracting(true);
        }
        if (dragRafRef.current == null) {
          dragRafRef.current = requestAnimationFrame(() => {
            dragRafRef.current = null;
            useAppStore.getState().bumpOverlayVersion();
          });
        }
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

        const dragKind = nodeDragKindRef.current;
        if (dragKind === "instance") {
          // Alt+drag: move the entire instance
          const instance = lf.instances[dragNodeInfo.instanceIdx];
          if (instance) {
            for (const point of instance.points) {
              if (!isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
                point.xy = [point.xy[0] + dx, point.xy[1] + dy];
              }
            }
          }
        } else if (dragKind === "selection") {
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

        // Track the latest pointer position in a ref (zero extra React renders)
        // so non-overlapping tooltip placement always knows where the dragged
        // keypoint is when overlayVersion ticks on RAF.
        lastDragClientRef.current = { clientX: e.clientX, clientY: e.clientY };

        // Pin the hover tooltip target ONCE when drag starts; its rendered
        // position is computed dynamically on each RAF tick via
        // computeTooltipPlacement (docked to the inset when visible, or kept
        // clear of the live dragged keypoint when the inset is hidden).
        if (!dragMovedRef.current) {
          setHoveredNode({
            instanceIdx: dragNodeInfo.instanceIdx,
            nodeIdx: dragNodeInfo.nodeIdx,
            clientX: e.clientX,
            clientY: e.clientY,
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
    [bboxHoverCursor, isDragging, isPanning, isZoomDragging, dragNodeInfo, canvasToScene, panStart, constrainPan, zoom, baseScale, interactionMode, selectedNodes, markerSize, nodeLabelSize, showLabels, hoveredNode, hoveredInstanceIdx, offsetX, offsetY, isPlacingNodes, isShiftHeld, isAreaDeleting, areaDeleteStart, skeletonBuildMode, skeleton, builderRI, hoverModelPose, scaleCornerAt, fw, fh, showVertexTip, setRoiHoverVertex, setBrushStroke]
  );

  // A click in pan mode (pressed off a user node, released without moving):
  // select the prediction node or instance under it, or clear the selection,
  // like the same click in select mode (minus the selection box).
  const selectAtClick = useCallback(
    (click: { x: number; y: number; shiftKey: boolean }) => {
      const instances = renderedInstancesRef.current;
      const store = useAppStore.getState();
      const lf = store.labeledFrame;
      if (useModelOverlayStore.getState().selected) useModelOverlayStore.getState().setSelected(null);
      const nodeHit = hitTestNode(
        instances, click.x, click.y, (markerSize * 2) / (baseScale * zoom),
        showLabels ? { zoom, markerSize, nodeLabelSize } : undefined
      );
      if (nodeHit) {
        setSelectedNodes(new Set([makeNodeKey(nodeHit.instanceIdx, nodeHit.nodeIdx)]));
        if (lf) store.setInstance(lf.instances[nodeHit.instanceIdx]);
        return;
      }
      const instHit = hitTestInstance(instances, click.x, click.y, 30 / (baseScale * zoom));
      if (instHit !== null) {
        if (lf) {
          store.setInstance(lf.instances[instHit]);
          const keys = new Set<string>();
          instances[instHit].nodes.forEach((n, nIdx) => {
            if (n.visible) keys.add(makeNodeKey(instHit, nIdx));
          });
          setSelectedNodes(click.shiftKey ? (prev) => new Set([...prev, ...keys]) : keys);
        }
        return;
      }
      if (!click.shiftKey) {
        setSelectedNodes(new Set());
        hintIfPredictionsRemain(store.instance, store.labeledFrame);
        store.setInstance(null);
      }
    },
    [markerSize, baseScale, zoom, showLabels, nodeLabelSize]
  );

  const handleMouseUp = useCallback(() => {
    // End dragging a proposed node.
    if (ghostDragRef.current) {
      ghostDragRef.current = null;
      return;
    }
    // Mask brush / eraser: the stroke ends; paint it as one undo step.
    const stroke = brushStrokeRef.current;
    if (stroke) {
      setBrushStroke(null);
      const st = useAppStore.getState();
      if (st.video && st.maskPaintTool) {
        const v = st.video;
        const [w, h] = st.displayedFrameSize;
        commandContext.execute(PaintMask, {
          points: stroke.map(([x, y]) => toSourceCoords(v, x, y) as Pt),
          radius: st.brushSize / 2,
          shape: st.brushShape,
          op: st.maskPaintTool === "eraser" ? "cut" : "add",
          index: brushTargetRef.current,
          height: h,
          width: w,
          offset: toSourceCoords(v, 0, 0),
          category: st.maskCategory,
        });
      }
      return;
    }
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
        const added = commandContext.execute(AddBbox, {
          x1: sx1, y1: sy1, x2: sx2, y2: sy2,
          instance: inside.length === 1 ? inside[0] : null,
          // The Boxes list's "new boxes" category (#659), if one is set.
          category: st.defaultBboxCategory ?? "",
        });
        // "Segment New Boxes with SAM": the new box (AddBbox selects it) gets
        // SAM's mask once the model answers.
        if (st.samForBoxes) {
          void added.then(() => {
            const now = useAppStore.getState();
            const idx = now.selectedBboxIdx;
            const box = idx !== null ? now.labeledFrame?.bboxes[idx] : undefined;
            if (box) segmentBoxWithSam(box);
          });
        }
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
      const click = panClickRef.current;
      panClickRef.current = null;
      if (click && !click.moved) selectAtClick(click);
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

    if (interactionMode === "scaling") scaleDragRef.current = null;

    if (interactionMode === "scaling" || interactionMode === "dragging" || isDragging) {
      const endClient = lastDragClientRef.current;
      if (endClient) {
        setHoveredNode((prev) =>
          prev ? { ...prev, clientX: endClient.clientX, clientY: endClient.clientY } : prev
        );
      }
      setIsDragging(false);
      setDragNodeInfo(null);
      lastDragPos.current = null;
      dragStartClient.current = null;
      lastDragClientRef.current = null;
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
  }, [bboxPreview, isDragging, isPanning, isZoomDragging, interactionMode, marqueeStart, marqueeEnd, zoomBox, rotation, fw, fh, baseScale, zoom, containerSize, offsetX, offsetY, isAreaDeleting, areaDeleteStart, areaDeleteEnd, roiStart, roiEnd, setImageFeatureRoi, selectAtClick, setBrushStroke]);

  // Wheel: zoom toward the pointer or pan (Preferences ▸ Scroll wheel), Alt+Scroll rotates
  // Use native event listener with { passive: false } so preventDefault() works
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();

      // Rotate (Alt), zoom or pan: see resolveWheelGesture (#278/#282).
      const gesture = resolveWheelGesture(e, useAppStore.getState().scrollWheelAction);

      // Alt+Scroll: rotate selected instance
      if (gesture === "rotate") {
        const currentInstance = useAppStore.getState().instance;
        if (currentInstance && !("score" in currentInstance)) {
          // View only: nothing rotates.
          if (refuseEditIfViewOnly()) return;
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

      if (gesture === "pan") {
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

      // ZOOM toward the cursor: a plain scroll (Scroll wheel: Zoom), or
      // Ctrl+scroll / trackpad pinch at the pinch rate.
      const zoomFactor = wheelZoomFactor(e, e.ctrlKey);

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

  // Double-click: convert predicted instance, add an instance, or (Alt) reset zoom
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

      // Double-clicking a predicted box's outline accepts it (and the predicted
      // pose it is linked to), as the Boxes list's accept button does. Before the
      // pose bodies: a detector's box usually surrounds a pose.
      const boxTol = 6 / (baseScale * zoom);
      const acceptBoxAt = (box: { index: number; isPredicted: boolean } | null | undefined): boolean => {
        if (!box?.isPredicted) return false;
        commandContext.execute(AcceptBbox, { index: box.index });
        useAppStore.getState().set("selectedBboxIdx", box.index);
        useAppStore.getState().bumpOverlayVersion();
        return true;
      };
      if (!e.altKey) {
        const edge = hitTestBbox(renderedBboxesRef.current, x, y, boxTol, null);
        if (acceptBoxAt(edge && renderedBboxesRef.current.find((b) => b.index === edge.index))) return;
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

      // Inside a predicted box, away from any pose: accept it too.
      if (!e.altKey && acceptBoxAt(bboxAtPoint(renderedBboxesRef.current, x, y, boxTol))) return;

      // Empty canvas double-click: reset zoom (Alt), or create a new instance
      // centered at the clicked coordinates (same in pan and select mode).
      const store = useAppStore.getState();
      const emptyAction = resolveEmptyCanvasDoubleClick({
        isZoomBoxGesture: isZoomBoxGesture(e),
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        skeletonBuildMode,
        bboxDrawMode: store.bboxDrawMode,
        areaDeleteMode,
        imageFeatureRoiDrawActive,
        pickingAnchor: !!pickingAnchor,
        instanceSequencePick: !!instanceSequencePick,
        isPlacingNodes: store.labelingMode === "place",
        recentPlacementClick: Date.now() - lastPlacementClickAtRef.current < 600,
        hasProject: !!store.labels && !!store.video && !!store.skeleton,
        skeletonNodeCount: store.skeleton?.nodes.length ?? 0,
        showInstances: store.showInstances,
        isViewOnly: isViewOnlyLabels(store.labels),
      });

      if (emptyAction === "reset-zoom") {
        store.setViewFromUser(null);
        return;
      }

      if (emptyAction === "add-instance") {
        const location = toSourceCoords(store.video, x, y);
        commandContext.execute(AddInstance, { location });
        store.bumpOverlayVersion();
      }
    },
    [canvasToScene, markerSize, nodeLabelSize, showLabels, zoom, baseScale, skeletonBuildMode, skeleton, builderRI, hitModelPose, areaDeleteMode, imageFeatureRoiDrawActive, pickingAnchor, instanceSequencePick]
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
          pickingAnchor ? "cursor-crosshair" : instanceSequencePick ? "cursor-crosshair" : skeletonBuildMode ? (skeletonBuildStage === "connect" ? "cursor-crosshair" : "cursor-cell") : imageFeatureRoiDrawActive ? "cursor-crosshair" : isPanning ? "cursor-grabbing" : isZoomDragging ? "cursor-zoom-in" : (shouldPan && isCmdHeld && !hoveredNode && hoveredInstanceIdx === null) ? "cursor-zoom-in" : (shouldPan && !hoveredNode) ? "cursor-grab" : shouldPan ? "cursor-pointer" : isDragging ? "cursor-grabbing" : areaDeleteMode ? "cursor-crosshair" : interactionMode === "marquee" ? "cursor-crosshair" : interactionMode === "zoomBox" ? "cursor-zoom-in" : isPlacingNodes ? "cursor-cell" : hoveredNode ? "cursor-pointer" : "cursor-default"
        )}
        style={bboxHoverCursor && !isPanning ? { cursor: bboxHoverCursor } : undefined}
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
          data-frame-stale={frameImageStale ? "" : undefined}
          style={staleFrameStyle(frameImageStale)}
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
          onMouseLeave={() => { pendingPlace.current = null; handleMouseUp(); setBrushCursor(null); setHoveredNode(null); setHoveredInstanceIdx(null); useModelOverlayUiStore.getState().setHover(null); cursorScene.current = null; }}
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

          const isNodeDrag = interactionMode === "dragging" && !!dragNodeInfo;
          const isInsetVisible =
            showInset &&
            !!frameBitmapRef.current &&
            (isNodeDrag || (isShiftHeld && !!cursorScene.current));
          const insetRect = isInsetVisible
            ? getInsetRect(containerRect.width, INSET_SIZE, INSET_MARGIN)
            : null;

          // Live container-local anchor: during a drag, follow the dragged
          // keypoint's real screen coordinates so the tooltip never lags behind
          // and never obscures the keypoint (docked cleanly to the inset when
          // the magnifier is visible, or positioned clear of the keypoint when
          // the magnifier is hidden).
          let anchorX = hoveredNode.clientX - containerRect.left;
          let anchorY = hoveredNode.clientY - containerRect.top;
          if (isNodeDrag) {
            const liveNode =
              renderedInstances[hoveredNode.instanceIdx]?.nodes[hoveredNode.nodeIdx];
            if (liveNode && !Number.isNaN(liveNode.x) && !Number.isNaN(liveNode.y)) {
              const liveClient = sceneToClient(liveNode.x, liveNode.y);
              anchorX = liveClient.x - containerRect.left;
              anchorY = liveClient.y - containerRect.top;
            } else if (lastDragClientRef.current) {
              anchorX = lastDragClientRef.current.clientX - containerRect.left;
              anchorY = lastDragClientRef.current.clientY - containerRect.top;
            }
          }

          const tipPos = computeTooltipPlacement({
            anchor: { x: anchorX, y: anchorY },
            tooltip: tooltipSize,
            container: { width: containerRect.width, height: containerRect.height },
            insetRect,
            dockToInset: isNodeDrag && isInsetVisible,
          });

          const nodeScore = point.score;
          const instScore = lfInst instanceof PredictedInstance ? lfInst.score : undefined;
          const isPredicted = lfInst instanceof PredictedInstance;
          const isDragActive = interactionMode === "dragging" && selectedNodes.size > 1;
          const pointState = getPointState(point);
          const nextCycleState = nextCyclePointState(pointState);
          const cycleShortcut = formatShortcut(currentShortcut("toggle node visibility")) || "V";
          const unlabeledShortcut = formatShortcut(currentShortcut("mark node unlabeled")) || "U";
          const absentShortcut = formatShortcut(currentShortcut("mark node absent")) || "Shift+U";
          // #341: color this line to match the canvas conventions — yellow
          // (predicted), green (visible confirmed), red (visible unconfirmed),
          // amber (occluded), muted gray (unlabeled).
          const statusColor = isPredicted
            ? UNCOLORED_PREDICTED_NODE_COLOR
            : pointState === "unlabeled"
              ? UNLABELED_NODE_COLOR
              : pointState === "occluded"
                ? OCCLUDED_STATUS_COLOR
                : point.complete
                  ? COMPLETE_COLOR
                  : INCOMPLETE_COLOR;
          return (
            <div
              ref={tooltipRef}
              data-testid="node-hover-tooltip"
              data-placement={tipPos.placement}
              className="absolute pointer-events-none bg-black/80 text-white text-xs rounded shadow-lg px-2 py-1.5 z-20 leading-relaxed"
              style={{ left: tipPos.left, top: tipPos.top }}
            >
              <div className="font-medium">{nodeName}</div>
              <div style={{ color: rgbToCSS(statusColor) }}>
                <strong>{isPredicted ? "predicted" : "user"}</strong> · {pointState}
                {!isPredicted && ` (${POINT_STATE_DESCRIPTIONS[pointState]})`}
                {/* #341: translate the red/green node-color convention inline,
                    here rather than a one-shot toast, so it's discoverable
                    every time. Applies to visible/occluded user points. */}
                {!isPredicted &&
                  pointState !== "unlabeled" &&
                  pointState !== "absent" &&
                  ` · ${point.complete ? "confirmed" : "unconfirmed"}`}
              </div>
              {hasPointCoords(point) && (
                <div className="text-white/70">
                  x: {point.xy[0].toFixed(1)}, y: {point.xy[1].toFixed(1)}
                </div>
              )}
              {!isPredicted && (
                <div className="text-white/40 text-[10px] mt-0.5">
                  {cycleShortcut} / R-click: {nextCycleState}
                  {" · "}
                  {unlabeledShortcut}: {pointState === "unlabeled" ? "visible" : "unlabeled"}
                  {" · "}
                  {absentShortcut}: absent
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
          const isInsetVisible = showInset && !!frameBitmapRef.current && isShiftHeld && !!cursorScene.current;
          const tipPos = computeTooltipPlacement({
            anchor: {
              x: hoveredInstanceIdx.clientX - containerRect.left,
              y: hoveredInstanceIdx.clientY - containerRect.top,
            },
            tooltip: { width: 140, height: 28 },
            container: { width: containerRect.width, height: containerRect.height },
            insetRect: isInsetVisible
              ? getInsetRect(containerRect.width, INSET_SIZE, INSET_MARGIN)
              : null,
            dockToInset: false,
          });
          const isPredicted = lfInst instanceof PredictedInstance;
          return (
            <div
              className="absolute pointer-events-none bg-black/70 text-white/90 text-[11px] rounded shadow px-1.5 py-1 z-20"
              style={{ left: tipPos.left, top: tipPos.top }}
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

        {/* Several skeletons (mice + pellets): which shape/colour is which. */}
        <SkeletonLegend styles={skeletonStyleMap} frame={labeledFrame} />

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
            {/* SAM: with the box tool, each new box also gets SAM's mask. */}
            {bboxDrawMode && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size="icon-xs"
                    className={cn(
                      "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                      samForBoxes ? "text-white ring-1 ring-white/70" : "text-white/40",
                    )}
                    aria-label="Segment new boxes with SAM"
                    aria-pressed={samForBoxes}
                    onClick={() => useAppStore.getState().toggle("samForBoxes")}
                  >
                    <WandSparkles />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p>{samForBoxes ? "SAM on: each new box also gets a mask" : "Segment new boxes with SAM"}</p>
                </TooltipContent>
              </Tooltip>
            )}
            {/* Mask polygon (L): click points to outline a mask. */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className={cn(
                    "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                    maskPolygonOn ? "text-white ring-1 ring-white/70" : "text-white/40",
                  )}
                  aria-label="Mask polygon"
                  aria-pressed={maskPolygonOn}
                  onClick={() => togglePolygonTool("mask")}
                >
                  <Lasso />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>{maskPolygonHint(maskPolygonOn)}</p>
              </TooltipContent>
            </Tooltip>
            {/* Mask brush (D) and eraser (E): drag to paint into / erase from a mask. */}
            {([
              ["brush", Paintbrush, "Mask brush", "D"],
              ["eraser", Eraser, "Mask eraser", "E"],
            ] as const).map(([tool, Icon, name, key]) => (
              <Tooltip key={tool}>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size="icon-xs"
                    className={cn(
                      "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                      maskPaintTool === tool ? "text-white ring-1 ring-white/70" : "text-white/40",
                    )}
                    aria-label={name}
                    aria-pressed={maskPaintTool === tool}
                    onClick={() => {
                      const st = useAppStore.getState();
                      st.set("maskPaintTool", st.maskPaintTool === tool ? null : tool);
                    }}
                  >
                    <Icon />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p>{maskToolHint(tool, maskPaintTool === tool, brushSize, key)}</p>
                </TooltipContent>
              </Tooltip>
            ))}
            {/* Brush tip, while the brush or eraser is on: round or square. */}
            {maskPaintTool && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size="icon-xs"
                    className="pointer-events-auto rounded-md bg-black/60 border-none text-white hover:bg-black/70 hover:text-white"
                    aria-label={brushShape === "square" ? "Square brush tip" : "Round brush tip"}
                    onClick={() => {
                      const st = useAppStore.getState();
                      st.set("brushShape", st.brushShape === "square" ? "round" : "square");
                    }}
                  >
                    {brushShape === "square" ? <Square /> : <Circle />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p>{brushShape === "square" ? "Square tip: click for round" : "Round tip: click for square"}</p>
                </TooltipContent>
              </Tooltip>
            )}
            {/* New masks' category, and "New instance", while a mask tool is on. */}
            {(maskPaintTool || maskPolygonOn) && (
              <>
                <MaskCategorySelect />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="secondary"
                      size="icon-xs"
                      className="pointer-events-auto rounded-md bg-black/60 border-none text-white hover:bg-black/70 hover:text-white"
                      aria-label="New instance"
                      onClick={startNewMaskInstance}
                    >
                      <Plus />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    <p>New instance (Enter): finish this one; the next stroke off every mask, or the next polygon, starts the next</p>
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            {/* ROI tool (O): click points to draw a vector ROI (polygon or polyline). */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon-xs"
                  className={cn(
                    "pointer-events-auto rounded-md bg-black/60 border-none hover:bg-black/70 hover:text-white",
                    roiToolOn ? "text-white ring-1 ring-white/70" : "text-white/40",
                  )}
                  aria-label="ROI tool"
                  aria-pressed={roiToolOn}
                  onClick={() => togglePolygonTool("roi")}
                >
                  <Pentagon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>{roiToolOn ? roiToolHint(roiShape, roiWholeVideo) : "Draw ROIs: regions such as an arena, as polygons or polylines (O)"}</p>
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
                    ? "Pan mode: dragging moves the view; click to select, drag a node to move it. Hold Space to draw a selection box; press P to switch."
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
        {isPlacingNodes && selectedInstance && placementNodeIdx !== null && (() => {
          const targetPt = selectedInstance.points[placementNodeIdx];
          const targetState = targetPt ? getPointState(targetPt) : "absent";
          const unlabeledKey = formatShortcut(currentShortcut("mark node unlabeled")) || "U";
          const absentKey = formatShortcut(currentShortcut("mark node absent")) || "Shift+U";
          return (
            <Badge
              variant="default"
              className="absolute top-2 left-1/2 -translate-x-1/2 pointer-events-none rounded-md"
            >
              Place: {
                selectedInstance.skeleton.nodes[placementNodeIdx]?.name ?? `node ${placementNodeIdx}`
              }
              {" "}[{placementNodeIdx + 1}/{selectedInstance.points.length}]
              {" "}({targetState} · {selectedInstance.points.filter((p) => !isNaN(p.xy[0])).length} placed)
              {` · ${formatShortcut("Tab")}/${formatShortcut("Shift+Tab")} cycle · ${unlabeledKey} unlabeled · ${absentKey} absent · Esc exit`}
            </Badge>
          );
        })()}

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
            {/* Backed by the view's own colour: invisible on an empty view, and
                keeps the notice readable over this frame's poses, which stay
                drawn in place. */}
            <div className="flex flex-col items-center gap-2 max-w-md rounded-lg bg-background/85 px-5 py-4 text-center pointer-events-auto">
              <ImageOff className="h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm text-muted-foreground">
                {frameFailure.title}
              </p>
              <p className="text-xs text-muted-foreground/70">
                {frameFailure.detail}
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
          onSetSelectedNodesState={(state) => {
            const store = useAppStore.getState();
            if (!store.labeledFrame) return;
            commandContext.execute(SetPointState, {
              nodes: [...selectedNodes].map(parseNodeKey),
              state,
            });
            if (
              state === "absent" &&
              !isViewOnlyLabels(store.labels)
            ) {
              setSelectedNodes(new Set());
            }
          }}
          closing={contextMenu.closing}
          onClose={() =>
            setContextMenu((m) => (m && !m.closing ? { ...m, closing: true } : m))
          }
          // Only drop the menu that faded out: a right-click during the fade
          // has already replaced it with a new, open one.
          onClosed={() => setContextMenu((m) => (m?.closing ? null : m))}
        />
      )}
    </div>
  );
}
