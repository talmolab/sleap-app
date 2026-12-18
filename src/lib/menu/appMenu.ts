/**
 * The app's menus, as data (see `types.ts`): `buildAppMenu(snapshot)` is the
 * single definition the in-window menu bar, Search Menus and the native menu
 * render from. `snapshot` is everything that changes what a menu shows
 * (checked, enabled, labels, the video/track lists); each `run` reads fresh
 * store state when it fires.
 */

import type { NavigationDomain } from "@/stores/appStore";
import { useAppStore } from "@/stores/appStore";
import { useExportStore } from "@/stores/exportStore";
import { useSlpFormatStore } from "@/stores/slpFormatStore";
import { useSleapShareStore } from "@/stores/sleapShareStore";
import { PANELS } from "@/components/layout/panelRegistry";
import { DEFAULT_SHORTCUTS } from "@/lib/shortcuts";
import { getDocsUrl } from "@/lib/docsUrl";
import { NON_VISIBLE_SCOPE_CHOICES, type NonVisibleNodesScope } from "@/lib/instanceVisibility";
import { toast } from "@/lib/notify";
import { PredictedInstance } from "@talmolab/sleap-io.js";
import { confirmDialog } from "@/stores/confirmStore";
import { openPreferences } from "@/stores/preferencesStore";
import { promptDialog } from "@/stores/promptStore";
import { AcceptAllBboxes, DeletePredictedBboxes } from "@/commands/bboxCommands";
import { toggleRoiTool } from "@/lib/polygonTools";
import { segmentSelectedBoxWithSam } from "@/lib/sam/segmentBox";
import { AcceptPredictedMasks, DeleteMask, DeletePredictedMasks } from "@/commands/maskCommands";
import { DeleteRoi } from "@/commands/roiCommands";
import { AcceptAllCentroids, DeletePredictedCentroids } from "@/commands/centroidCommands";
import {
  confirmDeleteInstanceAndTrack,
  confirmDeleteUnusedTracks,
} from "@/lib/trackDeleteConfirms";
import { openNewInstance } from "@/lib/newInstance";
import { openRecentProject, type RecentProject } from "@/lib/recentProjects";
import { requestStartTutorial } from "@/lib/tutorial/startTutorial";
import { requestToggleNegativeFrame } from "@/lib/negativeFrame";
import { predictionsInClip } from "@/lib/predictionDeletion";
import {
  GRAPH_SPECS,
  reconcileReduction,
  type Reduction,
  type StatisticGraphType,
} from "@/lib/statisticSeries";
import {
  commandContext,
  OpenProjectCommand,
  OpenVideoCommand,
  OpenImageFolderCommand,
  ImportAnalysisH5Command,
  ImportNwbCommand,
  ImportCocoCommand,
  ImportDlcCommand,
  ImportDlcFolderCommand,
  SaveProjectCommand,
  SaveAsProjectCommand,
  ExportJsonCommand,
  ExportCSVCommand,
  ExportAnalysisH5Command,
  ExportNwbCommand,
  ExportPackageCommand,
  GoNextLabeledFrame,
  GoPrevLabeledFrame,
  GoNextSuggestion,
  GoPrevSuggestion,
  GoToLastInteracted,
  GoNextUserFrame,
  GoPrevUserFrame,
  GoToMarkedFrame,
  GoNextTrackSpawnFrame,
  GoNextQcFlag,
  GoPrevQcFlag,
  MarkQcFlagOk,
  AddInstance,
  DeleteSelectedInstance,
  MergeInstance,
  CopyInstance,
  PasteInstance,
  DeleteFramePredictions,
  DeleteAllPredictions,
  DeletePredictionsFromClip,
  AddInstancesFromAllPredictions,
  AddInstancesFromAllPredictionsInProject,
  AddTrack,
  SetInstanceTrack,
  requestTranspose,
  CopyTrack,
  PasteTrack,
  DeleteInstanceAndTrack,
  DeleteTrack,
  DeleteUnusedTracks,
  DeleteAllTracks,
} from "@/commands";
import {
  adjustUiScale,
  clearVideoTranscodeCache,
  cycleVideo,
  markFrame,
  openExternal,
  quit,
  replaceVideo,
  resetUiScale,
  revealProjectInFileManager,
  selectNextInstance,
  togglePlacementMode,
} from "./menuActions";
import type { AppMenu, MenuNode, MenuRadioNode, TopAction, TopMenu } from "./types";
import { countMenu } from "@/lib/analytics";
import { usageDataEnabled } from "@/lib/analytics/consent";
import { useModelOverlayStore } from "@/stores/modelOverlayStore";
import { useCustomDeleteDialog } from "@/stores/customDeleteDialogStore";

/** Everything that changes what the menus show. */
export interface MenuSnapshot {
  isTauri: boolean;
  /** Help ▸ Share Usage Data, as it takes effect (see `usageDataEnabled`). */
  shareUsageData: boolean;
  projectLoaded: boolean;
  hasProjectPath: boolean;
  recentProjects: RecentProject[];
  videoNames: string[];
  trackNames: string[];
  hasInstance: boolean;
  /** A bounding box on the current frame is selected. */
  hasBox: boolean;
  hasClipboardInstance: boolean;
  skeletonHasNodes: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  navigationDomain: NavigationDomain;
  sidebarCollapsed: boolean;
  fit: boolean;
  followSelection: boolean;
  actualSize: boolean;
  defaultToPan: boolean;
  placementMode: boolean;
  showInstances: boolean;
  showNonVisibleNodes: boolean;
  showOnlySelectedInstance: boolean;
  nonVisibleNodesScope: string;
  showLabels: boolean;
  showTrackNames: boolean;
  showEdges: boolean;
  bboxDrawMode: boolean;
  /** The box tool segments each new box with SAM. */
  samForBoxes: boolean;
  /** A box on the current frame is selected. */
  hasSelectedBbox: boolean;
  polygonToolMode: boolean;
  /** The mask brush or eraser is on. */
  maskPaintTool: "brush" | "eraser" | null;
  /** The brush / eraser tip is square (else round). */
  brushSquare: boolean;
  /** The polygon tool draws polylines (else polygons). */
  roiPolyline: boolean;
  /** New ROIs go on the whole video (else on the current frame). */
  roiWholeVideo: boolean;
  /** An ROI is selected. */
  hasSelectedRoi: boolean;
  /** A mask on the current frame is selected. */
  hasSelectedMask: boolean;
  showInset: boolean;
  colorPredicted: boolean;
  hiddenPanels: string[];
  instanceInitMethod: string;
  frameIsNegative: boolean;
  hasFrameRange: boolean;
  totalLabeled: number;
  totalInstances: number;
  overlayModelCount: number;
  overlayModelOutputs: boolean;
  propagateTrackLabels: boolean;
  seekbarHeaderGraph: string;
  showSeekbarHeader: boolean;
}

