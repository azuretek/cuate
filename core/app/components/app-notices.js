import { reactElement, useEffect, useRef } from '../../kit/react.js';
import { Toaster, toast } from '../../kit/toast.js';
import { press } from '../../kit/press.js';
import { ActionButtonLabels } from '../../kit/button.js';
import { CloseButton } from './close-button.js';

// The sibling's card anatomy, in this document rather than a native overlay view.
// Each tone draws the sibling's own glyph for it from the shared icon set in core/spec/tokens.json.
// An error wears the warning triangle, in the danger colour (issue 350): the card's close control is already an X, so
// a circled X beside it read as a second close.
const TONE_ICONS = { ok: 'check', warn: 'alert-triangle', error: 'alert-triangle', info: 'info' };

// A press on a card's body is that notice's own action and nothing else (issue 253): the card takes the press, so it
// never falls through to the conversation or dismisses the sheet under it (issues 253, 342), and the close control and
// the in-card action keep their own presses.
function onCard(e, notice, runAction) {
  if (!notice.action) return;
  const hit = e.target && typeof e.target.closest === 'function' ? e.target : null;
  if (hit && (hit.closest('.close-button') || hit.closest('.app-notice-action'))) return;
  runAction?.(notice.action.command);
}

function NoticeCard({ n, runAction, onClose }) {
  return (
    <article className="app-notice" data-id={n.id} data-tone={n.tone} onClick={(e) => onCard(e, n, runAction)}>
      <span className="app-notice-icon icon" data-icon={TONE_ICONS[n.tone] || TONE_ICONS.info} aria-hidden="true" />
      <div className="app-notice-body">
        <span>{n.message}</span>
        {n.detail ? <span className="muted">{n.detail}</span> : null}
        {n.percent === null ? null : <progress className="app-notice-progress" aria-label="Download progress" max="1" value={n.percent} />}
        {n.action ? <button type="button" className="action-button app-notice-action" data-command={n.action.command} onClick={press(() => runAction?.(n.action.command))}><ActionButtonLabels idle={n.action.label} pending={'Working\u2026'} failure="Could not" /></button> : null}
      </div>
      <CloseButton owner="notice" label="Close notice" look="solid" title="Closes it on every device." onClose={onClose} />
    </article>
  );
}

// The notices app-root holds (rules/app-notices.js decides them, their read state and their hold), drawn by Sonner
// (issue 556). Every notice not yet read is a card under its own id, updated in place while its operation runs; one the
// page no longer lists leaves. Closing a card, with its X or by swiping it away, raises notice-read, which closes it on
// every device. Sonner places the stack from the stylesheet's --notice-* offsets (app.css), so the layer and the window
// controls it keeps clear of stay the stylesheet's.
function AppNotices({ host, notices = [], runAction }) {
  const listed = useRef(new Set());
  useEffect(() => {
    const read = (n) => host.dispatchEvent(new CustomEvent('notice-read', { detail: { id: n.id, revision: n.revision }, bubbles: true, composed: true }));
    const visible = notices.filter((n) => !n.read);
    const before = listed.current;
    listed.current = new Set(visible.map((n) => n.id));
    for (const n of visible) {
      toast.custom(() => <NoticeCard n={n} runAction={runAction} onClose={() => read(n)} />, {
        id: n.id,
        duration: Infinity,
        // A card the page still lists was closed by the person (a swipe): that is a read. One the page stopped listing
        // left because the page said so, and is not read again.
        onDismiss: () => { if (listed.current.has(n.id)) read(n); },
      });
    }
    for (const id of before) if (!listed.current.has(id)) toast.dismiss(id);
  }, [host, notices, runAction]);
  return (
    <Toaster
      position="top-right"
      containerAriaLabel="App notices"
      // A card sits one --space-1 below the stack's edge, as it did when the stack's padding placed it, so on a phone its
      // top clears the header's search row rather than landing on its edge.
      offset={{ top: 'calc(var(--notice-top) + var(--space-1))', right: 'var(--notice-right)', left: 'var(--notice-left)' }}
      mobileOffset={{ top: 'calc(var(--notice-top) + var(--space-1))', right: 'var(--notice-right)', left: 'var(--notice-left)' }}
      gap={8}
      style={{ '--width': 'var(--size-notice)' }}
      toastOptions={{ unstyled: true, className: 'app-notice-toast' }}
    />
  );
}

customElements.define('app-notices', reactElement(AppNotices, { properties: ['notices', 'runAction'] }));
