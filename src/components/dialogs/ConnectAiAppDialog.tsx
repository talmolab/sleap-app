/**
 * "Connect an AI app": one row per AI app with the one-click setup it
 * supports (see src/lib/aiAppSetup.ts). Every app runs the same local helper,
 * ~/.sleap-app/bin/sleap-mcp, so nothing here contains a token.
 *
 * Editing another app's config file only happens after the user confirms,
 * with a backup, and only the "sleap" entry changes.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { confirmDialog } from "@/stores/confirmStore";
import { toast } from "@/lib/notify";
import { sleapCmd } from "@/lib/sleapPlugin";
import { APP_VERSION } from "@/lib/version";
import {
  buildMcpb,
  claudeCodeCommand,
  codexCommand,
  codexTable,
  cursorDeeplink,
  mcpServersSnippet,
  mergeCodexToml,
  mergeJsonConfig,
  vscodeDeeplink,
  type ConfigEdit,
} from "@/lib/aiAppSetup";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function invokeCmd<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(sleapCmd(cmd), args);
}

/** Where an AI app keeps its config. */
async function configPath(app: "claude-desktop" | "codex"): Promise<string> {
  const { homeDir, configDir, join } = await import("@tauri-apps/api/path");
  return app === "codex"
    ? join(await homeDir(), ".codex", "config.toml")
    : join(await configDir(), "Claude", "claude_desktop_config.json");
}

/**
 * Add (or update) SLEAP's entry in another app's config file: show what
 * changes and where, back the file up, then write it.
 */
async function editConfigFile(opts: {
  app: string;
  path: string;
  merge: (before: string) => ConfigEdit;
  shown: string;
  after: string;
}): Promise<void> {
  const fs = await import("@tauri-apps/plugin-fs");
  const { dirname } = await import("@tauri-apps/api/path");
  const exists = await fs.exists(opts.path);
  const before = exists ? await fs.readTextFile(opts.path) : "";
  let edit: ConfigEdit;
  try {
    edit = opts.merge(before);
  } catch (e) {
    toast.error(`SLEAP didn't change ${opts.path}: ${message(e)} Add the entry by hand instead.`);
    return;
  }
  if (edit.unchanged) {
    toast.success(`${opts.app} is already set up. ${opts.after}`);
    return;
  }
  const backup = `${opts.path}.sleap.bak`;
  const ok = await confirmDialog({
    title: `Add SLEAP to ${opts.app}?`,
    message:
      `SLEAP will ${edit.replaced ? "replace" : "add"} one entry, "sleap", in:\n${opts.path}\n\n` +
      (exists ? `The file is backed up first, as:\n${backup}\n\nNothing else in it changes.\n\n` : "The file doesn't exist yet; SLEAP will create it.\n\n") +
      `The entry:\n${opts.shown}`,
    confirmLabel: edit.replaced ? "Replace" : "Add",
  });
  if (!ok) return;
  try {
    if (exists) await fs.writeTextFile(backup, before);
    else await fs.mkdir(await dirname(opts.path), { recursive: true }).catch(() => {});
    await fs.writeTextFile(opts.path, edit.after);
    toast.success(`Added SLEAP to ${opts.app}. ${opts.after}`);
  } catch (e) {
    toast.error(`Couldn't write ${opts.path}: ${message(e)}`);
  }
}

/** Save SLEAP.mcpb and open it: Claude Desktop shows its Install screen. */
async function installClaudeExtension(shimPath: string): Promise<void> {
  try {
    const fs = await import("@tauri-apps/plugin-fs");
    const { homeDir, join } = await import("@tauri-apps/api/path");
    const path = await join(await homeDir(), ".sleap-app", "SLEAP.mcpb");
    await fs.writeFile(path, buildMcpb(shimPath, APP_VERSION));
    await invokeCmd("open_in_default_app", { path });
    toast.info("Claude Desktop should show an Install screen for SLEAP. If nothing opens, use \"Add to config file\".");
  } catch (e) {
    toast.error(`Couldn't open the Claude Desktop extension: ${message(e)}`);
  }
}

async function openLink(link: string, app: string): Promise<void> {
  try {
    await invokeCmd("mcp_open_install_link", { link });
    toast.info(`${app} should ask you to install SLEAP. If nothing opens, is ${app} installed?`);
  } catch (e) {
    toast.error(message(e));
  }
}