type Cmd = Parameters<typeof commandContext.execute>[0];
type CmdParams = Parameters<typeof commandContext.execute>[1];
const exec = (cmd: Cmd, params?: CmdParams) => () => {
  commandContext.execute(cmd, params);
};
const store = () => useAppStore.getState();
const SEP = { kind: "separator" } as const;

function radio(
  id: string,
  value: string,
  options: [value: string, label: string][],
  select: (v: string) => void,
  enabled?: boolean,
): MenuRadioNode {
  return {
    kind: "radio",
    id,
    value,
    options: options.map(([v, label]) => ({ value: v, label, enabled })),
    select,
  };
}

function openRecentSubmenu(s: MenuSnapshot): MenuNode {
  if (s.recentProjects.length === 0) {
    return {
      kind: "submenu",
      id: "file.openRecent",
      label: "Open Recent",
      enabled: false,
      items: [
        {
          kind: "item",
          id: "file.openRecent.empty",
          label: "No Recent Projects",
          enabled: false,
          run: () => {},
        },
      ],
    };
  }
  return {
    kind: "submenu",
    id: "file.openRecent",
    label: "Open Recent",
    items: [
      ...s.recentProjects.map((project, idx) => ({
        kind: "item" as const,
        id: `file.openRecent.${idx}`,
        label: project.name,
        title: project.path,
        run: () => void openRecentProject(project.path),
      })),
      SEP,
      {
        kind: "item",
        id: "file.openRecent.clear",
        label: "Clear Recent Projects",
        run: () => store().clearRecentProjects(),
      },
    ],
  };
}

function fileMenu(s: MenuSnapshot): TopMenu {
  const loaded = s.projectLoaded;
  const items: MenuNode[] = [
    { kind: "item", id: "file.new", label: "New Project...", shortcut: "$mod+KeyN", run: () => void openNewInstance() },
    { kind: "item", id: "file.open", label: "Open Project...", shortcut: "$mod+KeyO", run: exec(OpenProjectCommand) },
    ...(s.isTauri ? [openRecentSubmenu(s)] : []),
    // A bare video (or several, a TIFF stack, or images) → an untitled
    // project, straight into the viewer.
    { kind: "item", id: "file.openVideo", label: "Open Video...", shortcut: "$mod+Shift+KeyO", run: exec(OpenVideoCommand) },
    // A folder of images → one image-sequence video in an untitled project.
    { kind: "item", id: "file.openImageFolder", label: "Open Image Folder...", run: exec(OpenImageFolderCommand) },
    {
      kind: "item",
      id: "file.openFromShare",
      label: "Open from SLEAP Share / URL...",
      run: () => useSleapShareStore.getState().setOpenFromShareDialogOpen(true),
    },
    {
      kind: "submenu",
      id: "file.import",
      label: "Import",
      items: [
        { kind: "item", id: "file.import.analysisH5", label: "Analysis HDF5...", run: exec(ImportAnalysisH5Command) },
        { kind: "item", id: "file.import.nwb", label: "NWB dataset...", run: exec(ImportNwbCommand) },
        { kind: "item", id: "file.import.coco", label: "COCO dataset...", run: exec(ImportCocoCommand) },
        { kind: "item", id: "file.import.dlc", label: "DeepLabCut dataset...", run: exec(ImportDlcCommand) },
        { kind: "item", id: "file.import.dlcFolder", label: "Multiple DeepLabCut datasets from folder...", run: exec(ImportDlcFolderCommand) },
      ],
    },
    { kind: "item", id: "file.merge", label: "Merge into Project...", enabled: loaded, run: () => store().setMergeProjectDialogOpen(true) },
    {
      kind: "submenu",
      id: "file.replaceVideo",
      label: "Replace Videos...",
      enabled: loaded,
      scroll: true,
      items: s.videoNames.map((name, idx) => ({
        kind: "item" as const,
        id: `file.replaceVideo.${idx}`,
        label: name,
        run: () => replaceVideo(idx),
      })),
    },
    { kind: "item", id: "file.addVideoUrl", label: "Add Video from URL...", enabled: loaded, run: () => store().setAddVideoUrlDialogOpen(true) },
    SEP,
    { kind: "item", id: "file.save", label: "Save", shortcut: "$mod+KeyS", enabled: loaded, run: exec(SaveProjectCommand) },
    { kind: "item", id: "file.saveAs", label: "Save As...", shortcut: "$mod+Shift+KeyS", enabled: loaded, run: exec(SaveAsProjectCommand) },
    SEP,
    {
      kind: "submenu",
      id: "file.export",
      label: "Export",
      enabled: loaded,
      items: [
        { kind: "item", id: "file.export.json", label: "JSON...", run: exec(ExportJsonCommand) },
        {
          kind: "submenu",
          id: "file.export.csv",
          label: "Analysis CSV",
          items: [
            { kind: "item", id: "file.export.csv.current", label: "Current Video...", run: exec(ExportCSVCommand) },
            { kind: "item", id: "file.export.csv.all", label: "All Videos...", run: exec(ExportCSVCommand, { allVideos: true }) },
          ],
        },
        {
          kind: "submenu",
          id: "file.export.analysisH5",
          label: "Analysis HDF5",
          items: [
            { kind: "item", id: "file.export.analysisH5.current", label: "Current Video...", run: exec(ExportAnalysisH5Command) },
            { kind: "item", id: "file.export.analysisH5.all", label: "All Videos...", run: exec(ExportAnalysisH5Command, { allVideos: true }) },
          ],
        },
        { kind: "item", id: "file.export.nwb", label: "NWB (ndx-pose)...", run: exec(ExportNwbCommand) },
        { kind: "item", id: "file.export.slpCopy", label: "SLP Copy...", run: () => useSlpFormatStore.getState().openSaveSlpCopyDialog() },
        { kind: "item", id: "file.export.pkg", label: "Labels Package (.pkg.slp)...", run: () => store().setExportPackageDialogOpen(true) },
        { kind: "item", id: "file.export.jsonPackage", label: "JSON Package...", run: exec(ExportPackageCommand) },
        { kind: "item", id: "file.export.clip", label: "Labeled Clip (Video)...", run: () => store().setExportClipDialogOpen(true) },
      ],
    },
    {
      kind: "item",
      id: "file.uploadToShare",
      label: "Upload to SLEAP Share...",
      enabled: loaded,
      run: () => useSleapShareStore.getState().setUploadToShareDialogOpen(true),
    },
  ];
  items.push(SEP);
  if (s.isTauri) {
    items.push({ kind: "item", id: "file.reveal", label: "Reveal Project in File Manager", enabled: s.hasProjectPath, run: revealProjectInFileManager });
  }
  // Every lasting, app-wide setting in one window (⌘, / Ctrl+,), including
  // what PyQt kept here (Reset Preferences, Open Preferences Directory). On
  // the macOS desktop app it is SLEAP ▸ Settings… instead (see nativeMenu.ts).
  // Opens the window, or focuses it if it's open; only a key pressed in the
  // window itself closes it.
  items.push({ kind: "item", id: "file.preferences", label: "Preferences...", run: () => openPreferences() });
  if (s.isTauri) {
    items.push({ kind: "item", id: "file.clearTranscodeCache", label: "Clear Video Transcode Cache...", run: clearVideoTranscodeCache });
  }
  items.push(SEP, { kind: "item", id: "file.quit", label: "Quit", shortcut: "$mod+KeyQ", run: quit });
  return { kind: "menu", id: "file", label: "File", tutorialId: "file-menu-trigger", items };
}

