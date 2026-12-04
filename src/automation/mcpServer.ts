/**
 * The MCP server AI apps talk to, running in the SLEAP window. The desktop
 * app's loopback endpoint (src-tauri/src/mcp_bridge.rs) receives JSON-RPC
 * over HTTP — from the `sleap-mcp` helper or directly — and hands each
 * message to this window as an `mcp:request` event; replies go back with the
 * `mcp_response` command. Tools come from the same registry as
 * `window.sleap.automation`.
 *
 * Each AI app identifies itself at `initialize` (`clientInfo.name`). Its tool
 * calls run only once the user allowed that app (aiConnectorStore), and its
 * proposals and undo steps carry its name.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type JSONRPCMessage,
  type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { registry as defaultRegistry } from "./tools";
import type { ToolRegistry } from "./registry";
import { APP_VERSION } from "@/lib/version";
import { sleapCmd } from "@/lib/sleapPlugin";
import { clientKey, clientLabel } from "./clients";

/** What the AI app reads first: what SLEAP is and how the review tools fit together. */
export const SERVER_INSTRUCTIONS = `SLEAP is a pose-tracking app: users label body parts ("nodes", joined by "edges" into a skeleton) on animals in video frames, train models, and check their labels. This server connects you to the SLEAP desktop window the user has open.

What you can do here, in two jobs:
- Review Label QC flags. Label QC finds labeled poses that look wrong (a node on the wrong body part, swapped left/right, an implausible shape, duplicates). You look at each flagged pose and PROPOSE a fix or propose ignoring the flag.
- Correct predictions. A trained model's predicted poses ("predictions") can be wrong where the model was unsure (low scores) or where several models disagree. You look at each one and PROPOSE a corrected pose (or propose accepting it as is); if the user accepts, it becomes one of their labels.
The user accepts or rejects each proposal in SLEAP: QC fixes in the Label QC Review window, prediction corrections in Compare Models' Review disagreements window. You never change labels yourself, and there is no save tool.

Start with get_session: it says what is open, whether Label QC has been run, how many predictions there are, and which models are loaded for comparison.

QC review:
1. If Label QC hasn't been run, ask the user to run Analyze → Label Quality Check (or open the Label QC panel and run it), then continue.
2. list_qc_flags: the open flags, most severe first, with stable ids. Skip flags whose 'proposal' is already 'pending' or 'accepted'.
3. For each flag on an instance: render_flag(flag_id). Look at the picture carefully: node names are drawn next to each node of the flagged animal; other animals are dimmed. Decide whether a node is misplaced, whether a node that should be hidden (occluded, out of view) is placed, or whether the pose is actually fine.
4. propose_fix(flag_id, render_id, nodes, reason), or propose_ignore(flag_id, reason) if the pose is right.

Prediction review:
1. list_predictions_to_review: predictions the model was unsure of (instance or node score below a threshold) and, when two or more models are shown in Compare Model Predictions, ones whose nodes the models place far apart. Least confident first. Skip ones whose 'proposal' is already 'pending' or 'accepted'. If almost everything or almost nothing is listed, use score_summary to pick other thresholds (max_instance_score, max_node_score).
2. For each: render_prediction(prediction_id). The low-scored nodes and the nodes the models disagree on are the ones to check first; where the models disagree you also get each model's placement, which can point at the right spot — but trust the picture, not the majority.
3. propose_correction(prediction_id, render_id, nodes, reason) with only the nodes to change. If the prediction is right as it is, propose it with nodes {} so the user can accept it as a label. If the prediction isn't an animal at all, or is too wrong to fix node by node, don't propose; tell the user instead.

For both jobs:
- Positions are in the PICTURE'S PIXELS (origin top-left, x right, y down) as returned by render_flag / render_prediction — the app converts them; do no math. null marks a node not visible.
- Keep reasons to one short sentence the user can check at a glance ("head was on the left wing tip").
- Only propose a change you can see is right in the picture. When unsure, say so in the reason or leave it for the user.
- Never tell the user a change is applied, saved or done. Say it is proposed and waiting for them in SLEAP (SLEAP shows them a "Review" button). list_proposals shows what they accepted, rejected or undid, and which proposals are outdated because the pose changed.
- Frame-level QC flags (instance null) can't be fixed or ignored here; mention them to the user instead.
- Work in batches (for example 10 at a time) and summarize what you proposed.`;

