/**
 * The UI side of per-target "done" frames (doneFrames.ts): the project's
 * targets (counted once per edit), the target the `D` shortcut and the Labels
 * menu mark ("the current target"), and the toggle they run.
 */
import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands";
import type { CommandContext } from "@/commands/CommandContext";
import { SetFrameDone } from "@/commands/editCommands";
import { isDoneFor, projectTargets, skeletonTargetName, type DoneTarget } from "@/lib/doneFrames";
import { toast } from "@/lib/notify";
import { useAppStore } from "@/stores/appStore";

const targetsCache = new WeakMap<object, { editSeq: number; targets: DoneTarget[] }>();

/**
 * The project's targets, counted once per edit (`editSeq`): listing box
 * categories walks every frame, and the menus and status bar ask often.
 */
export function projectTargetsAt(labels: Labels | null | undefined, editSeq: number): DoneTarget[] {
  if (!labels) return [];
  const cached = targetsCache.get(labels);
  if (cached && cached.editSeq === editSeq) return cached.targets;
  const targets = projectTargets(labels);
  targetsCache.set(labels, { editSeq, targets });
  return targets;
}

/** What {@link currentDoneTarget} reads from the app store. */
export interface DoneTargetInputs {
  labels: Labels | null;
  editSeq: number;
  skeleton: Skeleton | null;
  bboxDrawMode: boolean;
  defaultBboxCategory: string | null;
}

/**
 * The target the shortcut marks: with the Box tool on, its category; else the
 * active skeleton; else the first target. Null for a project with fewer than
 * two targets (the marks stay out of the way there).
 */
export function currentDoneTarget(s: DoneTargetInputs): DoneTarget | null {
  const targets = projectTargetsAt(s.labels, s.editSeq);
  if (targets.length < 2) return null;
  const find = (kind: DoneTarget["kind"], name: string | null | undefined) =>
    name ? targets.find((t) => t.kind === kind && t.name === name) ?? null : null;
  if (s.bboxDrawMode) {
    const cat = find("category", s.defaultBboxCategory);
    if (cat) return cat;
  }
  return find("skeleton", skeletonTargetName(s.skeleton)) ?? targets[0];
}

/** How a target reads in menus and toasts: `mouse`, `pellet boxes`. */
export function doneTargetLabel(t: DoneTarget): string {
  return t.kind === "skeleton" ? t.name : `${t.name} boxes`;
}

/** Mark (or unmark) the frame on screen done for `target`; toggles when `done` is omitted. */
export async function toggleFrameDone(
  target: DoneTarget,
  done?: boolean,
  ctx: CommandContext = commandContext,
): Promise<void> {
  await ctx.execute(SetFrameDone, { kind: target.kind, name: target.name, ...(done === undefined ? {} : { done }) });
}

/** The `D` shortcut and Labels ▸ Mark Frame Done: toggle the current target on this frame. */
export async function toggleFrameDoneForCurrentTarget(ctx: CommandContext = commandContext): Promise<void> {
  const s = useAppStore.getState();
  if (!s.labels || !s.video) return;
  const target = currentDoneTarget(s);
  if (!target) {
    toast.info("Marking a frame done for one target needs a project with several skeletons or box categories.");
    return;
  }
  await toggleFrameDone(target, undefined, ctx);
  const lf = useAppStore.getState().labels?.find({ video: s.video, frameIdx: s.frameIdx })[0] ?? null;
  const done = isDoneFor(lf, target);
  toast.info(`Frame ${s.frameIdx} ${done ? "done" : "not done"} for ${doneTargetLabel(target)}`);
}