/** Undo/Redo and the instance clipboard (PyQt SLEAP has no Edit menu; they're under Labels). */
function undoItems(s: MenuSnapshot): MenuNode[] {
  return [
    { kind: "item", id: "labels.undo", label: s.undoLabel ?? "Undo", shortcut: "$mod+KeyZ", enabled: s.undoLabel !== null, run: () => void commandContext.undo() },
    { kind: "item", id: "labels.redo", label: s.redoLabel ?? "Redo", shortcut: "$mod+Shift+KeyZ", enabled: s.redoLabel !== null, run: () => void commandContext.redo() },
  ];
}

function clipboardItems(s: MenuSnapshot): MenuNode[] {
  return [
    {
      kind: "item",
      id: "labels.copyInstance",
      label: "Copy Instance",
      shortcut: "$mod+KeyC",
      enabled: s.hasInstance,
      run: () => {
        commandContext.execute(CopyInstance);
        toast.info("Instance copied");
      },
    },
    {
      kind: "item",
      id: "labels.pasteInstance",
      label: "Paste Instance",
      shortcut: "$mod+KeyV",
      enabled: s.hasClipboardInstance && s.skeletonHasNodes,
      run: () => {
        commandContext.execute(PasteInstance);
        toast.info("Instance pasted");
      },
    },
  ];
}

function goMenu(s: MenuSnapshot): TopMenu {
  const loaded = s.projectLoaded;
  const go = (id: string, label: string, run: () => void, shortcut?: string): MenuNode => ({
    kind: "item",
    id: `go.${id}`,
    label,
    shortcut,
    enabled: loaded,
    run,
  });
  return {
    kind: "menu",
    id: "go",
    label: "Go",
    items: [
      go("toFrame", "Go to Frame...", () => store().setGoToFrameDialogOpen(true), "$mod+KeyJ"),
      go("selectToFrame", "Select to Frame...", () => store().setSelectToFrameDialogOpen(true), "$mod+Shift+KeyJ"),
      // PyQt's "medium/large step size" prefs, now on Preferences ▸ Navigation.
      { kind: "item", id: "go.frameStepSizes", label: "Frame Step Sizes...", run: () => openPreferences({ id: "navigation.mediumStepSize" }) },
      SEP,
      // Space: a quick tap toggles playback (holding Space pans the view).
      go("playPause", "Play / Pause", () => store().togglePlay(), "Space"),
      SEP,
      go("nextLabeled", "Next Labeled Frame", exec(GoNextLabeledFrame), "Alt+ArrowRight"),
      go("prevLabeled", "Previous Labeled Frame", exec(GoPrevLabeledFrame), "Alt+ArrowLeft"),
      radio(
        "go.navigationDomain",
        s.navigationDomain,
        [
          ["all", "Navigate All Frames"],
          ["labeled", "Navigate Labeled Frames Only"],
          ["suggested", "Navigate Suggested Frames Only"],
          ["imaged", "Navigate Imaged Frames Only"],
        ],
        (v) => store().setNavigationDomain(v as NavigationDomain),
        loaded,
      ),
      SEP,
      go("nextSuggestion", "Next Suggestion", exec(GoNextSuggestion), "BracketRight"),
      go("prevSuggestion", "Previous Suggestion", exec(GoPrevSuggestion), "BracketLeft"),
      SEP,
      go("lastInteracted", "Last Interacted Frame", exec(GoToLastInteracted), "$mod+KeyA"),
      go("nextUser", "Next User Labeled Frame", exec(GoNextUserFrame), "$mod+KeyU"),
      go("prevUser", "Previous User Labeled Frame", exec(GoPrevUserFrame), "$mod+Shift+KeyU"),
      go("nextTrackSpawn", "Next Track Spawn Frame", exec(GoNextTrackSpawnFrame), "$mod+KeyE"),
      go("nextQcFlag", "Next Label QC Flag", exec(GoNextQcFlag), "KeyF"),
      go("prevQcFlag", "Previous Label QC Flag", exec(GoPrevQcFlag), "Shift+KeyF"),
      go("qcMarkOk", "Ignore Label QC Flag", exec(MarkQcFlagOk), "Digit3"),
      SEP,
      go("markFrame", "Mark Frame", markFrame, "$mod+KeyM"),
      go("toMarkedFrame", "Go to Marked Frame", exec(GoToMarkedFrame), "$mod+Shift+KeyM"),
      SEP,
      go("nextVideo", "Next Video", () => cycleVideo(1), "Alt+Shift+ArrowRight"),
      go("prevVideo", "Previous Video", () => cycleVideo(-1), "Alt+Shift+ArrowLeft"),
      SEP,
      go("nextInstance", "Select Next Instance", selectNextInstance, "Backquote"),
      go("clearSelection", "Clear Selection", () => store().setInstance(null), "Escape"),
    ],
  };
}

