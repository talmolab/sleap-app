/**
 * Welcome screen shown when no project is loaded (#132).
 *
 * A compact New/Open panel anchored bottom-center over the background imagery.
 * The whole screen is a drag-drop target for .slp files. When recoverable labels
 * drafts exist, an "Unsaved work" dropdown above the New/Open panel lists them
 — a single in-app recovery surface for BOTH runtimes (browser OPFS fast-
 * save + desktop on-disk crash draft). Recovery is always a USER click here, never
 * an automatic pop-up, so it can't double-fire and is trivially escapable.
 */

import { useCallback, useEffect, useState } from "react";
import { useFileIO } from "../../hooks/useFileIO";
import { useAppStore } from "../../stores/appStore";
import { useSlpFormatStore } from "../../stores/slpFormatStore";
import { useSleapShareStore } from "../../stores/sleapShareStore";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Plus, FolderOpen, Cpu, Globe, ChevronDown, Cloud, Compass } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  loadRecoverableDrafts,
  type RecoverableDraft,
} from "@/lib/recoverableDrafts";
import { UnsavedWorkDropdown } from "./UnsavedWork";
import { WelcomeEnvironmentsPanel } from "./WelcomeEnvironmentsPanel";
import { UpdatePingDot, UpdatePill, useEnvironmentUpdateStatus } from "./UpdateIndicator";
import { cn } from "@/lib/utils";
import { CHECK_ENVIRONMENT_STEP } from "@/lib/tutorial/steps";
import { requestStartTutorial } from "@/lib/tutorial/startTutorial";

