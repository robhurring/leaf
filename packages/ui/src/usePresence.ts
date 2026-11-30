// Keeps a panel mounted long enough to slide out, and says when it is sliding in. A panel
// slides only when its own switch (`by`) is what opened or closed it, on a page that is ready:
// one open from the start is just open, and one that appears because its content arrived, or
// goes because the file has no use for it, is there or gone at once. Nothing slides as the
// page loads. With reduced motion (or no matchMedia, as in tests) a panel never slides.
import { useEffect, useState } from 'react';

export type Presence = 'opening' | 'open' | 'closing' | null;

const reduced = () =>
  typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches;

export function usePresence(open: boolean, ms = 220, by: unknown = open, ready = true): Presence {
  // The last `open` and switch whose slide has finished; while both differ, the panel is on
  // its way.
  const [settled, setSettled] = useState({ open, by });
  const same = settled.open === open && Object.is(settled.by, by);
  const slides = ready && settled.open !== open && !Object.is(settled.by, by) && !reduced();
  useEffect(() => {
    if (same) return;
    if (!slides) return setSettled({ open, by });
    const t = setTimeout(() => setSettled({ open, by }), ms);
    return () => clearTimeout(t);
  }, [open, by, same, slides, ms]);
  if (!slides) return open ? 'open' : null;
  return open ? 'opening' : 'closing';
}