/** The AI app behind a request, as the transport learned it at `initialize`. */
export interface ClientIdent {
  /** `clientInfo.name`: what approvals are keyed on. */
  key: string;
  /** What the user sees ("Cursor"). */
  label: string;
}

export interface McpServerOptions {
  /** Which AI app sent request `requestId` (null: unknown). */
  clientOf?: (requestId: string | number) => ClientIdent | null;
  /**
   * The user's answer for this AI app: tool calls run only when "allowed".
   * Omitted = no gate (tests, in-memory clients).
   */
  approve?: (client: ClientIdent | null) => Promise<"allowed" | "denied" | "timeout">;
}

/** Wait this long for the user's Allow / Deny (under the bridge's 60 s limit). */
export const APPROVAL_WAIT_MS = 45_000;

const errorResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

/** What a tool call from an app the user hasn't allowed gets back. */
export function approvalMessage(verdict: "denied" | "timeout", label: string): string {
  return verdict === "denied"
    ? `NOT_ALLOWED: The user hasn't allowed ${label} to use SLEAP. They can allow it in SLEAP: Environment panel ▸ AI apps.`
    : `WAITING_FOR_USER: SLEAP is asking the user whether ${label} may use SLEAP. Ask them to click Allow in SLEAP, then try again.`;
}

export function createMcpServer(registry: ToolRegistry = defaultRegistry, opts: McpServerOptions = {}): Server {
  const server = new Server(
    { name: "sleap", title: "SLEAP", version: APP_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(registry) }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    const client = opts.clientOf?.(extra.requestId) ?? null;
    if (opts.approve) {
      const verdict = await opts.approve(client);
      if (verdict !== "allowed") return errorResult(approvalMessage(verdict, client?.label ?? "this AI app"));
    }
    return { ...(await registry.callSafe(req.params.name, req.params.arguments ?? {}, { client: client?.label })) };
  });
  return server;
}

/** tools/list's entries for a registry. */
function listTools(registry: ToolRegistry): McpTool[] {
  return registry.list().map((t) => ({
    name: t.name,
    title: t.annotations.title,
    description: t.description,
    inputSchema: t.inputSchema as unknown as McpTool["inputSchema"],
    annotations: t.annotations,
  }));
}

/**
 * What the `sleap-mcp` helper shows an AI app while SLEAP is closed
 * (~/.sleap-app/mcp-tools.json): the server's name, instructions and tools.
 */
export function toolCache(registry: ToolRegistry = defaultRegistry) {
  return {
    serverInfo: { name: "sleap", title: "SLEAP", version: APP_VERSION },
    instructions: SERVER_INSTRUCTIONS,
    tools: listTools(registry),
  };
}

/** Write the tool cache next to the endpoint's port and token files. */
export async function writeToolCache(registry: ToolRegistry = defaultRegistry): Promise<void> {
  const [{ homeDir, join }, { writeTextFile, mkdir }] = await Promise.all([
    import("@tauri-apps/api/path"),
    import("@tauri-apps/plugin-fs"),
  ]);
  const dir = await join(await homeDir(), ".sleap-app");
  await mkdir(dir, { recursive: true }).catch(() => {});
  await writeTextFile(await join(dir, "mcp-tools.json"), JSON.stringify(toolCache(registry), null, 1));
}

/** One request from the desktop bridge: its id, the HTTP body, and the client's session. */
export interface BridgeRequest {
  id: number;
  body: string;
  /** The client's `Mcp-Session-Id` header, if any. */
  session?: string | null;
}

