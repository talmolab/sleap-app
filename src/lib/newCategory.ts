/**
 * The category for new boxes and new masks: one choice, picked in any of the
 * Boxes list ("New: …"), the Box Categories dialog, the brush's toolbar picker
 * or the AI labeling panel's Segmentation mode. Each of those sets it here, so
 * they never disagree (a box drawn for SAM and the mask SAM returns for it get
 * the category the brush shows).
 *
 * It is two store settings for history's sake: `defaultBboxCategory` (null for
 * none) and `maskCategory` ("" for none).
 */
import { SetBoxesCategory } from "@/commands/bboxCommands";
import { commandContext } from "@/commands/CommandContext";
import { toast } from "@/lib/notify";
import { uncategorizedQueuedBoxes } from "@/lib/sam/samQueue";
import { useAppStore } from "@/stores/appStore";

/** Set the category for new boxes and masks ("" or null: none). */
export function setNewCategory(category: string | null): void {
  const st = useAppStore.getState();
  const c = category?.trim() ?? "";
  if ((st.defaultBboxCategory ?? "") !== c) st.set("defaultBboxCategory", c || null);
  if (st.maskCategory !== c) st.set("maskCategory", c);
}

/**
 * The user picked a category for new boxes and masks: set it, and give it to
 * the boxes waiting in the SAM queue that have none, since drawing first and
 * naming the kind of animal second is the natural order (one undo step).
 */
export async function pickNewCategory(category: string | null): Promise<void> {
  setNewCategory(category);
  const c = category?.trim() ?? "";
  if (!c) return;
  const boxes = uncategorizedQueuedBoxes();
  if (boxes.length === 0) return;
  await commandContext.execute(SetBoxesCategory, { boxes, category: c });
  toast.info(`The ${boxes.length} queued box${boxes.length === 1 ? "" : "es"} with no category ${boxes.length === 1 ? "is" : "are"} now "${c}".`);
}
