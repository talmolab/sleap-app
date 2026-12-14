/**
 * Category of new masks, picked on the canvas toolbar while the mask brush,
 * eraser or polygon (making masks) is on. Each new mask is named as the
 * category's next instance on the frame ("mouse 2"); "New instance" (Enter)
 * finishes the current one so the next stroke starts another.
 */
import { AddCategory } from "@/commands/maskCommands";
import { commandContext } from "@/commands/CommandContext";
import { categoryNames, nextInstanceName } from "@/lib/maskInstances";
import { toast } from "@/lib/notify";
import { useAppStore } from "@/stores/appStore";
import { promptDialog } from "@/stores/promptStore";

/** The select's value for "+ New category…". */
export const NEW_CATEGORY = "\u0000new";

/**
 * Ask for a new category's name and add it to the project's list. Returns
 * the name, or null when cancelled or blank.
 */
export async function askNewCategory(): Promise<string | null> {
  const v = await promptDialog({
    title: "New category",
    message: "Name the kind of object, e.g. mouse. New masks are numbered as its instances: mouse 1, mouse 2…",
    defaultValue: "",
    confirmLabel: "Add",
  });
  const name = v?.trim();
  if (!name) return null;
  await commandContext.execute(AddCategory, { name });
  return name;
}

/**
 * Finish the current mask instance: deselect it, keeping the tool on, so the
 * next brush stroke off every mask starts a new instance.
 */
export function startNewMaskInstance(): void {
  const st = useAppStore.getState();
  st.set("selectedMaskIdx", null);
  const next = nextInstanceName(st.labeledFrame?.masks ?? [], st.maskCategory);
  toast.info(next ? `Next stroke starts ${next}.` : "Next stroke starts a new mask.");
}

export function MaskCategorySelect() {
  const labels = useAppStore((s) => s.labels);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const category = useAppStore((s) => s.maskCategory);
  // Re-render after in-place edits (a category added, a mask renamed).
  useAppStore((s) => s.editSeq);
  const names = categoryNames(labels, labeledFrame?.masks ?? []);
  if (category && !names.includes(category)) names.push(category);

  return (
    <select
      aria-label="Category of new masks"
      title="Category of new masks: each new mask is its next instance on this frame"
      className="pointer-events-auto h-6 max-w-36 rounded-md border-none bg-black/60 px-1.5 text-xs text-white hover:bg-black/70"
      value={category}
      onChange={async (e) => {
        const v = e.target.value;
        if (v !== NEW_CATEGORY) {
          useAppStore.getState().set("maskCategory", v);
          return;
        }
        const name = await askNewCategory();
        if (name) useAppStore.getState().set("maskCategory", name);
      }}
    >
      <option value="">No category</option>
      {names.map((n) => (
        <option key={n} value={n}>
          {n}
        </option>
      ))}
      <option value={NEW_CATEGORY}>+ New category…</option>
    </select>
  );
}
