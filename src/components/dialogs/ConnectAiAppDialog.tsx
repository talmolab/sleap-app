/**
 * "Connect an AI agent": pick the AI agent, then see only its one-click setup
 * (see src/lib/aiAppSetup.ts). Every app runs the same local helper,
 * ~/.sleap/app/bin/sleap-mcp, so nothing here contains a token.
 *
 * Editing another app's config file only happens after the user confirms,
 * with a backup, and only the "sleap" entry changes. Reads and writes go
 * through native commands: the WebView's fs scope can't reach those files.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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

type ConfigApp = "claude-desktop" | "codex";

/**
 * Add (or update) SLEAP's entry in another app's config file: show what
 * changes and where, back the file up, then write it. Every outcome shows a
 * message, so a click never looks like it did nothing.
 */
export async function editConfigFile(opts: {
  app: ConfigApp;
  name: string;
  merge: (before: string) => ConfigEdit;
  shown: string;
  after: string;
}): Promise<void> {
  let cfg: { path: string; exists: boolean; contents: string };
  try {
    cfg = await invokeCmd("mcp_read_app_config", { app: opts.app });
  } catch (e) {
    toast.error(`Couldn't read ${opts.name}'s config: ${message(e)}`);
    return;
  }
  let edit: ConfigEdit;
  try {
    edit = opts.merge(cfg.contents);
  } catch (e) {
    toast.error(`SLEAP didn't change ${cfg.path}: ${message(e)} Add the entry by hand instead.`);
    return;
  }
  if (edit.unchanged) {
    toast.success(`${opts.name} is already set up. ${opts.after}`);
    return;
  }
  const ok = await confirmDialog({
    title: `Add SLEAP to ${opts.name}?`,
    message:
      `SLEAP will ${edit.replaced ? "replace" : "add"} one entry, "sleap", in:\n${cfg.path}\n\n` +
      (cfg.exists
        ? `The file is backed up first, as:\n${cfg.path}.sleap.bak\n\nNothing else in it changes.\n\n`
        : "The file doesn't exist yet; SLEAP will create it.\n\n") +
      `The entry:\n${opts.shown}`,
    confirmLabel: edit.replaced ? "Replace" : "Add",
  });
  if (!ok) return;
  try {
    await invokeCmd("mcp_write_app_config", { app: opts.app, contents: edit.after });
    toast.success(`Added SLEAP to ${opts.name}. ${opts.after}`);
  } catch (e) {
    toast.error(`Couldn't write ${cfg.path}: ${message(e)}`);
  }
}

