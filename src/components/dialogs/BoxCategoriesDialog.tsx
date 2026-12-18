/**
 * Labels ▸ Bounding Boxes ▸ Box Categories… (#659): the project's list of box
 * categories, saved in the .slp (sleap-io's category catalog). For each: its
 * color, how many boxes use it, rename (renaming onto another category merges
 * the two), and remove. One category can mark ignore regions — areas a DETR
 * detector should neither learn nor be scored on (a cage edge, a reflection).
 * A detector's classes are the categories of its training boxes.
 * Every change is one undo step.
 */
import { useState } from "react";
import { useAppStore } from "@/stores/appStore";
import { confirmDialog } from "@/stores/confirmStore";
import { commandContext } from "@/commands";
import {
  AddBoxCategory,
  RemoveBoxCategory,
  RenameBoxCategory,
  SetBoxCategoryColor,
  SetIgnoreBoxCategory,
} from "@/commands/bboxCommands";
import { categoryColor, categoryCounts, detectorClassesFromBoxes, ignoreCategory, projectCategories } from "@/lib/boxCategories";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

function RenameField({ name, others }: { name: string; others: string[] }) {
  const [value, setValue] = useState(name);
  const commit = async () => {
    const to = value.trim();
    if (!to || to === name) {
      setValue(name);
      return;
    }
    if (
      others.includes(to) &&
      !(await confirmDialog({ title: "Merge categories", message: `Merge "${name}" into "${to}"? Every "${name}" box becomes "${to}".`, confirmLabel: "Merge" }))
    ) {
      setValue(name);
      return;
    }
    commandContext.execute(RenameBoxCategory, { from: name, to });
  };
  return (
    <Input
      value={value}
      aria-label={`Rename ${name}`}
      className="h-7 w-36 text-sm"
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        // Enter commits on its key-up: a merge confirm opened during the
        // key-down would take the rest of that key press and close at once.
        if (e.key === "Enter") e.preventDefault();
        if (e.key === "Escape") setValue(name);
        e.stopPropagation();
      }}
      onKeyUp={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        e.stopPropagation();
      }}
    />
  );
}

/**
 * Mounted only while open: the dialog recounts every box of the project on
 * each edit tick (`overlayVersion` ticks on every animation frame of a drag),
 * which on a project with a box per frame stalled dragging and frame steps
 * for as long as the app ran, with the dialog closed.
 */
export function BoxCategoriesDialog() {
  const open = useAppStore((s) => s.boxCategoriesOpen);
  return open ? <BoxCategoriesDialogBody /> : null;
}

function BoxCategoriesDialogBody() {
  const open = useAppStore((s) => s.boxCategoriesOpen);
  const set = useAppStore((s) => s.set);
  const labels = useAppStore((s) => s.labels);
  const defaultCategory = useAppStore((s) => s.defaultBboxCategory);
  // Labels are edited in place: re-render on every edit.
  useAppStore((s) => s.overlayVersion);
  const [newName, setNewName] = useState("");

  const categories = projectCategories(labels);
  const counts = categoryCounts(labels);
  const ignore = ignoreCategory(labels);
  const classes = detectorClassesFromBoxes(labels);
  const uncategorized = counts.get("")?.user ?? 0;

  const add = () => {
    const name = newName.trim();
    if (!name) return;
    commandContext.execute(AddBoxCategory, { name });
    setNewName("");
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && set("boxCategoriesOpen", false)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Box Categories</DialogTitle>
          <DialogDescription>
            A box's category is its class: a box detector learns one class per category of its training boxes. Mark one
            category as ignore regions to have a DETR detector skip what's inside those boxes.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-2 text-sm">
          {categories.length === 0 ? (
            <p className="text-muted-foreground">No categories yet. Add one below, or type one in a box's Category field.</p>
          ) : (
            <table className="w-full text-sm" data-testid="box-categories-table">
              <thead>
                <tr className="text-xs text-muted-foreground">
                  <th className="text-left font-normal">Color</th>
                  <th className="text-left font-normal">Name</th>
                  <th className="text-right font-normal" title="User boxes / predicted boxes">Boxes</th>
                  <th className="font-normal" title="Category given to boxes drawn with the Box tool">New boxes</th>
                  <th className="font-normal" title="Boxes of this category are regions a DETR detector ignores">Ignore</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {categories.map((name) => {
                  const c = counts.get(name) ?? { user: 0, predicted: 0 };
                  return (
                    <tr key={name} className="border-t border-border/40">
                      <td className="py-1">
                        <input
                          type="color"
                          aria-label={`${name} color`}
                          value={categoryColor(labels, name)}
                          onChange={(e) => commandContext.execute(SetBoxCategoryColor, { name, color: e.target.value })}
                          className="h-6 w-8 cursor-pointer border-0 bg-transparent p-0"
                        />
                      </td>
                      <td className="py-1"><RenameField key={name} name={name} others={categories.filter((x) => x !== name)} /></td>
                      <td className="py-1 text-right tabular-nums">{c.user}{c.predicted > 0 ? ` / ${c.predicted}` : ""}</td>
                      <td className="py-1 text-center">
                        <input
                          type="radio"
                          name="default-box-category"
                          aria-label={`New boxes are ${name}`}
                          checked={defaultCategory === name}
                          onChange={() => set("defaultBboxCategory", name)}
                        />
                      </td>
                      <td className="py-1 text-center">
                        <input
                          type="checkbox"
                          aria-label={`${name} marks ignore regions`}
                          checked={ignore === name}
                          onChange={(e) => commandContext.execute(SetIgnoreBoxCategory, { name: e.target.checked ? name : null })}
                        />
                      </td>
                      <td className="py-1 text-right">
                        <Button
                          variant="ghost"
                          size="xs"
                          title={c.user + c.predicted > 0 ? "Remove from the list; its boxes lose their category" : "Remove from the list"}
                          onClick={async () => {
                            const n = c.user + c.predicted;
                            if (
                              n > 0 &&
                              !(await confirmDialog({
                                title: "Remove category",
                                message: `Remove "${name}"? ${n} box${n === 1 ? "" : "es"} will have no category.`,
                                confirmLabel: "Remove",
                                destructive: true,
                              }))
                            ) return;
                            commandContext.execute(RemoveBoxCategory, { name, clearBoxes: true });
                          }}
                        >
                          Remove
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <div className="flex items-center gap-2">
            <Input
              value={newName}
              placeholder="New category"
              aria-label="New category name"
              className="h-7 w-44 text-sm"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") add();
                e.stopPropagation();
              }}
            />
            <Button variant="outline" size="sm" onClick={add} disabled={!newName.trim() || categories.includes(newName.trim())}>Add</Button>
            <label className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
              <input type="radio" name="default-box-category" checked={!defaultCategory} onChange={() => set("defaultBboxCategory", null)} />
              New boxes: no category
            </label>
          </div>
          <p className="text-xs text-muted-foreground" data-testid="detector-classes">
            {classes.length > 0
              ? `A detector trained on the drawn boxes learns ${classes.length === 1 ? "one class" : `${classes.length} classes`}: ${classes.join(", ")}.`
              : "No drawn boxes yet."}
            {uncategorized > 0 && classes.length > 1 ? ` ${uncategorized} drawn box${uncategorized === 1 ? " has" : "es have"} no category and train as "object".` : ""}
            {ignore ? ` Boxes in "${ignore}" are ignore regions (used by DETR detectors).` : ""}
          </p>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => set("boxCategoriesOpen", false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