/** How the transport talks to the desktop app (injected so tests can fake it). */
export interface WebviewBridge {
  /** Subscribe to `mcp:request` events; returns an unsubscribe. */
  listen(onRequest: (req: BridgeRequest) => void): Promise<() => void>;
  /**
   * Reply to request `id`; an empty body means "no response" (a
   * notification). `session` is a new session id to hand the client;
   * `status` an HTTP status other than 200/202 (404: unknown session).
   */
  respond(id: number, body: string, session?: string, status?: number): Promise<void>;
}

type WithId = { id?: string | number | null };
type Incoming = JSONRPCMessage & WithId & { method?: string; params?: Record<string, unknown> };

const newSessionId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export interface TransportOptions {
  /** A session started: which AI app it is. */
  onClient?: (session: string, client: ClientIdent) => void;
  /** A request arrived on a known session. */
  onActivity?: (client: ClientIdent) => void;
}

/**
 * An MCP transport over the desktop bridge. Each HTTP POST carries one
 * JSON-RPC message; its reply goes back on the same request.
 *
 * Several AI apps (or chats) can be connected at once and reuse the same
 * JSON-RPC ids, so each `initialize` gets an `Mcp-Session-Id`, ids are
 * rewritten to unique ones going in and restored going out, and a
 * `notifications/cancelled` only reaches a request from the same session.
 *
 * A session remembers the AI app that started it (its `clientInfo`). A
 * message on a session this window doesn't know — SLEAP restarted, or the
 * connector was turned off and on — gets HTTP 404, which tells the client
 * (or `sleap-mcp`) to initialize again, as the MCP spec says.
 */
export class WebviewTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private unlisten: (() => void) | null = null;
  private seq = 0;
  /** Our id → the bridge request it came in on, the client's id, its session. */
  private inflight = new Map<number, { bridgeId: number; clientId: string | number; session: string; newSession?: string }>();
  /** `${session}\u0000${clientId}` → our id, for cancellations. */
  private byClient = new Map<string, number>();
  /** Session → the AI app that opened it. */
  private sessions = new Map<string, ClientIdent>();

  constructor(
    private bridge: WebviewBridge,
    private opts: TransportOptions = {},
  ) {}

  async start(): Promise<void> {
    this.unlisten = await this.bridge.listen((req) => this.receive(req));
  }

  /** The AI app that sent request `id` (our id, as the server sees it). */
  clientOf(id: string | number): ClientIdent | null {
    const pending = typeof id === "number" ? this.inflight.get(id) : undefined;
    return (pending && this.sessions.get(pending.session)) ?? null;
  }

  private reject(bridgeId: number, code: number, message: string, status: number, id: unknown = null) {
    void this.bridge.respond(bridgeId, JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), undefined, status);
  }

  private receive({ id: bridgeId, body, session: sent }: BridgeRequest) {
    let msg: Incoming;
    try {
      msg = JSON.parse(body);
    } catch {
      void this.bridge.respond(
        bridgeId,
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
      );
      return;
    }
    if (Array.isArray(msg)) {
      void this.bridge.respond(
        bridgeId,
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches aren't supported" } }),
      );
      return;
    }
    const isInit = msg.method === "initialize";
    let session = sent ?? "";
    if (!isInit) {
      if (!sent) {
        this.reject(bridgeId, -32600, "Missing Mcp-Session-Id: send initialize first.", 400, msg.id ?? null);
        return;
      }
      const client = this.sessions.get(sent);
      if (!client) {
        this.reject(bridgeId, -32001, "Session not found: SLEAP restarted its AI connection. Send initialize again.", 404, msg.id ?? null);
        return;
      }
      this.opts.onActivity?.(client);
    }
    if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
      // A request: give it our own id, answer on this bridge request.
      let newSession: string | undefined;
      if (isInit) {
        session = newSession = newSessionId();
        const info = (msg.params?.clientInfo ?? {}) as { name?: unknown; title?: unknown };
        const key = clientKey(info.name);
        const client = { key, label: clientLabel(key, typeof info.title === "string" ? info.title : undefined) };
        this.sessions.set(session, client);
        this.opts.onClient?.(session, client);
      }
      const ours = ++this.seq;
      this.inflight.set(ours, { bridgeId, clientId: msg.id, session, newSession });
      this.byClient.set(`${session}\u0000${msg.id}`, ours);
      this.onmessage?.({ ...msg, id: ours } as JSONRPCMessage);
      return;
    }
    // A notification (or a stray response): nothing to answer.
    void this.bridge.respond(bridgeId, "");
    if (msg.method === "notifications/cancelled") {
      // Only this session's own request, under our id; otherwise drop it.
      const ours = this.byClient.get(`${session}\u0000${String(msg.params?.requestId)}`);
      if (ours === undefined) return;
      this.onmessage?.({ ...msg, params: { ...msg.params, requestId: ours } } as JSONRPCMessage);
      return;
    }
    if (msg.id !== undefined) return; // a response from the client: we never asked anything
    this.onmessage?.(msg);
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const id = (message as WithId).id;
    const pending = typeof id === "number" ? this.inflight.get(id) : undefined;
    if (!pending) return; // server-initiated messages have no HTTP request to ride on
    this.inflight.delete(id as number);
    this.byClient.delete(`${pending.session}\u0000${pending.clientId}`);
    await this.bridge.respond(
      pending.bridgeId,
      JSON.stringify({ ...message, id: pending.clientId }),
      pending.newSession,
    );
  }

  async close(): Promise<void> {
    this.unlisten?.();
    this.unlisten = null;
    this.inflight.clear();
    this.byClient.clear();
    this.sessions.clear();
    this.onclose?.();
  }
}

