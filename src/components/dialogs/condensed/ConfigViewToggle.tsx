/**
 * The Full / Condensed switch shown in every Full Configuration window, and
 * the dev-only prototype picker for where it sits and how the Condensed
 * boxes are arranged (to be settled in the hand test, then removed).
 */
import { create } from "zustand";
import { useAppStore } from "@/stores/appStore";
import type { CondensedArrangement } from "./CondensedConfig";

export type FullConfigView = "full" | "condensed";

/** The remembered view (appStore `fullConfigView`, persisted) and its setter. */
export function useFullConfigView(): [FullConfigView, (v: FullConfigView) => void] {
  const view = useAppStore((s) => s.fullConfigView);
  const set = useAppStore((s) => s.set);
  return [view === "condensed" ? "condensed" : "full", (v) => set("fullConfigView", v)];
}

// ── Dev prototypes ─────────────────────────────────────────────────

export type TogglePlacement = "header" | "footer";

interface PrototypeState {
  placement: TogglePlacement;
  arrangement: CondensedArrangement;
  setPlacement: (p: TogglePlacement) => void;
  setArrangement: (a: CondensedArrangement) => void;
}

const PROTOTYPE_KEY = "sleap.dev.condensedConfigPrototype";

function readPrototype(): Pick<PrototypeState, "placement" | "arrangement"> {
  const fallback = { placement: "header" as const, arrangement: "pyqt" as const };
  try {
    const raw = JSON.parse(localStorage.getItem(PROTOTYPE_KEY) ?? "{}") as Record<string, unknown>;
    return {
      placement: raw.placement === "footer" ? "footer" : fallback.placement,
      arrangement: raw.arrangement === "fit" || raw.arrangement === "single" ? raw.arrangement : fallback.arrangement,
    };
  } catch {
    return fallback;
  }
}

/** Dev-only layout choices, kept in localStorage while they're being compared. */
export const useCondensedPrototype = create<PrototypeState>((set, get) => {
  const save = () => {
    try {
      const { placement, arrangement } = get();
      localStorage.setItem(PROTOTYPE_KEY, JSON.stringify({ placement, arrangement }));
    } catch {
      // Storage unavailable: the choice lasts this session only.
    }
  };
  return {
    ...readPrototype(),
    setPlacement: (placement) => { set({ placement }); save(); },
    setArrangement: (arrangement) => { set({ arrangement }); save(); },
  };
});

/** Shown only in a dev build (`bun run dev` / `tauri:dev`). */
export const SHOW_CONDENSED_PROTOTYPES = import.meta.env.DEV === true;

const ARRANGEMENT_LABELS: Record<CondensedArrangement, string> = {
  pyqt: "PyQt columns",
  fit: "Fit width",
  single: "One column",
};

/** Dev-only: pick the toggle's place and the Condensed arrangement. */
export function CondensedPrototypePicker() {
  const { placement, arrangement, setPlacement, setArrangement } = useCondensedPrototype();
  if (!SHOW_CONDENSED_PROTOTYPES) return null;
  const select = "h-7 rounded border border-dashed border-amber-500/60 bg-transparent px-1 text-xs";
  return (
    <span
      className="flex items-center gap-1.5 text-[11px] text-amber-600 dark:text-amber-400"
      title="Dev build only: layout prototypes to compare in the hand test"
      data-testid="condensed-prototype-picker"
    >
      Prototype:
      <select className={select} value={placement} onChange={(e) => setPlacement(e.target.value as TogglePlacement)}
        aria-label="Switch placement">
        <option value="header">Switch in header</option>
        <option value="footer">Switch in footer</option>
      </select>
      <select className={select} value={arrangement} onChange={(e) => setArrangement(e.target.value as CondensedArrangement)}
        aria-label="Condensed arrangement">
        {(Object.keys(ARRANGEMENT_LABELS) as CondensedArrangement[]).map((a) => (
          <option key={a} value={a}>{ARRANGEMENT_LABELS[a]}</option>
        ))}
      </select>
    </span>
  );
}

/** The Full / Condensed segmented switch. */
export function ConfigViewToggle({ className = "" }: { className?: string }) {
  const [view, setView] = useFullConfigView();
  const button = (v: FullConfigView, label: string, title: string) => (
    <button
      type="button"
      aria-pressed={view === v}
      title={title}
      onClick={() => setView(v)}
      className={`px-2.5 h-7 text-xs rounded-sm transition-colors ${
        view === v ? "bg-background text-foreground shadow-sm font-medium" : "text-muted-foreground hover:text-foreground"
      }`}
      data-testid={`config-view-${v}`}
    >
      {label}
    </button>
  );
  return (
    <div
      role="group"
      aria-label="Configuration view"
      className={`inline-flex items-center gap-0.5 rounded-md bg-muted p-0.5 shrink-0 ${className}`}
      data-testid="config-view-toggle"
    >
      {button("full", "Full", "One section per heading, with a jump list")}
      {button("condensed", "Condensed", "PyQt SLEAP's layout: the same settings in boxes, in its order")}
    </div>
  );
}
