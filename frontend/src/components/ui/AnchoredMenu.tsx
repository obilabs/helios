/**
 * A menu fixed to the viewport next to the button that opened it, kept on
 * screen: below the button when it fits, above it otherwise (placeMenu).
 *
 * The menu holds and measures its own position. In the Users list it is drawn
 * from memoised table columns, so a position kept in the table's state did not
 * reach the menu after it was measured, and it stayed below the window
 * (2026-12-06). State owned here re-renders the menu itself.
 */
import { useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react';
import { placeMenu, type MenuAnchor, type MenuPlacement } from '../../lib/menuPlacement';

interface AnchoredMenuProps {
  anchor: MenuAnchor;
  className?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}

export function AnchoredMenu({ anchor, className, onClick, children }: AnchoredMenuProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  // First paint below the button; corrected before the browser paints.
  const [pos, setPos] = useState<MenuPlacement>(() => ({
    top: anchor.bottom + 4,
    right: Math.max(8, window.innerWidth - anchor.right),
  }));

  useLayoutEffect(() => {
    if (!ref.current) return;
    const next = placeMenu(anchor, ref.current.scrollHeight, { width: window.innerWidth, height: window.innerHeight });
    setPos((cur) => (cur.top === next.top && cur.right === next.right && cur.maxHeight === next.maxHeight ? cur : next));
  }, [anchor.top, anchor.bottom, anchor.right]);

  return (
    <div
      ref={ref}
      className={className}
      style={{ position: 'fixed', top: pos.top, right: pos.right, maxHeight: pos.maxHeight, overflowY: pos.maxHeight ? 'auto' : undefined }}
      onClick={onClick}
    >
      {children}
    </div>
  );
}
