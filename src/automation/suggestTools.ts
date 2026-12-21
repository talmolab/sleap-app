/**
 * Suggest tools beyond QC fixes and corrections: propose a new instance (or
 * many at once, with how sure the AI app is of each node), a track fix,
 * deleting instances, frames to label, or the project's keypoint descriptions.
 * Nothing changes until the user accepts: new instances, a skeleton and
 * keypoint descriptions in SLEAP's AI labeling panel, the rest in its "AI
 * suggested changes" list.
 */
import {
  changeNow,
  useAiChangeStore,
  type AiChange,
  type ChangeKind,
  type ProposeExtras,
  skeletonIsEmpty,
} from "@/stores/aiChangeStore";
import { MAX_DESCRIPTION, MAX_NOTES } from "@/stores/labelingProtocolStore";
import { AutomationError } from "./errors";
import { INSTANCE_ID, MAX_CATEGORY_NAME, MAX_TRACK_NAME, NODES_SCHEMA, planEdits, type BoxCorners, type EditOp, type NodePositions } from "./edits";
import { projectCategories } from "@/lib/boxCategories";
import { categoryProposal } from "@/stores/aiChangeStore";
import { textResult, type JsonSchema, type Tool, type ToolContext } from "./registry";
import { editInFramePixels } from "./render";
import { requireLabels } from "./qcFlags";

export const REASON_ARG: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 500,
  description: "One short sentence the user will read, saying what is wrong and why this is right.",
};
/** Says node positions are in a picture's pixels; shared by the tools that place nodes. */
export const RENDER_ID_ARG: JsonSchema = {
  type: "string",
  description:
    "Optional: the render_id of a picture of this same frame (render_frame, render_flag or render_prediction). With it, nodes are [x, y] in THAT PICTURE'S PIXELS and the app converts them exactly; without it, nodes are in frame pixels.",
};
const ID_LIST: JsonSchema = { type: "array", items: INSTANCE_ID, minItems: 1, maxItems: 200 };
export const BOX_ID: JsonSchema = { type: "string", description: "Box id from get_frame." };
const BOX_ID_LIST: JsonSchema = { type: "array", items: BOX_ID, minItems: 1, maxItems: 200 };
/** [x1, y1, x2, y2]: a box's corners. */
export const BOX_CORNERS_ARG: JsonSchema = {
  type: "array",
  items: { type: "number" },
  minItems: 4,
  maxItems: 4,
  description: "[x1, y1, x2, y2]: two opposite corners in FRAME PIXELS (as get_frame reports them), or in the picture's pixels when render_id is given.",
};

const PROPOSE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** Where the user reviews a proposal of this kind, for the AI app to tell them. */
export function reviewedIn(kind: ChangeKind): string {
  if (kind === "box" || kind === "box_category") return "the AI labeling panel's Box labeling mode";
  return kind === "instance" || kind === "skeleton" || kind === "protocol"
    ? "the AI labeling panel"
    : "AI suggested changes";
}

function propose(kind: ChangeKind, ops: EditOp[], args: Record<string, unknown>, ctx: ToolContext, extras?: ProposeExtras) {
  const c = useAiChangeStore.getState().propose(kind, ops, args.reason as string, ctx.client, extras);
  return textResult({
    proposal_id: c.id,
    status: "pending",
    will: c.summary,
    message: `Proposed. Nothing changes until the user accepts it in SLEAP (${reviewedIn(kind)}).`,
  });
}

/** How sure the AI app is of each node it places. */
export const CONFIDENCE_ARG: JsonSchema = {
  type: "object",
  description:
    'Optional: node name → how sure you are it\'s on the right spot, 0 to 1. Give one for every node you place; SLEAP marks nodes below the user\'s threshold (default 0.7) as unsure and shows them first, so be honest: low for hidden, blurry or ambiguous nodes. Example: {"nose": 0.95, "tail_tip": 0.4}.',
  additionalProperties: { type: "number", minimum: 0, maximum: 1 },
};

/** Nodes the AI app placed at a best guess but can't see. */
export const HIDDEN_ARG: JsonSchema = {
  type: "array",
  description:
    "Optional: names of nodes you placed that aren't visible in the image (under another animal or a body part, out of the frame) — your best guess at where they are. They are placed but marked not visible, so training leaves them out unless the user makes them visible. Their confidence is how sure you are of the guess.",
  items: { type: "string" },
};