function viewMenu(s: MenuSnapshot): TopMenu {
  const toggle = (key: Parameters<ReturnType<typeof store>["toggle"]>[0]) => () => store().toggle(key);
  const sub = (id: string, label: string, node: MenuNode): MenuNode => ({
    kind: "submenu",
    id: `view.${id}`,
    label,
    items: [node],
  });
  return {
    kind: "menu",
    id: "view",
    label: "View",
    items: [
      {
        kind: "item",
        id: "view.openPanel",
        label: "Open View Panel",
        title: "Open the View panel for intensity, colormap, rotation and overlay settings",
        run: () => {
          const st = store();
          if (st.hiddenPanels.includes("view")) st.togglePanelVisibility("view");
          st.openPanel("view");
        },
      },
      // Also under File ▸ Export: rendering the view to a video is a View task too.
      {
        kind: "item",
        id: "view.renderClip",
        label: "Render Labeled Clip...",
        title: "Render a video with the poses drawn on (File ▸ Export ▸ Labeled Clip)",
        enabled: s.projectLoaded,
        run: () => store().setExportClipDialogOpen(true),
      },
      SEP,
      { kind: "check", id: "view.sidePanel", label: "Side Panel", checked: !s.sidebarCollapsed, run: toggle("sidebarCollapsed") },
      panelsSubmenu(s),
      SEP,
      // PyQt's three zoom modes; turning one on turns the others off.
      { kind: "check", id: "view.fit", label: "Fit View to Instances", checked: s.fit, run: () => store().setZoomMode("fit", !s.fit) },
      {
        kind: "check",
        id: "view.fitSelection",
        label: "Fit View to Selection",
        checked: s.followSelection,
        run: () => store().setZoomMode("followSelection", !s.followSelection),
      },
      { kind: "check", id: "view.actualSize", label: "Actual Size (1:1)", checked: s.actualSize, run: () => store().setZoomMode("actualSize", !s.actualSize) },
      // Zoom to the selected instance once, without following it afterwards.
      { kind: "item", id: "view.zoomToSelection", label: "Zoom to Selection", enabled: s.hasInstance, run: () => store().set("fitSelection", true) },
      { kind: "check", id: "view.defaultToPan", label: "Default to Pan Mode", shortcut: DEFAULT_SHORTCUTS["toggle pan mode"], checked: s.defaultToPan, run: toggle("defaultToPan") },
      {
        kind: "check",
        id: "view.placementMode",
        label: "Node Placement Mode",
        shortcut: DEFAULT_SHORTCUTS["toggle place mode"],
        checked: s.placementMode,
        enabled: s.hasInstance || s.placementMode,
        run: togglePlacementMode,
      },
      SEP,
      {
        kind: "submenu",
        id: "view.textSize",
        label: "Text Size",
        items: [
          { kind: "item", id: "view.textSize.increase", label: "Increase", shortcut: "$mod+Shift+Equal", run: () => adjustUiScale(0.05) },
          { kind: "item", id: "view.textSize.decrease", label: "Decrease", shortcut: "$mod+Minus", run: () => adjustUiScale(-0.05) },
          SEP,
          { kind: "item", id: "view.textSize.reset", label: "Reset to Default", run: resetUiScale },
        ],
      },
      SEP,
      { kind: "check", id: "view.showInstances", label: "Show Instances", checked: s.showInstances, run: toggle("showInstances") },
      {
        kind: "check",
        id: "view.showNonVisibleNodes",
        label: "Show Non-Visible Nodes",
        shortcut: DEFAULT_SHORTCUTS["show non-visible nodes"],
        checked: s.showNonVisibleNodes,
        run: toggle("showNonVisibleNodes"),
      },
      { kind: "check", id: "view.showLabels", label: "Show Node Names", shortcut: DEFAULT_SHORTCUTS["show labels"], checked: s.showLabels, run: toggle("showLabels") },
      { kind: "check", id: "view.showTrackNames", label: "Show Track Names", shortcut: DEFAULT_SHORTCUTS["show track names"], checked: s.showTrackNames, run: toggle("showTrackNames") },
      { kind: "check", id: "view.showEdges", label: "Show Edges", checked: s.showEdges, run: toggle("showEdges") },
      { kind: "check", id: "view.colorPredicted", label: "Color Predicted Instances", checked: s.colorPredicted, run: toggle("colorPredicted") },
      // Whose non-visible nodes are drawn. Nothing is ticked while they're off,
      // and picking one turns Show Non-Visible Nodes on.
      sub(
        "nonVisibleNodesScope",
        "Show Non-Visible Nodes For",
        radio(
          "view.nonVisibleNodesScope.choice",
          s.showNonVisibleNodes ? s.nonVisibleNodesScope : "",
          NON_VISIBLE_SCOPE_CHOICES.map(([label, scope]) => [scope, label]),
          (v) => store().setNonVisibleNodesScope(v as NonVisibleNodesScope),
        ),
      ),
      {
        kind: "check",
        id: "view.showOnlySelectedInstance",
        label: "Show Only Selected Instance",
        checked: s.showOnlySelectedInstance,
        run: toggle("showOnlySelectedInstance"),
      },
      { kind: "check", id: "view.magnifier", label: "Magnifier When Moving Nodes", checked: s.showInset, run: toggle("showInset") },
    ],
  };
}

/** View ▸ Panels: which panels appear in the sidebar strip (#135); PyQt has its docks under View too. */
function panelsSubmenu(s: MenuSnapshot): MenuNode {
  return {
    kind: "submenu",
    id: "view.panels",
    label: "Panels",
    items: [
      ...PANELS.map((panel) => ({
        kind: "check" as const,
        id: `view.panels.${panel.id}`,
        label: panel.label,
        checked: !s.hiddenPanels.includes(panel.id),
        keepOpen: true,
        run: () => store().togglePanelVisibility(panel.id),
      })),
      SEP,
      {
        kind: "item",
        id: "view.panels.reset",
        label: "Reset to Defaults...",
        run: async () => {
          if (await confirmDialog({ message: "Reset panels to their default order, visibility and size?" })) {
            store().resetPanels();
          }
        },
      },
    ],
  };
}

