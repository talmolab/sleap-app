/**
 * Command system barrel export.
 *
 * Re-exports all command types, the CommandContext singleton,
 * and all command implementations.
 */

// Core
export type { Command } from "./types";
export { CommandContext, commandContext } from "./CommandContext";
export type { ChangeRecord } from "./CommandContext";

// File commands
export {
  NewProjectCommand,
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
  SaveAsJsonCommand,
  DeletePredictionsByScore,
  DeletePredictionsByRange,
  DeletePredictionsFromClip,
  DeletePredictionsOnLabeledFrames,
  DeletePredictionsByMaxCount,
  DeletePredictionsByArea,
  DeletePredictionsByTrack,
  DeleteInstancesByType,
  ExportPackageCommand,
} from "./fileCommands";

// Export Labels Package (embedded-image .pkg.slp) commands
export {
  ExportUserLabelsPackageCommand,
  ExportTrainingPackageCommand,
  ExportFullPackageCommand,
  exportLabelsPackage,
  embedModeForLevel,
  derivePackageFilename,
  frameCountForLevel,
  countUserFrames,
  countTrainingFrames,
  countFullFrames,
} from "./exportPackageCommands";
export type { ExportPackageLevel, EmbedMode } from "./exportPackageCommands";

// Labels → Extract Clip and Labels / Extract Clip Labels Package (PyQt parity)
export {
  ExtractClipAndLabelsCommand,
  ExtractClipLabelsPackageCommand,
} from "./extractClipCommands";

// Export NWB (ndx-pose) — Labels -> .nwb via the sleap-nn env's sleap-io (desktop)
export {
  ExportNwbCommand,
  deriveNwbFilename,
  tempSlpPathFor,
  hasImageSequenceVideo,
  isSleapNnMissingError,
} from "./exportNwbCommands";

// Navigation commands
export {
  GoNextLabeledFrame,
  GoPrevLabeledFrame,
  GoNextSuggestion,
  GoPrevSuggestion,
  GoToStartFrame,
  GoToEndFrame,
  GoToFrame,
  GoToLastInteracted,
  GoNextUserFrame,
  GoPrevUserFrame,
  GoToMarkedFrame,
  GoNextTrackSpawnFrame,
  GoNextQcFlag,
  GoPrevQcFlag,
  MarkQcFlagOk,
  SelectToFrame,
} from "./navCommands";

// Edit commands
export {
  AddInstance,
  ToggleNegativeFrame,
  DeleteSelectedInstance,
  SetPointLocation,
  SetNodes,
  CopyInstance,
  PasteInstance,
  DuplicateInstance,
  DeleteFramePredictions,
  DeleteAllPredictions,
  ConvertPredictionToInstance,
  MergeInstance,
  AddMissingInstanceNodes,
  MarkInstanceComplete,
  AddInstancesFromAllPredictions,
  AddInstancesFromAllPredictionsInProject,
  BeginEdit,
  ToggleNodeVisibility,
  SetPointState,
  SetRecordMetadata,
  SetFrameDone,
  MoveInstance,
  RotateInstance,
} from "./editCommands";

// Merge into Project (File ▸ Merge into Project…)
export { MergeIntoProjectCommand } from "./mergeProjectCommands";

// Track commands
export {
  AddTrack,
  SetInstanceTrack,
  TransposeInstances,
  requestTranspose,
  CopyTrack,
  PasteTrack,
  PropagateTrackLabels,
  DeleteInstanceAndTrack,
  DeleteTrack,
  DeleteUnusedTracks,
  DeleteAllTracks,
  SetTrackName,
} from "./trackCommands";

// Skeleton commands
export {
  AddNodeCommand,
  DeleteNodeCommand,
  AddEdgeCommand,
  DeleteEdgeCommand,
  AddSymmetryCommand,
  RemoveSymmetryCommand,
  RenameNodeCommand,
  LoadSkeletonTemplateCommand,
  OpenSkeletonCommand,
  installSkeletonUndoInterceptor,
} from "./skeletonCommands";

// Edit-list frame shift (sleap-io.js #274)
export {
  ShiftVideoLabelsCommand,
  SHIFT_VIDEO_LABELS_COMMAND_NAME,
  shiftUndoLabel,
} from "./editListCommands";

// Video commands
export { ToggleGrayscale } from "./videoCommands";
