/**
 * Which defaults editor is open: the inference defaults (the Inference
 * panel's Full Configuration window, editing the saved settings directly) or
 * the Label QC defaults for new projects. Opened from Preferences; rendered
 * once in AppShell (components/preferences/DefaultsEditors.tsx).
 */
import { create } from "zustand";

export type DefaultsEditor = "inference" | "qc";

interface DefaultsEditorState {
  open: DefaultsEditor | null;
  openEditor: (editor: DefaultsEditor) => void;
  close: () => void;
}

export const useDefaultsEditorStore = create<DefaultsEditorState>()((set) => ({
  open: null,
  openEditor: (editor) => set({ open: editor }),
  close: () => set({ open: null }),
}));
