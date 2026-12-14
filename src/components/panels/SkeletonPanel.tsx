/**
 * Skeleton panel: displays and edits the current skeleton structure.
 *
 * Shows skeleton name, node/edge counts, node list, edge list,
 * and controls for editing and loading templates.
 *
 * All mutations go through the command system for undo/redo support.
 */

import { useState, useEffect, useRef } from "react";
import { useAppStore } from "../../stores/appStore";
import { commandContext } from "../../commands/CommandContext";
import {
  AddNodeCommand,
  DeleteNodeCommand,
  DeleteSkeletonCommand,
  AddEdgeCommand,
  DeleteEdgeCommand,
  AddSymmetryCommand,
  RemoveSymmetryCommand,
  RenameNodeCommand,
  LoadSkeletonTemplateCommand,
  AddSkeletonCommand,
  OpenSkeletonCommand,
  countInstancesForSkeleton,
  installSkeletonUndoInterceptor,
} from "../../commands/skeletonCommands";
import {
  SKELETON_TEMPLATES,
  TEMPLATE_ORDER,
  type SkeletonTemplate,
} from "../../lib/skeletonTemplates";
import {
  parseSkeletonFile,
  compareSkeletons,
  serializeSkeletonYaml,
  serializeSkeletonJson,
  type SkeletonDiff,
  type UnmappedNodeFill,
} from "../../lib/skeletonIO";
import { defaultUnmappedForLabels } from "@/lib/slpFormatStatus";
import { downloadFile } from "../../lib/exportUtils";
import { getPlatform } from "../../platform/index";
import { toast } from "@/lib/notify";
import { handleSlpFormatError, toastLoadError } from "@/lib/slpAccess";
import type { Skeleton } from "@talmolab/sleap-io.js";
import { ReplaceSkeletonDialog } from "./ReplaceSkeletonDialog";
import { LabelingProtocolBar } from "./LabelingProtocolBar";
import { useSkeletonProtocol } from "@/stores/labelingProtocolStore";
import { SkeletonPicker } from "./SkeletonPicker";
import { isValidSkeletonName } from "@/lib/multiSkeleton";
import {
  validDestinationNames,
  initialEdgeSelection,
  nextEdgeSelection,
  isValidEdgeSelection,
} from "../../lib/skeletonEdgeEditing";
import { cn } from "@/lib/utils";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

// Install skeleton undo interceptor once on module load
let interceptorInstalled = false;
function ensureInterceptor() {
  if (!interceptorInstalled) {
    installSkeletonUndoInterceptor(commandContext);
    interceptorInstalled = true;
  }
}

/**
 * What a skeleton template looks like before it's loaded: legacy SLEAP's
 * template preview. Shows the template's labeled example image when it has one
 * (the reference-dataset templates do), its name, description and nodes, and a
 * Load button. A template from a reference dataset also opens that dataset's
 * larger example figure, as SLEAP's dataset docs show it, from its image or
 * "Example" button.
 */
