/**
 * Headless bridge to the AI connector's tools, for accuracy and throughput runs.
 *
 * Opens the web build in headless Chromium, loads one project, and serves the
 * connector's tools (the same handlers the MCP server uses, through
 * `window.sleap.automation`) on a loopback HTTP port, so a script or an AI
 * agent with only a shell can call them:
 *
 *   bun scripts/ai-connector-bridge.ts serve --app http://localhost:5199 \
 *       --slp project.slp --out renders/ [--port 9750] [--log calls.jsonl]
 *   bun scripts/ai-connector-bridge.ts call render_frame '{"frame": 3}' [--port 9750] [--agent a1]
 *   bun scripts/ai-connector-bridge.ts save out.slp [--port 9750]
 *   bun scripts/ai-connector-bridge.ts dump labels.json [--port 9750]   (every instance, as JSON)
 *   bun scripts/ai-connector-bridge.ts stop [--port 9750]
 *
 * `call` prints the tool's text and, for a picture, the PNG's path on disk
 * (pictures are written under --out, never printed). Every call is appended to
 * the log with its duration, result size and the caller's --agent tag.
 *
 * In-page calls skip the access levels and the per-app approval, so this is a
 * development tool: it never ships and isn't reachable from the app.
 */
import { chromium, type Page } from "@playwright/test";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

interface ToolContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

function flag(args: string[], name: string, def?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}

/** Positional arguments: everything that isn't a --flag or a flag's value. */
function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) i++;
    else out.push(args[i]);
  }
  return out;
}

async function serve(args: string[]): Promise<void> {
  const app = flag(args, "app", "http://localhost:5173")!;
  const slp = flag(args, "slp");
  const out = path.resolve(flag(args, "out", "renders")!);
  const port = Number(flag(args, "port", "9750"));
  const log = path.resolve(flag(args, "log", path.join(out, "calls.jsonl"))!);
  if (!slp) throw new Error("serve needs --slp <project.slp>");
  await mkdir(out, { recursive: true });

  // --browser <chrome.exe> runs a Chromium you already have instead of
  // Playwright's own download (`bunx playwright install chromium`).
  const executablePath = flag(args, "browser", process.env.SLEAP_BRIDGE_BROWSER);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1400, height: 900 } });
  const page: Page = await context.newPage();
  page.on("pageerror", (e) => console.error("[page error]", e.message));
  await page.goto(app);
  await page.waitForFunction(() => Boolean((window as unknown as { sleap?: unknown }).sleap), null, { timeout: 60_000 });

  // Hand the project to the page as a File. (The app opens files with the
  // native picker, which a headless browser can't answer.)
  const slpPath = path.resolve(slp);
  const fileServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(Bun.file(slpPath), { headers: { "access-control-allow-origin": "*" } }),
  });
  const loaded = await page.evaluate(
    async ([url, name]) => {
      const buf = await (await fetch(url)).arrayBuffer();
      const w = window as unknown as { sleap: { loadProjectFromFile: (f: File) => Promise<boolean> } };
      return w.sleap.loadProjectFromFile(new File([buf], name));
    },
    [`http://127.0.0.1:${fileServer.port}/`, path.basename(slpPath)] as const,
  );
  fileServer.stop(true);
  if (!loaded) throw new Error(`The app refused to open ${slp}`);
  await page.waitForFunction(
    () => {
      const s = (window as unknown as { sleap: { store: { getState: () => { labels: unknown; isLoading?: boolean } } } }).sleap.store.getState();
      return Boolean(s.labels) && !s.isLoading;
    },
    null,
    { timeout: 600_000 },
  );
  console.error(`[bridge] loaded ${slp}`);

  let seq = 0;
  // One call at a time: the page has one project and one undo stack.
  let chain: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const callTool = async (name: string, toolArgs: Record<string, unknown>, agent: string) => {
    const t0 = performance.now();
    const res = (await page.evaluate(
      ([n, a]) =>
        (window as unknown as { sleap: { automation: { call: (n: string, a: unknown) => Promise<unknown> } } }).sleap.automation.call(
          n as string,
          a,
        ),
      [name, toolArgs] as const,
    )) as ToolResult;
    const ms = Math.round(performance.now() - t0);
    const content: ToolContent[] = [];
    let imageBytes = 0;
    let textChars = 0;
    for (const c of res.content ?? []) {
      if (c.type === "image" && c.data) {
        const bytes = Buffer.from(c.data, "base64");
        const file = path.join(out, `${agent}-${String(++seq).padStart(5, "0")}-${name}.png`);
        await writeFile(file, bytes);
        imageBytes += bytes.length;
        content.push({ type: "image", text: file });
      } else {
        textChars += c.text?.length ?? 0;
        content.push(c);
      }
    }
    await appendFile(
      log,
      JSON.stringify({ t: new Date().toISOString(), agent, name, args: toolArgs, ms, isError: Boolean(res.isError), imageBytes, textChars }) + "\n",
    );
    return { content, isError: Boolean(res.isError) };
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (url.pathname === "/call" && req.method === "POST") {
          const body = (await req.json()) as { name: string; args?: Record<string, unknown>; agent?: string };
          return Response.json(await inTurn(() => callTool(body.name, body.args ?? {}, body.agent ?? "anon")));
        }
        if (url.pathname === "/tools") {
          return Response.json(
            await page.evaluate(() => (window as unknown as { sleap: { automation: { tools: () => unknown } } }).sleap.automation.tools()),
          );
        }
        if (url.pathname === "/save" && req.method === "POST") {
          const { file } = (await req.json()) as { file: string };
          const saved = await inTurn(async () => {
            const [download] = await Promise.all([page.waitForEvent("download", { timeout: 300_000 }), page.keyboard.press("Control+s")]);
            await download.saveAs(path.resolve(file));
            return path.resolve(file);
          });
          return Response.json({ saved });
        }
        if (url.pathname === "/stop") {
          setTimeout(async () => {
            await browser.close();
            server.stop(true);
            process.exit(0);
          }, 50);
          return Response.json({ stopping: true });
        }
        return new Response("not found", { status: 404 });
      } catch (e) {
        return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
      }
    },
  });
  console.error(`[bridge] serving on http://127.0.0.1:${server.port} (pictures in ${out}, log ${log})`);
}

