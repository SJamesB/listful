// Layout for grids of book covers and posters (Library, Cinema, Games).
//
// Covers are never wider than MAX_COVER_WIDTH: on a wide screen the grid gets
// more columns instead of bigger covers. A phone stays at MIN_COLUMNS, sized
// to fill its width as before.

export const MAX_COVER_WIDTH = 150;
export const MIN_COLUMNS = 3;
// Width cap for the single large cover in a detail view.
export const MAX_DETAIL_COVER_WIDTH = 300;

export function coverGrid(availableWidth: number, gap: number, aspect = 1.5) {
  const cols = Math.max(MIN_COLUMNS, Math.ceil((availableWidth + gap) / (MAX_COVER_WIDTH + gap)));
  const width = (availableWidth - gap * (cols - 1)) / cols;
  return { cols, width, height: width * aspect };
}