function TemplatePreview({
  template,
  onLoad,
}: {
  template: SkeletonTemplate;
  onLoad: () => void;
}) {
  const [exampleOpen, setExampleOpen] = useState(false);
  const { dataset } = template;
  const image = template.previewImage && (
    <img
      src={`${import.meta.env.BASE_URL}skeleton-templates/${template.previewImage}`}
      alt={`Example of the ${template.name} skeleton`}
      className="h-24 w-24 shrink-0 rounded object-cover"
      draggable={false}
    />
  );
  return (
    <div
      className="mt-1.5 flex gap-2 rounded border border-border p-1.5"
      data-testid="skeleton-template-preview"
    >
      {image && dataset ? (
        <button
          type="button"
          className="shrink-0 cursor-zoom-in rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title="View the reference dataset's example"
          onClick={() => setExampleOpen(true)}
        >
          {image}
        </button>
      ) : (
        image
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="text-xs font-medium leading-snug">{template.name}</div>
        <div className="text-[10px] leading-snug text-muted-foreground">
          {template.description}
        </div>
        {template.nodes.length > 0 && (
          <div className="text-[10px] leading-snug text-muted-foreground">
            <span className="font-medium text-foreground">
              {template.nodes.length} nodes, {template.edges.length} edges:
            </span>{" "}
            {template.nodes.join(", ")}
          </div>
        )}
        <div className="mt-auto flex gap-1">
          <Button size="xs" onClick={onLoad}>
            Load
          </Button>
          {dataset && (
            <Button size="xs" variant="subtle" onClick={() => setExampleOpen(true)}>
              Example
            </Button>
          )}
        </div>
      </div>
      {dataset && (
        <Dialog open={exampleOpen} onOpenChange={setExampleOpen}>
          <DialogContent className="sm:max-w-lg" data-testid="skeleton-template-example">
            <DialogHeader>
              <DialogTitle>{template.name}</DialogTitle>
              <DialogDescription>{dataset.description}</DialogDescription>
            </DialogHeader>
            <img
              src={`${import.meta.env.BASE_URL}skeleton-templates/${dataset.exampleImage}`}
              alt={`Labeled frames from the ${template.name} reference dataset`}
              className="mx-auto aspect-square w-full max-w-[467px] rounded"
              draggable={false}
            />
            <p className="text-xs text-muted-foreground">
              A frame from the reference dataset with this skeleton drawn on
              each animal, and faded poses from the frames around it.
            </p>
            <DialogFooter>
              <Button
                size="sm"
                onClick={() => {
                  setExampleOpen(false);
                  onLoad();
                }}
              >
                Load
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

export function SkeletonPanel() {
  const labels = useAppStore((s) => s.labels);
  const skeleton = useAppStore((s) => s.skeleton);
  // A video (i.e. a frame to draw on) is required to launch the visual builder.
  const video = useAppStore((s) => s.video);
  // Re-render when the skeleton's structure changes. The skeleton commands AND
  // the on-canvas visual builder mutate the SAME `Skeleton` object IN PLACE
  // (nodes/edges are reassigned on a stable object; the `s.skeleton` reference
  // never changes), then signal via a store bump. A plain `s.skeleton` selector
  // therefore never re-fires for builder-added nodes, so subscribe to the live
  // node/edge COUNTS (primitives) instead — they re-render this panel exactly
  // when the structure changes. Without this the panel's `nodes`/`edges` snapshot
  // (below) goes stale after the builder adds nodes, which makes the "Draw
  // skeleton on frame" launch guard read a stale count, skip the
  // Edit/Delete-&-start-new prompt, re-enter the builder on the still-populated
  // skeleton, and keep numbering new nodes as node_6, node_7, … instead of
  // restarting at node_0. It also left the Delete Skeleton button wrongly
  // disabled and the node/edge counts wrong.
  useAppStore((s) => s.skeleton?.nodes.length ?? 0);
  useAppStore((s) => s.skeleton?.edges.length ?? 0);
  useAppStore((s) => s.editSeq);
  const [selectedNodeIdx, setSelectedNodeIdx] = useState<number | null>(null);
  const [selectedEdgeIdx, setSelectedEdgeIdx] = useState<number | null>(null);

  // Dialog state for add node
  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [newNodeName, setNewNodeName] = useState("");
  const [addNodeUnmapped, setAddNodeUnmapped] = useState<UnmappedNodeFill>("absent");
  // Whether the user picked a state in this dialog: only a pick (confirmed
  // with Add) is remembered as the preference for next time.
  const addNodeUnmappedPicked = useRef(false);

  // Dialog state for delete node confirmation
  const [deleteNodeOpen, setDeleteNodeOpen] = useState(false);

  // Dialog state for delete skeleton confirmation
  const [deleteSkeletonOpen, setDeleteSkeletonOpen] = useState(false);

  // Dialog state for the "Draw skeleton on frame" launch guard: when a skeleton
  // already exists, warn before entering the builder (Edit / Delete & start new).
  const [buildGuardOpen, setBuildGuardOpen] = useState(false);

  // Dialog state for add edge
  const [addEdgeOpen, setAddEdgeOpen] = useState(false);
  const [edgeSrcName, setEdgeSrcName] = useState("");
  const [edgeDstName, setEdgeDstName] = useState("");
  const [selectedSymIdx, setSelectedSymIdx] = useState<number | null>(null);
  const [addSymOpen, setAddSymOpen] = useState(false);
  const [sym1Name, setSym1Name] = useState("");
  const [sym2Name, setSym2Name] = useState("");
  // Sticky seed: remember the last destination we connected to, so reopening
  // the dialog can prefer it as the next source (PyQt-like rapid chaining).
  const lastEdgeDst = useRef<string>("");

  // The template picked in the dropdown: previewed below it, loaded only on
  // "Load" (as in legacy SLEAP), so a pick never replaces the skeleton by itself.
  const [previewTemplateId, setPreviewTemplateId] = useState<string | undefined>(
    undefined
  );

  // Dialog state for template confirmation
  const [templateConfirmOpen, setTemplateConfirmOpen] = useState(false);
  const [pendingTemplateId, setPendingTemplateId] = useState<string | null>(
    null
  );

  // State for the "Load From File…" → Replace flow (#163). When the imported
  // skeleton's node set differs from the current one, we stash the parsed
  // skeleton + the node-name diff and open the ReplaceSkeletonDialog so the user
  // can link old nodes to new ones before applying.
  const [replaceDialogOpen, setReplaceDialogOpen] = useState(false);
  const [pendingImport, setPendingImport] = useState<{
    newSkeleton: Skeleton;
    diff: SkeletonDiff;
  } | null>(null);

  // Install undo interceptor
  useEffect(() => {
    ensureInterceptor();
  }, []);

  // Auto-exit the visual skeleton builder if this panel is closed, collapsed,
  // or switched away from while build mode is still active — otherwise the
  // only way out is the Escape key, which has no visible affordance (and
  // isn't reachable at all from the Place stage's on-canvas bar).
  // `promptIfUnfinished` surfaces a "keep or discard?" dialog (rendered
  // globally in AppShell, since this panel is unmounting) when nodes/edges
  // were added since the builder was entered — an unplanned exit like this
  // one shouldn't silently keep a half-finished draft.
  useEffect(() => {
    return () => {
      if (useAppStore.getState().skeletonBuildMode) {
        useAppStore.getState().exitSkeletonBuild({ promptIfUnfinished: true });
      }
    };
  }, []);

  // Above the early return: hooks run on every render.
  const protocol = useSkeletonProtocol(skeleton);

  if (!skeleton) {
    return (
      <p className="text-xs text-muted-foreground p-2">No skeleton loaded.</p>
    );
  }

  const nodes = skeleton.nodes ?? [];
  const edges = skeleton.edges ?? [];
  const symmetries = skeleton.symmetries ?? [];
  const existingInstanceCount = countInstancesForSkeleton(labels, skeleton);
  // Nodes not already part of a symmetry (each node can be in at most one).
  const symmetricNames = new Set(
    symmetries.flatMap((s) => [s.at(0).name, s.at(1).name])
  );
  const freeNodes = nodes.filter((n) => !symmetricNames.has(n.name));

  const addNode = () => {
    if (!newNodeName.trim()) return;
    // Validate no duplicate names
    if (nodes.some((n) => n.name === newNodeName.trim())) return;
    commandContext.execute(AddNodeCommand, {
      name: newNodeName.trim(),
      unmapped: existingInstanceCount > 0 ? addNodeUnmapped : "absent",
    });
    if (existingInstanceCount > 0 && addNodeUnmappedPicked.current) {
      useAppStore.getState().set("newNodeState", addNodeUnmapped);
    }
    setSelectedNodeIdx(nodes.length); // will be the new last index after add
    setNewNodeName("");
    setAddNodeOpen(false);
  };

  const deleteNode = () => {
    if (selectedNodeIdx === null || selectedNodeIdx >= nodes.length) return;
    commandContext.execute(DeleteNodeCommand, { nodeIdx: selectedNodeIdx });
    setSelectedNodeIdx(null);
    setDeleteNodeOpen(false);
  };

  const deleteSkeleton = () => {
    commandContext.execute(DeleteSkeletonCommand);
    // Drop any session template layout so a deleted skeleton doesn't leave a
    // stale center-based Add Instance seed behind.
    useAppStore.getState().clearSkeletonTemplateLayout();
    setSelectedNodeIdx(null);
    setSelectedEdgeIdx(null);
    setDeleteSkeletonOpen(false);
  };

  /**
   * "Draw skeleton on frame" launch. If a non-empty skeleton already exists,
   * warn first (Edit / Delete & start new / Cancel); otherwise enter the builder
   * directly on the empty/absent skeleton.
   */
  const launchBuilder = () => {
    if (nodes.length > 0) {
      setBuildGuardOpen(true);
    } else {
      useAppStore.getState().enterSkeletonBuild();
    }
  };

  /** Guard → "Edit existing": enter the builder on the current skeleton. */
  const guardEditExisting = () => {
    setBuildGuardOpen(false);
    useAppStore.getState().enterSkeletonBuild();
  };

  /** Guard → "Delete & start new": clear the skeleton, then enter the builder. */
  const guardDeleteAndStartNew = () => {
    commandContext.execute(DeleteSkeletonCommand);
    useAppStore.getState().clearSkeletonTemplateLayout();
    setSelectedNodeIdx(null);
    setSelectedEdgeIdx(null);
    setBuildGuardOpen(false);
    useAppStore.getState().enterSkeletonBuild();
  };

  const addEdge = () => {
    if (!isValidEdgeSelection(nodes, edges, edgeSrcName, edgeDstName)) return;
    // Snapshot before executing: AddEdgeCommand mutates skeleton.edges in place,
    // but other skeleton commands reassign it — so capture the pre-add length
    // (the index the new edge will occupy) and build the post-add set explicitly
    // here, rather than relying on `edges` reflecting (or not reflecting) the
    // push.
    const newEdgeIdx = edges.length;
    const postAddEdges = [
      ...edges,
      { source: { name: edgeSrcName }, destination: { name: edgeDstName } },
    ];
    commandContext.execute(AddEdgeCommand, {
      srcName: edgeSrcName,
      dstName: edgeDstName,
    });
    lastEdgeDst.current = edgeDstName;
    const sel = nextEdgeSelection(nodes, postAddEdges, edgeDstName);
    setEdgeSrcName(sel.src);
    setEdgeDstName(sel.dst);
    setSelectedEdgeIdx(newEdgeIdx);
    // NOTE: intentionally do NOT close the dialog — allows rapid edge chaining.
  };

  const addSymmetry = () => {
    if (!sym1Name || !sym2Name || sym1Name === sym2Name) return;
    commandContext.execute(AddSymmetryCommand, {
      node1: sym1Name,
      node2: sym2Name,
    });
    setAddSymOpen(false);
    setSelectedSymIdx(symmetries.length);
  };

  const deleteSymmetry = () => {
    if (selectedSymIdx === null || selectedSymIdx >= symmetries.length) return;
    commandContext.execute(RemoveSymmetryCommand, {
      symmetryIdx: selectedSymIdx,
    });
    setSelectedSymIdx(null);
  };

  const deleteEdge = () => {
    if (selectedEdgeIdx === null || selectedEdgeIdx >= edges.length) return;
    commandContext.execute(DeleteEdgeCommand, { edgeIdx: selectedEdgeIdx });
    setSelectedEdgeIdx(null);
  };

  const handleTemplateSelect = (templateId: string) => {
    if (existingInstanceCount > 0) {
      // Instances depend on this skeleton: replacing clears their points, so
      // ask (Replace / Add as a new skeleton / Cancel).
      setPendingTemplateId(templateId);
      setTemplateConfirmOpen(true);
    } else {
      // Nothing uses this skeleton: replace it in place (never append a
      // second skeleton). Undoable, so no prompt.
      const hadNodes = nodes.length > 0;
      commandContext.execute(LoadSkeletonTemplateCommand, { templateId });
      setSelectedNodeIdx(null);
      setSelectedEdgeIdx(null);
      if (hadNodes) {
        toast.success(`Replaced “${skeleton.name || "skeleton"}” with the template`, {
          description: "No instances used it. Undo (⌘Z / Ctrl+Z) restores it.",
        });
      }
    }
  };

  /** Keep the active skeleton and its instances; add the template beside it. */
  const addTemplateAsNewSkeleton = () => {
    const template = pendingTemplateId ? SKELETON_TEMPLATES[pendingTemplateId] : null;
    if (template) {
      const taken = labels?.skeletons ?? [];
      // "Bees (21 nodes)" → "Bees": the picker shows the node count already.
      const base = template.name.replace(/\s*\(\d+ nodes?\)$/, "") || "skeleton";
      let name = base;
      for (let n = 2; !isValidSkeletonName(name, taken); n++) name = `${base} ${n}`;
      commandContext.execute(AddSkeletonCommand, {
        name,
        templateId: pendingTemplateId,
      });
    }
    setPendingTemplateId(null);
    setTemplateConfirmOpen(false);
    setSelectedNodeIdx(null);
    setSelectedEdgeIdx(null);
  };

  const confirmLoadTemplate = () => {
    if (pendingTemplateId) {
      commandContext.execute(LoadSkeletonTemplateCommand, {
        templateId: pendingTemplateId,
      });
    }
    setPendingTemplateId(null);
    setTemplateConfirmOpen(false);
    setSelectedNodeIdx(null);
    setSelectedEdgeIdx(null);
  };

  const handleRename = (nodeIdx: number, newName: string) => {
    commandContext.execute(RenameNodeCommand, { nodeIdx, newName });
  };

  /** Apply a parsed skeleton to the project (optionally with a rename link map). */
  const applyImport = async (
    newSkeleton: Skeleton,
    linkMap?: Map<string, string>,
    unmapped?: UnmappedNodeFill
  ) => {
    await commandContext.execute(OpenSkeletonCommand, {
      newSkeleton,
      linkMap,
      unmapped,
    });
    setSelectedNodeIdx(null);
    setSelectedEdgeIdx(null);
    toast.success("Loaded skeleton", {
      description: `${newSkeleton.nodes.length} node${
        newSkeleton.nodes.length !== 1 ? "s" : ""
      }`,
    });
  };

  /**
   * Load a skeleton from a .json/.yaml/.yml/.slp/.h5/.hdf5 file. Seeds a 0-node skeleton
   * directly; on an existing skeleton, applies directly when the node sets match
   * (only edges/symmetries change) else opens the Replace dialog to link nodes.
   */
  const handleLoadFromFile = async () => {
    if (!skeleton) return;
    let picked: string | string[] | File | File[] | null;
    let filename: string | undefined;
    let newSkeleton: Skeleton;
    try {
      const platform = await getPlatform();
      picked = await platform.showOpenDialog({
        filters: [
          {
            name: "Skeleton",
            extensions: ["json", "yaml", "yml", "slp", "h5", "hdf5"],
          },
        ],
      });
      if (picked == null) return; // cancelled
      // showOpenDialog may return a single item or an array; take the first.
      const one = Array.isArray(picked) ? picked[0] : picked;
      if (one == null) return; // empty selection

      let data: string | ArrayBuffer | Uint8Array;
      if (typeof one === "string") {
        // Tauri: a path string → read bytes via the platform.
        filename = one;
        data = await platform.readFile(one);
      } else {
        // Browser: a File → read text (or bytes for binary .slp/.h5/.hdf5).
        filename = one.name;
        const isBinary = /\.(slp|h5|hdf5)$/i.test(one.name);
        data = isBinary ? await one.arrayBuffer() : await one.text();
      }
      newSkeleton = await parseSkeletonFile(filename, data);
    } catch (err) {
      // A refused .slp is shown in the unified SlpFormatDialog, not a toast.
      if (handleSlpFormatError(err, filename)) return;
      toastLoadError("Failed to load skeleton", err);
      return;
    }

    // Seed case: an empty (0-node) skeleton → apply directly.
    if (skeleton.nodes.length === 0) {
      await applyImport(newSkeleton);
      return;
    }

    const diff = compareSkeletons(
      skeleton.nodes.map((n) => n.name),
      newSkeleton.nodes.map((n) => n.name)
    );

    // Identical node sets → only edges/symmetries change; apply directly.
    if (diff.addNodes.length === 0 && diff.deleteNodes.length === 0) {
      await applyImport(newSkeleton);
      return;
    }

    // Differing node sets → let the user link old→new nodes first.
    setPendingImport({ newSkeleton, diff });
    setReplaceDialogOpen(true);
  };

  /** Confirm the Replace dialog: apply the import with the chosen link map. */
  const handleReplaceConfirm = async (
    linkMap: Map<string, string>,
    unmapped: UnmappedNodeFill
  ) => {
    if (pendingImport) {
      await applyImport(pendingImport.newSkeleton, linkMap, unmapped);
    }
    setPendingImport(null);
    setReplaceDialogOpen(false);
  };

  /**
   * Save As…: JSON first, like PyQt ("JSON skeleton (*.json)", default
   * `skeleton.json`); YAML is still offered. The chosen extension decides the
   * format. (PyQt also lists HDF5, but its save does nothing for it, so it is
   * not offered here.)
   */
  const handleSaveAs = async () => {
    if (!skeleton) return;
    try {
      const base = skeleton.name || "skeleton";
      const name = `${base}.json`;
      const textFor = (filename: string) =>
        /\.ya?ml$/i.test(filename)
          ? { text: serializeSkeletonYaml(skeleton), mime: "text/yaml" }
          : { text: serializeSkeletonJson(skeleton), mime: "application/json" };
      const platform = await getPlatform();

      if (platform.isTauri) {
        const savePath = await platform.showSaveDialog({
          filters: [
            { name: "JSON skeleton", extensions: ["json"] },
            { name: "Skeleton YAML", extensions: ["yaml"] },
          ],
          defaultName: name,
        });
        if (!savePath) return; // cancelled
        const { text } = textFor(savePath);
        await platform.writeFile(savePath, new TextEncoder().encode(text));
        toast.success("Saved skeleton", { description: savePath });
      } else if ("showSaveFilePicker" in window) {
        // Browser: File System Access API (native save dialog).
        try {
          const handle = await (
            window as unknown as {
              showSaveFilePicker: (
                opts: unknown
              ) => Promise<FileSystemFileHandle>;
            }
          ).showSaveFilePicker({
            types: [
              {
                description: "JSON skeleton",
                accept: { "application/json": [".json"] },
              },
              { description: "Skeleton YAML", accept: { "text/yaml": [".yaml"] } },
            ],
            suggestedName: name,
          });
          const { text, mime } = textFor(handle.name);
          const writable = await handle.createWritable();
          await writable.write(new Blob([text], { type: mime }));
          await writable.close();
          toast.success("Saved skeleton", { description: handle.name });
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === "AbortError") return;
          throw err;
        }
      } else {
        // Fallback: anchor download (JSON, PyQt's default).
        const { text, mime } = textFor(name);
        downloadFile(text, name, mime);
        toast.success("Saved skeleton", { description: name });
      }
    } catch (err) {
      toast.error("Failed to save skeleton", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Skeleton info header: active skeleton + Add / Rename (a project can
          hold several skeletons; everything below edits the active one). */}
      <SkeletonPicker />

      {/* Visual skeleton builder launch */}
      <div className="px-2 py-1.5 border-b border-border">
        <Button
          variant="subtle"
          size="xs"
          className="w-full"
          onClick={launchBuilder}
          disabled={!video}
          data-tutorial="draw-skeleton-button"
          title={
            video
              ? "Draw the skeleton directly on the current frame"
              : "Load a video to draw a skeleton"
          }
        >
          Draw skeleton on frame
        </Button>
      </div>

      {/* Template selector + Load/Save buttons */}
      <div className="px-2 py-1.5 border-b border-border">
        <label className="text-xs text-muted-foreground block mb-1">
          Load template
        </label>
        <Select value={previewTemplateId} onValueChange={setPreviewTemplateId}>
          <SelectTrigger className="w-full h-7 text-xs" size="sm">
            <SelectValue placeholder="Select skeleton template..." />
          </SelectTrigger>
          <SelectContent>
            {TEMPLATE_ORDER.map((id) => {
              const t = SKELETON_TEMPLATES[id];
              return (
                <SelectItem key={id} value={id}>
                  {t.name}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
        {previewTemplateId && SKELETON_TEMPLATES[previewTemplateId] && (
          <TemplatePreview
            template={SKELETON_TEMPLATES[previewTemplateId]}
            onLoad={() => handleTemplateSelect(previewTemplateId)}
          />
        )}
        <div className="flex gap-1 mt-1.5">
          <Button
            variant="subtle"
            size="xs"
            className="flex-1"
            onClick={handleLoadFromFile}
          >
            Load From File…
          </Button>
          <Button
            variant="subtle"
            size="xs"
            className="flex-1"
            onClick={handleSaveAs}
            disabled={nodes.length === 0}
          >
            Save As…
          </Button>
        </div>
      </div>

      {/* Tabs for Nodes / Edges */}
      <Tabs defaultValue="nodes" className="flex flex-col flex-1 min-h-0 gap-0">
        <TabsList
          variant="line"
          className="w-full justify-center border-b border-border px-2"
        >
          <TabsTrigger value="nodes" className="text-xs h-7">
            Nodes ({nodes.length})
          </TabsTrigger>
          <TabsTrigger value="edges" className="text-xs h-7">
            Edges ({edges.length})
          </TabsTrigger>
          <TabsTrigger value="symmetries" className="text-xs h-7">
            Symmetries ({symmetries.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="nodes" className="flex flex-col flex-1 min-h-0 mt-0">
          {/* min-h floor: a scroll container's automatic min-height is 0, so
              without one this shrinks away entirely once the buttons below
              have room to grow — hiding the table (#339-class bug). Sized to
              comfortably fit inside the section's own min-h-40 floor
              (AppShell) alongside this tab's buttons row — if this floor
              were bigger than that leaves room for, the sticky header below
              would only track ITS OWN scroll and stop sticking once the
              outer wrapper took over instead. */}
          {/* Neutralize Table's own overflow-x-auto wrapper (see VideosPanel)
              so the sticky thead sticks to this ScrollArea's Viewport instead
              of that inert nested scroll container; the horizontal ScrollBar
              moves scrolling authority for wide content up to the Viewport. */}
          <ScrollArea className="flex-1 min-h-24 [&_[data-slot=table-container]]:overflow-visible">
            <NodesTable
              nodes={nodes}
              selectedIdx={selectedNodeIdx}
              onSelect={setSelectedNodeIdx}
              onRename={handleRename}
              descriptions={protocol.nodes}
            />
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
          <Separator />
          <div className="flex gap-1 p-2">
            <Button
              variant="subtle"
              size="xs"
              onClick={() => {
                setNewNodeName(`node_${nodes.length}`);
                const saved = useAppStore.getState().newNodeState;
                setAddNodeUnmapped(saved === "auto" ? defaultUnmappedForLabels(labels) : saved);
                addNodeUnmappedPicked.current = false;
                setAddNodeOpen(true);
              }}
            >
              New Node
            </Button>
            <Button
              variant="subtle"
              size="xs"
              onClick={() => setDeleteNodeOpen(true)}
              disabled={selectedNodeIdx === null}
            >
              Delete Node
            </Button>
            <Button
              variant="subtle"
              size="xs"
              onClick={() => setDeleteSkeletonOpen(true)}
              disabled={!skeleton || nodes.length === 0}
            >
              Delete Skeleton
            </Button>
          </div>
          <LabelingProtocolBar skeleton={skeleton} />
        </TabsContent>

        <TabsContent value="edges" className="flex flex-col flex-1 min-h-0 mt-0">
          <ScrollArea className="flex-1 min-h-24 [&_[data-slot=table-container]]:overflow-visible">
            <EdgesTable
              edges={edges}
              selectedIdx={selectedEdgeIdx}
              onSelect={setSelectedEdgeIdx}
            />
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
          <Separator />
          <div className="flex gap-1 p-2">
            <Button
              variant="subtle"
              size="xs"
              onClick={() => {
                const sel = initialEdgeSelection(
                  nodes,
                  edges,
                  lastEdgeDst.current
                );
                setEdgeSrcName(sel.src);
                setEdgeDstName(sel.dst);
                setAddEdgeOpen(true);
              }}
              disabled={nodes.length < 2}
            >
              New Edge
            </Button>
            <Button
              variant="subtle"
              size="xs"
              onClick={deleteEdge}
              disabled={selectedEdgeIdx === null}
            >
              Delete Edge
            </Button>
          </div>
        </TabsContent>

        <TabsContent
          value="symmetries"
          className="flex flex-col flex-1 min-h-0 mt-0"
        >
          <ScrollArea className="flex-1 min-h-24">
            {symmetries.length === 0 ? (
              <p className="p-2 text-xs text-muted-foreground">
                No symmetries. Pair left/right mirror nodes (e.g. left_ear ↔
                right_ear) so flip augmentation swaps them during training.
              </p>
            ) : (
              <ul className="p-1 text-xs">
                {symmetries.map((s, i) => (
                  <li
                    key={i}
                    onClick={() => setSelectedSymIdx(i)}
                    className={`cursor-pointer rounded px-2 py-1 ${
                      selectedSymIdx === i ? "bg-accent" : "hover:bg-accent/50"
                    }`}
                  >
                    {s.at(0).name} ↔ {s.at(1).name}
                  </li>
                ))}
              </ul>
            )}
          </ScrollArea>
          <Separator />
          <div className="flex gap-1 p-2">
            <Button
              variant="subtle"
              size="xs"
              onClick={() => {
                setSym1Name(freeNodes[0]?.name ?? "");
                setSym2Name(freeNodes[1]?.name ?? "");
                setAddSymOpen(true);
              }}
              disabled={freeNodes.length < 2}
            >
              New Symmetry
            </Button>
            <Button
              variant="subtle"
              size="xs"
              onClick={deleteSymmetry}
              disabled={selectedSymIdx === null}
            >
              Delete Symmetry
            </Button>
          </div>
        </TabsContent>
      </Tabs>

      {/* Add Node Dialog */}
      <Dialog open={addNodeOpen} onOpenChange={setAddNodeOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Node</DialogTitle>
            <DialogDescription>
              Enter a name for the new skeleton node.
            </DialogDescription>
          </DialogHeader>
          <Input
            value={newNodeName}
            onChange={(e) => setNewNodeName(e.target.value)}
            placeholder="Node name"
            onKeyDown={(e) => {
              if (e.key === "Enter") addNode();
            }}
            autoFocus
          />
          {newNodeName.trim() &&
            nodes.some((n) => n.name === newNodeName.trim()) && (
              <p className="text-xs text-destructive">
                A node with this name already exists.
              </p>
            )}
          {existingInstanceCount > 0 && (
            <div
              className="space-y-1.5 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs"
              data-testid="add-node-unmapped"
            >
              <div className="font-medium text-foreground">
                On {existingInstanceCount} existing{" "}
                {existingInstanceCount === 1 ? "instance" : "instances"}:
              </div>
              <RadioGroup
                value={addNodeUnmapped}
                onValueChange={(v) => {
                  setAddNodeUnmapped(v as UnmappedNodeFill);
                  addNodeUnmappedPicked.current = true;
                }}
                className="space-y-1"
                aria-label="New node state on existing instances"
              >
                <label
                  htmlFor="add-node-unmapped-unlabeled"
                  className="flex items-center gap-2 cursor-pointer"
                >
                  <RadioGroupItem
                    value="unlabeled"
                    id="add-node-unmapped-unlabeled"
                  />
                  <span>Mark new node as Unlabeled (SLP 3.0)</span>
                </label>
                <label
                  htmlFor="add-node-unmapped-absent"
                  className="flex items-center gap-2 cursor-pointer"
                >
                  <RadioGroupItem
                    value="absent"
                    id="add-node-unmapped-absent"
                  />
                  <span>Mark as Absent (SLP 2.x)</span>
                </label>
              </RadioGroup>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAddNodeOpen(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={addNode}
              disabled={
                !newNodeName.trim() ||
                nodes.some((n) => n.name === newNodeName.trim())
              }
            >
              Add
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Node Confirmation Dialog */}
      <Dialog open={deleteNodeOpen} onOpenChange={setDeleteNodeOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete Node</DialogTitle>
            <DialogDescription>
              Delete node "
              {selectedNodeIdx !== null && selectedNodeIdx < nodes.length
                ? nodes[selectedNodeIdx].name
                : ""}
              "? This will also remove any edges connected to it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDeleteNodeOpen(false)}
            >
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={deleteNode}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Skeleton Confirmation Dialog */}
      <Dialog open={deleteSkeletonOpen} onOpenChange={setDeleteSkeletonOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete Skeleton</DialogTitle>
            <DialogDescription>
              Delete the entire skeleton? This removes all {nodes.length} node
              {nodes.length !== 1 ? "s" : ""} and {edges.length} edge
              {edges.length !== 1 ? "s" : ""}. This can be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDeleteSkeletonOpen(false)}
            >
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={deleteSkeleton}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Draw-skeleton Launch Guard Dialog (existing skeleton) */}
      <Dialog open={buildGuardOpen} onOpenChange={setBuildGuardOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Skeleton already defined</DialogTitle>
            <DialogDescription>
              This project already has a skeleton ({nodes.length} node
              {nodes.length !== 1 ? "s" : ""}, {edges.length} edge
              {edges.length !== 1 ? "s" : ""}). Editing adds to it; you can also
              delete it and start fresh.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setBuildGuardOpen(false)}
            >
              Cancel
            </Button>
            <Button variant="subtle" size="sm" onClick={guardEditExisting}>
              Edit existing
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={guardDeleteAndStartNew}
            >
              Delete &amp; start new
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add Edge Dialog */}
      <Dialog open={addEdgeOpen} onOpenChange={setAddEdgeOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Edge</DialogTitle>
            <DialogDescription>
              Select source and destination nodes for the new edge.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <div>
              <label className="text-xs text-muted-foreground block mb-1">
                Source
              </label>
              <Select
                value={edgeSrcName}
                onValueChange={(v) => {
                  setEdgeSrcName(v);
                  const valid = validDestinationNames(nodes, v, edges);
                  setEdgeDstName((prev) =>
                    valid.includes(prev) ? prev : (valid[0] ?? "")
                  );
                }}
              >
                <SelectTrigger className="w-full" size="sm">
                  <SelectValue placeholder="Select source node..." />
                </SelectTrigger>
                <SelectContent>
                  {nodes.map((n, i) => (
                    <SelectItem key={i} value={n.name}>
                      {n.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="text-xs text-muted-foreground block mb-1">
                Destination
              </label>
              <Select value={edgeDstName} onValueChange={setEdgeDstName}>
                <SelectTrigger className="w-full" size="sm">
                  <SelectValue placeholder="Select destination node..." />
                </SelectTrigger>
                <SelectContent>
                  {validDestinationNames(nodes, edgeSrcName, edges).map(
                    (name) => (
                      <SelectItem key={name} value={name}>
                        {name}
                      </SelectItem>
                    )
                  )}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAddEdgeOpen(false)}
            >
              Done
            </Button>
            <Button
              size="sm"
              onClick={addEdge}
              disabled={
                !isValidEdgeSelection(nodes, edges, edgeSrcName, edgeDstName)
              }
            >
              Add
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add Symmetry Dialog */}
      <Dialog open={addSymOpen} onOpenChange={setAddSymOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Symmetry</DialogTitle>
            <DialogDescription>
              Pair two nodes as left/right mirror partners.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <div>
              <label className="text-xs text-muted-foreground block mb-1">
                Node A
              </label>
              <Select
                value={sym1Name}
                onValueChange={(v) => {
                  setSym1Name(v);
                  setSym2Name((prev) => (prev === v ? "" : prev));
                }}
              >
                <SelectTrigger className="w-full" size="sm">
                  <SelectValue placeholder="Select node..." />
                </SelectTrigger>
                <SelectContent>
                  {freeNodes.map((n, i) => (
                    <SelectItem key={i} value={n.name}>
                      {n.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="text-xs text-muted-foreground block mb-1">
                Node B
              </label>
              <Select value={sym2Name} onValueChange={setSym2Name}>
                <SelectTrigger className="w-full" size="sm">
                  <SelectValue placeholder="Select node..." />
                </SelectTrigger>
                <SelectContent>
                  {freeNodes
                    .filter((n) => n.name !== sym1Name)
                    .map((n, i) => (
                      <SelectItem key={i} value={n.name}>
                        {n.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAddSymOpen(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={addSymmetry}
              disabled={!sym1Name || !sym2Name || sym1Name === sym2Name}
            >
              Add
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Template Confirmation Dialog */}
      <Dialog open={templateConfirmOpen} onOpenChange={setTemplateConfirmOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Replace Skeleton?</DialogTitle>
            <DialogDescription>
              {existingInstanceCount} instance
              {existingInstanceCount !== 1 ? "s use" : " uses"} “
              {skeleton.name || "this skeleton"}”. Replacing it with the
              template clears {existingInstanceCount !== 1 ? "their" : "its"}{" "}
              points (undoable). To keep them, add the template as a new
              skeleton instead: the project then holds both.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setPendingTemplateId(null);
                setTemplateConfirmOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={addTemplateAsNewSkeleton}
              data-testid="template-add-as-new"
            >
              Add as new skeleton
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={confirmLoadTemplate}
            >
              Replace
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Replace Skeleton Dialog (Load From File… with a differing node set) */}
      {pendingImport && (
        <ReplaceSkeletonDialog
          open={replaceDialogOpen}
          onOpenChange={(open) => {
            setReplaceDialogOpen(open);
            if (!open) setPendingImport(null);
          }}
          diff={pendingImport.diff}
          newSkeletonName={pendingImport.newSkeleton.name}
          existingInstanceCount={existingInstanceCount}
          defaultUnmapped={defaultUnmappedForLabels(labels)}
          onConfirm={handleReplaceConfirm}
        />
      )}
    </div>
  );
}

function NodesTable({
  nodes,
  selectedIdx,
  onSelect,
  onRename,
  descriptions,
}: {
  nodes: { name: string }[];
  selectedIdx: number | null;
  onSelect: (idx: number | null) => void;
  onRename: (nodeIdx: number, newName: string) => void;
  /** Node name → its labeling-protocol description, shown under the name. */
  descriptions?: Record<string, string>;
}) {
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editValue, setEditValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus input when editing starts
  useEffect(() => {
    if (editingIdx !== null && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingIdx]);

  if (nodes.length === 0) {
    return (
      <p className="text-xs text-muted-foreground p-2">No nodes defined.</p>
    );
  }

  const startEditing = (idx: number) => {
    setEditingIdx(idx);
    setEditValue(nodes[idx].name);
  };

  const commitEdit = () => {
    if (editingIdx === null) return;
    const trimmed = editValue.trim();

    // Validate: not empty, not duplicate (unless same node)
    if (
      trimmed &&
      !nodes.some((n, i) => n.name === trimmed && i !== editingIdx)
    ) {
      if (trimmed !== nodes[editingIdx].name) {
        onRename(editingIdx, trimmed);
      }
    }
    setEditingIdx(null);
  };

  const cancelEdit = () => {
    setEditingIdx(null);
  };

  const isDuplicate =
    editingIdx !== null &&
    editValue.trim() !== "" &&
    nodes.some((n, i) => n.name === editValue.trim() && i !== editingIdx);

  return (
    <Table className="border-separate border-spacing-0">
      <TableHeader className="sticky top-0 z-10 bg-background">
        <TableRow className="border-b hover:bg-transparent">
          <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
            #
          </TableHead>
          <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
            Name
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {nodes.map((node, i) => (
          <TableRow
            key={i}
            onClick={() => onSelect(selectedIdx === i ? null : i)}
            className={cn(
              "cursor-pointer border-b-0",
              selectedIdx === i
                ? "bg-orange-500/10 border-l-2 border-l-orange-500 text-foreground"
                : "hover:bg-muted/50 text-foreground"
            )}
          >
            <TableCell className="py-0.5 px-2 text-xs text-muted-foreground">
              {i}
            </TableCell>
            <TableCell
              className="py-0.5 px-2 text-xs"
              onDoubleClick={(e) => {
                e.stopPropagation();
                startEditing(i);
              }}
            >
              {editingIdx === i ? (
                <div>
                  <input
                    ref={inputRef}
                    className={cn(
                      "w-full bg-transparent border-b outline-none text-xs py-0",
                      isDuplicate
                        ? "border-destructive text-destructive"
                        : "border-primary"
                    )}
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onBlur={commitEdit}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitEdit();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelEdit();
                      }
                      e.stopPropagation();
                    }}
                    onClick={(e) => e.stopPropagation()}
                  />
                  {isDuplicate && (
                    <span className="text-[10px] text-destructive">
                      Duplicate name
                    </span>
                  )}
                </div>
              ) : (
                <>
                  {node.name}
                  {descriptions?.[node.name] && (
                    <div className="max-w-64 truncate text-[10px] text-muted-foreground" title={descriptions[node.name]}>
                      {descriptions[node.name]}
                    </div>
                  )}
                </>
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function EdgesTable({
  edges,
  selectedIdx,
  onSelect,
}: {
  edges: { source: { name: string }; destination: { name: string } }[];
  selectedIdx: number | null;
  onSelect: (idx: number | null) => void;
}) {
  if (edges.length === 0) {
    return (
      <p className="text-xs text-muted-foreground p-2">No edges defined.</p>
    );
  }

  return (
    <Table className="border-separate border-spacing-0">
      <TableHeader className="sticky top-0 z-10 bg-background">
        <TableRow className="border-b hover:bg-transparent">
          <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
            #
          </TableHead>
          <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
            Source
          </TableHead>
          <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b" />
          <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
            Destination
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {edges.map((edge, i) => (
          <TableRow
            key={i}
            onClick={() => onSelect(selectedIdx === i ? null : i)}
            className={cn(
              "cursor-pointer border-b-0",
              selectedIdx === i
                ? "bg-orange-500/10 border-l-2 border-l-orange-500 text-foreground"
                : "hover:bg-muted/50 text-foreground"
            )}
          >
            <TableCell className="py-0.5 px-2 text-xs text-muted-foreground">
              {i}
            </TableCell>
            <TableCell className="py-0.5 px-2 text-xs">
              {edge.source.name}
            </TableCell>
            <TableCell className="py-0.5 px-1 text-xs text-muted-foreground">
              &rarr;
            </TableCell>
            <TableCell className="py-0.5 px-2 text-xs">
              {edge.destination.name}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
