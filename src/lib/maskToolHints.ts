/** Toolbar tooltips for the mask tools: the brush (D) and eraser (E). */

/** Tooltip for the mask brush / eraser buttons. */
export function maskToolHint(tool: "brush" | "eraser", on: boolean, size: number, key: string): string {
  const sizeNote = `Size ${size} px (, and . to change; round or square tip beside these buttons)`;
  if (!on) return tool === "brush" ? `Paint masks (${key})` : `Erase from masks (${key})`;
  return tool === "brush"
    ? `Brush on: a stroke that starts on a mask extends it; elsewhere it extends the selected mask, or starts a new instance (Enter for the next one). ${sizeNote} (${key} or Esc to stop)`
    : `Eraser on: a stroke erases from the mask it starts on, else from the selected mask. ${sizeNote} (${key} or Esc to stop)`;
}
