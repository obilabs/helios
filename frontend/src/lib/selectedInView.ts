/**
 * Rows that are both ticked and in the list on screen.
 *
 * The table keeps its tick state keyed by row id. When the list changes (a
 * different tab, a status filter, a search), ticks on rows that are no longer
 * shown must not count: otherwise the bulk bar says "1 user selected" over an
 * empty list and Suspend or Delete acts on someone the admin cannot see.
 */
export function selectedInView<T extends { id: string }>(
  selection: Record<string, boolean>,
  rows: readonly T[],
): T[] {
  return rows.filter((row) => selection[row.id] === true);
}