/** Check the hidden list against the nodes the pose places. */
function checkHidden(raw: unknown, nodes: NodePositions, what: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((n) => typeof n !== "string")) {
    throw new AutomationError("BAD_INPUT", `${what}: hidden should be a list of node names.`);
  }
  for (const name of raw as string[]) {
    if (!(name in nodes) || nodes[name] === null) {
      throw new AutomationError("BAD_INPUT", `${what}: hidden lists "${name}", which this pose doesn't place. Place your best guess, or leave it out of hidden.`);
    }
  }
  const out = [...new Set(raw as string[])];
  return out.length > 0 ? out : undefined;
}

/** Check a confidence map against the nodes it describes. */
function checkConfidence(raw: unknown, nodes: NodePositions, what: string): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AutomationError("BAD_INPUT", `${what}: confidence should be an object of node name → number.`);
  }
  const out: Record<string, number> = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(name in nodes) || nodes[name] === null) {
      throw new AutomationError("BAD_INPUT", `${what}: confidence for "${name}", which this pose doesn't place.`);
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new AutomationError("BAD_INPUT", `${what}: confidence for "${name}" should be a number from 0 to 1.`);
    }
    out[name] = v;
  }
  return out;
}

/** One new instance as stored: frame pixels, confidence and hidden nodes checked. */
function instanceProposal(args: Record<string, unknown>, tool: string, what: string) {
  const hidden = checkHidden(args.hidden, args.nodes as NodePositions, what);
  // Stored in frame pixels, so the proposal doesn't depend on the render being remembered.
  const op = editInFramePixels(
    requireLabels(),
    {
      op: "add_instance",
      video: args.video as number,
      frame: args.frame as number,
      nodes: args.nodes as NodePositions,
      track: (args.track as string) ?? null,
      render_id: args.render_id as string | undefined,
      ...(hidden ? { hidden } : {}),
    },
    tool,
  );
  const confidence = checkConfidence(args.confidence, args.nodes as NodePositions, what);
  return { op, confidence };
}

