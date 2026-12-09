/**
 * Status-bar marker for a project with more than one skeleton (#99 item 3):
 * "2 skeletons". Clicking it opens the Skeleton panel (pick the active
 * skeleton, rename, remove unused ones) and shows the video legend again if it
 * was hidden. With the `status-bar` legend placement the legend rows sit here
 * too. Renders nothing for a single skeleton.
 */
import { Bone } from "lucide-react";
import { useAppStore } from "@/stores/appStore";
import { useSkeletonOverlayStore } from "@/stores/skeletonOverlayStore";
import { useSkeletonStyles } from "@/hooks/useSkeletonStyles";
import { legendPlacement, SkeletonLegendInline } from "@/components/video/SkeletonLegend";
import { Separator } from "@/components/ui/separator";

export function SkeletonCountMarker() {
  const count = useAppStore((s) => s.labels?.skeletons.length ?? 0);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const styles = useSkeletonStyles();
  if (count < 2) return null;
  const inlineLegend = legendPlacement() === "status-bar" && styles.size > 0;
  return (
    <>
      <Separator orientation="vertical" className="h-3.5" />
      <button
        type="button"
        className="flex items-center gap-1 whitespace-nowrap rounded-sm px-1 -mx-1 text-foreground hover:bg-accent"
        title="This project has several skeletons. Click to open the Skeleton panel."
        data-testid="skeleton-count-marker"
        onClick={() => {
          useAppStore.getState().openPanel("skeleton");
          useSkeletonOverlayStore.getState().set({ showLegend: true });
        }}
      >
        <Bone className="size-3" />
        {count} skeletons
      </button>
      {inlineLegend && <SkeletonLegendInline styles={styles} frame={labeledFrame} />}
    </>
  );
}