function labelsMenu(s: MenuSnapshot): TopMenu {
  const loaded = s.projectLoaded;
  return {
    kind: "menu",
    id: "labels",
    label: "Labels",
    items: [
      ...undoItems(s),
      SEP,
      { kind: "item", id: "labels.addInstance", label: "Add Instance", shortcut: "$mod+KeyI", enabled: loaded && s.skeletonHasNodes, run: exec(AddInstance) },
      {
        kind: "submenu",
        id: "labels.placementMethod",
        label: "Instance Placement Method",
        items: [
          radio(
            "labels.placementMethod.value",
            s.instanceInitMethod,
            [
              ["best", "Best"],
              ["template", "Template"],
              ["force_directed", "Force Directed"],
              ["random", "Random"],
              ["prior_frame", "Copy Prior Frame"],
              ["prediction", "Copy Predictions"],
            ],
            (v) => store().set("instanceInitMethod", v as never),
          ),
        ],
      },
      {
        kind: "item",
        id: "labels.deleteInstance",
        label: "Delete Instance",
        shortcut: "$mod+Backspace",
        // Deletes the selected box when there is one (see the command).
        enabled: s.hasInstance || s.hasBox,
        run: () => {
          const box = store().selectedBboxIdx !== null;
          commandContext.execute(DeleteSelectedInstance);
          toast.info(box ? "Box deleted" : "Instance deleted");
        },
      },
      {
        kind: "item",
        id: "labels.mergeInstance",
        label: "Merge Instance",
        shortcut: DEFAULT_SHORTCUTS["merge instance"],
        // Enabled with any selection: the command explains what's missing
        // (a second user instance, or which one to merge in).
        enabled: s.hasInstance,
        run: exec(MergeInstance),
      },
      // PyQt's place for it: right after Merge Instance (app.py:911).
      { kind: "item", id: "labels.customDelete", label: "Custom Instance Delete...", enabled: loaded, run: () => useCustomDeleteDialog.getState().setOpen(true) },
      ...clipboardItems(s),
      {
        kind: "check",
        id: "labels.markNegative",
        label: "Mark Frame as Negative",
        shortcut: DEFAULT_SHORTCUTS["mark negative"],
        checked: s.frameIsNegative,
        enabled: loaded,
        run: () => void requestToggleNegativeFrame(),
      },
      SEP,
      { kind: "item", id: "labels.acceptFrame", label: "Accept All Predictions on Current Frame", shortcut: "$mod+Shift+KeyA", enabled: loaded, run: exec(AddInstancesFromAllPredictions) },
      { kind: "item", id: "labels.acceptAll", label: "Accept All Predictions", enabled: loaded, run: exec(AddInstancesFromAllPredictionsInProject) },
      { kind: "item", id: "labels.deleteFramePredictions", label: "Delete Predictions on Current Frame", enabled: loaded, run: exec(DeleteFramePredictions) },
      { kind: "item", id: "labels.deletePredictions", label: "Delete Predictions...", enabled: loaded, run: () => store().setDeletePredictionsDialogOpen(true) },
      {
        kind: "item",
        id: "labels.deleteClip",
        label: "Delete Predictions from Clip...",
        // As in PyQt, this needs a frame range selected on the seekbar.
        enabled: loaded && s.hasFrameRange,
        title: "Delete the predictions in the frame range selected on the seekbar, in the current video. Select a range by shift-dragging on the seekbar.",
        run: async () => {
          const { labels, video, frameRange } = store();
          if (!labels || !video || !frameRange) return;
          const [start, end] = frameRange;
          const count = predictionsInClip(labels, video, start, end).length;
          if (count === 0) {
            toast.info("No predictions in the selected clip.");
            return;
          }
          const ok = await confirmDialog({
            title: "Delete predictions from clip",
            message: `There are ${count} predicted instances in frames ${start}-${end} of this video which would be deleted. Delete them?`,
            confirmLabel: "Delete",
            destructive: true,
          });
          if (ok) commandContext.execute(DeletePredictionsFromClip, { startFrame: start, endFrame: end });
        },
      },
      {
        kind: "item",
        id: "labels.deleteArea",
        label: "Delete Predictions from Area...",
        shortcut: "$mod+KeyK",
        enabled: loaded,
        title: "Draw a box on the video: predictions with all their points inside it are deleted on every frame of the current video.",
        run: () => store().toggle("areaDeleteMode"),
      },
      {
        kind: "item",
        id: "labels.deleteAllPredictions",
        label: "Delete All Predictions...",
        enabled: loaded,
        run: async () => {
          const count = (store().labels?.labeledFrames ?? []).reduce(
            (n, lf) => n + lf.instances.filter((i) => i instanceof PredictedInstance).length,
            0,
          );
          const ok = await confirmDialog({
            title: "Delete all predictions",
            message: `There are ${count} predicted instances which would be deleted, across all frames. Delete them?`,
            confirmLabel: "Delete",
            destructive: true,
          });
          if (ok) {
            commandContext.execute(DeleteAllPredictions);
            toast.info("All predictions deleted");
          }
        },
      },
      SEP,
      // Bounding boxes (#488).
      {
        kind: "submenu",
        id: "labels.bboxes",
        label: "Bounding Boxes",
        items: [
          { kind: "check", id: "labels.bboxes.tool", label: "Box Tool", shortcut: "KeyB", checked: s.bboxDrawMode, enabled: loaded, run: () => store().toggle("bboxDrawMode") },
          { kind: "item", id: "labels.bboxes.fromPoses", label: "Boxes from Poses...", enabled: loaded, run: () => store().set("bboxFromPosesOpen", true) },
          { kind: "item", id: "labels.bboxes.categories", label: "Box Categories...", enabled: loaded, run: () => store().set("boxCategoriesOpen", true) },
          SEP,
          { kind: "check", id: "labels.bboxes.samNew", label: "Segment New Boxes with SAM", checked: s.samForBoxes, run: () => store().toggle("samForBoxes") },
          { kind: "item", id: "labels.bboxes.samSelected", label: "Segment Selected Box with SAM", enabled: s.hasSelectedBbox, run: () => segmentSelectedBoxWithSam() },
          SEP,
          {
            kind: "item",
            id: "labels.bboxes.acceptAll",
            label: "Accept Predicted Boxes...",
            enabled: loaded,
            run: async () => {
              const v = await promptDialog({
                title: "Accept predicted boxes",
                message: "Turn every predicted box scoring at least this much into a user box, across all frames.",
                defaultValue: "0.5",
                confirmLabel: "Accept",
              });
              if (v === null) return;
              const minScore = Number(v);
              if (!Number.isFinite(minScore)) return void toast.error("Enter a number, e.g. 0.5");
              commandContext.execute(AcceptAllBboxes, { minScore });
            },
          },
          {
            kind: "item",
            id: "labels.bboxes.deletePredicted",
            label: "Delete Predicted Boxes...",
            enabled: loaded,
            run: async () => {
              const v = await promptDialog({
                title: "Delete predicted boxes",
                message: "Delete predicted boxes scoring below this, across all frames. Leave it empty to delete every predicted box.",
                defaultValue: "0.3",
                confirmLabel: "Delete",
              });
              if (v === null) return;
              const t = v.trim();
              const maxScore = t === "" ? undefined : Number(t);
              if (maxScore !== undefined && !Number.isFinite(maxScore)) return void toast.error("Enter a number, or leave it empty");
              commandContext.execute(DeletePredictedBboxes, { maxScore });
            },
          },
        ],
      },
      // Centroids: a Centroid Only run on a multi-node skeleton predicts these.
      {
        kind: "submenu",
        id: "labels.masks",
        label: "ROIs and Masks",
        items: [
          { kind: "check", id: "labels.masks.brush", label: "Mask Brush", shortcut: "KeyD", checked: s.maskPaintTool === "brush", enabled: loaded, run: () => store().set("maskPaintTool", s.maskPaintTool === "brush" ? null : "brush") },
          { kind: "check", id: "labels.masks.eraser", label: "Mask Eraser", shortcut: "KeyE", checked: s.maskPaintTool === "eraser", enabled: loaded, run: () => store().set("maskPaintTool", s.maskPaintTool === "eraser" ? null : "eraser") },
          { kind: "check", id: "labels.masks.squareBrush", label: "Square Brush", checked: s.brushSquare, run: () => store().set("brushShape", s.brushSquare ? "round" : "square") },
          SEP,
          { kind: "check", id: "labels.rois.tool", label: "ROI Tool", shortcut: "KeyO", checked: s.polygonToolMode, enabled: loaded, run: toggleRoiTool },
          {
            kind: "check",
            id: "labels.rois.polyline",
            label: "Draw Polylines",
            checked: s.roiPolyline,
            run: () => store().set("roiShape", s.roiPolyline ? "polygon" : "polyline"),
          },
          {
            kind: "check",
            id: "labels.rois.wholeVideo",
            label: "New ROIs on Whole Video",
            checked: s.roiWholeVideo,
            run: () => store().toggle("roiWholeVideo"),
          },
          SEP,
          { kind: "item", id: "labels.masks.fromPoses", label: "Masks from Poses...", enabled: loaded, run: () => store().set("maskFromPosesOpen", true) },
          {
            kind: "item",
            id: "labels.masks.acceptPredicted",
            label: "Accept Predicted Masks...",
            enabled: loaded,
            run: async () => {
              const v = await promptDialog({
                title: "Accept predicted masks",
                message: "Turn every predicted mask (SAM's included) scoring at least this much into a user mask, across all frames.",
                defaultValue: "0.5",
                confirmLabel: "Accept",
              });
              if (v === null) return;
              const minScore = Number(v);
              if (!Number.isFinite(minScore)) return void toast.error("Enter a number, e.g. 0.5");
              commandContext.execute(AcceptPredictedMasks, { minScore });
            },
          },
          {
            kind: "item",
            id: "labels.masks.deletePredicted",
            label: "Delete Predicted Masks...",
            enabled: loaded,
            run: async () => {
              const v = await promptDialog({
                title: "Delete predicted masks",
                message: "Delete predicted masks (SAM's included) scoring below this, across all frames. Leave it empty to delete every predicted mask.",
                defaultValue: "0.3",
                confirmLabel: "Delete",
              });
              if (v === null) return;
              const t = v.trim();
              const maxScore = t === "" ? undefined : Number(t);
              if (maxScore !== undefined && !Number.isFinite(maxScore)) return void toast.error("Enter a number, or leave it empty");
              commandContext.execute(DeletePredictedMasks, { maxScore });
            },
          },
          SEP,
          {
            kind: "item",
            id: "labels.rois.delete",
            label: "Delete Selected ROI",
            enabled: s.hasSelectedRoi,
            run: () => {
              const key = store().selectedRoiKey;
              if (key !== null) commandContext.execute(DeleteRoi, { key });
            },
          },
          {
            kind: "item",
            id: "labels.masks.delete",
            label: "Delete Selected Mask",
            enabled: s.hasSelectedMask,
            run: () => {
              const idx = store().selectedMaskIdx;
              if (idx !== null) commandContext.execute(DeleteMask, { index: idx });
            },
          },
        ],
      },
      {
        kind: "submenu",
        id: "labels.centroids",
        label: "Centroids",
        items: [
          {
            kind: "item",
            id: "labels.centroids.acceptAll",
            label: "Accept Predicted Centroids...",
            enabled: loaded,
            run: async () => {
              const v = await promptDialog({
                title: "Accept predicted centroids",
                message: "Turn every predicted centroid scoring at least this much into a user centroid, across all frames.",
                defaultValue: "0.5",
                confirmLabel: "Accept",
              });
              if (v === null) return;
              const minScore = Number(v);
              if (!Number.isFinite(minScore)) return void toast.error("Enter a number, e.g. 0.5");
              commandContext.execute(AcceptAllCentroids, { minScore });
            },
          },
          {
            kind: "item",
            id: "labels.centroids.deletePredicted",
            label: "Delete Predicted Centroids...",
            enabled: loaded,
            run: async () => {
              const v = await promptDialog({
                title: "Delete predicted centroids",
                message: "Delete predicted centroids scoring below this, across all frames. Leave it empty to delete every predicted centroid.",
                defaultValue: "0.3",
                confirmLabel: "Delete",
              });
              if (v === null) return;
              const t = v.trim();
              const maxScore = t === "" ? undefined : Number(t);
              if (maxScore !== undefined && !Number.isFinite(maxScore)) return void toast.error("Enter a number, or leave it empty");
              commandContext.execute(DeletePredictedCentroids, { maxScore });
            },
          },
        ],
      },
      SEP,
      // As in PyQt, these need a frame range selected on the seekbar.
      {
        kind: "item",
        id: "labels.extractClip",
        label: "Extract Clip and Labels...",
        enabled: loaded && s.hasFrameRange,
        title: "Export the selected frame range as a trimmed clip plus its labels, renumbered from frame 0, and open it. Select a range by shift-dragging on the seekbar.",
        run: () => store().setExtractClipDialog("clip"),
      },
      {
        kind: "item",
        id: "labels.extractPackage",
        label: "Extract Clip Labels Package...",
        enabled: loaded && s.hasFrameRange,
        title: "Export the selected frame range's labeled and suggested frames, with images embedded, as a .pkg.slp, and open it. Select a range by shift-dragging on the seekbar.",
        run: () => store().setExtractClipDialog("package"),
      },
      SEP,
      { kind: "label", id: "labels.counts", text: `${s.totalLabeled} labeled frames, ${s.totalInstances} instances` },
    ],
  };
}

