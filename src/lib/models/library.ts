/**
 * The Models window's Library: every model folder the scan finds (trained
 * runs, exports, SLEAP 1.x models), described for its table, and the set of
 * models "Run Inference" hands to the Inference panel.
 *
 * Pure: the dialog does the scanning (lib/modelDiscovery.ts).
 */
import { headTypeMatches } from "@/lib/bboxModels";
import type { DiscoveredModel } from "@/lib/modelDiscovery";
import { PIPELINES, headLabel } from "@/lib/models/pipelines";
import type { PipelineType } from "@/stores/inferenceStore";

/** How a model folder holds its weights, for the table. */
export function modelKindLabel(m: Pick<DiscoveredModel, "kind">): string {
  switch (m.kind) {
    case "exported":
      return "Export";
    case "legacy":
      return "SLEAP 1.x";
    default:
      return "Checkpoint";
  }
}

/** The model's head, named ("Centered Instance (box crops)" for a box-crop model). */
export function modelHeadLabel(m: Pick<DiscoveredModel, "headKey" | "cropMode" | "centroidMethod">): string {
  if (headTypeMatches("centered_instance_bbox", m)) return headLabel("centered_instance_bbox");
  if (headTypeMatches("multi_class_topdown_bbox", m)) return headLabel("multi_class_topdown_bbox");
  return headLabel(m.headKey);
}

/** The pipelines this model can be a stage of, e.g. "Top-Down, stage 2". */
export function modelUsedAs(m: Pick<DiscoveredModel, "headKey" | "cropMode" | "centroidMethod">): string[] {
  const out: string[] = [];
  for (const p of PIPELINES) {
    if (!p.pipelineType) continue;
    const i = p.stages.findIndex((s) => headTypeMatches(s.family, m));
    if (i < 0) continue;
    out.push(p.stages.length > 1 ? `${p.label}, stage ${i + 1}` : p.label);
  }
  return out;
}

/**
 * The models "Run Inference" sends for `model`: the first pipeline (registry
 * order) it is a stage of whose other stages the newest runnable models in
 * `all` can fill. `null` when the model can't be run.
 */
export function pipelineSetFor(
  model: DiscoveredModel,
  all: readonly DiscoveredModel[],
): { pipeline: PipelineType; paths: string[] } | null {
  if (model.runnable === false) return null;
  const others = [...all]
    .filter((m) => m.path !== model.path && m.runnable !== false)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const p of PIPELINES) {
    if (!p.pipelineType) continue;
    const own = p.stages.findIndex((s) => headTypeMatches(s.family, model));
    if (own < 0) continue;
    const used = new Set<string>([model.path]);
    const paths: string[] = [];
    let complete = true;
    p.stages.forEach((s, i) => {
      if (i === own) {
        paths.push(model.path);
        return;
      }
      const fill = others.find((m) => !used.has(m.path) && headTypeMatches(s.family, m));
      if (!fill) {
        complete = false;
        return;
      }
      used.add(fill.path);
      paths.push(fill.path);
    });
    if (complete) return { pipeline: p.pipelineType, paths };
  }
  return null;
}

/** Whether `m` matches a search: run name, path or head. */
export function modelMatches(m: DiscoveredModel, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [m.runName ?? "", m.path, m.headKey, modelHeadLabel(m)].some((s) => s.toLowerCase().includes(q));
}
