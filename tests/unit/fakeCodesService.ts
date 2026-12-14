/**
 * An in-memory stand-in for the sleap-codes mailbox, as a `fetch` function.
 *
 * Same HTTP API as talmolab/sleap-connect-server `codes/` (one claim per
 * nameplate, peer-only reads with long-polling, close reasons, expiry),
 * without rate limits. The real service has its own tests; `shortCode.test.ts`
 * also runs against a real one on localhost when `SLEAP_CODES_TEST_URL` is set.
 */

interface FakeSession {
  nameplate: number;
  maker: string;
  claimer?: string;
  expiresAt: number;
  closed?: string;
  msgs: { maker: string[]; claimer: string[] };
  waiters: (() => void)[];
}

let counter = 0;
const token = () => `t${++counter}-${Math.random().toString(36).slice(2)}`;

export class FakeCodesService {
  readonly url = "http://codes.test";
  sessions = new Map<string, FakeSession>();
  plates = new Map<number, string>();
  claims = 0;
  forceStatus: number | null = null;
  nextNameplate = 1;

  private notify(s: FakeSession) {
    const w = s.waiters;
    s.waiters = [];
    for (const f of w) f();
  }

  private expire() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (!s.closed && now >= s.expiresAt) {
        s.closed = "expired";
        this.plates.delete(s.nameplate);
        this.notify(s);
      }
    }
  }

  /** Make an unclaimed or claimed session expire now. */
  expireNow(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (s) s.expiresAt = 0;
    this.expire();
  }

  private json(status: number, body: unknown): Response {
    return new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  private auth(sid: string, headers: Headers): [FakeSession, "maker" | "claimer"] | Response {
    this.expire();
    const s = this.sessions.get(sid);
    if (!s) return this.json(404, { error: "no_such_session", message: "gone" });
    const t = (headers.get("Authorization") ?? "").slice(7);
    if (t === s.maker) return [s, "maker"];
    if (s.claimer && t === s.claimer) return [s, "claimer"];
    return this.json(403, { error: "forbidden", message: "no" });
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    if (this.forceStatus !== null) return this.json(this.forceStatus, { error: "forced", message: "forced" });
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const path = url.pathname;
    let m: RegExpMatchArray | null;

    if (method === "POST" && path === "/v1/codes") {
      this.expire();
      const ttl = Number(body.ttl ?? 300);
      while (this.plates.has(this.nextNameplate)) this.nextNameplate++;
      const n = this.nextNameplate++;
      const sid = token();
      const s: FakeSession = {
        nameplate: n,
        maker: token(),
        expiresAt: Date.now() + ttl * 1000,
        msgs: { maker: [], claimer: [] },
        waiters: [],
      };
      this.sessions.set(sid, s);
      this.plates.set(n, sid);
      return this.json(201, { nameplate: n, session: sid, token: s.maker, expires_in: ttl });
    }
    if (method === "POST" && (m = path.match(/^\/v1\/codes\/(\d+)\/claim$/))) {
      this.expire();
      this.claims++;
      const sid = this.plates.get(Number(m[1]));
      if (!sid) return this.json(404, { error: "no_such_code", message: "gone" });
      this.plates.delete(Number(m[1]));
      const s = this.sessions.get(sid)!;
      s.claimer = token();
      s.expiresAt = Date.now() + 120_000;
      this.notify(s);
      return this.json(200, { session: sid, token: s.claimer });
    }
    if ((m = path.match(/^\/v1\/sessions\/([^/]+)\/messages$/))) {
      const a = this.auth(m[1], headers);
      if (a instanceof Response) return a;
      const [s, side] = a;
      if (method === "POST") {
        if (s.closed) return this.json(409, { error: "closed", message: "closed" });
        s.msgs[side].push(String(body.body));
        this.notify(s);
        return this.json(201, { seq: s.msgs[side].length });
      }
      const peer = side === "maker" ? "claimer" : "maker";
      const after = Number(url.searchParams.get("after") ?? 0);
      const deadline = Date.now() + Math.min(Number(url.searchParams.get("wait") ?? 0), 25) * 1000;
      for (;;) {
        this.expire();
        const out = s.msgs[peer].map((b, i) => ({ seq: i + 1, body: b })).filter((x) => x.seq > after);
        const left = deadline - Date.now();
        if (out.length || s.closed || left <= 0) {
          return this.json(200, {
            messages: out,
            claimed: !!s.claimer,
            closed: !!s.closed,
            reason: s.closed ?? null,
          });
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(left, 50));
          s.waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }
    if (method === "DELETE" && (m = path.match(/^\/v1\/sessions\/([^/]+)$/))) {
      const a = this.auth(m[1], headers);
      if (a instanceof Response) return a;
      const [s] = a;
      if (!s.closed) {
        s.closed = String(body.reason ?? "cancelled");
        this.plates.delete(s.nameplate);
        this.notify(s);
      }
      return new Response(null, { status: 204 });
    }
    return this.json(404, { error: "not_found", message: path });
  };
}