export const proposeInstanceTool: Tool = {
  name: "propose_instance",
  level: "suggest",
  description:
    "Propose a new labeled instance (pose) on a frame, e.g. an animal nobody labeled. Nodes by name in FRAME PIXELS, or, with render_id, in that render_frame picture's pixels (converted exactly). Nodes you leave out stay unplaced for the user. List in hidden the nodes you placed at a best guess but can't see. Optional track name (made if new).",
  inputSchema: {
    type: "object",
    properties: {
      video: { type: "integer", minimum: 0 },
      frame: { type: "integer", minimum: 0 },
      nodes: NODES_SCHEMA as unknown as JsonSchema,
      render_id: RENDER_ID_ARG,
      track: { type: "string", minLength: 1, maxLength: MAX_TRACK_NAME },
      confidence: CONFIDENCE_ARG,
      hidden: HIDDEN_ARG,
      reason: REASON_ARG,
    },
    required: ["video", "frame", "nodes", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose an instance", ...PROPOSE },
  async handler(args, ctx) {
    const { op, confidence } = instanceProposal(args, "propose_instance", "propose_instance");
    return propose("instance", [op], args, ctx, { confidence });
  },
};

/** Most instances one propose_instances call may carry. */
export const MAX_BATCH_INSTANCES = 50;

export const proposeInstancesTool: Tool = {
  name: "propose_instances",
  level: "suggest",
  description: `Like propose_instance for up to ${MAX_BATCH_INSTANCES} new instances at once, on any frames: use it when labeling many frames, so they arrive in one call. Each becomes its own proposal the user accepts or rejects. All or nothing: if one can't be proposed (unknown node, frame out of range, ...), none are, and the error says which.`,
  inputSchema: {
    type: "object",
    properties: {
      instances: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BATCH_INSTANCES,
        items: {
          type: "object",
          properties: {
            video: { type: "integer", minimum: 0 },
            frame: { type: "integer", minimum: 0 },
            nodes: NODES_SCHEMA as unknown as JsonSchema,
            render_id: RENDER_ID_ARG,
            track: { type: "string", minLength: 1, maxLength: MAX_TRACK_NAME },
            confidence: CONFIDENCE_ARG,
            hidden: HIDDEN_ARG,
            reason: { ...REASON_ARG, description: "Optional: why, for this one (else the call's reason)." },
          },
          required: ["video", "frame", "nodes"],
          additionalProperties: false,
        },
      },
      reason: REASON_ARG,
    },
    required: ["instances", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose instances", ...PROPOSE },
  async handler(args, ctx) {
    const items = args.instances as Array<Record<string, unknown>>;
    if (!Array.isArray(items) || items.length === 0) throw new AutomationError("BAD_INPUT", "No instances given.");
    if (items.length > MAX_BATCH_INSTANCES) throw new AutomationError("BAD_INPUT", `At most ${MAX_BATCH_INSTANCES} instances at once.`);
    const store = useAiChangeStore.getState();
    // Check every one before storing any, so the call is all or nothing.
    const checked = items.map((it, n) => {
      const what = `instances[${n}] (video ${String(it.video)} frame ${String(it.frame)})`;
      try {
        const { op, confidence } = instanceProposal(it, "propose_instances", what);
        planEdits(requireLabels(), [op]);
        return { op, confidence, reason: (it.reason as string | undefined) ?? (args.reason as string) };
      } catch (e) {
        if (e instanceof AutomationError) throw new AutomationError(e.code, e.message.startsWith(what) ? e.message : `${what}: ${e.message}`);
        throw e;
      }
    });
    const made = checked.map((c) => store.propose("instance", [c.op], c.reason, ctx.client, { confidence: c.confidence }));
    return textResult({
      proposed: made.map((c) => ({ proposal_id: c.id, will: c.summary })),
      status: "pending",
      message: `Proposed ${made.length}. Nothing changes until the user accepts them in SLEAP (${reviewedIn("instance")}).`,
    });
  },
};

/** Most boxes one propose_boxes call may carry. */
export const MAX_BATCH_BOXES = 50;

export const proposeBoxesTool: Tool = {
  name: "propose_boxes",
  level: "suggest",
  description: `Propose up to ${MAX_BATCH_BOXES} new bounding boxes, on any frames: each [x1, y1, x2, y2] in FRAME PIXELS (or, with render_id, in that render_frame picture's pixels), a category from the project's list (get_session's box_categories), optionally the instance it belongs to (an id from get_frame on that frame; left out = the one pose it encloses, if exactly one does, as when the user draws a box), how sure you are of it (0 to 1) and a short reason. Each becomes its own proposal the user ticks and accepts in SLEAP's AI labeling panel (Box labeling). For a category the project doesn't have, list it in new_categories: the user accepts the new category first, as its own proposal. A box in the ignore category marks a region a detector should ignore. All or nothing: if one can't be proposed (unknown category, frame out of range, ...), none are, and the error says which.`,
  inputSchema: {
    type: "object",
    properties: {
      boxes: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BATCH_BOXES,
        items: {
          type: "object",
          properties: {
            video: { type: "integer", minimum: 0 },
            frame: { type: "integer", minimum: 0 },
            box: BOX_CORNERS_ARG,
            render_id: RENDER_ID_ARG,
            category: { type: "string", maxLength: MAX_CATEGORY_NAME, description: 'The box\'s category: one of the project\'s, or one in new_categories; "" for none.' },
            instance: { ...INSTANCE_ID, description: "Optional: the instance (id from get_frame, on this frame) the box goes around." },
            confidence: { type: "number", minimum: 0, maximum: 1, description: "How sure you are the box is right (0 to 1). Boxes below the user's threshold (default 0.7) start unticked." },
            reason: { ...REASON_ARG, description: "Optional: why, for this one (else the call's reason)." },
          },
          required: ["video", "frame", "box"],
          additionalProperties: false,
        },
      },
      new_categories: {
        type: "array",
        maxItems: 10,
        description: "Optional: categories the project doesn't have yet that your boxes use, each proposed to the user on its own (ask the user before inventing categories).",
        items: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: MAX_CATEGORY_NAME },
            color: { type: "string", description: 'Optional: "#rrggbb" (default: the next unused color).' },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
      reason: REASON_ARG,
    },
    required: ["boxes", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose boxes", ...PROPOSE },
  async handler(args, ctx) {
    const labels = requireLabels();
    const items = args.boxes as Array<Record<string, unknown>>;
    if (!Array.isArray(items) || items.length === 0) throw new AutomationError("BAD_INPUT", "No boxes given.");
    if (items.length > MAX_BATCH_BOXES) throw new AutomationError("BAD_INPUT", `At most ${MAX_BATCH_BOXES} boxes at once.`);
    const have = new Set(projectCategories(labels));
    // New categories: each checked, and proposed once (one already pending is reused).
    const newCats = ((args.new_categories as Array<{ name: string; color?: string }> | undefined) ?? []).map((c) => ({ ...c, name: c.name.trim() }));
    const newNames = new Set<string>();
    for (const c of newCats) {
      if (have.has(c.name)) throw new AutomationError("BAD_INPUT", `new_categories: the project already has "${c.name}"; just use it.`);
      if (newNames.has(c.name)) throw new AutomationError("BAD_INPUT", `new_categories: "${c.name}" is listed twice.`);
      newNames.add(c.name);
      planEdits(labels, [{ op: "add_box_category", name: c.name, ...(c.color ? { color: c.color } : {}) }]);
    }
    const store = useAiChangeStore.getState();
    // Check every box before storing any, so the call is all or nothing.
    const checked = items.map((it, n) => {
      const what = `boxes[${n}] (video ${String(it.video)} frame ${String(it.frame)})`;
      try {
        const category = typeof it.category === "string" ? it.category.trim() : "";
        if (category && !have.has(category) && !newNames.has(category)) {
          const list = [...have];
          throw new AutomationError(
            "BAD_INPUT",
            `no box category "${category}". Categories: ${list.length ? list.join(", ") : "none yet"}. Use one of them, or list it in new_categories to propose it.`,
          );
        }
        const op = editInFramePixels(
          labels,
          {
            op: "add_box",
            video: it.video as number,
            frame: it.frame as number,
            box: it.box as BoxCorners,
            category,
            ...(it.instance !== undefined ? { instance: it.instance as string } : {}),
            render_id: it.render_id as string | undefined,
          },
          "propose_boxes",
        );
        const waits = category && !have.has(category) ? category : undefined;
        planEdits(labels, waits ? [{ op: "add_box_category", name: waits }, op] : [op]);
        const confidence = it.confidence;
        if (confidence !== undefined && (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1))) {
          throw new AutomationError("BAD_INPUT", "confidence should be a number from 0 to 1.");
        }
        return { op, waits, confidence: confidence as number | undefined, reason: (it.reason as string | undefined) ?? (args.reason as string) };
      } catch (e) {
        if (e instanceof AutomationError) throw new AutomationError(e.code, e.message.startsWith(what) ? e.message : `${what}: ${e.message}`);
        throw e;
      }
    });
    const categories = newCats.map(
      (c) =>
        categoryProposal(store.changes, c.name) ??
        store.propose("box_category", [{ op: "add_box_category", name: c.name, ...(c.color ? { color: c.color } : {}) }], args.reason as string, ctx.client),
    );
    const made = checked.map((c) =>
      store.propose("box", [c.op], c.reason, ctx.client, { boxConfidence: c.confidence, needsCategory: c.waits }),
    );
    return textResult({
      proposed: made.map((c) => ({ proposal_id: c.id, will: c.summary, ...(c.needsCategory ? { waits_on_category: c.needsCategory } : {}) })),
      ...(categories.length ? { new_categories: categories.map((c) => ({ proposal_id: c.id, will: c.summary })) } : {}),
      status: "pending",
      message: `Proposed ${made.length} box${made.length === 1 ? "" : "es"}${categories.length ? ` and ${categories.length} new categor${categories.length === 1 ? "y" : "ies"}` : ""}. Nothing changes until the user accepts them in SLEAP (${reviewedIn("box")}).`,
    });
  },
};

export const proposeLabelingProtocolTool: Tool = {
  name: "propose_labeling_protocol",
  level: "suggest",
  description: `Propose the project's labeling protocol: a plain-language description of where each keypoint goes (e.g. "tail_base": "where the fur ends and the tail starts, on the midline"), and optional notes on labeling with it (how to treat hidden or out-of-frame parts). Write them with the user: ask what each keypoint means rather than guessing, and show them before proposing. Once the user accepts, SLEAP keeps them for this skeleton (in its settings on this computer, for every project with the skeleton), and get_skeleton returns them to every AI app, so every session places keypoints by the same definition. Only the nodes listed change; "" removes a description. At most ${MAX_DESCRIPTION} characters a description, ${MAX_NOTES} for the notes.`,
  inputSchema: {
    type: "object",
    properties: {
      skeleton: { type: "integer", minimum: 0, description: "Skeleton index from get_skeleton (default 0)." },
      descriptions: {
        type: "object",
        description: "Node name → description.",
        additionalProperties: { type: "string", maxLength: MAX_DESCRIPTION },
      },
      notes: { type: "string", maxLength: MAX_NOTES, description: 'Optional: notes on labeling with this skeleton; "" clears them.' },
      reason: REASON_ARG,
    },
    required: ["descriptions", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose keypoint descriptions", ...PROPOSE },
  async handler(args, ctx) {
    const labels = requireLabels();
    const idx = (args.skeleton as number | undefined) ?? 0;
    const skeleton = labels.skeletons[idx];
    if (!skeleton) throw new AutomationError("BAD_INPUT", `No skeleton ${idx}; the project has ${labels.skeletons.length}.`);
    const raw = args.descriptions;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new AutomationError("BAD_INPUT", "descriptions should be an object of node name → text.");
    }
    const descriptions: Record<string, string> = {};
    for (const [name, text] of Object.entries(raw as Record<string, unknown>)) {
      if (!skeleton.nodeNames.includes(name)) {
        throw new AutomationError("BAD_INPUT", `No node "${name}". Nodes: ${skeleton.nodeNames.join(", ")}.`);
      }
      if (typeof text !== "string" || text.length > MAX_DESCRIPTION) {
        throw new AutomationError("BAD_INPUT", `"${name}": a description is text of at most ${MAX_DESCRIPTION} characters.`);
      }
      descriptions[name] = text;
    }
    const notes = args.notes as string | undefined;
    if (notes !== undefined && (typeof notes !== "string" || notes.length > MAX_NOTES)) {
      throw new AutomationError("BAD_INPUT", `notes: text of at most ${MAX_NOTES} characters.`);
    }
    if (Object.keys(descriptions).length === 0 && notes === undefined) {
      throw new AutomationError("BAD_INPUT", "Give at least one description, or notes.");
    }
    const skeletonName = skeleton.name?.trim() || `skeleton ${idx}`;
    return propose("protocol", [], args, ctx, { protocol: { skeleton, skeletonName, descriptions, notes } });
  },
};

export const proposeTrackFixTool: Tool = {
  name: "propose_track_fix",
  level: "suggest",
  description:
    'Propose fixing identities: op "assign" gives each listed instance the track (by name, made if new; null clears it); op "swap" swaps the tracks of exactly two instances on the same frame (the classic identity swap).',
  inputSchema: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["assign", "swap"] },
      instances: ID_LIST,
      track: { type: ["string", "null"], maxLength: MAX_TRACK_NAME, description: 'For "assign": the track name, or null for no track.' },
      reason: REASON_ARG,
    },
    required: ["op", "instances", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose a track fix", ...PROPOSE },
  async handler(args, ctx) {
    const ids = args.instances as string[];
    let ops: EditOp[];
    if (args.op === "swap") {
      if (ids.length !== 2) throw new AutomationError("BAD_INPUT", 'op "swap" takes exactly two instances.');
      ops = [{ op: "swap_tracks", a: ids[0], b: ids[1] }];
    } else {
      if (args.track === undefined) throw new AutomationError("BAD_INPUT", 'op "assign" needs track (a name, or null).');
      ops = ids.map((id) => ({ op: "set_track", instance: id, track: args.track as string | null }));
    }
    return propose("track_fix", ops, args, ctx);
  },
};

export const proposeDeleteTool: Tool = {
  name: "propose_delete",
  level: "suggest",
  description:
    "Propose deleting instances and/or bounding boxes (e.g. false-positive predictions, duplicate labels, a box around nothing), by their ids from get_frame. The user sees how many and accepts or rejects them together.",
  inputSchema: {
    type: "object",
    properties: { instances: ID_LIST, boxes: BOX_ID_LIST, reason: REASON_ARG },
    required: ["reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose deleting instances or boxes", ...PROPOSE },
  async handler(args, ctx) {
    const ops: EditOp[] = [];
    if ((args.instances as string[] | undefined)?.length) ops.push({ op: "delete_instances", instances: args.instances as string[] });
    if ((args.boxes as string[] | undefined)?.length) ops.push({ op: "delete_boxes", boxes: args.boxes as string[] });
    if (ops.length === 0) throw new AutomationError("BAD_INPUT", "Give instances or boxes to delete.");
    return propose("delete", ops, args, ctx);
  },
};

export const proposeFramesToLabelTool: Tool = {
  name: "propose_frames_to_label",
  level: "suggest",
  description: "Propose adding frames to the suggestions list (frames worth labeling next, e.g. unusual poses or where the model fails).",
  inputSchema: {
    type: "object",
    properties: {
      video: { type: "integer", minimum: 0 },
      frames: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 1, maxItems: 500 },
      reason: REASON_ARG,
    },
    required: ["video", "frames", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose frames to label", ...PROPOSE },
  async handler(args, ctx) {
    return propose("frames_to_label", [{ op: "add_suggestions", video: args.video as number, frames: args.frames as number[] }], args, ctx);
  },
};

/** How list_proposals reports a change proposal. */
export function describeChange(c: AiChange, state: string) {
  const now = changeNow(c);
  return {
    proposal_id: c.id,
    suggested_by: c.client,
    kind: c.kind,
    status: state,
    video: now.videoIdx,
    frame: c.video ? c.frameIdx : null,
    reason: c.reason,
    will: now.summary,
  };
}

/** Most nodes a proposed skeleton may have. */
export const MAX_SKELETON_NODES = 60;
const PAIRS: JsonSchema = {
  type: "array",
  items: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
  maxItems: 200,
};

export const proposeSkeletonTool: Tool = {
  name: "propose_skeleton",
  level: "suggest",
  description: `Propose the project's skeleton, when it has none yet (get_skeleton shows no nodes): the keypoints, in order, each with a short description of where it goes, the edges between them, and left/right pairs. Work it out with the user: ask what animal and view it is and which body parts they want tracked, suggest a skeleton (keypoints they can find on every frame), and show it before proposing. Once the user accepts, it becomes the project's skeleton and the descriptions its labeling protocol. Node names: short, lowercase, no spaces (e.g. "snout", "ear_left", "tail_base"). At most ${MAX_SKELETON_NODES} nodes.`,
  inputSchema: {
    type: "object",
    properties: {
      nodes: {
        type: "array",
        minItems: 1,
        maxItems: MAX_SKELETON_NODES,
        items: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: 60 },
            description: { type: "string", maxLength: MAX_DESCRIPTION },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
      edges: { ...PAIRS, description: "Pairs of node names to join, e.g. [[\"snout\", \"head\"], [\"head\", \"tail_base\"]]." },
      symmetries: { ...PAIRS, description: "Optional left/right pairs of node names, e.g. [[\"ear_left\", \"ear_right\"]]." },
      notes: { type: "string", maxLength: MAX_NOTES, description: "Optional: notes on labeling with it (hidden or out-of-frame parts)." },
      reason: REASON_ARG,
    },
    required: ["nodes", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose a skeleton", ...PROPOSE },
  async handler(args, ctx) {
    const labels = requireLabels();
    if (!skeletonIsEmpty(labels)) {
      throw new AutomationError(
        "BAD_INPUT",
        "The project already has a skeleton (see get_skeleton). Describe its keypoints with propose_labeling_protocol instead; changing a skeleton is up to the user, in SLEAP.",
      );
    }
    const raw = args.nodes as Array<{ name: string; description?: string }>;
    const names = raw.map((n) => n.name.trim());
    if (names.some((n) => !n)) throw new AutomationError("BAD_INPUT", "A node name can't be empty.");
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) throw new AutomationError("BAD_INPUT", `Node "${dup}" is listed twice.`);
    const pairs = (v: unknown, what: string): Array<[string, string]> =>
      ((v as Array<[string, string]> | undefined) ?? []).map(([a, b]) => {
        if (!names.includes(a) || !names.includes(b)) {
          throw new AutomationError("BAD_INPUT", `${what} [${a}, ${b}]: both must be nodes. Nodes: ${names.join(", ")}.`);
        }
        if (a === b) throw new AutomationError("BAD_INPUT", `${what} [${a}, ${b}]: a node can't pair with itself.`);
        return [a, b];
      });
    const edges = pairs(args.edges, "edge");
    const symmetries = pairs(args.symmetries, "symmetry");
    const descriptions: Record<string, string> = {};
    raw.forEach((n, i) => {
      if (n.description?.trim()) descriptions[names[i]] = n.description.trim();
    });
    const notes = args.notes as string | undefined;
    return propose("skeleton", [], args, ctx, { skeleton: { nodes: names, edges, symmetries, descriptions, notes } });
  },
};

export const SUGGEST_TOOLS: Tool[] = [
  proposeSkeletonTool,
  proposeInstanceTool,
  proposeInstancesTool,
  proposeBoxesTool,
  proposeTrackFixTool,
  proposeDeleteTool,
  proposeFramesToLabelTool,
  proposeLabelingProtocolTool,
];
