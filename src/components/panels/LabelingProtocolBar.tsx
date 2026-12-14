/**
 * The Skeleton panel's labeling-protocol line, under the nodes: how many
 * keypoints have a description (the descriptions themselves show under each
 * node's name), the notes, and a way to the AI labeling panel, which holds the
 * rest (proposed descriptions to accept, Export as Markdown, Clear). Shown only
 * when the skeleton has a protocol.
 */
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/stores/appStore";
import { hasProtocol, useSkeletonProtocol } from "@/stores/labelingProtocolStore";
import { AI_LABELING_PANEL_ID } from "./AiLabelingPanel";
import type { Skeleton } from "@/types";

export function LabelingProtocolBar({ skeleton }: { skeleton: Skeleton | null }) {
  const protocol = useSkeletonProtocol(skeleton);
  if (!skeleton || !hasProtocol(protocol)) return null;
  const described = skeleton.nodeNames.filter((n) => protocol.nodes[n]).length;

  return (
    <div className="space-y-1 px-2 pb-2 text-[11px]" data-testid="labeling-protocol">
      <div className="flex items-center gap-1 text-muted-foreground">
        Labeling protocol: {described} of {skeleton.nodeNames.length} keypoints described
        <Button variant="ghost" size="xs" className="ml-auto h-6 px-1.5 text-[11px]" onClick={() => useAppStore.getState().openPanel(AI_LABELING_PANEL_ID)}>
          AI labeling ›
        </Button>
      </div>
      {protocol.notes && <p className="whitespace-pre-wrap" data-testid="labeling-protocol-notes">{protocol.notes}</p>}
    </div>
  );
}
