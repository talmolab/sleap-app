/**
 * The accuracy test, for AI apps (accuracyTestStore.ts): start_accuracy_test
 * picks frames the user labeled and hides their poses, submit_test_poses takes
 * the AI app's poses for them, finish_accuracy_test scores those against the
 * labels and shows the result in SLEAP. Nothing in the project changes.
 */
import { useAccuracyTestStore, spreadPick, testableFrames } from "@/stores/accuracyTestStore";
import { useAiChangeStore } from "@/stores/aiChangeStore";
import { AutomationError } from "./errors";
import { NODES_SCHEMA, type NodePositions } from "./edits";
import { textResult, type JsonSchema, type Tool } from "./registry";
import { editInFramePixels } from "./render";
import { requireLabels } from "./qcFlags";
import { CONFIDENCE_ARG, RENDER_ID_ARG, checkConfidence } from "./suggestTools";
import type { AccuracyReport, AiPose } from "@/lib/poseAccuracy";

const SUGGESTISH = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** Most frames one test may use. */
export const MAX_TEST_FRAMES = 50;
/** Most poses one frame's answer may hold. */
const MAX_POSES = 20;

const round = (v: number | null, d = 3) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

/** The report as the AI app (and list_*) sees it. */
export function describeReport(r: AccuracyReport) {
  return {
    measure: `PCK: share of labeled nodes placed within ${r.cutoff * 100}% of the animal's size (the diagonal of the box around its labeled nodes) of the user's position`,
    frames_scored: r.framesScored,
    frames_without_answer: r.framesWithoutAnswer,
    animals: r.animals,
    overall: { pck: round(r.overall.pck), nodes_scored: r.overall.scored, median_error_px: round(r.overall.medianErrorPx, 1) },
    by_node: r.byNode.map((n) => ({
      node: n.node,
      pck: round(n.scored ? n.hits / n.scored : null),
      scored: n.scored,
      not_placed: n.notPlaced,
      median_error_px: round(n.medianErrorPx, 1),
    })),
    placed_but_not_labeled: r.placedButNotLabeled,
    confidence: r.confidence
      ? {
          threshold: r.confidence.threshold,
          sure: { pck: round(r.confidence.sure.pck), nodes: r.confidence.sure.scored },
          unsure: { pck: round(r.confidence.unsure.pck), nodes: r.confidence.unsure.scored },
        }
      : null,
  };
}

function runningTest(id: unknown) {
  const t = useAccuracyTestStore.getState().test;
  if (!t || t.id !== id) throw new AutomationError("UNKNOWN_TEST", `No accuracy test "${String(id)}". Start one with start_accuracy_test.`);
  if (t.status !== "running") throw new AutomationError("UNKNOWN_TEST", `Accuracy test "${t.id}" has ended (${t.status}).`);
  return t;
}

export const startAccuracyTestTool: Tool = {
  name: "start_accuracy_test",
  level: "suggest",
  description: `Start an accuracy test: label frames the user has already labeled, without seeing their labels, and SLEAP scores you against them, so the user knows how far to trust your poses on this project. SLEAP picks the frames (spread over the labeled ones) and, until the test ends, shows no poses on them: get_frame lists no instances, render_frame draws none, their instance ids are refused. For each frame: render_frame (any crops, levels and points you like), then submit_test_poses with one pose per animal and your confidence per node. Then finish_accuracy_test. Starting a new test ends a running one. Nothing in the project changes.`,
  inputSchema: {
    type: "object",
    properties: {
      frames: { type: "integer", minimum: 1, maximum: MAX_TEST_FRAMES, description: "How many frames (default 10)." },
      video: { type: "integer", minimum: 0, description: "Only frames of this video." },
    },
    additionalProperties: false,
  },
  annotations: { title: "Start an accuracy test", ...SUGGESTISH },
  async handler(args, ctx) {
    const labels = requireLabels();
    let video;
    if (args.video !== undefined) {
      video = labels.videos[args.video as number];
      if (!video) throw new AutomationError("BAD_INPUT", `No video ${String(args.video)}; the project has ${labels.videos.length}.`);
    }
    const pool = testableFrames(labels, video);
    if (pool.length === 0) {
      throw new AutomationError("BAD_INPUT", "There are no labeled frames to test on (a user instance with at least two labeled nodes).");
    }
    const picked = spreadPick(pool, (args.frames as number | undefined) ?? 10);
    const test = useAccuracyTestStore.getState().start(picked, ctx.client);
    return textResult({
      test_id: test.id,
      frames: picked.map((f) => ({
        video: labels.videos.indexOf(f.video),
        frame: f.frameIdx,
        animals: labels.find({ video: f.video, frameIdx: f.frameIdx })[0]?.userInstances.length ?? 0,
      })),
      nodes: labels.skeletons[0]?.nodeNames ?? [],
      message: "Poses on these frames are hidden from you until the test ends. Read get_skeleton for the keypoint descriptions first.",
    });
  },
};

