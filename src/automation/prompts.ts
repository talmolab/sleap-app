/**
 * MCP prompts: ready-made jobs an AI app shows as slash commands (Claude
 * Code, Cursor, Gemini, Zed, …). Each needs a level; AI apps see only the
 * prompts whose level is on.
 */
import type { Level } from "./levels";

export interface PromptArg {
  name: string;
  description: string;
  required?: boolean;
}

export interface PromptDef {
  name: string;
  title: string;
  description: string;
  /** The level whose tools the prompt uses. */
  level: Level;
  arguments: PromptArg[];
  text(args: Record<string, string | undefined>): string;
}

const count = (v: string | undefined, def: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : def;
};

const score = (v: string | undefined, def: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : def;
};

export const PROMPTS: PromptDef[] = [
  {
    name: "review-qc-flags",
    title: "Review Label QC flags",
    description: "Look at the poses Label QC flagged and propose fixes (or ignoring the flag) for the user to accept in SLEAP.",
    level: "suggest",
    arguments: [{ name: "batch", description: "How many flags to go through (default 10)." }],
    text: (a) =>
      `Review up to ${count(a.batch, 10)} Label QC flags in SLEAP.
1. Call get_session. If Label QC hasn't been run, run it with run_label_qc if you have it; otherwise ask me to run Analyze → Label Quality Check and stop.
2. list_qc_flags; skip flags whose proposal is already pending or accepted.
3. For each flag on an instance: render_flag, look carefully, then propose_fix (with the render_id and positions in the picture's pixels) or propose_ignore if the pose is right. Leave frame-level flags (instance null) for me.
4. Finish with a short table: flag, what you proposed, why. Remind me the proposals are waiting in SLEAP's Label QC Review window.`,
  },
  {
    name: "correct-low-confidence-predictions",
    title: "Correct low-confidence predictions",
    description: "Look at predictions the model was unsure of (or models disagree on) and propose corrected poses for the user to accept in SLEAP.",
    level: "suggest",
    arguments: [
      { name: "batch", description: "How many predictions to go through (default 10)." },
      { name: "max_score", description: "Only predictions with an instance or node score below this (0–1, default 0.5)." },
    ],
    text: (a) =>
      `Correct up to ${count(a.batch, 10)} uncertain predictions in SLEAP.
1. Call get_session to see how many predictions there are and which models are compared.
2. list_predictions_to_review with max_instance_score and max_node_score ${score(a.max_score, 0.5)}; skip ones whose proposal is already pending or accepted. If the list is huge or empty, use its score_summary to pick better thresholds and say what you chose.
3. For each: render_prediction, check the low-scored and disputed nodes against the picture, then propose_correction with only the nodes to change (nodes {} if it is right as it is). Don't propose for something that isn't an animal; tell me instead.
4. Finish with a short table: prediction, what you changed, why. Remind me the corrections are waiting in SLEAP (Review AI corrections).`,
  },
  {
    name: "describe-keypoints",
    title: "Describe the keypoints",
    description: "Write the labeling protocol with the user: a plain-language description of where each keypoint goes, saved in SLEAP for every AI app to follow.",
    level: "suggest",
    arguments: [],
    text: () =>
      `Help me write the labeling protocol for this SLEAP project's skeleton, so every AI app places keypoints the same way.
1. get_skeleton for the nodes, edges and any descriptions already saved. render_frame on a labeled frame (list_frames filter "user") to see the animal and how I placed them.
2. For each node without a description, draft one short, concrete sentence: the body part, and where exactly on it (e.g. "tail_base: where the fur ends and the tail starts, on the midline"). Use what you see in my labels; ask me about anything ambiguous instead of guessing. Draft notes too: how to treat hidden parts and parts out of the frame.
3. Show me the whole draft as a table and let me correct it.
4. When I agree, propose_labeling_protocol with the descriptions and notes. Remind me to accept it in SLEAP (AI suggested changes); it is then kept for this skeleton and shown in the Skeleton panel.`,
  },
  {
    name: "label-suggested-frames",
    title: "Label suggested frames",
    description: "Go through frames on the suggestions list and propose poses for the animals on them, with how sure you are of each node, for the user to accept in SLEAP.",
    level: "suggest",
    arguments: [{ name: "batch", description: "How many frames to go through (default 5)." }],
    text: (a) =>
      `Help me label up to ${count(a.batch, 5)} suggested frames in SLEAP.
1. Call get_skeleton for the node names and the labeling protocol (descriptions and labeling_notes): place every node by its description. If there is none, say so and suggest the describe-keypoints prompt first. Then list_frames with filter "suggested". Prefer frames with no user labels yet.
2. For each frame: get_frame (existing labels and predictions), then render_frame to see it (crops around each animal, levels for a dark one). If a prediction is close, propose_correction is better than starting over (find it with list_predictions_to_review).
3. Otherwise pose each unlabeled animal, with a confidence per node: how likely it is within about a tenth of the animal's length of the right spot. Be honest: low for hidden, blurry or ambiguous nodes; SLEAP shows those to me first. Leave out nodes you can't see at all. Send several frames' poses together with propose_instances (positions in frame pixels, or a render_id with positions in that picture's pixels).
4. Don't guess whole animals: if one is too blurry or occluded, skip it and say so.
5. Finish with a short table: frame, animals proposed, unsure nodes. Remind me the proposals are on those frames in SLEAP as orange ghosts, unsure nodes marked, with Accept / Sure nodes only / Reject over the video.`,
  },
  {
    name: "test-labeling-accuracy",
    title: "Test labeling accuracy",
    description: "Label frames the user already labeled, without seeing their labels, and get scored against them: how far to trust your poses on this project.",
    level: "suggest",
    arguments: [{ name: "frames", description: "How many frames (default 10)." }],
    text: (a) =>
      `Test how accurately you label this SLEAP project.
1. get_skeleton for the nodes and the labeling protocol (follow the descriptions), then start_accuracy_test with frames ${count(a.frames, 10)}. Its frames' poses are hidden from you; don't try to look them up.
2. For each frame: render_frame (crops around each animal, levels for a dark one), then submit_test_poses with one pose per animal and an honest confidence per node.
3. finish_accuracy_test, then tell me plainly: the overall score, the keypoints you got wrong most, and whether your confidence was meaningful (were your sure nodes more accurate than your unsure ones?). Say whether you'd trust yourself to prelabel this project, and for which keypoints I should check every frame.`,
  },
  {
    name: "train-and-evaluate",
    title: "Train and evaluate",
    description: "Train models on this computer, watch the run, then predict and check the results with the user.",
    level: "jobs",
    arguments: [{ name: "max_epochs", description: "Max epochs per model (default: the Training panel's)." }],
    text: (a) =>
      `Train a model for this SLEAP project and check how it does.
1. get_session and list_frames (filter user) to see how many frames are labeled; if it's very few (under ~20), tell me before training.
2. If there are unsaved changes, save_project (SLEAP will ask me).
3. start_training${count(a.max_epochs, 0) ? ` with max_epochs ${count(a.max_epochs, 0)}` : ""} (SLEAP will ask me), then check get_jobs every minute or so and tell me how the loss is going. Don't stop it unless I say so.
4. When it's done: list_models, then start_inference with the new models on suggestions (SLEAP will ask me).
5. When inference is done, look at a few predictions (list_predictions_to_review, render_prediction) and tell me where the model struggles. Suggest which frames to label next.`,
  },
];

export function findPrompt(name: string): PromptDef | undefined {
  return PROMPTS.find((p) => p.name === name);
}
