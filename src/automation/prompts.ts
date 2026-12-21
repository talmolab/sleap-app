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
2. For each node without a description, draft one short, concrete sentence: the body part, and where exactly on it (e.g. "tail_base: where the fur ends and the tail starts, on the midline"). Use what you see in my labels; ask me about anything ambiguous instead of guessing. Draft notes too: whose left and right (the animal's own, seen from which side), how to tell similar parts apart, and how to treat hidden parts (best guess marked not visible, or left out) and parts out of the frame.
3. Show me the whole draft as a table and let me correct it.
4. When I agree, propose_labeling_protocol with the descriptions and notes. Remind me to accept it at the top of SLEAP's AI labeling panel; it is then kept for this skeleton and shown in the Skeleton panel.`,
  },
  {
    name: "set-up-skeleton",
    title: "Set up the skeleton",
    description: "Work out the project's skeleton with the user from a description of their animal, and propose it (with where each keypoint goes) for the user to accept in SLEAP.",
    level: "suggest",
    arguments: [],
    text: () =>
      `Help me set up the skeleton for this SLEAP project, so you can then label frames for me.
1. get_skeleton. If it already has nodes, stop and tell me (changing a skeleton is up to me, in SLEAP).
2. render_frame on a frame or two (list_videos for frame counts) to see the animals and the camera view.
3. Ask me what I want to track, unless I said so below. Then suggest a skeleton: keypoints that can be found on every frame (e.g. snout, ears, tail base), short lowercase names with no spaces, edges joining them, left/right pairs, and one sentence each on where the keypoint goes. Keep it small unless I ask for more.
4. Show it to me as a table and let me change it. When I agree, propose_skeleton. Remind me to accept it at the top of SLEAP's AI labeling panel.

My animal and what I want to track:`,
  },
  {
    name: "label-suggested-frames",
    title: "Label suggested frames",
    description: "Propose a pose for each animal on the suggested frames, with how sure you are of each keypoint, for the user to review and accept in SLEAP's AI labeling panel.",
    level: "suggest",
    arguments: [{ name: "batch", description: "How many frames to go through (default 20)." }],
    text: (a) =>
      `Label up to ${count(a.batch, 20)} suggested frames in SLEAP for me to review.
1. get_skeleton: the keypoints to place, how to place them (descriptions, labeling_notes), and reference_frames. If it has no nodes, either: (a) I described my animal and the keypoints I want at the end of this message: work out a skeleton from that (short lowercase names, edges, left/right pairs, one sentence each on where the keypoint goes), show it to me as a table and let me correct it; when I agree, propose_skeleton, ask me to accept it in SLEAP's AI labeling panel, and once I say so, call get_skeleton again and go on; or (b) I didn't: stop and tell me to set one up in SLEAP's AI labeling panel, or to describe my animal and its keypoints to you.
2. If reference_frames lists frames, they are ones I labeled myself: render_frame each (my labels are drawn with their node names) and get_frame for their positions (visible false = I marked it not visible), and note how I place each keypoint (exactly where on the body part, what I do with hidden ones). If it is empty, go by the descriptions alone; don't look at my other labeled frames.
3. Before labeling anything, check with me how you'll place each keypoint, unless every node already has a saved description and the labeling notes say how to treat hidden parts (then go on). Show me a table of every node with where exactly it goes: its saved description, or the one you'd use, marked new. Under it, list your assumptions: whose left and right (the animal's own, seen from which side), which point on a part (tip, base, centre), how you tell similar parts apart (which leg is which), and what you do with hidden parts. Ask me to confirm or correct it, and wait. Once I agree, propose_labeling_protocol with the new or changed descriptions, and the assumptions as notes, and ask me to accept it at the top of SLEAP's AI labeling panel; when I say so, go on. Don't label until I've confirmed.
4. list_frames with filter "suggested"; take the frames with no user labels. If there are none, stop and tell me to generate frames in SLEAP's AI labeling panel.
5. For each frame: render_frame with grid true to see it and read positions in frame pixels (crops or levels when an animal is small or dark). Find every animal and place each keypoint by the descriptions and my examples. If the frame already has a prediction, you may start from its points (get_frame lists them).
6. Hidden keypoints (under another animal or a body part, or just out of the frame): if you can estimate where one is from the body around it, place your best guess and list it in hidden, so it is placed as not visible. Leave a keypoint out only when you can't estimate it at all. If my examples or notes treat hidden parts differently, do as I do.
7. Give each keypoint a confidence: how sure you are it's on the right spot, 0 to 1 — high when you can clearly see it, low when it's blurry, overlapping, a guess at a hidden part, or you're unsure which part it is (which end is the head? which leg?). Be honest: I review the unsure ones first. Skip an animal you can't make out (say so).
8. Send the poses with propose_instances, several frames per call, positions in frame pixels, with confidence and hidden; give an animal that needs a look a short reason.
9. Finish with a short table (frame, animals, unsure and hidden keypoints), then tell me they're waiting in SLEAP's AI labeling panel, frame by frame: drag a point to fix it, tick the keypoints to keep, click the eye to flip hidden and visible, Accept & next (A).

If the project has no skeleton yet, my animal and the keypoints I want:`,
  },
  {
    name: "label-boxes",
    title: "Label boxes",
    description: "Propose a bounding box, with a category, around each object on the suggested frames, for the user to review and accept in SLEAP's AI labeling panel (Box labeling).",
    level: "suggest",
    arguments: [{ name: "batch", description: "How many frames to go through (default 20)." }],
    text: (a) =>
      `Draw bounding boxes on up to ${count(a.batch, 20)} suggested frames in SLEAP for me to review.
1. get_session: box_categories is the project's list of box categories (one may mark ignore regions: areas a detector should skip). If it is empty, or what I want boxed isn't in it, ask me which categories to use (short names, e.g. "mouse", "pellet") and wait; you'll propose new ones with your boxes and I accept them first.
2. Find a few frames that already have boxes (list_frames with filter "boxes", then get_frame: its boxes list each box's id, [x1, y1, x2, y2] in frame pixels, category and the instance it goes around) and render_frame them with boxes true, to see how tightly I draw them and what each category covers. If there are none, ask me how tight to draw (snug to the body, or with a margin) and whether a box goes around a whole animal including its tail.
3. list_frames with filter "suggested"; take the frames with no user boxes yet (no user_boxes). If there are none, stop and tell me to generate frames in SLEAP's AI labeling panel.
4. For each frame: render_frame with grid true and boxes true to see it and read positions in frame pixels (crops or levels when an object is small or dark). Box every object of my categories, tight to its edges as I do; get_frame shows the poses on the frame, and a box around a labeled animal goes with its instance (pass its id, or leave it out and SLEAP links the one pose the box encloses). Don't box what's already boxed.
5. Give each box a confidence, 0 to 1: high when the object and its edges are clear, low when it is blurry, cut off, overlapping another, or you're unsure of the category. Be honest: boxes below my threshold start unticked. Skip an object you can't make out (say so).
6. Send them with propose_boxes, several frames per call, [x1, y1, x2, y2] in frame pixels (or the picture's pixels with its render_id), with category and confidence; give a box that needs a look a short reason. A category I agreed to that the project doesn't have yet goes in new_categories.
7. Finish with a short table (frame, boxes by category, unsure ones), then tell me they're waiting in SLEAP's AI labeling panel, Box labeling: accept any new categories first, then frame by frame tick the boxes to keep (change a category there if it's wrong) and Accept selected & next (A).`,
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
