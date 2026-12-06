/**
 * Where to put a menu that opens from a button, in viewport coordinates.
 *
 * The Users row menu always opened below its button. For a row near the bottom
 * of the window it opened off-screen, and with position: fixed the page cannot
 * scroll to it, so its items could not be reached (2026-12-05). Open below when
 * it fits, above when it fits there, and otherwise on the roomier side with a
 * height limit so the menu scrolls inside itself.
 */
export interface MenuAnchor {
  top: number;
  bottom: number;
  right: number;
}

export interface MenuPlacement {
  top: number;
  right: number;
  maxHeight?: number;
}

export function placeMenu(
  anchor: MenuAnchor,
  menuHeight: number,
  viewport: { width: number; height: number },
  gap = 4,
  margin = 8,
): MenuPlacement {
  const right = Math.max(margin, viewport.width - anchor.right);
  const below = anchor.bottom + gap;
  const spaceBelow = viewport.height - margin - below;
  const spaceAbove = anchor.top - gap - margin;

  if (menuHeight <= spaceBelow) return { top: below, right };
  if (menuHeight <= spaceAbove) return { top: anchor.top - gap - menuHeight, right };

  if (spaceBelow >= spaceAbove) return { top: below, right, maxHeight: Math.max(0, spaceBelow) };
  return { top: margin, right, maxHeight: Math.max(0, spaceAbove) };
}