function CopyBox({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="flex items-start gap-1">
      <code className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all rounded bg-muted px-1.5 py-1 font-mono text-[10px]">
        {text}
      </code>
      <Button
        size="icon"
        variant="ghost"
        className="h-6 w-6 shrink-0"
        title="Copy"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(text);
          setCopied(true);
        }}
      >
        {copied ? <Check className="h-3 w-3 text-green-500" /> : <Copy className="h-3 w-3" />}
      </Button>
    </div>
  );
}

function Row({ name, note, children }: { name: string; note?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5 border-b border-border py-2.5 last:border-b-0" data-testid={`ai-app-${name}`}>
      <div className="flex items-baseline gap-2">
        <span className="text-sm font-medium">{name}</span>
        {note && <span className="text-[11px] text-muted-foreground">{note}</span>}
      </div>
      {children}
    </div>
  );
}

const isLinux = typeof navigator !== "undefined" && /Linux/i.test(navigator.platform || navigator.userAgent) && !/Android/i.test(navigator.userAgent);

export function ConnectAiAppDialog() {
  const open = useAiConnectorStore((s) => s.connectOpen);
  const setOpen = useAiConnectorStore((s) => s.setConnectOpen);
  const status = useAiConnectorStore((s) => s.status);
  const shimPath = status?.shim_path ?? null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" data-testid="connect-ai-app">
        <DialogHeader>
          <DialogTitle>Connect an AI app</DialogTitle>
          <DialogDescription>
            Set up an AI app on this computer once; it reaches SLEAP whenever SLEAP is open with &quot;Allow AI apps to
            control SLEAP&quot; on. Each app asks you before its first use.
          </DialogDescription>
        </DialogHeader>
        {!status?.running ? (
          <p className="text-xs text-muted-foreground">Turn on &quot;Allow AI apps to control SLEAP&quot; first.</p>
        ) : !shimPath ? (
          <p className="text-xs text-red-400">
            SLEAP couldn&apos;t set up its AI helper{status.shim_error ? `: ${status.shim_error}` : "."}
          </p>
        ) : (
          <div className="text-xs">
            {!isLinux && (
              <Row name="Claude Desktop">
                <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" className="h-7 text-xs" onClick={() => void installClaudeExtension(shimPath)}>
                    Install extension
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={async () =>
                      editConfigFile({
                        app: "Claude Desktop",
                        path: await configPath("claude-desktop"),
                        merge: (b) => mergeJsonConfig(b, shimPath),
                        shown: mcpServersSnippet(shimPath),
                        after: "Quit and reopen Claude Desktop to load it.",
                      })
                    }
                  >
                    Add to config file…
                  </Button>
                </div>
              </Row>
            )}
            <Row name="Cursor">
              <Button size="sm" className="h-7 text-xs" onClick={() => void openLink(cursorDeeplink(shimPath), "Cursor")}>
                Open in Cursor
              </Button>
            </Row>
            <Row name="VS Code" note="GitHub Copilot agent mode">
              <Button size="sm" className="h-7 text-xs" onClick={() => void openLink(vscodeDeeplink(shimPath), "VS Code")}>
                Open in VS Code
              </Button>
            </Row>
            <Row name="Codex" note="Codex CLI, IDE extension and the ChatGPT desktop app">
              <Button
                size="sm"
                className="h-7 text-xs"
                onClick={async () =>
                  editConfigFile({
                    app: "Codex",
                    path: await configPath("codex"),
                    merge: (b) => mergeCodexToml(b, shimPath),
                    shown: codexTable(shimPath),
                    after: "Start a new Codex session to load it.",
                  })
                }
              >
                Add to Codex config…
              </Button>
              <p className="text-[11px] text-muted-foreground">Or run:</p>
              <CopyBox text={codexCommand(shimPath)} label="the Codex command" />
            </Row>
            <Row name="Claude Code" note="run once in a terminal">
              <CopyBox text={claudeCodeCommand(shimPath)} label="the Claude Code command" />
            </Row>
            <Row name="Other AI apps" note="Gemini CLI, Zed, Windsurf, Cline, LM Studio, …">
              <p className="text-[11px] text-muted-foreground">
                Add a local (stdio) MCP server named &quot;sleap&quot; that runs this command:
              </p>
              <CopyBox text={shimPath} label="the command" />
              <p className="text-[11px] text-muted-foreground">Most apps take it in this form:</p>
              <CopyBox text={mcpServersSnippet(shimPath)} label="the config snippet" />
            </Row>
            <p className="pt-2 text-[11px] text-muted-foreground">
              ChatGPT on the web and claude.ai can&apos;t reach SLEAP: AI apps only connect from this computer.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