function predictMenu(s: MenuSnapshot): TopMenu {
  return {
    kind: "menu",
    id: "predict",
    label: "Predict",
    items: [
      // The panel, and its Full Configuration window (opened by the panel).
      { kind: "item", id: "predict.training", label: "Training...", run: () => openWithConfig("training") },
      { kind: "item", id: "predict.inference", label: "Inference / Run Prediction...", run: () => openWithConfig("inference") },
      { kind: "item", id: "predict.connect", label: "Connect (Remote Training / Inference)...", run: () => store().setConnectWindowOpen(true) },
      SEP,
      { kind: "item", id: "predict.exportPackage", label: "Export Labels Package...", enabled: s.projectLoaded, run: () => store().setExportPackageDialogOpen(true) },
      {
        kind: "item",
        id: "predict.exportModel",
        label: "Export Model to ONNX/TensorRT...",
        enabled: s.isTauri,
        title: "Export a trained model to ONNX/TensorRT for faster inference (desktop only)",
        run: () => useExportStore.getState().openExport([]),
      },
      SEP,
      { kind: "item", id: "predict.metrics", label: "Evaluation Metrics for Trained Models...", run: () => store().setModelMetricsDialogOpen(true) },
      {
        kind: "item",
        id: "predict.evaluateBoxes",
        label: "Evaluate Box Predictions...",
        enabled: s.isTauri,
        title: "Score predicted boxes against the labels with sleap-nn eval (desktop only)",
        run: () => store().set("boxEvaluationOpen", true),
      },
      {
        kind: "item",
        id: "predict.detectBoxes",
        label: "Detect Boxes...",
        enabled: s.isTauri && s.projectLoaded,
        title: "Run a trained box detector over the labeled frames with sleap-nn detect-boxes (desktop only)",
        run: () => store().set("detectBoxesOpen", true),
      },
      {
        kind: "item",
        id: "predict.overlayModels",
        label: "Set Overlay Models…",
        hint: s.overlayModelCount > 0 ? `${s.overlayModelCount} set` : undefined,
        enabled: s.projectLoaded,
        run: () => store().setOverlayModelsDialogOpen(true),
      },
      {
        kind: "check",
        id: "predict.visualizeOutputs",
        label: "Visualize Model Outputs",
        checked: s.overlayModelOutputs,
        enabled: s.projectLoaded && s.overlayModelCount > 0,
        run: () => store().toggle("overlayModelOutputs"),
      },
      {
        kind: "item",
        id: "predict.compareModels",
        label: "Compare Model Predictions…",
        enabled: s.projectLoaded,
        title: "Draw predictions from several models' .slp files over this video, one colour per model",
        run: () => useModelOverlayStore.getState().setDialogOpen(true),
      },
    ],
  };
}