/** Save SLEAP.mcpb and open it: Claude Desktop shows its Install screen. */
async function installClaudeExtension(shimPath: string): Promise<void> {
  try {
    await invokeCmd("mcp_install_claude_extension", { data: Array.from(buildMcpb(shimPath, APP_VERSION)) });
    toast.info(
      'Claude Desktop should show an Install screen for SLEAP. Click Install, then start a new chat. If nothing opens, use "Add to config file".',
    );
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

function Hint({ children }: { children: ReactNode }) {
  return <p className="text-[11px] text-muted-foreground">{children}</p>;
}

const isLinux =
  typeof navigator !== "undefined" &&
  /Linux/i.test(navigator.platform || navigator.userAgent) &&
  !/Android/i.test(navigator.userAgent);

/** The AI agents the picker offers, in order. Claude Desktop has no Linux build. */
export const AI_APPS = [
  ...(isLinux ? [] : [{ id: "claude-desktop", label: "Claude Desktop" }]),
  { id: "cursor", label: "Cursor" },
  { id: "vscode", label: "VS Code (GitHub Copilot)" },
  { id: "codex", label: "Codex (CLI, IDE, ChatGPT app)" },
  { id: "claude-code", label: "Claude Code" },
  { id: "other", label: "Other AI agent" },
] as const;
type AiAppId = (typeof AI_APPS)[number]["id"];

const PICK_KEY = "sleap.connectAiApp.app";
function initialPick(): AiAppId {
  try {
    const saved = localStorage.getItem(PICK_KEY);
    if (saved && AI_APPS.some((a) => a.id === saved)) return saved as AiAppId;
  } catch {
    // storage unavailable: use the default
  }
  return AI_APPS[0].id;
}

function AppSetup({ app, shimPath }: { app: AiAppId; shimPath: string }) {
  const btn = "h-7 text-xs";
  switch (app) {
    case "claude-desktop":
      return (
        <>
          <Hint>Installs SLEAP as a Claude Desktop extension. Then start a new chat and ask about your project.</Hint>
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" className={btn} onClick={() => void installClaudeExtension(shimPath)}>
              Install extension
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={btn}
              onClick={() =>
                void editConfigFile({
                  app: "claude-desktop",
                  name: "Claude Desktop",
                  merge: (b) => mergeJsonConfig(b, shimPath),
                  shown: mcpServersSnippet(shimPath),
                  after: "Quit and reopen Claude Desktop to load it.",
                })
              }
            >
              Add to config file…
            </Button>
          </div>
        </>
      );
    case "cursor":
      return (
        <>
          <Hint>Cursor asks you to confirm, then SLEAP shows up in its MCP tools.</Hint>
          <Button size="sm" className={btn} onClick={() => void openLink(cursorDeeplink(shimPath), "Cursor")}>
            Open in Cursor
          </Button>
        </>
      );
    case "vscode":
      return (
        <>
          <Hint>For GitHub Copilot&apos;s agent mode. VS Code asks you to confirm.</Hint>
          <Button size="sm" className={btn} onClick={() => void openLink(vscodeDeeplink(shimPath), "VS Code")}>
            Open in VS Code
          </Button>
        </>
      );
    case "codex":
      return (
        <>
          <Hint>Works for the Codex CLI, its IDE extension and the ChatGPT desktop app.</Hint>
          <Button
            size="sm"
            className={btn}
            onClick={() =>
              void editConfigFile({
                app: "codex",
                name: "Codex",
                merge: (b) => mergeCodexToml(b, shimPath),
                shown: codexTable(shimPath),
                after: "Start a new Codex session to load it.",
              })
            }
          >
            Add to Codex config…
          </Button>
          <Hint>Or run:</Hint>
          <CopyBox text={codexCommand(shimPath)} label="the Codex command" />
        </>
      );
    case "claude-code":
      return (
        <>
          <Hint>Run this once in a terminal, then start a new Claude Code session.</Hint>
          <CopyBox text={claudeCodeCommand(shimPath)} label="the Claude Code command" />
        </>
      );
    case "other":
      return (
        <>
          <Hint>
            Gemini CLI, Zed, Windsurf, Cline, LM Studio, …: add a local (stdio) MCP server named &quot;sleap&quot; that
            runs:
          </Hint>
          <CopyBox text={shimPath} label="the command" />
          <Hint>Most agents take it in this form:</Hint>
          <CopyBox text={mcpServersSnippet(shimPath)} label="the config snippet" />
        </>
      );
  }
}

export function ConnectAiAppDialog() {
  const open = useAiConnectorStore((s) => s.connectOpen);
  const setOpen = useAiConnectorStore((s) => s.setConnectOpen);
  const status = useAiConnectorStore((s) => s.status);
  const shimPath = status?.shim_path ?? null;
  const [app, setApp] = useState<AiAppId>(initialPick);
  const pick = (v: string) => {
    setApp(v as AiAppId);
    try {
      localStorage.setItem(PICK_KEY, v);
    } catch {
      // not remembered; fine
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md" data-testid="connect-ai-app">
        <DialogHeader>
          <DialogTitle>Connect an AI agent</DialogTitle>
          <DialogDescription>Set it up once. It asks you before its first use.</DialogDescription>
        </DialogHeader>
        {!status?.running ? (
          <p className="text-xs text-muted-foreground">Turn on &quot;Allow AI agents to control SLEAP&quot; first.</p>
        ) : !shimPath ? (
          <p className="text-xs text-red-400">
            SLEAP couldn&apos;t set up its AI helper{status.shim_error ? `: ${status.shim_error}` : "."}
          </p>
        ) : (
          <div className="space-y-2.5 text-xs">
            <Select value={app} onValueChange={pick}>
              <SelectTrigger size="sm" className="w-full text-xs" aria-label="AI agent" data-testid="ai-app-picker">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AI_APPS.map((a) => (
                  <SelectItem key={a.id} value={a.id} className="text-xs">
                    {a.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="space-y-1.5" data-testid={`ai-app-${app}`}>
              <AppSetup app={app} shimPath={shimPath} />
            </div>
            <p className="pt-1 text-[10px] text-muted-foreground">
              ChatGPT on the web and claude.ai can&apos;t reach SLEAP: AI agents only connect from this computer.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
