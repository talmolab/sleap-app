/**
 * Predict ▸ Detect Boxes… (#659): run a trained box detector over the labeled
 * frames with `sleap-nn detect-boxes`, add its boxes to the project as
 * predicted boxes (each one matched to a labeled pose linked to it), and show
 * how well it found the labeled animals (recall at IoU 0.5 / 0.75, mean IoU).
 *
 * Desktop only. sleap-nn reads the saved project file and writes a copy with
 * the boxes (`<project>.<detector>.boxes.slp`); the app merges the new boxes
 * from that copy (`AddDetectedBboxes`), one undo step.
 */
import { useEffect, useState } from "react";
import { loadSlp } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands";
import { AddDetectedBboxes } from "@/commands/bboxCommands";
import { findTrainedModels, readModelHead } from "@/lib/modelDiscovery";
import { detectorCategoriesOf, isBboxHeadKey } from "@/lib/bboxModels";
import yaml from "js-yaml";
import {
  baseName,
  buildDetectBoxesArgs,
  detectBoxesOutputPath,
  detectBoxesStatsPath,
  joinPath,
  parseDetectBoxesStats,
  type DetectBoxesStats,
} from "@/lib/boxTools";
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
import { NumberInput } from "@/components/NumberInput";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const pct = (v: number | null) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
const fix = (v: number | null) => (v == null ? "—" : v.toFixed(3));

