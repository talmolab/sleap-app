/**
 * The ROI tool (O): clicks on the canvas draw vector ROIs (polygons and
 * polylines, on a frame or the whole video). `polygonToolMode` says it's on.
 * Masks are drawn with the brush and eraser instead.
 */
import { useAppStore } from "@/stores/appStore";

/** Turn the ROI tool on, or off when it's on. */
export function toggleRoiTool(): void {
  const st = useAppStore.getState();
  st.set("polygonToolMode", !st.polygonToolMode);
}
