/**
 * New Project dialog (#138).
 *
 * A light guided flow launched from File > New Project (and Cmd+N): pick a
 * skeleton template (or start empty) and optionally add one or more videos,
 * then "Create Project" lands you in the editor ready to label. Save As is a
 * separate step (File > Save As). Reuses the existing skeleton-template command
 * and the standalone-video pickers (#138 PR-A), so it adds little new logic.
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "../../stores/appStore";
import { useNewProjectSeedStore } from "@/stores/newProjectSeedStore";
import { commandContext } from "../../commands/CommandContext";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { LoadSkeletonTemplateCommand } from "../../commands/skeletonCommands";
import { addMediaGroupToLabels, groupPickedMedia } from "../../lib/imageSequence";
import {
  VideoImportList,
  toVideoImportEntries,
  expandImportEntries,
  folderImportEntry,
  prepareVideoImportEntries,
  hdf5ImportOptions,
  importGrayscale,
  type VideoImportEntry,
} from "./VideoImportList";
import { SKELETON_TEMPLATES, TEMPLATE_ORDER } from "../../lib/skeletonTemplates";
import { SAMPLE_VIDEO } from "@/lib/sampleVideo";
import { SampleVideoButton } from "@/components/common/SampleVideoButton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { VideoDropzone } from "@/components/common/VideoDropzone";
import { toast } from "@/lib/notify";
import { confirmDiscardUnsavedWork } from "@/lib/unsavedGuard";

/** Sentinel for the "no template, empty skeleton" choice. */
const EMPTY = "empty";

