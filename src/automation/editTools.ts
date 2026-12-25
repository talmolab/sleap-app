/**
 * Edit tools (off until the user turns on "Edit"): change labels directly.
 * Every call is checked as a whole and applied as ONE undo step named after
 * the AI agent ("Cursor: <reason>"), so the user can take it back with Undo.
 * They refuse while the user is in the middle of something.
 */
import { AutomationError } from "./errors";
import { applyAiEdits, INSTANCE_ID, MAX_EDITS, MAX_TRACK_NAME, NODES_SCHEMA, type EditOp, type NodePositions } from "./edits";
import { instanceId } from "./instances";
import { requireIdleView } from "./navigateTools";
import { requireLabels } from "./qcFlags";
import { REASON_ARG, RENDER_ID_ARG } from "./suggestTools";
import { editInFramePixels } from "./render";
import { textResult, validateArgs, type JsonSchema, type Tool, type ToolContext, type ToolAnnotations } from "./registry";
import { undoLabel } from "@/stores/proposalStore";

const ID_LIST: JsonSchema = { type: "array", items: INSTANCE_ID, minItems: 1, maxItems: MAX_EDITS };
const EDIT: Omit<ToolAnnotations, "title"> = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

/** An edit as a tool gives it: set_nodes and add_instance may carry a render_id. */
type ToolEdit = EditOp & { render_id?: string };

async function run(ops: ToolEdit[], args: Record<string, unknown>, ctx: ToolContext, extra: Record<string, unknown> = {}) {
  requireIdleView();
  const reason = args.reason as string;
  // Picture pixels become frame pixels once, now, with the render's exact transform.
  const labels = requireLabels();
  const single = ops.length === 1 && args.edits === undefined;
  const framed = ops.map((op, n) => editInFramePixels(labels, op, single ? op.op : `edit ${n + 1} (${op.op})`));
  const plan = await applyAiEdits(framed, { reason, client: ctx.client });
  return textResult({
    done: plan.summary,
    undo: `The user can undo this as "${undoLabel(reason, ctx.client)}" (Edit ▸ Undo).`,
    ...extra,
  });
}

