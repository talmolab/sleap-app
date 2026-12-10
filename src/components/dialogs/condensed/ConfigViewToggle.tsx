/**
 * The Full / Condensed switch in every Full Configuration window's header.
 */
import { useAppStore } from "@/stores/appStore";

export type FullConfigView = "full" | "condensed";

/** The remembered view (appStore `fullConfigView`, persisted) and its setter. */
export function useFullConfigView(): [FullConfigView, (v: FullConfigView) => void] {
  const view = useAppStore((s) => s.fullConfigView);
  const set = useAppStore((s) => s.set);
  return [view === "condensed" ? "condensed" : "full", (v) => set("fullConfigView", v)];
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