export function WelcomeScreen() {
  const { openProject, openFromDrop, loading, error } = useFileIO();
  const [drafts, setDrafts] = useState<RecoverableDraft[]>([]);
  const [showEnvironments, setShowEnvironments] = useState(false);
  const welcomeEnvironmentRequestSeq = useSlpFormatStore(
    (s) => s.welcomeEnvironmentRequestSeq,
  );
  useEffect(() => {
    if (welcomeEnvironmentRequestSeq > 0) {
      setShowEnvironments(true);
    }
  }, [welcomeEnvironmentRequestSeq]);
  const openConnect = useCallback(() => useAppStore.getState().setConnectWindowOpen(true), []);
  const openFromShare = useCallback(
    () => useSleapShareStore.getState().setOpenFromShareDialogOpen(true),
    [],
  );
  // The tutorial's environment check runs before any project (and so any
  // sidebar) exists — this is the only Environment panel there is to point at.
  const tutorialOnEnvironmentStep = useAppStore(
    (s) =>
      s.tutorialActive &&
      s.tutorialSteps[s.tutorialStepIndex]?.id === CHECK_ENVIRONMENT_STEP.id,
  );
  const tutorialActive = useAppStore((s) => s.tutorialActive);
  const showLabelingHints = useAppStore((s) => s.showLabelingHints);
  const {
    available: environmentUpdateAvailable,
    title: environmentUpdateTitle,
    label: environmentUpdateLabel,
    onDismiss: dismissEnvironmentUpdate,
  } = useEnvironmentUpdateStatus();

  // Discover recoverable drafts on mount — both runtimes (browser OPFS + desktop
  // disk), normalized. Idempotent (a StrictMode double-invoke just re-lists).
  useEffect(() => {
    let alive = true;
    loadRecoverableDrafts()
      .then((entries) => {
        if (alive) setDrafts(entries);
      })
      .catch(() => {
        /* discovery unavailable (e.g. private mode) — nothing to offer */
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      if (file && file.name.endsWith(".slp")) {
        openFromDrop(file);
      }
    },
    [openFromDrop]
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const onDiscard = useCallback(async (entry: RecoverableDraft) => {
    await entry.discard();
    setDrafts((ds) => ds.filter((d) => d.key !== entry.key));
  }, []);

  const onDiscardAll = useCallback(async () => {
    const all = drafts;
    await Promise.all(all.map((d) => d.discard()));
    setDrafts((ds) => ds.filter((d) => !all.includes(d)));
  }, [drafts]);

  return (
    <div
      // Anchor the panel to the bottom (items-end) with padding so it sits in
      // the lower viewport and never clips (>=20px from the edge), #132.
      className="flex-1 flex items-end justify-center relative pb-6"
      style={{
        backgroundImage: `url(${import.meta.env.BASE_URL}background.jpg)`,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
    >
      <Button
        onClick={() => setShowEnvironments((v) => !v)}
        variant="ghost"
        size="sm"
        className={cn(
          "absolute bottom-3 right-3 z-30 bg-card/80 backdrop-blur-sm hover:bg-card",
          environmentUpdateAvailable && "ring-1 ring-orange-500/60"
        )}
      >
        <span className="relative flex items-center">
          <Cpu className="h-4 w-4" />
          {environmentUpdateAvailable && (
            <UpdatePingDot className="-top-0.5 -right-0.5" />
          )}
        </span>
        Environment
        {environmentUpdateAvailable && (
          <UpdatePill
            title={environmentUpdateTitle}
            onDismiss={dismissEnvironmentUpdate}
          >
            {environmentUpdateLabel}
          </UpdatePill>
        )}
      </Button>

      {(showEnvironments || tutorialOnEnvironmentStep) && (
        <WelcomeEnvironmentsPanel onClose={() => setShowEnvironments(false)} />
      )}

      <div className="relative z-10 flex flex-col items-center gap-2">
        {error && (
          <div className="max-w-sm text-center text-sm text-destructive bg-destructive/10 px-3 py-2 rounded-md border border-destructive/20">
            {error}
          </div>
        )}

        {drafts.length > 0 && (
          <UnsavedWorkDropdown
            drafts={drafts}
            loading={loading}
            onDiscard={onDiscard}
            onDiscardAll={onDiscardAll}
          />
        )}

        {/* Compact popup: New + Open (with a Share/Connect dropdown), in two
            equal columns so New Project matches the whole split button and
            stays dead-center under the SLEAP logo in background.jpg. */}
        <div
          data-testid="welcome-main-card"
          className="grid grid-cols-2 items-center gap-3 rounded-xl border border-border bg-card/95 backdrop-blur-sm px-4 py-3 shadow-lg"
        >
          <Button
            onClick={() => useAppStore.getState().setNewProjectDialogOpen(true)}
            size="lg"
            data-tutorial="new-project-button"
          >
            <Plus className="h-4 w-4" />
            New Project
          </Button>
          {/* Split button: Open Project + its own chevron, whose menu offers
              SLEAP Share and Connect (no project needed). The menu renders in a
              portal, so opening it never resizes the card. */}
          <div className="flex items-center">
            <Button
              onClick={openProject}
              disabled={loading}
              variant="outline"
              size="lg"
              className="flex-1 rounded-r-none dark:border-white/20"
            >
              <FolderOpen className="h-4 w-4" />
              {loading ? "Loading..." : "Open Project"}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="lg"
                  className="rounded-l-none border-l-0 w-7 px-0 has-[>svg]:px-0 dark:border-white/20"
                  aria-label="More ways to start"
                >
                  <ChevronDown className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-0">
                <DropdownMenuItem onSelect={openFromShare}>
                  <Cloud className="h-4 w-4" />
                  Open from SLEAP Share / URL…
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={openConnect}>
                  <Globe className="h-4 w-4" />
                  Connect…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <p className="text-xs text-muted-foreground/80">
          Drag &amp; drop a .slp file anywhere
        </p>

        {/* Lightweight entry point for the full interactive walkthrough (also in
            Help → Start Tutorial). Kept rendered when active (disabled) so the
            anchored card never shifts while TutorialOverlay measures it. */}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={tutorialActive}
          data-testid="welcome-tutorial-button"
          onClick={() => void requestStartTutorial()}
          className="mt-1 h-7 gap-1.5 rounded-full border border-border/60 bg-card/70 px-3 text-xs text-muted-foreground backdrop-blur-sm hover:bg-card hover:text-foreground"
        >
          <Compass className="h-3.5 w-3.5 text-primary" />
          <span>New to SLEAP? Start the guided tutorial</span>
        </Button>

        {/* Persistent contextual-hints toggle — same setting as
            Help > Show Hints During Labeling, kept clearly separate from the
            guided tutorial above. */}
        <label className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground/80">
          <Checkbox
            className="h-3.5 w-3.5"
            checked={showLabelingHints}
            onCheckedChange={(checked) =>
              useAppStore.getState().set("showLabelingHints", checked === true)
            }
          />
          Show labeling hints
        </label>
        <p className="text-xs text-muted-foreground/60">
          See all of them anytime under Help → Labeling Tips
        </p>
      </div>
    </div>
  );
}
