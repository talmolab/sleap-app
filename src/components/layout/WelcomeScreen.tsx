/**
 * Welcome screen shown when no project is loaded (#132).
 *
 * Centered responsive flex column with the SLEAP logo above a compact New/Open
 * card over a pure-CSS obsidian aurora backdrop, so the logo scales gracefully
 * on short or split-screen windows without colliding with the card.
 *
 * The whole screen is a drag-drop target: `.slp` projects open directly,
 * supported videos open straight into the viewer as an untitled project
 * (`openMedia.ts`; also the card's "Open Video…"), and unsupported files
 * surface a clear toast. When recoverable labels drafts exist, an "Unsaved
 * work" dropdown sits cleanly above the New/Open card (a single in-app
 * recovery surface for both browser OPFS and desktop crash drafts).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useFileIO } from "../../hooks/useFileIO";
import { useAppStore } from "../../stores/appStore";
import { useSlpFormatStore } from "../../stores/slpFormatStore";
import { useSleapShareStore } from "../../stores/sleapShareStore";
import { isTauri } from "@/lib/platform";
import { pickedFromFiles } from "@/lib/resolveVideos";
import { rejectUnsupportedWelcomeDrop } from "@/lib/windowDrop";
import { takeDroppedFolders } from "@/lib/droppedFolders";
import { openMediaAsProject, pickAndOpenMedia } from "@/lib/openMedia";
import { Button } from "@/components/ui/button";
import {
  Plus,
  FolderOpen,
  Cpu,
  Globe,
  ChevronDown,
  Cloud,
  Compass,
  Upload,
  Film,
} from "lucide-react";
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
import { RecentProjectsMenuItems } from "./RecentProjectsMenu";
import { WelcomeEnvironmentsPanel } from "./WelcomeEnvironmentsPanel";
import {
  UpdatePingDot,
  UpdatePill,
  useEnvironmentUpdateStatus,
} from "./UpdateIndicator";
import { cn } from "@/lib/utils";
import { CHECK_ENVIRONMENT_STEP } from "@/lib/tutorial/steps";
import { requestStartTutorial } from "@/lib/tutorial/startTutorial";

/**
 * Pure-CSS dark radial aurora backdrop echoing the obsidian + multi-hue
 * (purple / teal / orange / crimson / blue / lime) glow of the SLEAP splash
 * imagery without baking a fixed-position logo into a raster image.
 */
const WELCOME_BACKDROP_STYLE: React.CSSProperties = {
  backgroundColor: "#07080c",
  backgroundImage: [
    "radial-gradient(ellipse 40% 36% at 44% 34%, rgba(168, 85, 247, 0.22), transparent 72%)",
    "radial-gradient(ellipse 36% 32% at 57% 32%, rgba(16, 185, 129, 0.18), transparent 70%)",
    "radial-gradient(ellipse 38% 34% at 38% 46%, rgba(249, 115, 22, 0.18), transparent 72%)",
    "radial-gradient(ellipse 36% 34% at 62% 45%, rgba(225, 29, 72, 0.20), transparent 70%)",
    "radial-gradient(ellipse 36% 30% at 58% 54%, rgba(59, 130, 246, 0.16), transparent 72%)",
    "radial-gradient(ellipse 30% 26% at 42% 55%, rgba(132, 204, 22, 0.12), transparent 70%)",
  ].join(", "),
};

/** Tighter multi-hue aura anchored directly behind the responsive DOM logo. */
const LOGO_AURA_STYLE: React.CSSProperties = {
  backgroundImage: [
    "radial-gradient(circle at 28% 24%, rgba(168, 85, 247, 0.55), transparent 58%)",
    "radial-gradient(circle at 72% 24%, rgba(16, 185, 129, 0.45), transparent 56%)",
    "radial-gradient(circle at 18% 54%, rgba(249, 115, 22, 0.48), transparent 56%)",
    "radial-gradient(circle at 82% 56%, rgba(225, 29, 72, 0.50), transparent 56%)",
    "radial-gradient(circle at 70% 80%, rgba(59, 130, 246, 0.42), transparent 56%)",
    "radial-gradient(circle at 28% 80%, rgba(132, 204, 22, 0.34), transparent 56%)",
  ].join(", "),
};

function hasDraggedFiles(e: React.DragEvent): boolean {
  const dt = e.dataTransfer;
  if (!dt) return false;
  if (Array.from(dt.types ?? []).includes("Files")) return true;
  return (dt.files?.length ?? 0) > 0;
}