export const setNodesTool: Tool = {
  name: "set_nodes",
  level: "edit",
  description:
    "Move nodes of a user instance, or mark them not visible (null). Positions by node name in FRAME PIXELS, or, with render_id, in that render_frame picture's pixels (converted exactly). Predictions can't be edited; accept them first.",
  inputSchema: {
    type: "object",
    properties: { instance: INSTANCE_ID, nodes: NODES_SCHEMA as unknown as JsonSchema, render_id: RENDER_ID_ARG, reason: REASON_ARG },
    required: ["instance", "nodes", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Move nodes", ...EDIT },
  async handler(args, ctx) {
    return run(
      [{ op: "set_nodes", instance: args.instance as string, nodes: args.nodes as NodePositions, render_id: args.render_id as string | undefined }],
      args,
      ctx,
    );
  },
};

export const addInstanceTool: Tool = {
  name: "add_instance",
  level: "edit",
  description:
    "Add a user instance on a frame, with nodes by name in FRAME PIXELS, or, with render_id, in that render_frame picture's pixels (others stay unplaced), and an optional track name (made if new). In a project with several skeletons, name the skeleton (get_session lists them); without one it uses the active skeleton. Returns its id.",
  inputSchema: {
    type: "object",
    properties: {
      video: { type: "integer", minimum: 0 },
      frame: { type: "integer", minimum: 0 },
      nodes: NODES_SCHEMA as unknown as JsonSchema,
      render_id: RENDER_ID_ARG,
      track: { type: "string", minLength: 1, maxLength: MAX_TRACK_NAME },
      skeleton: { type: "string", minLength: 1, description: "Skeleton name, as get_session lists it. Default: the active skeleton." },
      reason: REASON_ARG,
    },
    required: ["video", "frame", "nodes", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Add an instance", ...EDIT, destructiveHint: false },
  async handler(args, ctx) {
    const video = args.video as number;
    const frame = args.frame as number;
    const out = await run(
      [
        {
          op: "add_instance",
          video,
          frame,
          nodes: args.nodes as NodePositions,
          track: (args.track as string) ?? null,
          ...(args.skeleton !== undefined ? { skeleton: args.skeleton as string } : {}),
          render_id: args.render_id as string | undefined,
        },
      ],
      args,
      ctx,
    );
    const labels = requireLabels();
    const lf = labels.find({ video: labels.videos[video], frameIdx: frame })[0];
    const made = lf?.userInstances[lf.userInstances.length - 1];
    const body = JSON.parse((out.content[0] as { text: string }).text);
    return textResult({ ...body, instance: made && lf ? instanceId(video, lf, made) : null });
  },
};

export const deleteInstancesTool: Tool = {
  name: "delete_instances",
  level: "edit",
  description: "Delete instances (user labels or predictions) by id.",
  inputSchema: {
    type: "object",
    properties: { instances: ID_LIST, reason: REASON_ARG },
    required: ["instances", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Delete instances", ...EDIT },
  async handler(args, ctx) {
    return run([{ op: "delete_instances", instances: args.instances as string[] }], args, ctx);
  },
};

export const setTrackTool: Tool = {
  name: "set_track",
  level: "edit",
  description: "Set an instance's track (by name; a new name makes a new track), or null to clear it. This frame only.",
  inputSchema: {
    type: "object",
    properties: { instance: INSTANCE_ID, track: { type: ["string", "null"], maxLength: MAX_TRACK_NAME }, reason: REASON_ARG },
    required: ["instance", "track", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Set a track", ...EDIT },
  async handler(args, ctx) {
    return run([{ op: "set_track", instance: args.instance as string, track: args.track as string | null }], args, ctx);
  },
};

export const transposeInstancesTool: Tool = {
  name: "transpose_instances",
  level: "edit",
  description: "Swap the tracks of two instances on the same frame (fix an identity swap on that frame).",
  inputSchema: {
    type: "object",
    properties: { a: INSTANCE_ID, b: INSTANCE_ID, reason: REASON_ARG },
    required: ["a", "b", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Swap two tracks", ...EDIT },
  async handler(args, ctx) {
    return run([{ op: "swap_tracks", a: args.a as string, b: args.b as string }], args, ctx);
  },
};

export const acceptPredictionsTool: Tool = {
  name: "accept_predictions",
  level: "edit",
  description: "Turn predictions into user labels as they are (like double-clicking each). Correct them afterwards with set_nodes if needed.",
  inputSchema: {
    type: "object",
    properties: { instances: ID_LIST, reason: REASON_ARG },
    required: ["instances", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Accept predictions", ...EDIT, destructiveHint: false },
  async handler(args, ctx) {
    return run([{ op: "accept_predictions", instances: args.instances as string[] }], args, ctx);
  },
};

export const markNegativeFrameTool: Tool = {
  name: "mark_negative_frame",
  level: "edit",
  description: "Mark a frame as negative (no animals; used as a background example in training), or unmark it. A frame with instances can't be marked; delete them first.",
  inputSchema: {
    type: "object",
    properties: {
      video: { type: "integer", minimum: 0 },
      frame: { type: "integer", minimum: 0 },
      negative: { type: "boolean" },
      reason: REASON_ARG,
    },
    required: ["video", "frame", "negative", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Mark a negative frame", ...EDIT },
  async handler(args, ctx) {
    return run(
      [{ op: "mark_negative", video: args.video as number, frame: args.frame as number, negative: args.negative as boolean }],
      args,
      ctx,
    );
  },
};

const OPS = ["set_nodes", "add_instance", "delete_instances", "set_track", "swap_tracks", "accept_predictions", "mark_negative"];

export const batchTool: Tool = {
  name: "batch",
  level: "edit",
  description:
    'Several edits as ONE undo step (all or nothing). Each edit is an object with "op" and the same fields as the single tool, without reason: {"op":"set_nodes","instance","nodes","render_id"?}, {"op":"add_instance","video","frame","nodes","track"?,"skeleton"?,"render_id"?}, {"op":"delete_instances","instances"}, {"op":"set_track","instance","track"}, {"op":"swap_tracks","a","b"}, {"op":"accept_predictions","instances"}, {"op":"mark_negative","video","frame","negative"}. An instance may appear in only one edit. Instance ids are as before the batch; frames are as the edits before leave them (delete a frame\'s instances, then mark it negative).',
  inputSchema: {
    type: "object",
    properties: {
      edits: {
        type: "array",
        minItems: 1,
        maxItems: MAX_EDITS,
        items: { type: "object", properties: { op: { type: "string", enum: OPS } }, required: ["op"] },
      },
      reason: REASON_ARG,
    },
    required: ["edits", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Batch of edits", ...EDIT },
  async handler(args, ctx) {
    const edits = args.edits as ToolEdit[];
    if (edits.some((e) => !OPS.includes(e.op))) throw new AutomationError("BAD_INPUT", `Each edit's op is one of ${OPS.join(", ")}.`);
    // Each edit gets the same checks as its single tool ("negative": "false" must not mark a frame).
    edits.forEach((e, i) => {
      const problem = validateArgs(opSchema(e.op), e, `edits[${i}]`);
      if (problem) throw new AutomationError("BAD_INPUT", problem);
    });
    return run(edits, args, ctx);
  },
};

/** The single tool each batch op stands for. */
const OP_TOOL: Record<string, Tool> = {
  set_nodes: setNodesTool,
  add_instance: addInstanceTool,
  delete_instances: deleteInstancesTool,
  set_track: setTrackTool,
  swap_tracks: transposeInstancesTool,
  accept_predictions: acceptPredictionsTool,
  mark_negative: markNegativeFrameTool,
};

/** A batch op's schema: its single tool's, with "op" instead of "reason". */
function opSchema(op: string): JsonSchema {
  const s = OP_TOOL[op].inputSchema;
  const properties = { ...s.properties };
  delete properties.reason;
  // add_instance in a batch may say "no track" with null.
  if (op === "add_instance" && properties.track) properties.track = { ...properties.track, type: ["string", "null"] };
  return { ...s, properties: { ...properties, op: { type: "string" } }, required: (s.required ?? []).filter((k) => k !== "reason") };
}

export const EDIT_TOOLS: Tool[] = [
  setNodesTool,
  addInstanceTool,
  deleteInstancesTool,
  setTrackTool,
  transposeInstancesTool,
  acceptPredictionsTool,
  markNegativeFrameTool,
  batchTool,
];
