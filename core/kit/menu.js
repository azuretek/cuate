// The framework's one import of Base UI's menu and popover (issue 556). Base UI owns a menu's focus, its keyboard
// (arrows, Home and End, typeahead), its positioning against an anchor and its enter and exit states; the kit keeps what
// the app decides for itself: outside presses and Escape go through the one dismiss behaviour (core/kit/dismiss.js), and
// every popover wears the one caret, aimed at the control that opened it (core/kit/rules/popover.js).
import { useLayoutEffect } from 'react';
import { caretX } from './rules/popover.js';

export { Menu } from '@base-ui/react/menu';
export { Popover } from '@base-ui/react/popover';

// Aim an open popup's caret at its control: --caret-x on the popup, read by the one caret rule in the stylesheet. Base
// UI places the popup after it draws and may move it while it grows in, so the aim is read on painted frames until it
// has held for two in a row with no animation running, and again whenever the window resizes.
export function useCaret(popup, aimOf, open) {
  useLayoutEffect(() => {
    if (!open) return undefined;
    let frame = 0;
    let last = null;
    let held = 0;
    const aim = () => {
      const pop = popup.current;
      const control = typeof aimOf === 'function' ? aimOf() : null;
      let x = null;
      if (pop && control) {
        const style = getComputedStyle(pop);
        const edge = pop.dataset.popoverEdge === 'top' ? style.borderTopLeftRadius : style.borderBottomLeftRadius;
        x = caretX(control.getBoundingClientRect(), pop.getBoundingClientRect(), pop.dataset.popoverAlign || 'center', Number.parseFloat(edge) || 0);
        if (x !== null) pop.style.setProperty('--caret-x', x + 'px');
      }
      const moving = Boolean(pop && typeof pop.getAnimations === 'function' && pop.getAnimations().length);
      held = x !== null && x === last && !moving ? held + 1 : 0;
      last = x;
      if (held < 2) frame = requestAnimationFrame(aim);
    };
    const again = () => { held = 0; cancelAnimationFrame(frame); aim(); };
    aim();
    addEventListener('resize', again);
    return () => { cancelAnimationFrame(frame); removeEventListener('resize', again); };
  }, [open, popup, aimOf]);
}
