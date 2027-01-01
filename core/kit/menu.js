// The framework's one import of Base UI's menu and popover (issue 556). Base UI owns a menu's focus, its keyboard
// (arrows, Home and End, typeahead), its positioning against an anchor and its enter and exit states; the kit keeps what
// the app decides for itself: outside presses and Escape go through the one dismiss behaviour (core/kit/dismiss.js), and
// every popover wears the one caret, aimed at the control that opened it (core/kit/rules/popover.js).
import { useCallback, useEffect, useRef } from 'react';
import { caretX } from './rules/popover.js';

export { Menu } from '@base-ui/react/menu';
export { Popover } from '@base-ui/react/popover';

// Aim an open popup's caret at its control: --caret-x on the popup, read by the one caret rule in the stylesheet. The
// popup is centred under its anchor, so its box is known from the anchor and the popup's own layout width the moment it
// mounts, before Base UI has placed it and whatever its grow-in transform: the caret is aimed as the popup appears, and
// again whenever the window resizes. Returns the ref the popup takes.
export function useCaret({ aimOf, anchorOf, open }) {
  const node = useRef(null);
  const aim = useCallback(() => {
    const pop = node.current;
    const control = typeof aimOf === 'function' ? aimOf() : null;
    const anchor = typeof anchorOf === 'function' ? anchorOf() : null;
    if (!pop || !control || !anchor) return;
    const a = anchor.getBoundingClientRect();
    const width = pop.offsetWidth;
    const left = a.left + a.width / 2 - width / 2;
    const box = { left, right: left + width, width, height: pop.offsetHeight };
    const style = getComputedStyle(pop);
    const edge = pop.dataset.popoverEdge === 'top' ? style.borderTopLeftRadius : style.borderBottomLeftRadius;
    const x = caretX(control.getBoundingClientRect(), box, pop.dataset.popoverAlign || 'center', Number.parseFloat(edge) || 0);
    if (x !== null) pop.style.setProperty('--caret-x', x + 'px');
  }, [aimOf, anchorOf]);
  useEffect(() => {
    if (!open) return undefined;
    addEventListener('resize', aim);
    return () => removeEventListener('resize', aim);
  }, [open, aim]);
  return useCallback((el) => { node.current = el; if (el) aim(); }, [aim]);
}
