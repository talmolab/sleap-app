/**
 * The two polygon tools: the mask polygon (L), whose closed polygons become
 * masks of the current category, and the ROI tool (O), which draws vector
 * ROIs (polygons and polylines, on a frame or the whole video). They share
 * the canvas's polygon drawing: `polygonToolMode` says one is on, and
 * `polygonDrawsMasks` which.
 */
import { useAppStore } from "@/stores/appStore";

export type PolygonTool = "mask" | "roi";

/** Whether `tool` is the polygon tool that's on. */
export function polygonToolOn(
  st: { polygonToolMode: boolean; polygonDrawsMasks: boolean },
  tool: PolygonTool,
): boolean {
  return st.polygonToolMode && st.polygonDrawsMasks === (tool === "mask");
}

/** Turn `tool` on (switching from the other one), or off when it's on. */
export function togglePolygonTool(tool: PolygonTool): void {
  const st = useAppStore.getState();
  if (polygonToolOn(st, tool)) {
    st.set("polygonToolMode", false);
    return;
  }
  st.set("polygonDrawsMasks", tool === "mask");
  st.set("polygonToolMode", true);
}
