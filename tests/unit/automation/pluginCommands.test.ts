// Why: SLEAP's native commands live in its own Tauri plugin; invoked by their bare name they always fail, and the
// failure is only a console warning (the AI tool cache was never written).
import { describe, it, expect, vi } from "../../bun-test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const core = { ...(await import("@tauri-apps/api/core")) };
const calls: Array<[string, unknown]> = [];
vi.mock("@tauri-apps/api/core", () => ({
  ...core,
  invoke: async (cmd: string, args: unknown) => void calls.push([cmd, args]),
}));

const ROOT = join(import.meta.dir, "../../..");
const FILES = [
  ...readdirSync(join(ROOT, "src/automation"), { recursive: true }).map((f) => join("src/automation", String(f))),
  "src/stores/aiConnectorStore.ts",
  "src/stores/aiChangeStore.ts",
  "src/components/dialogs/ConnectAiAppDialog.tsx",
].filter((f) => /\.tsx?$/.test(f));

/** The first argument of every `invoke(…)` / `invoke<T>(…)` call in `source`. */
const invoked = (source: string) => [...source.matchAll(/\binvoke(?:<[^()]*>)?\(\s*([^\s,)]+)/g)].map((m) => m[1]);

describe("plugin commands", () => {
  it("are invoked only through sleapCmd", () => {
    expect(invoked('invoke("x", {}); invoke<A<B>>(\n  "y"); invoke(sleapCmd("z"))')).toEqual(['"x"', '"y"', 'sleapCmd("z"']);
    const found = FILES.flatMap((f) => invoked(readFileSync(join(ROOT, f), "utf8")).map((arg) => ({ f, arg })));
    expect(found.length).toBeGreaterThan(3);
    expect(found.filter(({ arg }) => !arg.startsWith("sleapCmd("))).toEqual([]);
  });

  it("writeToolCache reaches the plugin", async () => {
    const { writeToolCache, toolCache } = await import("@/automation/mcpServer");
    await writeToolCache();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("plugin:sleap|mcp_write_tool_cache");
    expect(JSON.parse((calls[0][1] as { json: string }).json)).toEqual(JSON.parse(JSON.stringify(toolCache())));
  });
});