export function WelcomeScreen() {
  const { openProject, openFromDrop, loading, error } = useFileIO();
  const [drafts, setDrafts] = useState<RecoverableDraft[]>([]);
  const [showEnvironments, setShowEnvironments] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragDepthRef = useRef(0);

  const welcomeEnvironmentRequestSeq = useSlpFormatStore(
    (s) => s.welcomeEnvironmentRequestSeq,
  );
  useEffect(() => {
    if (isTauri && welcomeEnvironmentRequestSeq > 0) {
      setShowEnvironments(true);
    }
  }, [welcomeEnvironmentRequestSeq]);
  const openConnect = useCallback(
    () => useAppStore.getState().setConnectWindowOpen(true),
    [],
  );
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
  const windowDragActive = useAppStore((s) => s.windowDragActive);
  const newProjectDialogOpen = useAppStore((s) => s.newProjectDialogOpen);
  const {
    available: environmentUpdateAvailable,
    title: environmentUpdateTitle,
    label: environmentUpdateLabel,
    onDismiss: dismissEnvironmentUpdate,
  } = useEnvironmentUpdateStatus();

  const environmentDrawerOpen =
    isTauri && (showEnvironments || tutorialOnEnvironmentStep);
  const showDropOverlay =
    (isDraggingOver || windowDragActive) && !newProjectDialogOpen;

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

  // Browser safety net: reset drag-over state if the drag leaves the document
  // itself, drops elsewhere, ends, or the window loses focus so the overlay
  // never sticks. Checking `e.target` prevents a bubbling child `dragleave`
  // (where WebKit/happy-dom report `relatedTarget === null`) from clobbering
  // `dragDepthRef` mid-hover.
  useEffect(() => {
    if (isTauri) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setIsDraggingOver(false);
    };
    const onWindowLeave = (e: DragEvent) => {
      if (
        !e.relatedTarget &&
        (e.target === document || e.target === document.documentElement)
      ) {
        clearDrag();
      }
    };
    window.addEventListener("dragleave", onWindowLeave);
    window.addEventListener("drop", clearDrag);
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("blur", clearDrag);
    return () => {
      window.removeEventListener("dragleave", onWindowLeave);
      window.removeEventListener("drop", clearDrag);
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("blur", clearDrag);
    };
  }, []);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    if (dragDepthRef.current === 0) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingOver(false);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (hasDraggedFiles(e)) {
      e.dataTransfer.dropEffect = "copy";
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDraggingOver(false);
      // A dropped folder stands for the images inside it; its entries must be
      // taken now, before the DataTransfer is emptied after this handler.
      const folders = takeDroppedFolders(e.dataTransfer);
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;

      const slp = dropped.find((f) => f.name.toLowerCase().endsWith(".slp"));
      if (slp) {
        openFromDrop(slp);
        return;
      }

      const route = (files: File[]) => {
        // A video (or images, or a folder of them) opens straight away as an
        // untitled project (no dialog). The New Project button keeps the
        // guided flow for choosing a skeleton.
        const videos = pickedFromFiles(files);
        if (videos.length > 0) {
          void openMediaAsProject(files);
          return;
        }
        rejectUnsupportedWelcomeDrop(dropped.map((f) => f.name));
      };
      if (folders) void folders.catch(() => dropped).then(route);
      else route(dropped);
    },
    [openFromDrop],
  );

  const openVideo = useCallback(() => {
    void pickAndOpenMedia().catch((err) =>
      console.error("Failed to open video:", err),
    );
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
      data-testid="welcome-screen"
      className="flex-1 flex flex-col items-center justify-center relative overflow-hidden px-4 py-4 gap-[clamp(16px,4vh,36px)]"
      style={WELCOME_BACKDROP_STYLE}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {/* Desktop-only Environment toggle; hidden while the drawer is open so
          the z-30 corner button never floats over the open z-20 drawer. Top
          right, because toasts stack in the bottom-right corner and would
          cover it. */}
      {isTauri && !environmentDrawerOpen && (
        <Button
          onClick={() => setShowEnvironments(true)}
          variant="ghost"
          size="sm"
          className={cn(
            "absolute top-3 right-3 z-30 bg-card/80 backdrop-blur-sm hover:bg-card",
            environmentUpdateAvailable && "ring-1 ring-orange-500/60",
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
      )}

      {environmentDrawerOpen && (
        <WelcomeEnvironmentsPanel
          onClose={() => setShowEnvironments(false)}
        />
      )}

      {/* Drag-over highlight overlay for browser drag events and desktop
          Tauri onDragDropEvent hover. pointer-events-none so it never
          intercepts the drop itself. */}
      {showDropOverlay && (
        <div
          data-testid="welcome-drop-overlay"
          className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-primary/80 bg-background/75 backdrop-blur-sm"
        >
          <div className="flex flex-col items-center gap-2 rounded-xl border border-primary/30 bg-card/85 px-6 py-4 text-center shadow-xl">
            <Upload className="h-6 w-6 text-primary" />
            <span className="text-base font-medium text-foreground">
              Drop a .slp project, video or image folder to get started
            </span>
            <span className="text-xs text-muted-foreground">
              Opens .slp projects directly, or your video in a new untitled
              project
            </span>
          </div>
        </div>
      )}

      {/* Responsive DOM SLEAP logo — scales smoothly with viewport height so it
          never overlaps the action card on short or split-screen windows. */}
      <div className="relative z-10 flex items-center justify-center shrink-0">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -inset-12 rounded-full blur-3xl opacity-80"
          style={LOGO_AURA_STYLE}
        />
        <img
          src={`${import.meta.env.BASE_URL}icon.png`}
          alt="SLEAP"
          data-testid="welcome-logo"
          draggable={false}
          className="relative h-[clamp(80px,26vh,208px)] w-auto select-none drop-shadow-[0_14px_36px_rgba(0,0,0,0.65)]"
        />
      </div>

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
            stays dead-center under the SLEAP logo. */}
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
                <RecentProjectsMenuItems />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {/* Quick look: open a video (or several) with no project — lands in
              the viewer as an untitled project, no dialog. Spans both columns
              so New Project / Open Project keep their centering. */}
          <Button
            onClick={openVideo}
            disabled={loading}
            variant="ghost"
            size="sm"
            className="col-span-2 text-muted-foreground hover:text-foreground"
            data-testid="welcome-open-video"
          >
            <Film className="h-4 w-4" />
            Open Video…
          </Button>
        </div>

        <p className="text-xs text-muted-foreground/80">
          Drag &amp; drop a .slp project or video anywhere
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
      </div>
    </div>
  );
}
