/**
 * Right-docked Environments panel for the Welcome screen (no project loaded
 * yet). Deliberately mirrors the "Environment" section's markup in the real
 * sidebar (see the Sidebar component in AppShell.tsx) — same header height,
 * label style, and close-button styling — so it doesn't read as a different
 * surface once a project is open and the same panel lives in the sidebar.
 *
 * Inlines the Refresh action directly into this single header bar and passes
 * `hideRefreshBar` to `EnvironmentPanel` so "Environment" and a second toolbar
 * are never duplicated below the header.
 */

import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isTauri } from "@/lib/platform";
import { useEnvironmentStore } from "@/stores/environmentStore";
import {
  EnvironmentPanel,
  EnvironmentPreferencesLink,
} from "../panels/EnvironmentPanel";
import { PanelCloseButton } from "./PanelCloseButton";

interface WelcomeEnvironmentsPanelProps {
  onClose: () => void;
}

export function WelcomeEnvironmentsPanel({
  onClose,
}: WelcomeEnvironmentsPanelProps) {
  const refresh = useEnvironmentStore((s) => s.refresh);
  const isDetecting = useEnvironmentStore(
    (s) => s.detectionStatus === "checking",
  );

  return (
    <div
      data-testid="welcome-environments-panel"
      className="absolute top-0 right-0 z-20 h-full flex flex-col bg-card border-l border-border shadow-xl"
      style={{ width: 320 }}
    >
      {/* Section header — same height/label style as Sidebar's panel header,
          with Preferences and Refresh inlined beside Close. */}
      <div className="flex items-center gap-1 h-9 pl-2 pr-1.5 border-b border-border shrink-0">
        <span className="flex-1 min-w-0 text-sm font-medium text-foreground tracking-wide truncate">
          Environment
        </span>
        {isTauri && <EnvironmentPreferencesLink />}
        {isTauri && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground shrink-0"
            onClick={refresh}
            disabled={isDetecting}
            title="Refresh environment detection"
            aria-label="Refresh environment detection"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", isDetecting && "animate-spin")}
            />
          </Button>
        )}
        <PanelCloseButton onClick={onClose} label="Close Environment panel" />
      </div>
      {/* Section body */}
      <div className="flex-1 overflow-auto p-2 min-h-0">
        <EnvironmentPanel hideRefreshBar />
      </div>
    </div>
  );
}
