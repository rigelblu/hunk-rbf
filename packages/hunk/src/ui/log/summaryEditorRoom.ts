/** Tell whether a window has room for the inline summary editor. */
export function hasSummaryEditorRoom(width: number, height: number) {
  return width >= 60 && height >= 16;
}