export function DetectBoxesDialog() {
  const open = useAppStore((s) => s.detectBoxesOpen);
  const set = useAppStore((s) => s.set);
  const projectPath = useAppStore((s) => s.projectPath);
  const hasChanges = useAppStore((s) => s.hasChanges);

  const [detectors, setDetectors] = useState<string[]>([]);
  const [model, setModel] = useState<string | null>(null);
  const [scoreThreshold, setScoreThreshold] = useState(0.3);
  const [minIou, setMinIou] = useState(0.1);
  const [category, setCategory] = useState("");
  // The picked detector's classes (its saved training_config.yaml).
  const [classes, setClasses] = useState<string[]>([]);
  const [replacePredicted, setReplacePredicted] = useState(false);
  const [tileWidth, setTileWidth] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<DetectBoxesStats | null>(null);

  // The project's trained box detectors, newest first.
  useEffect(() => {
    if (!open || !projectPath) return;
    let cancelled = false;
    setError(null);
    setStats(null);
    setLog([]);
    (async () => {
      try {
        const { dirname } = await import("@tauri-apps/api/path");
        const found = (await findTrainedModels(await dirname(projectPath))).filter((m) => m.runnable !== false && isBboxHeadKey(m.headKey));
        if (cancelled) return;
        setDetectors(found.map((m) => m.path));
        setModel((cur) => cur ?? found[0]?.path ?? null);
      } catch {
        /* no models folder */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectPath]);

  // Default the category to the detector's own class: sleap-nn's default is
  // "person", which would label an animal detector's boxes "person".
  useEffect(() => {
    if (!model) return;
    let cancelled = false;
    (async () => {
      try {
        const { readTextFile } = await import("@tauri-apps/plugin-fs");
        const cats = detectorCategoriesOf(yaml.load(await readTextFile(joinPath(model, "training_config.yaml"))));
        if (cancelled) return;
        setClasses(cats);
        setCategory(cats[0] ?? "");
      } catch {
        if (!cancelled) setClasses([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [model]);

  const close = () => !running && set("detectBoxesOpen", false);

  const browse = async () => {
    try {
      const { open: pick } = await import("@/lib/nativeDialog");
      const picked = await pick({ directory: true, title: "Trained box detector folder" });
      const dir = typeof picked === "string" ? picked : Array.isArray(picked) ? picked[0] : null;
      if (!dir) return;
      const head = await readModelHead(dir);
      if (!isBboxHeadKey(head?.headKey)) {
        setError(`${baseName(dir)} isn't a box detector (its training_config.yaml has no bbox_* head).`);
        return;
      }
      setError(null);
      setDetectors((d) => (d.includes(dir) ? d : [dir, ...d]));
      setModel(dir);
    } catch {
      /* cancelled */
    }
  };

  const run = async () => {
    if (!projectPath || !model) return;
    const outputPath = detectBoxesOutputPath(projectPath, model);
    // The boxes come back into the project (a View only project asks to allow
    // editing first). sleap-nn < 0.4.0a5 can't read the app's SLP 3.0 files:
    // it reads the job's 2.x copy of the project, as training and inference do.
    const [{ confirmJobFromProject }, { createJobLabelsCopy, jobLabelsPath, localSleapNnSupportsSlp3 }] = await Promise.all([
      import("@/lib/slpAccess"),
      import("@/lib/jobLabelsFile"),
    ]);
    if (!(await confirmJobFromProject("inference", { buildsFromProject: !(await localSleapNnSupportsSlp3()) }))) return;
    const addLog = (line: string) => setLog((l) => [...l.slice(-200), line]);
    const labelsCopy = createJobLabelsCopy("inference", addLog);
    setRunning(true);
    setError(null);
    setStats(null);
    setLog([]);
    try {
      const { runPythonCommand } = await import("@/platform/backend");
      const labelsPath = await jobLabelsPath(projectPath, labelsCopy);
      const ok = await runPythonCommand(
        "sleap-nn",
        buildDetectBoxesArgs({ labelsPath, modelPath: model, outputPath, scoreThreshold, minIou, category, replacePredicted, tileWidth }),
        (e) => {
          if (e.event === "stdout" || e.event === "stderr") setLog((l) => [...l.slice(-200), e.data.line]);
        },
        "inference",
      );
      if (!ok) {
        setError("sleap-nn detect-boxes failed; see the log.");
        return;
      }
      const { readFile, readTextFile } = await import("@tauri-apps/plugin-fs");
      setStats(parseDetectBoxesStats(JSON.parse(await readTextFile(detectBoxesStatsPath(outputPath)))));
      // An SLP 3.0 file (detect-boxes always writes 3.0, to keep match_iou).
      const detected = await loadSlp(await readFile(outputPath), {
        openVideos: false,
        h5: { filenameHint: baseName(outputPath) },
        format3: "edit",
      });
      // sleap-nn stamps each box's `source` with the detector folder's name.
      await commandContext.execute(AddDetectedBboxes, { detected, replacePredicted, detectorId: baseName(model) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      await labelsCopy.release();
      setRunning(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Detect Boxes</DialogTitle>
          <DialogDescription>
            Run a trained box detector over the labeled frames. Its boxes are added as predicted boxes, each linked to
            the labeled pose it matches, and you see how many labeled animals it found.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-3 text-sm">
          <div className="flex items-center gap-2">
            <span className="w-32 shrink-0">Detector</span>
            <Select value={model ?? ""} onValueChange={setModel} disabled={running || detectors.length === 0}>
              <SelectTrigger className="h-8 min-w-0 flex-1">
                <SelectValue placeholder="No trained box detector found" />
              </SelectTrigger>
              <SelectContent>
                {detectors.map((d) => <SelectItem key={d} value={d}>{baseName(d)}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" onClick={browse} disabled={running}>Browse…</Button>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-32 shrink-0">Score threshold</span>
            <NumberInput min={0} max={1} step={0.05} value={scoreThreshold} onCommit={setScoreThreshold} className="h-8 w-24" disabled={running} />
          </div>
          <div className="flex items-center gap-2">
            <span className="w-32 shrink-0">Min match IoU</span>
            <NumberInput min={0} max={1} step={0.05} value={minIou} onCommit={setMinIou} className="h-8 w-24" disabled={running} />
          </div>
          <div className="flex items-center gap-2">
            <span className="w-32 shrink-0">Category</span>
            {classes.length > 1 ? (
              <Select value={category} onValueChange={setCategory} disabled={running}>
                <SelectTrigger className="h-8 w-44"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {classes.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                </SelectContent>
              </Select>
            ) : (
              <Input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="The detector's class"
                className="h-8 w-44" disabled={running} />
            )}
          </div>
          <p className="-mt-2 text-xs text-muted-foreground">
            The class to detect and match, and the new boxes' category. Defaults to the detector's own class.
          </p>
          <div className="flex items-center gap-2">
            <span className="w-32 shrink-0">Tile width (px)</span>
            <NumberInput nullable integer min={32} step={32} value={tileWidth} onCommit={setTileWidth} placeholder="Off"
              className="h-8 w-24" disabled={running} />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={replacePredicted} onChange={(e) => setReplacePredicted(e.target.checked)} disabled={running} />
            Remove the project's other predicted boxes first
          </label>
          {!projectPath && <p className="text-xs text-amber-500">Save the project first: sleap-nn reads the saved file.</p>}
          {projectPath && hasChanges && (
            <p className="text-xs text-amber-500">The project has unsaved changes: sleap-nn reads the saved file.</p>
          )}
          {stats && (
            <div className="grid grid-cols-2 gap-x-6 gap-y-1 rounded border border-border/50 p-2 text-xs select-text" data-testid="detect-boxes-stats">
              {stats.people === 0 ? (
                // Recall needs labeled poses to match: 0 of 0 isn't a 0% detector.
                <span className="col-span-2 text-muted-foreground">
                  No labeled poses on these frames, so nothing to match the boxes to: no recall to report.
                </span>
              ) : (
                <>
                  <span className="text-muted-foreground">Labeled animals found</span>
                  <span className="font-mono">{stats.matched ?? "—"} / {stats.people ?? "—"}</span>
                  <span className="text-muted-foreground">Recall @ IoU 0.5</span><span className="font-mono">{pct(stats.recallIou50)}</span>
                  <span className="text-muted-foreground">Recall @ IoU 0.75</span><span className="font-mono">{pct(stats.recallIou75)}</span>
                  <span className="text-muted-foreground">Mean IoU (matched)</span><span className="font-mono">{fix(stats.meanIou)}</span>
                </>
              )}
              <span className="text-muted-foreground">Boxes added</span>
              <span className="font-mono">{stats.boxesAdded ?? "—"} ({stats.boxesLinked ?? "—"} linked)</span>
            </div>
          )}
          {log.length > 0 && (
            <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-[11px]">
              {log.join("\n")}
            </pre>
          )}
          {error && <p className="text-xs text-destructive select-text">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={running}>Close</Button>
          <Button onClick={run} disabled={running || !projectPath || !model}>{running ? "Detecting…" : "Detect"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
