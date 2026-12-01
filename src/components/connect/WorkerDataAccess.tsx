/**
 * Connect window §4b.5 — the Data access tab: the worker's configured
 * mounts (read-only, from `fs.mounts`) and this worker's remembered
 * local↔worker path rules (Locate-on-worker overrides), with Clear. No
 * mapping editor — rules are only ever created by browsing elsewhere
 * ("Locate on worker…", connectStore's `addPathRule`).
 */
import { useEffect, useState } from "react";
import { FolderSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RemoteFileBrowser } from "@/components/dialogs/RemoteFileBrowser";
import type { Mount } from "@/lib/protocolV1/client";
import { isWorkerPath, type PathMapping } from "@/lib/pathMappings";
import { useConnectStore } from "@/stores/connectStore";

// Stable empty-array fallback — a fresh `[]` literal on every selector call
// would give zustand's useSyncExternalStore a "changed" snapshot on every
// render (it's a new reference each time) and loop forever.
const NO_PATH_RULES: PathMapping[] = [];

export interface WorkerDataAccessProps {
  workerId: string;
  /** Bumped by the Connect window's Refresh to re-fetch the mounts. */
  refreshToken?: number;
}

export function WorkerDataAccess({ workerId, refreshToken = 0 }: WorkerDataAccessProps) {
  const clientFor = useConnectStore((s) => s.clientFor);
  const clearPathRule = useConnectStore((s) => s.clearPathRule);
  // A reactive selector rather than the non-hook `pathRulesFor` helper
  // (which just reads a snapshot) — Clear needs this list to re-render.
  const pathRules = useConnectStore(
    (s) => s.pairedWorkers.find((w) => w.nodeId === workerId)?.pathRules ?? NO_PATH_RULES,
  );

  const [mounts, setMounts] = useState<Mount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setMounts([]);
    setError(null);
    void (async () => {
      try {
        const client = await clientFor(workerId);
        const result = await client.fsMounts();
        if (!cancelled) setMounts(result);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workerId, clientFor, refreshToken]);

  return (
    <div className="space-y-5 max-w-xl">
      <RemoteFileBrowser
        open={browsing}
        onClose={() => setBrowsing(false)}
        mode="browse"
        workerId={workerId}
        mounts={mounts.map((m) => m.path)}
        mountLabels={Object.fromEntries(mounts.filter((m) => m.label).map((m) => [m.path, m.label!]))}
      />
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
            Folders this worker shares (where it was started, plus subfolders)
          </p>
          <Button
            size="xs"
            variant="outline"
            className="ml-auto h-6 text-[11px]"
            disabled={loading || mounts.length === 0}
            onClick={() => setBrowsing(true)}
          >
            <FolderSearch className="h-3.5 w-3.5" />
            Browse files
          </Button>
        </div>
        <p className="text-[10px] text-muted-foreground">
          To share another folder on this worker, run{" "}
          <code className="bg-black/30 px-1 py-0.5 rounded font-mono">
            uvx --from &quot;sleap-connect&gt;=0.1.0a0&quot; sleap-connect add-folder /path/to/folder
          </code>{" "}
          on the worker.
        </p>
        {error && <p className="text-[11px] text-red-400">{error}</p>}
        {loading ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : mounts.length === 0 ? (
          <p className="text-xs text-muted-foreground">No mounts configured.</p>
        ) : (
          <div className="space-y-1">
            {mounts.map((m) => (
              <div
                key={m.path}
                className="flex items-center gap-3 px-2.5 py-1.5 border border-border rounded-md bg-zinc-800/50 font-mono text-xs"
              >
                <span className="truncate">{m.path}</span>
                {m.label && <span className="text-muted-foreground shrink-0">{m.label}</span>}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
          Remembered locations — learned when you use &quot;Locate on worker…&quot;
        </p>
        {pathRules.length === 0 ? (
          <p className="text-xs text-muted-foreground">None yet.</p>
        ) : (
          <div className="space-y-1">
            {pathRules.map((rule, i) => (
              <div
                key={`${i}:${rule.local}`}
                className="flex items-center gap-2 px-2.5 py-1.5 border border-border rounded-md bg-zinc-800/50 text-xs"
              >
                {/* Both sides on their own wrapping line: a single truncated
                    "local → worker" line hid the worker side entirely. */}
                <div className="min-w-0 flex-1 space-y-0.5 font-mono text-[11px]">
                  <div className="flex gap-2">
                    <span className="w-16 shrink-0 font-sans text-[10px] text-muted-foreground">This computer</span>
                    <span className="break-all">{rule.local}</span>
                  </div>
                  <div className="flex gap-2">
                    <span className="w-16 shrink-0 font-sans text-[10px] text-muted-foreground">Worker</span>
                    <span className="break-all">{rule.worker}</span>
                  </div>
                  {!loading && !error && !isWorkerPath(rule.worker, mounts.map((m) => m.path)) && (
                    <p
                      className="font-sans text-[10px] text-amber-400"
                      title="Videos there still work. Labels, configs or models there will be refused by the worker."
                    >
                      Not in a shared folder: fine for videos; labels, configs or models there are refused.
                    </p>
                  )}
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  className="ml-auto h-6 text-[10px] shrink-0"
                  onClick={() => clearPathRule(workerId, rule.local)}
                >
                  Clear
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
