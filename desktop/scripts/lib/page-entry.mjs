// The one way a desktop proof adds its fixtures to the page (issue 556). A proof serves core/app/index.html itself and
// puts its bridge and fixture scripts around the page's own entry script. It finds that entry by reading the page,
// never by a copy of its tag, and refuses when there is none, so a page whose entry moves fails the proof loudly rather
// than running it with no fixture at all.
const ENTRY = /<script type="module" src="[^"]+"><\/script>/;

export function aroundPageEntry(html, { before = '', after = '' } = {}) {
  const text = String(html);
  const found = ENTRY.exec(text);
  if (!found) throw new Error('core/app/index.html carries no module entry script for the proof to wrap');
  return text.slice(0, found.index) + before + found[0] + after + text.slice(found.index + found[0].length);
}
