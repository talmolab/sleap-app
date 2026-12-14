/**
 * The accuracy test: before trusting an AI app to label a project, see how
 * close it gets to the user's own labels. SLEAP picks frames the user labeled,
 * hides every pose on them from AI apps while the test runs (get_frame shows
 * none, pictures draw none, their instance ids are refused), takes the AI
 * app's poses for those frames, and scores them against the labels
 * (lib/poseAccuracy.ts). Nothing in the project changes.
 *
 * One test at a time; starting another ends the running one. In memory only;
 * dropped when another project loads.
 */
import { create } from "zustand";
import { useAppStore } from "@/stores/appStore";
import { scoreAccuracy, type AccuracyReport, type AiPose, type FrameToScore, type Xy } from "@/lib/poseAccuracy";
import type { Labels, LabeledFrame, Video } from "@/types";

export interface TestFrame {
  video: Video;
  frameIdx: number;
}

export interface AccuracyTest {
  id: string;
  client?: string;
  frames: TestFrame[];
  /** Frame position in `frames` → the AI app's poses for it. */
  answers: Map<number, AiPose[]>;
  status: "running" | "finished" | "stopped";
  report: AccuracyReport | null;
  /** The confidence threshold it was scored with. */
  sureThreshold: number;
}

interface AccuracyTestState {
  test: AccuracyTest | null;
  start: (frames: TestFrame[], client?: string) => AccuracyTest;
  answer: (frame: number, poses: AiPose[]) => void;
  /** Score it and stop hiding the frames. */
  finish: (sureThreshold: number) => AccuracyReport;
  /** Stop without a report (the frames show again). */
  stop: () => void;
  clear: () => void;
}

let seq = 0;

/** A user instance's labeled nodes: visible, placed. */
function labeledNodes(lf: LabeledFrame): Array<Record<string, Xy>> {
  return lf.userInstances.map((inst) => {
    const names = inst.skeleton.nodeNames;
    const out: Record<string, Xy> = {};
    inst.points.forEach((p, i) => {
      if (p.visible && Number.isFinite(p.xy[0]) && Number.isFinite(p.xy[1]) && names[i]) out[names[i]] = [p.xy[0], p.xy[1]];
    });
    return out;
  });
}

/** Frames with at least one user instance that has two or more labeled nodes, in video then frame order. */
export function testableFrames(labels: Labels, video?: Video): TestFrame[] {
  const out: Array<TestFrame & { v: number }> = [];
  for (const lf of labels.labeledFrames) {
    if (video && lf.video !== video) continue;
    if (!labeledNodes(lf).some((n) => Object.keys(n).length >= 2)) continue;
    out.push({ video: lf.video, frameIdx: lf.frameIdx, v: labels.videos.indexOf(lf.video) });
  }
  out.sort((a, b) => a.v - b.v || a.frameIdx - b.frameIdx);
  return out.map(({ video: v, frameIdx }) => ({ video: v, frameIdx }));
}

/** `n` of `frames`, spread evenly over them (all when there are no more than n). */
export function spreadPick<T>(frames: T[], n: number): T[] {
  if (frames.length <= n) return [...frames];
  return Array.from({ length: n }, (_, k) => frames[Math.floor(((k + 0.5) * frames.length) / n)]);
}

/** Score `test` against the labels now. */
export function scoreTest(labels: Labels, test: AccuracyTest, sureThreshold: number): AccuracyReport {
  const frames: FrameToScore[] = test.frames.map((f, k) => {
    const lf = labels.find({ video: f.video, frameIdx: f.frameIdx })[0];
    return { labeled: lf ? labeledNodes(lf).map((nodes) => ({ nodes })) : [], ai: test.answers.get(k) ?? null };
  });
  return scoreAccuracy(frames, labels.skeletons[0]?.nodeNames ?? [], { sureThreshold });
}

export const useAccuracyTestStore = create<AccuracyTestState>((set, get) => ({
  test: null,
  start: (frames, client) => {
    const test: AccuracyTest = {
      id: `t${++seq}`,
      client,
      frames,
      answers: new Map(),
      status: "running",
      report: null,
      sureThreshold: 0.7,
    };
    set({ test });
    return test;
  },
  answer: (frame, poses) => {
    const t = get().test;
    if (!t || t.status !== "running") return;
    const answers = new Map(t.answers);
    answers.set(frame, poses);
    set({ test: { ...t, answers } });
  },
  finish: (sureThreshold) => {
    const t = get().test;
    const labels = useAppStore.getState().labels;
    if (!t || !labels) throw new Error("No accuracy test is running.");
    const report = scoreTest(labels, t, sureThreshold);
    set({ test: { ...t, status: "finished", report, sureThreshold } });
    return report;
  },
  stop: () => {
    const t = get().test;
    if (t?.status === "running") set({ test: { ...t, status: "stopped" } });
  },
  clear: () => {
    if (get().test) set({ test: null });
  },
}));

/** Whether AI apps may not see the poses on this frame (it's in a running accuracy test). */
export function isHiddenFromAi(video: Video | null | undefined, frameIdx: number): boolean {
  const t = useAccuracyTestStore.getState().test;
  if (!t || t.status !== "running" || !video) return false;
  return t.frames.some((f) => f.video === video && f.frameIdx === frameIdx);
}

// A test is about one project's labels: drop it when another loads.
useAppStore.subscribe((s, prev) => {
  if (s.labels !== prev.labels) useAccuracyTestStore.getState().clear();
});
