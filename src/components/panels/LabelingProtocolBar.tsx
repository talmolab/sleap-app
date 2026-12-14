/**
 * The Skeleton panel's labeling-protocol line, under the nodes: how many
 * keypoints have a description (the descriptions themselves show under each
 * node's name), the notes, Export as Markdown, and Clear (with Undo in the
 * toast, since the protocol is a setting, not an undo step). Shown only when
 * the skeleton has a protocol; AI apps propose one with
 * propose_labeling_protocol.
 */
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/notify";
import { saveTextFile } from "@/commands/fileCommands";
import {
  hasProtocol,
  protocolMarkdown,
  useLabelingProtocolStore,
  useSkeletonProtocol,
} from "@/stores/labelingProtocolStore";
import type { Skeleton } from "@/types";

export function LabelingProtocolBar({ skeleton }: { skeleton: Skeleton | null }) {
  const protocol = useSkeletonProtocol(skeleton);
  if (!skeleton || !hasProtocol(protocol)) return null;
  const described = Object.keys(protocol.nodes).length;

  const exportMd = async () => {
    const base = (skeleton.name?.trim() || "skeleton").replace(/[^\w.-]+/g, "_");
    try {
      const saved = await saveTextFile(protocolMarkdown(skeleton, protocol), `${base}-labeling-protocol.md`, {
        name: "Markdown",
        ext: "md",
        mime: "text/markdown",
      });
      if (saved) toast.success("Labeling protocol exported", { description: saved });
    } catch (e) {
      toast.error("Couldn't export the labeling protocol", { description: (e as Error).message });
    }
  };

  const clear = () => {
    const before = protocol;
    useLabelingProtocolStore.getState().clear(skeleton);
    toast.info("Labeling protocol cleared", {
      action: { label: "Undo", onClick: () => useLabelingProtocolStore.getState().update(skeleton, before.nodes, before.notes) },
    });
  };

  return (
    <div className="space-y-1 px-2 pb-2 text-[11px]" data-testid="labeling-protocol">
      <div className="text-muted-foreground">
        Labeling protocol: {described} of {skeleton.nodeNames.length} keypoints described
      </div>
      {protocol.notes && <p className="whitespace-pre-wrap" data-testid="labeling-protocol-notes">{protocol.notes}</p>}
      <div className="flex gap-1">
        <Button variant="subtle" size="xs" onClick={() => void exportMd()}>
          Export as Markdown…
        </Button>
        <Button variant="subtle" size="xs" onClick={clear}>
          Clear
        </Button>
      </div>
    </div>
  );
}
