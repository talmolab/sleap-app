/**
 * The Models window's tabs: Library, Train and Run. Each tab is its own
 * dialog (the Library, and the Training and Inference Full Configuration
 * windows); switching tabs closes this one and opens the other, in the
 * same place, so the three read as one window.
 */
import { useAppStore } from "@/stores/appStore";

export type ModelsTab = "library" | "train" | "run";

const TABS: { tab: ModelsTab; label: string }[] = [
  { tab: "library", label: "Library" },
  { tab: "train", label: "Train" },
  { tab: "run", label: "Run" },
];

/** Open a tab of the Models window. Train and Run open through their panels, like the menu does. */
export function openModelsTab(tab: ModelsTab) {
  const app = useAppStore.getState();
  if (tab === "library") {
    app.set("modelLibraryOpen", true);
    return;
  }
  const panel = tab === "train" ? "training" : "inference";
  app.set("configDialogRequest", panel);
  app.openPanel(panel);
}

export function ModelsWindowTabs({ active, onLeave }: { active: ModelsTab; onLeave: () => void }) {
  return (
    <div role="tablist" aria-label="Models" className="inline-flex h-8 items-center rounded-lg bg-muted p-[3px] shrink-0">
      {TABS.map(({ tab, label }) => (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={tab === active}
          onClick={() => {
            if (tab === active) return;
            onLeave();
            openModelsTab(tab);
          }}
          className={`h-full px-3 rounded-md text-sm font-medium transition-colors ${
            tab === active ? "bg-zinc-700 text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
