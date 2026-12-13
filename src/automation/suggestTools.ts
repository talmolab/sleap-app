/**
 * Suggest tools beyond QC fixes and corrections: propose a new instance, a
 * track fix, deleting instances, or frames to label. Nothing changes until
 * the user accepts in SLEAP's "AI suggested changes" dialog.
 */
import { changeNow, useAiChangeStore, type AiChange, type ChangeKind } from "@/stores/aiChangeStore";
import { AutomationError } from "./errors";
import { INSTANCE_ID, MAX_TRACK_NAME, NODES_SCHEMA, type EditOp, type NodePositions } from "./edits";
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

const PROPOSE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function propose(kind: ChangeKind, ops: EditOp[], args: Record<string, unknown>, ctx: ToolContext) {
  const c = useAiChangeStore.getState().propose(kind, ops, args.reason as string, ctx.client);
  return textResult({
    proposal_id: c.id,
    status: "pending",
    will: c.summary,
    message: "Proposed. Nothing changes until the user accepts it in SLEAP (AI suggested changes).",
  });
}

export const proposeInstanceTool: Tool = {
  name: "propose_instance",
  level: "suggest",
  description:
    "Propose a new labeled instance (pose) on a frame, e.g. an animal nobody labeled. Nodes by name in FRAME PIXELS, or, with render_id, in that render_frame picture's pixels (converted exactly). Nodes you leave out stay unplaced for the user. Optional track name (made if new).",
  inputSchema: {
    type: "object",
    properties: {
      video: { type: "integer", minimum: 0 },
      frame: { type: "integer", minimum: 0 },
      nodes: NODES_SCHEMA as unknown as JsonSchema,
      render_id: RENDER_ID_ARG,
      track: { type: "string", minLength: 1, maxLength: MAX_TRACK_NAME },
      reason: REASON_ARG,
    },
    required: ["video", "frame", "nodes", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose an instance", ...PROPOSE },
  async handler(args, ctx) {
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
      },
      "propose_instance",
    );
    return propose("instance", [op], args, ctx);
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
  description: "Propose deleting instances (e.g. false-positive predictions, or duplicate labels). The user sees how many and accepts or rejects them together.",
  inputSchema: {
    type: "object",
    properties: { instances: ID_LIST, reason: REASON_ARG },
    required: ["instances", "reason"],
    additionalProperties: false,
  },
  annotations: { title: "Propose deleting instances", ...PROPOSE },
  async handler(args, ctx) {
    return propose("delete", [{ op: "delete_instances", instances: args.instances as string[] }], args, ctx);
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
    frame: c.frameIdx,
    reason: c.reason,
    will: now.summary,
  };
}

export const SUGGEST_TOOLS: Tool[] = [proposeInstanceTool, proposeTrackFixTool, proposeDeleteTool, proposeFramesToLabelTool];