/** The real bridge: Tauri events in, the sleap plugin's `mcp_response` out. */
export async function tauriBridge(): Promise<WebviewBridge> {
  const [{ getCurrentWebviewWindow }, { invoke }] = await Promise.all([
    import("@tauri-apps/api/webviewWindow"),
    import("@tauri-apps/api/core"),
  ]);
  return {
    // This window's events only: the endpoint sends each request to one window.
    listen: (onRequest) =>
      getCurrentWebviewWindow().listen<BridgeRequest>("mcp:request", (e) => onRequest(e.payload)),
    respond: (id, body, session, status) =>
      invoke(sleapCmd("mcp_response"), { id, body, session: session ?? null, status: status ?? null }),
  };
}

let running: { server: Server; transport: WebviewTransport } | null = null;

/** The approval gate and connected-apps bookkeeping, backed by aiConnectorStore. */
async function storeHooks() {
  const { useAiConnectorStore, waitForDecision } = await import("@/stores/aiConnectorStore");
  const transportOpts: TransportOptions = {
    // Connecting (initialize, tools/list) asks nothing: AI apps connect to every
    // server they know as soon as they start. The approval comes with the
    // app's first tool call (`approve` below), when the user is using it.
    onClient: (_s, c) => useAiConnectorStore.getState().noteActivity(c.key, c.label),
    onActivity: (c) => useAiConnectorStore.getState().noteActivity(c.key, c.label),
  };
  const approve: McpServerOptions["approve"] = (c) =>
    waitForDecision(c?.key ?? "unknown", c?.label ?? clientLabel("unknown"), APPROVAL_WAIT_MS);
  return { transportOpts, approve };
}

/** Start answering MCP requests in this window (idempotent). */
export async function startMcpInWindow(): Promise<void> {
  if (running) return;
  const { transportOpts, approve } = await storeHooks();
  const transport = new WebviewTransport(await tauriBridge(), transportOpts);
  const server = createMcpServer(defaultRegistry, { clientOf: (id) => transport.clientOf(id), approve });
  await server.connect(transport);
  running = { server, transport };
}

export async function stopMcpInWindow(): Promise<void> {
  const r = running;
  running = null;
  await r?.server.close();
}