function openWithConfig(panel: "training" | "inference") {
  store().set("configDialogRequest", panel);
  store().openPanel(panel);
}

function tracksMenu(s: MenuSnapshot): TopMenu {
  const hasTracks = s.trackNames.length > 0;
  const items: MenuNode[] = [
    { kind: "item", id: "tracks.transpose", label: "Transpose Instance Tracks", shortcut: "$mod+KeyT", enabled: s.hasInstance, run: () => requestTranspose(commandContext) },
    SEP,
    { kind: "item", id: "tracks.new", label: "New Track", shortcut: "$mod+Digit0", enabled: s.hasInstance, run: exec(AddTrack) },
  ];
  if (hasTracks) {
    items.push({
      kind: "submenu",
      id: "tracks.setTrack",
      label: "Set Instance Track",
      enabled: s.hasInstance,
      scroll: true,
      items: s.trackNames.map((name, idx) => ({
        kind: "item" as const,
        id: `tracks.setTrack.${idx}`,
        label: name,
        shortcut: idx < 9 ? `$mod+Digit${idx + 1}` : undefined,
        run: exec(SetInstanceTrack, { trackIdx: idx }),
      })),
    });
  }
  items.push(
    SEP,
    { kind: "item", id: "tracks.copy", label: "Copy Instance Track", shortcut: "$mod+Shift+KeyC", enabled: s.hasInstance, run: exec(CopyTrack) },
    { kind: "item", id: "tracks.paste", label: "Paste Instance Track", shortcut: "$mod+Shift+KeyV", enabled: s.projectLoaded, run: exec(PasteTrack) },
    SEP,
    { kind: "check", id: "tracks.propagate", label: "Propagate Track Labels", shortcut: DEFAULT_SHORTCUTS["propagate track labels"], checked: s.propagateTrackLabels, run: () => store().toggle("propagateTrackLabels") },
    SEP,
    {
      kind: "item",
      id: "tracks.deleteInstanceAndTrack",
      label: "Delete Instance and Track",
      shortcut: "$mod+Shift+Backspace",
      enabled: s.hasInstance,
      run: async () => {
        if (await confirmDeleteInstanceAndTrack(commandContext.state)) commandContext.execute(DeleteInstanceAndTrack);
      },
    },
    SEP,
  );
  if (hasTracks) {
    items.push({
      kind: "submenu",
      id: "tracks.delete",
      label: "Delete Track",
      enabled: s.projectLoaded,
      scroll: true,
      items: s.trackNames.map((name, idx) => ({
        kind: "item" as const,
        id: `tracks.delete.${idx}`,
        label: name,
        run: async () => {
          const ok = await confirmDialog({
            message: `Delete track "${name}"?`,
            confirmLabel: "Delete",
            destructive: true,
          });
          if (ok) commandContext.execute(DeleteTrack, { trackIdx: idx });
        },
      })),
    });
  }
  items.push(
    {
      kind: "item",
      id: "tracks.deleteUnused",
      label: "Delete Unused Tracks",
      enabled: s.projectLoaded,
      run: async () => {
        if (await confirmDeleteUnusedTracks()) commandContext.execute(DeleteUnusedTracks);
      },
    },
    {
      kind: "item",
      id: "tracks.deleteAll",
      label: "Delete All Tracks",
      enabled: s.projectLoaded,
      run: async () => {
        const ok = await confirmDialog({
          message: "Delete ALL tracks? Every instance will be left untracked.",
          confirmLabel: "Delete",
          destructive: true,
        });
        if (ok) commandContext.execute(DeleteAllTracks);
      },
    },
    SEP,
    // Seekbar Header graph picker (PyQt: Tracks → Seekbar Header). Two-way
    // synced with the picker button next to the scrubbar — both read/write the
    // same `seekbarHeaderGraph` store field. min/max stay on that button's
    // reduction selector, so only base graphs are listed here.
    {
      kind: "submenu",
      id: "tracks.seekbarHeader",
      label: "Seekbar Header",
      enabled: s.projectLoaded,
      items: [
        // Hide or show the whole graph row (the picker button lives in it, so
        // this and Preferences are the ways back once it's hidden). It also
        // stays hidden while the video has no labels to graph.
        {
          kind: "check",
          id: "tracks.seekbarHeader.show",
          label: "Show Seekbar Graph",
          checked: s.showSeekbarHeader,
          run: () => store().toggle("showSeekbarHeader"),
        },
        SEP,
        radio(
          "tracks.seekbarHeader.value",
          s.seekbarHeaderGraph,
          GRAPH_SPECS.map((spec) => [spec.type, spec.label]),
          (val) => {
            const next = val as StatisticGraphType;
            const st = store();
            st.set("seekbarHeaderGraph", next);
            const r = reconcileReduction(next, st.seekbarHeaderReduction as Reduction);
            if (r !== st.seekbarHeaderReduction) st.set("seekbarHeaderReduction", r);
          },
        ),
      ],
    },
  );
  return { kind: "menu", id: "tracks", label: "Tracks", items };
}