export function NewProjectDialog() {
  const open = useAppStore((s) => s.newProjectDialogOpen);
  const setOpen = useAppStore((s) => s.setNewProjectDialogOpen);

  const [templateId, setTemplateId] = useState<string>(EMPTY);
  const [videos, setVideos] = useState<VideoImportEntry[]>([]);
  const [creating, setCreating] = useState(false);

  const reset = useCallback(() => {
    setTemplateId(EMPTY);
    setVideos([]);
    setCreating(false);
  }, []);

  // Track open sessions so async video-staging resolutions can't leak into a
  // closed/reopened dialog, and reset state cleanly whenever the dialog closes.
  const sessionRef = useRef(0);
  useEffect(() => {
    if (!open) {
      sessionRef.current += 1;
      reset();
    }
  }, [open, reset]);

  // Populate staged videos when seeded externally (e.g. dropping video(s) onto
  // the Welcome screen). Consuming the store clears `pendingVideos`, so we
  // guard async completion with `sessionRef` rather than an effect-cleanup
  // flag (which would otherwise cancel when `pendingVideos` resets to []).
  const pendingVideos = useNewProjectSeedStore((s) => s.pendingVideos);
  useEffect(() => {
    if (!open || pendingVideos.length === 0) return;
    const pending = useNewProjectSeedStore.getState().consumePendingVideos();
    if (pending.length === 0) return;
    const session = sessionRef.current;
    void prepareVideoImportEntries(toVideoImportEntries(pending)).then(
      (staged) => {
        if (sessionRef.current === session) {
          setVideos((prev) => [...prev, ...staged]);
        }
      },
    );
  }, [open, pendingVideos]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
    },
    [setOpen]
  );

  const removeVideo = useCallback((idx: number) => {
    setVideos((v) => v.filter((_, i) => i !== idx));
  }, []);

  const handleCreate = useCallback(async () => {
    // Creating discards the current project — confirm if there is unsaved work
    // (in-memory edits OR a not-yet-exported OPFS working copy).
    if (!(await confirmDiscardUnsavedWork("Creating a new project"))) return;

    setCreating(true);
    try {
      // Seed an empty skeleton (a chosen template fills it after setLabels).
      const skeleton = new Skeleton({ nodes: [], name: "skeleton" });
      const labels = new Labels({ skeletons: [skeleton] });

      let addedAny = false;
      // Several still images become ONE image-sequence video (the first
      // image's grayscale choice applies to it); everything else adds as is.
      for (const group of await groupPickedMedia(expandImportEntries(videos))) {
        const entry = group.kind === "single" ? group.picked : group.items[0]!;
        const v = await addMediaGroupToLabels(
          labels,
          group,
          importGrayscale(entry as VideoImportEntry),
          group.kind === "single" ? hdf5ImportOptions(entry as VideoImportEntry) : undefined
        );
        if (v) addedAny = true;
      }
      if (addedAny) labels.reindex();

      // Land in the editor (auto-selects the skeleton + first video, frame 0).
      useAppStore.getState().setLabels(labels, undefined);

      // Apply the chosen template into the seeded skeleton (also marks changed).
      if (templateId !== EMPTY) {
        commandContext.execute(LoadSkeletonTemplateCommand, { templateId });
      }
      // A from-scratch project with content is unsaved work; prompt to save it.
      if (templateId !== EMPTY || addedAny) {
        useAppStore.getState().markChanged();
        // Brand-new project (videos/skeleton/tracks all replaced) → structural.
        dirtyFrameTracker.markStructural();
      }

      setOpen(false);
      reset();
      toast.success("New project created", {
        description: addedAny
          ? `${videos.length} video${videos.length > 1 ? "s" : ""} added. Save As to write a .slp.`
          : "Add videos and label, then Save As to write a .slp.",
      });
    } finally {
      setCreating(false);
    }
  }, [templateId, videos, setOpen, reset]);

  const selectedTemplate =
    templateId !== EMPTY ? SKELETON_TEMPLATES[templateId] : null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="sm:max-w-[420px]"
        onInteractOutside={(e) => {
          // The tutorial coachmark (TutorialOverlay) renders outside this
          // dialog's Radix portal, so dragging its title bar otherwise reads
          // as an outside interaction and closes the dialog out from under
          // the tutorial's add-video steps.
          if ((e.target as HTMLElement | null)?.closest("[data-tutorial-overlay]")) {
            e.preventDefault();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>New Project</DialogTitle>
          <DialogDescription>
            Choose a skeleton and optionally add videos — you can add more later.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-4 py-2">
          {/* Skeleton template */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium">Skeleton</label>
            <Select value={templateId} onValueChange={setTemplateId}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EMPTY}>Empty — define later</SelectItem>
                {TEMPLATE_ORDER.map((id) => (
                  <SelectItem key={id} value={id}>
                    {SKELETON_TEMPLATES[id].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedTemplate && (
              <p className="text-xs text-muted-foreground">
                {selectedTemplate.nodes.length} nodes,{" "}
                {selectedTemplate.edges.length} edges
              </p>
            )}
          </div>

          {/* Videos (optional) */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium">
              Videos{" "}
              <span className="font-normal text-muted-foreground">
                (optional)
              </span>
            </label>
            <div className="flex items-center gap-2">
              <span className="whitespace-nowrap text-xs text-muted-foreground">
                No video handy?
              </span>
              <SampleVideoButton
                onLoaded={(picked) =>
                  setVideos((v) => [...v, ...toVideoImportEntries([picked])])
                }
                disabled={
                  creating ||
                  videos.some((v) => v.file.name === SAMPLE_VIDEO.name)
                }
                data-tutorial="new-project-sample-video-button"
              />
            </div>
            <VideoDropzone
              onFiles={(picked, folders = []) =>
                void prepareVideoImportEntries(picked).then((staged) =>
                  setVideos((v) => [...v, ...staged, ...folders.map(folderImportEntry)])
                )
              }
              data-tutorial="new-project-add-video-button"
            />
            <VideoImportList
              videos={videos}
              onChange={setVideos}
              onRemove={removeVideo}
              disabled={creating}
              data-tutorial="new-project-video-list"
            />
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => setOpen(false)}
            disabled={creating}
          >
            Cancel
          </Button>
          <Button
            onClick={handleCreate}
            disabled={creating}
            data-tutorial="new-project-create-button"
          >
            {creating ? "Creating…" : "Create Project"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
