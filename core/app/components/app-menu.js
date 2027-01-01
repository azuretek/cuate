import { reactElement } from '../../kit/react.js';
import { Menu, Popover, useCaret } from '../../kit/menu.js';
import { press } from '../../kit/press.js';

// A menu the chats header opens (issue 556): the sort order, the search mode, and the filters. Base UI draws it, places
// it under the header at the header's width, and gives it a menu's keyboard; the host keeps the rest. The host holds
// whether it is open and registers it, by the name it hands down as dismiss, with the kit's one outside-dismiss
// behaviour, so a press outside or Escape closes it exactly as it closes every other panel, and Base UI's own outside
// press is left unused. The popup is drawn into the host's menu layer, inside the host, which is where the kit looks
// for a panel it registered.
//
// kind "radio" is a list of choices, one marked (the sort order, the search mode); kind "toggles" is a row of chips
// each on or off (the filters), which stays open while they are changed.
function AppMenu({ dismiss, open = false, kind = 'radio', label = '', panel = '', items = [], layerOf, anchorOf, aimOf, onPick, onClose }) {
  const popup = useCaret({ aimOf, anchorOf, open });
  const layer = typeof layerOf === 'function' ? layerOf() : null;
  if (!layer) return null;
  const change = (next, details) => {
    if (next || (details && details.reason === 'outside-press')) return;
    onClose?.();
  };
  const place = { className: 'menu-positioner', anchor: anchorOf, side: 'bottom', align: 'center', sideOffset: 0 };
  if (kind === 'toggles') {
    return (
      <Popover.Root open={open} onOpenChange={change} modal={false}>
        <Popover.Portal container={layer}>
          <Popover.Positioner {...place}>
            <Popover.Popup ref={popup} className={panel} aria-label={label} data-dismiss={dismiss} data-popover data-popover-edge="top" data-caret-self>
              <div className="filter-menu-row">
                {items.map((it) => <button key={it.value} type="button" className="chip" aria-pressed={it.checked ? 'true' : 'false'} onClick={press(() => onPick?.(it.value))}>{it.label}</button>)}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    );
  }
  const current = (items.find((it) => it.checked) || {}).value ?? null;
  return (
    <Menu.Root open={open} onOpenChange={change} modal={false}>
      <Menu.Portal container={layer}>
        <Menu.Positioner {...place}>
          <Menu.Popup ref={popup} className={panel} aria-label={label} data-dismiss={dismiss} data-popover data-popover-edge="top" data-caret-self>
            <Menu.RadioGroup className="menu-choices" value={current} onValueChange={(value) => onPick?.(value)}>
              {items.map((it) => (
                <Menu.RadioItem key={it.value} value={it.value} className="sort-choice" closeOnClick>
                  <span className="sort-check" aria-hidden="true"><Menu.RadioItemIndicator className="icon" data-icon="check" /></span>
                  {it.note ? <span className="search-choice">{it.label}<span className="sort-choice-note">{it.note}</span></span> : it.label}
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

customElements.define('app-menu', reactElement(AppMenu, {
  properties: ['open', 'kind', 'label', 'panel', 'items', 'layerOf', 'anchorOf', 'aimOf', 'onPick', 'onClose'],
  attributes: ['dismiss'],
}));