function analyzeMenu(s: MenuSnapshot): TopMenu {
  return {
    kind: "menu",
    id: "analyze",
    label: "Analyze",
    items: [
      { kind: "item", id: "analyze.sizeDistribution", label: "Instance Size Distribution…", enabled: s.projectLoaded, run: () => store().setSizeDistributionDialogOpen(true) },
      { kind: "item", id: "analyze.labelQc", label: "Label Quality Check…", enabled: s.projectLoaded, run: () => store().setLabelQcDialogOpen(true) },
    ],
  };
}

function helpMenu(s: MenuSnapshot): TopMenu {
  return {
    kind: "menu",
    id: "help",
    label: "Help",
    items: [
      { kind: "item", id: "help.docs", label: "Documentation", run: () => openExternal(getDocsUrl()) },
      { kind: "item", id: "help.tutorial", label: "Start Tutorial", run: () => void requestStartTutorial() },
      { kind: "item", id: "help.labelingTips", label: "Labeling Tips...", run: () => store().setLabelingTipsDialogOpen(true) },
      SEP,
      { kind: "item", id: "help.searchMenus", label: "Search Menus...", run: () => store().setMenuSearchDialogOpen(true) },
      { kind: "item", id: "help.shortcuts", label: "Keyboard Shortcuts...", run: () => openPreferences({ page: "shortcuts" }) },
      SEP,
      { kind: "item", id: "help.whatsNew", label: "New in SLEAP App", run: () => openExternal(`${getDocsUrl()}whats-new/`) },
      { kind: "item", id: "help.reportIssue", label: "Report Issue", run: () => openExternal("https://github.com/talmolab/sleap-app/issues") },
      { kind: "item", id: "help.diagnostics", label: "Collect Diagnostics...", run: () => store().setDiagnosticsDialogOpen(true) },
      { kind: "item", id: "help.releases", label: "Releases", run: () => openExternal("https://github.com/talmolab/sleap-app/releases") },
      SEP,
      // PyQt SLEAP's Help ▸ "Share usage data" toggle. Choosing either way is
      // an explicit choice, so it also retires the first-run notice.
      {
        kind: "check",
        id: "help.shareUsageData",
        label: "Share Usage Data",
        title: "Send feature usage and error reports to the SLEAP team. Never videos, labels or file names.",
        checked: s.shareUsageData,
        run: () => {
          store().set("shareUsageData", !usageDataEnabled(store().shareUsageData));
          store().set("usageDataNoticeSeen", true);
        },
      },
      { kind: "item", id: "help.usageData", label: "About Usage Data", run: () => openExternal(`${getDocsUrl()}usage-data/`) },
      SEP,
      { kind: "item", id: "help.about", label: "About SLEAP Label", run: () => store().setHelpDialogOpen(true) },
    ],
  };
}

/**
 * Count each menu item as it runs. Done here, on the one definition, so the
 * in-window bar, the native menu and Search Menus are all covered without any
 * of them knowing; `countMenu` is a no-op unless usage sharing is on.
 */
function countingUsage<T extends MenuNode | TopAction>(node: T): T {
  switch (node.kind) {
    case "item":
    case "check":
    case "action":
      return {
        ...node,
        run: () => {
          countMenu(node.id);
          return node.run();
        },
      };
    case "radio":
      return {
        ...node,
        select: (value: string) => {
          countMenu(node.id);
          node.select(value);
        },
      };
    case "submenu":
      return { ...node, items: node.items.map(countingUsage) };
    default:
      return node;
  }
}

export function buildAppMenu(s: MenuSnapshot): AppMenu {
  return menuDefinition(s).map((top) =>
    top.kind === "menu" ? { ...top, items: top.items.map(countingUsage) } : countingUsage(top),
  );
}

function menuDefinition(s: MenuSnapshot): AppMenu {
  return [
    // The order of PyQt SLEAP's menus.
    fileMenu(s),
    goMenu(s),
    viewMenu(s),
    labelsMenu(s),
    analyzeMenu(s),
    tracksMenu(s),
    predictMenu(s),
    helpMenu(s),
  ];
}
