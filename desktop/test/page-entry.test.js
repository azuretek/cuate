// A desktop proof wraps the page's own entry script (issue 556): a proof that copied the tag silently ran with no fixture
// once the page moved to core/build/page.js, and only its deadline said anything was wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { aroundPageEntry } from '../scripts/lib/page-entry.mjs';

const read = (rel) => readFileSync(new URL('../../' + rel, import.meta.url), 'utf8');

test('a proof\'s scripts go around the entry the page itself carries', () => {
  const page = read('core/app/index.html');
  const wrapped = aroundPageEntry(page, { before: '<script src="/proof-bridge.js"></script>', after: '<script defer src="/fixture.js"></script>' });
  const entry = /<script type="module" src="([^"]+)"><\/script>/.exec(page)[1];
  assert.ok(wrapped.includes('<script src="/proof-bridge.js"></script><script type="module" src="' + entry + '"></script><script defer src="/fixture.js"></script>'));
  assert.equal(wrapped.length, page.length + '<script src="/proof-bridge.js"></script>'.length + '<script defer src="/fixture.js"></script>'.length);
});

test('a page with no module entry is refused rather than served with no fixture', () => {
  assert.throws(() => aroundPageEntry('<html><body></body></html>', { before: 'x' }), /no module entry script/);
});

test('no desktop proof writes a copy of the page\'s entry tag', () => {
  const dir = new URL('../scripts/', import.meta.url);
  const proofs = readdirSync(dir).filter((f) => /^prove-.*\.mjs$/.test(f));
  let serving = 0;
  for (const f of proofs) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    if (!src.includes('/core/app/index.html')) continue;
    serving += 1;
    assert.ok(src.includes('aroundPageEntry('), f + ' serves the page without aroundPageEntry');
    assert.equal(/replace\(\s*'<script type="module"/.test(src), false, f + ' replaces a copy of the entry tag');
  }
  assert.ok(serving >= 4, 'the guard found the proofs that serve the page: ' + serving);
});
