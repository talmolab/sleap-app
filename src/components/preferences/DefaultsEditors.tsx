/**
 * The defaults editors opened from Preferences (see stores/defaultsEditorStore):
 *
 *  - Inference: the Inference panel's Full Configuration window, editing the
 *    saved Inference settings (appStore `inferenceSettings`) directly. They
 *    are what every Inference panel starts from, and an open panel follows
 *    them, so this is the same window the panel shows, without a panel.
 *  - Label QC: the Detector Settings for projects with none of their own.
 *
 * Rendered once in AppShell, above the Preferences window.
 */
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InferenceConfigDialog, type InferenceConfigValues } from "@/components/dialogs/InferenceConfigDialog";
import { QcDetectorSettings } from "@/components/qc/QcDetectorSettings";
import { useAppStore } from "@/stores/appStore";
import { useDefaultsEditorStore } from "@/stores/defaultsEditorStore";
import {
  resolveSavedInferenceSettings,
  SAVED_INFERENCE_DEFAULTS,
  type SavedInferenceSettings,
} from "@/lib/inferenceSettings";
import { patchInferenceSettings } from "@/lib/settings/pages/compute";

/** Saved settings the panel shows itself rather than in Full Configuration. */
const PANEL_KEYS = [
  "pipeline",
  "sampleCount",
  "excludeUserLabeled",
  "existingPredictions",
  "batchSize",
  "device",
  "runtime",
  "tracking",
  "target",
  "customStart",
  "customEnd",
] as const;

/** The Full Configuration window's values out of the saved settings. */
export function fullConfigurationValues(saved: Required<SavedInferenceSettings>): InferenceConfigValues {
  const out: Record<string, unknown> = { ...saved };
  for (const k of PANEL_KEYS) delete out[k];
  return out as unknown as InferenceConfigValues;
}

function InferenceDefaultsEditor({ open, onClose }: { open: boolean; onClose: () => void }) {
  const saved = resolveSavedInferenceSettings(useAppStore((s) => s.inferenceSettings));
  const skeleton = useAppStore((s) => s.skeleton);
  const values = fullConfigurationValues(saved);
  return (
    <InferenceConfigDialog
      open={open}
      onClose={onClose}
      subtitle="Defaults for every Inference panel. An open panel changes with them."
      pipeline={saved.pipeline}
      tracking={saved.tracking}
      onTrackingChange={(tracking) => patchInferenceSettings({ tracking })}
      skeletonNodes={skeleton?.nodes?.map((n) => n.name) ?? []}
      values={values}
      onUpdate={(updates) => patchInferenceSettings(updates as SavedInferenceSettings)}
      onResetDefaults={() => {
        const defaults = fullConfigurationValues(SAVED_INFERENCE_DEFAULTS);
        patchInferenceSettings({ ...(defaults as SavedInferenceSettings), tracking: SAVED_INFERENCE_DEFAULTS.tracking });
      }}
    />
  );
}

function QcDefaultsEditor({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Label QC Defaults</DialogTitle>
          <DialogDescription>
            The Detector Settings a project starts with. Changes save as you make them.
          </DialogDescription>
        </DialogHeader>
        <QcDetectorSettings mode="defaults" defaultOpen />
      </DialogContent>
    </Dialog>
  );
}

export function DefaultsEditors() {
  const open = useDefaultsEditorStore((s) => s.open);
  const close = useDefaultsEditorStore((s) => s.close);
  return (
    <>
      {open === "inference" && <InferenceDefaultsEditor open onClose={close} />}
      <QcDefaultsEditor open={open === "qc"} onClose={close} />
    </>
  );
}