export const submitTestPosesTool: Tool = {
  name: "submit_test_poses",
  level: "suggest",
  description:
    "Your poses for one frame of a running accuracy test: one per animal you see, nodes by name in FRAME PIXELS (or, with render_id, in that picture's pixels), null for a node you can't see, and your confidence per node. Sending a frame again replaces its poses. You get no score until finish_accuracy_test.",
  inputSchema: {
    type: "object",
    properties: {
      test_id: { type: "string" },
      video: { type: "integer", minimum: 0 },
      frame: { type: "integer", minimum: 0 },
      poses: {
        type: "array",
        maxItems: MAX_POSES,
        items: {
          type: "object",
          properties: { nodes: NODES_SCHEMA as unknown as JsonSchema, confidence: CONFIDENCE_ARG },
          required: ["nodes"],
          additionalProperties: false,
        },
        description: "One per animal ([] if you see none).",
      },
      render_id: RENDER_ID_ARG,
    },
    required: ["test_id", "video", "frame", "poses"],
    additionalProperties: false,
  },
  annotations: { title: "Submit poses for an accuracy test", ...SUGGESTISH },
  async handler(args) {
    const test = runningTest(args.test_id);
    const labels = requireLabels();
    const video = labels.videos[args.video as number];
    const at = test.frames.findIndex((f) => f.video === video && f.frameIdx === args.frame);
    if (at < 0) throw new AutomationError("BAD_INPUT", `Video ${String(args.video)} frame ${String(args.frame)} isn't in this test.`);
    const names = labels.skeletons[0]?.nodeNames ?? [];
    const raw = args.poses as Array<{ nodes: NodePositions; confidence?: unknown }>;
    const poses: AiPose[] = raw.map((p, n) => {
      const what = `poses[${n}]`;
      for (const name of Object.keys(p.nodes ?? {})) {
        if (!names.includes(name)) throw new AutomationError("BAD_INPUT", `${what}: no node "${name}". Nodes: ${names.join(", ")}.`);
      }
      const op = editInFramePixels(
        labels,
        { op: "add_instance", video: args.video as number, frame: args.frame as number, nodes: p.nodes, render_id: args.render_id as string | undefined },
        "submit_test_poses",
      );
      const nodes = (op as { nodes: NodePositions }).nodes;
      return { nodes, confidence: checkConfidence(p.confidence, nodes, what) };
    });
    useAccuracyTestStore.getState().answer(at, poses);
    const done = useAccuracyTestStore.getState().test?.answers.size ?? 0;
    return textResult({ received: poses.length, frames_done: done, frames_total: test.frames.length });
  },
};

export const finishAccuracyTestTool: Tool = {
  name: "finish_accuracy_test",
  level: "suggest",
  description:
    "End a running accuracy test: SLEAP scores your poses against the user's labels, shows the result to the user (AI suggested changes), shows the frames' poses again, and returns the scores: overall and per node, and how accurate your sure vs unsure nodes were. Report them to the user plainly, including the nodes you got wrong most.",
  inputSchema: { type: "object", properties: { test_id: { type: "string" } }, required: ["test_id"], additionalProperties: false },
  annotations: { title: "Finish an accuracy test", ...SUGGESTISH },
  async handler(args) {
    runningTest(args.test_id);
    const report = useAccuracyTestStore.getState().finish(useAiChangeStore.getState().threshold);
    return textResult(describeReport(report));
  },
};

export const ACCURACY_TOOLS: Tool[] = [startAccuracyTestTool, submitTestPosesTool, finishAccuracyTestTool];