async function post(port: string, route: string, body?: unknown): Promise<unknown> {
  const r = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return r.json();
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const port = flag(rest, "port", process.env.SLEAP_BRIDGE_PORT ?? "9750")!;
  const pos = positional(rest);
  if (cmd === "serve") return serve(rest);
  if (cmd === "call") {
    const [name, json] = pos;
    if (!name) throw new Error("call needs a tool name");
    const res = (await post(port, "/call", {
      name,
      args: json ? JSON.parse(json) : {},
      agent: flag(rest, "agent", process.env.SLEAP_BRIDGE_AGENT ?? "anon"),
    })) as { content?: ToolContent[]; isError?: boolean; error?: string };
    if (res.error) throw new Error(res.error);
    for (const c of res.content ?? []) console.log(c.type === "image" ? `IMAGE: ${c.text}` : c.text);
    if (res.isError) process.exitCode = 1;
    return;
  }
  if (cmd === "dump") {
    // Every frame that has instances, as get_frame reports them (frame pixels).
    const text = async (name: string, args: Record<string, unknown>) => {
      const r = (await post(port, "/call", { name, args, agent: "dump" })) as { content: ToolContent[]; isError?: boolean };
      if (r.isError) throw new Error(r.content.map((c) => c.text).join(" "));
      return JSON.parse(r.content.find((c) => c.type === "text")!.text!);
    };
    const session = await text("get_session", {});
    const frames: unknown[] = [];
    for (const v of session.videos as { video: number; frames: number }[]) {
      for (let f = 0; f < v.frames; f++) {
        const fr = await text("get_frame", { video: v.video, frame: f });
        if (fr.instances.length || fr.negative) frames.push(fr);
      }
    }
    await writeFile(path.resolve(pos[0]), JSON.stringify({ project: session.project, skeleton: session.skeleton, frames }, null, 1));
    return void console.log(JSON.stringify({ dumped: frames.length, file: path.resolve(pos[0]) }));
  }
  if (cmd === "tools") return void console.log(JSON.stringify(await post(port, "/tools"), null, 2));
  if (cmd === "save") return void console.log(JSON.stringify(await post(port, "/save", { file: pos[0] })));
  if (cmd === "stop") return void console.log(JSON.stringify(await post(port, "/stop", {})));
  console.error("usage: ai-connector-bridge.ts serve|call|tools|save|dump|stop (see the header comment)");
  process.exitCode = 2;
}

main().catch((e) => {
  console.error(String((e as Error)?.message ?? e));
  process.exit(1);
});
