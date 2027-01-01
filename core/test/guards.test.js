// Guards that hold the framework's rules: they fail the build rather than rely on anyone remembering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokensCss, accentColorset } from '../kit/rules/tokens.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SKIP = new Set(['node_modules', '.git', 'out', 'dist', 'vendor']);
const walk = (dir) => readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
  if (SKIP.has(e.name)) return [];
  const rel = dir === '.' ? e.name : dir + '/' + e.name;
  return e.isDirectory() ? walk(rel) : [rel];
});
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const json = (f) => JSON.parse(read(f));
const importsOf = (src) => [...src.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] || m[2] || m[3]);
const CODE = /\.(?:c|m)?js$/;

test('framework code in core/kit imports only from core/kit and the packages core declares', () => {
  // A package is one core/package.json names (issue 556), pinned by the lockfile and bundled into core/build/page.js;
  // anything else must be a file inside the kit.
  const declared = Object.keys(json('core/package.json').dependencies || {});
  const isDeclared = (spec) => declared.some((name) => spec === name || spec.startsWith(name + '/'));
  for (const f of walk('core/kit').filter((f) => CODE.test(f))) {
    for (const spec of importsOf(read(f))) {
      if (isDeclared(spec)) continue;
      assert.ok(spec.startsWith('.'), f + ' imports ' + spec);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      assert.ok(target.startsWith('core/kit/'), f + ' reaches outside the kit: ' + spec);
    }
  }
});

// The code only: comments and string/template literals removed, so a word that is data (an emoji keyword such
// as 'window' or 'fetch') is not read as an I/O call. A node builtin import is checked on the source itself,
// because there the specifier is a string.
const codeOnly = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\/\/[^\n]*/g, ' ')
  .replace(/'(?:[^'\\]|\\.)*'/g, "''")
  .replace(/"(?:[^"\\]|\\.)*"/g, '""')
  .replace(/`(?:[^`\\]|\\.)*`/g, '``');

test('rule modules do no I/O and read no clock', () => {
  const impure = /\b(?:fetch|WebSocket|XMLHttpRequest|localStorage|sessionStorage|indexedDB|setTimeout|setInterval|require)\b|performance\.now|Date\.now|process\.|new Date\(\s*\)/;
  for (const f of walk('core').filter((f) => /\/rules\/[^/]+\.js$/.test(f))) {
    const src = read(f);
    const m = impure.exec(codeOnly(src));
    assert.equal(m, null, f + ' uses ' + (m && m[0]));
    assert.equal(/from\s+['"]node:/.exec(src), null, f + ' imports a node builtin');
  }
});

test('every custom element is defined in core, named app- or kit-', () => {
  for (const f of [...walk('desktop'), ...walk('server'), ...walk('scripts')].filter((f) => CODE.test(f))) assert.ok(!/customElements\.define/.test(read(f)), f);
  const names = walk('core/app/components').map((f) => /customElements\.define\('([^']+)'/.exec(read(f))?.[1]).filter(Boolean);
  assert.ok(names.length > 0);
  assert.ok(names.every((n) => n.startsWith('app-') || n.startsWith('kit-')), names.join(', '));
});

test('every component that defines a custom element is imported by the page', () => {
  // A tag in a template does nothing on its own: the module's import is what runs customElements.define, so a
  // component whose last named import is taken away stays an unknown element in the page, with no children at all.
  // The emoji panel was exactly that, and the desktop smoke saw it as a panel that never opened (issue 494).
  const seen = new Set();
  const queue = ['core/app/main.js'];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    for (const spec of importsOf(read(f))) {
      if (!spec.startsWith('.')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      if (!seen.has(target) && existsSync(path.join(ROOT, target))) queue.push(target);
    }
  }
  const components = walk('core/app/components').filter((f) => /customElements\.define\(/.test(read(f)));
  assert.ok(components.length > 5, 'the guard found the components: ' + components.length);
  for (const f of components) assert.ok(seen.has(f), f + ' defines a custom element that no import reaches from the page');
});

test('component CSS carries no literal colours or lengths', () => {
  for (const f of walk('core/app/styles').filter((f) => f.endsWith('.css') && !f.endsWith('tokens.css'))) {
    const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/.exec(src), null, f + ' has a literal colour');
    const body = src.split('\n').filter((l) => !l.trim().startsWith('@media')).join('\n');
    const lengths = (body.match(/(?<![\w-])\d*\.?\d+(?:px|rem|em|ms|s|vh|vw)\b/g) || []).filter((v) => v !== '1px');
    assert.deepEqual(lengths, [], f + ' has literal lengths');
  }
});

test('no component writes a style attribute, which the page\'s Content-Security-Policy drops', () => {
  // style-src 'self' refuses inline style attributes, so one written in a template never applies: the System, Light,
  // Dark thumb's position was one, and it never left System (issue 135). Custom properties are set with
  // style.setProperty or chosen by an attribute selector in the stylesheet.
  // A React component's style={{ ... }} object is not an attribute: React applies it through the element's style
  // property, which the policy leaves alone (Sonner places every notice that way), so only the markup form is refused
  // (issue 556).
  for (const f of walk('core/app/components')) assert.equal(/\sstyle=(?!\{\{)/.test(read(f)), false, f + ' writes a style attribute');
});

test('the page\'s Content-Security-Policy lets the viewer play media it fetched', () => {
  // The media viewer plays a video, and a Live Photo's motion, from a blob URL of the file it fetched. With no media-src
  // the policy falls back to default-src 'self', which refuses blob:, and WebKit reports the refused load as an
  // unsupported source (NotSupportedError) rather than as the policy, so on iPhone the motion never played (issue 386).
  const html = read('core/app/index.html');
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
  assert.ok(policy, 'the page declares its Content-Security-Policy');
  const directives = Object.fromEntries(policy[1].split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([name, ...sources]) => [name, sources]));
  assert.ok(directives['media-src'], 'the policy names media-src rather than leaving media to default-src');
  assert.deepEqual(directives['media-src'].slice().sort(), ["'self'", 'blob:'], "media-src allows the page's own files and the blobs it fetched, nothing else");
});

test('the scrollbars are one set, on the containers that scroll', () => {
  // One set for the whole app, on the scroll containers rather than a component each, and no ::-webkit-scrollbar:
  // a width there turns an overlay scrollbar into a classic one, which ends the overlay behaviour a platform draws
  // its own bar with. A component that carried the styling itself would be a second set, so both fail here.
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((css.match(/scrollbar-(?:width|color)\s*:/g) || []).length, 2, 'the scrollbar styling is one set');
  assert.equal(/::-webkit-scrollbar/.test(css), false, 'a platform drawing overlay scrollbars keeps them');
  for (const f of walk('core/app/components')) assert.equal(/scrollbar/i.test(read(f)), false, f + ' styles a scrollbar');
});

test('the send arrow takes its size and weight from the tokens, and its circle is the row\'s own', () => {
  // The arrow is the shared icon set's stroked glyph rather than a text arrow: its size is the button's own fraction,
  // so it fills the circle and scales with it, and its weight is the glyph's own stroke width in the token set, so it
  // reads as a real arrow. The circle is the composer row's own control size, the compact tool size of the attach and
  // emoji controls beside the field (issue 216), it carries no ring of its own, and both its fill and the arrow's
  // colour come from the button's role tokens, so an imported theme restyles it.
  const tokens = json('core/spec/tokens.json');
  const glyph = tokens.icons.glyphs['arrow-up'];
  assert.ok(glyph, 'the arrow-up glyph is in the token set');
  assert.ok(Number(glyph['stroke-width'] || tokens.icon.stroke) >= 2, 'the arrow carries a real stroke weight');
  const size = tokens.size['send-icon'];
  assert.equal(typeof size, 'string', 'the send arrow has a size token');
  assert.match(size, /var\(--size-tool\)/, 'the arrow scales with the button');
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.send\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the .send rule exists');
  assert.match(rule[1], /width:\s*var\(--size-tool\)/, 'the circle is the composer row control size');
  assert.match(rule[1], /height:\s*var\(--size-tool\)/, 'the circle is the composer row control size');
  assert.match(rule[1], /border:\s*0\s*;/, 'the button carries no border');
  assert.equal(/box-shadow|outline/.test(rule[1]), false, 'the button carries no ring');
  assert.match(rule[1], /background:\s*var\(--role-button\)/, 'the fill comes from the role token');
  assert.match(rule[1], /color:\s*var\(--role-button-fg\)/, 'the arrow colour comes from the role token');
  const arrow = /\.send\s+\.icon\s*\{([^}]*)\}/.exec(css);
  assert.ok(arrow, 'the send arrow is styled from the button');
  assert.match(arrow[1], /width:\s*var\(--size-send-icon\)/, 'the arrow size comes from its token');
  const markup = read('core/app/components/app-composer.js');
  assert.ok(markup.includes('class="send"') && markup.includes('data-icon="arrow-up"'), 'the button carries the arrow glyph');
  assert.ok(/class="send"[^>]*aria-label="Send"/.test(markup), 'the button keeps its accessible name');
  assert.equal(/style=/.test(markup), false, 'the glyph carries no inline style');
});

test('the send button is no larger than the composer row it sits in', () => {
  // The field is one line tall at its smallest: its font's line box, its own padding and its border. The send button
  // sits flush at the end of that row as the composer's own control size, the same compact tool size the attach and
  // emoji controls beside the field take (issue 216, 187), and the arrow inside it is the button's own fraction again.
  // The guard therefore bounds the row's controls by the tool size rather than the avatar size, each from its token.
  const tokens = json('core/spec/tokens.json');
  const px = (v) => parseFloat(v);
  const row = px(tokens.font.line) * px(tokens.font['size-md']) + 2 * px(tokens.space['2']) + 2 * px(tokens.size.border);
  assert.ok(px(tokens.size.tool) <= row, 'the composer controls (' + tokens.size.tool + ') outgrow the composer row (' + row.toFixed(1) + 'px)');
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const send = /\.send\s*\{([^}]*)\}/.exec(css);
  assert.ok(send && /width:\s*var\(--size-tool\)/.test(send[1]), 'the send button takes the composer row control size (issue 216)');
  assert.ok(send && /height:\s*var\(--size-tool\)/.test(send[1]), 'the send button takes the composer row control size (issue 216)');
  const tool = /\.tool\s*\{([^}]*)\}/.exec(css);
  assert.ok(tool && /width:\s*var\(--size-tool\)/.test(tool[1]), 'the tool controls take the compact tool size (issue 187)');
});

test('the product name lives only where naming.json says', () => {
  const naming = json('core/spec/naming.json');
  const re = new RegExp(naming.slug, 'i');
  const files = [...walk('core'), ...walk('server'), ...walk('desktop'), ...walk('scripts')].filter((f) => CODE.test(f) || /\.(?:css|html)$/.test(f));
  for (const f of files) assert.ok(!re.test(read(f)), f + ' carries the product name');
  const pkg = json('package.json');
  assert.equal(pkg.name, naming.slug);
  assert.ok(pkg.repository.url.includes(naming.repo));
});

test('tokens.css is fresh', () => {
  assert.equal(read('core/app/styles/tokens.css'), tokensCss(json('core/spec/tokens.json')));
});

// No surface wears a platform's accent (issue 59): the system blue an iOS asset catalog, an Android resource or the
// page's own native controls fall back to is replaced by the tokens' accent, so a caret, a text selection, a native
// control or a launcher tile never shows a colour the theme did not choose.
test('no shell wears a platform accent: the phone shells and the page take theirs from the tokens', () => {
  const spec = json('core/spec/tokens.json');
  const ios = 'ios/' + json('core/spec/naming.json').product;
  const SYSTEM_BLUES = /#(?:007aff|0a84ff|0040dd|409cff|0071e3)\b/i;
  // The per-choice launcher tiles (values/app_icons.xml, issue 246) hold the colours a person explicitly picked from
  // Settings, one of them Azul; they are a choice, not a fallback, so they are not held to this rule. The default
  // launcher tile, the accent colour set and every native control still are.
  const shells = [...walk(ios), ...walk('android/app/src/main')].filter((f) => /\.(?:json|xml|swift|kt|plist)$/.test(f)).filter((f) => f !== 'android/app/src/main/res/values/app_icons.xml');
  for (const f of shells) assert.equal(SYSTEM_BLUES.test(read(f)), false, f + ' carries a platform system blue');
  assert.deepEqual(json(ios + '/Assets.xcassets/AccentColor.colorset/Contents.json'), accentColorset(spec), 'the iOS accent colour set is the tokens\' accent, light and dark (pnpm run tokens)');
  const launcher = /<color name="ic_launcher_background">(#[0-9A-Fa-f]{6})<\/color>/.exec(read('android/app/src/main/res/values/colors.xml'))[1].toLowerCase();
  assert.equal(launcher, spec.color.light.accent.toLowerCase(), 'the Android launcher tile is the tokens\' accent, as the app icon\'s tile is (issue 189)');
  const css = read('core/app/styles/app.css');
  assert.match(css, /:root\s*\{[^}]*caret-color:\s*var\(--color-accent\)/, 'the caret is the theme\'s accent');
  assert.match(css, /:root\s*\{[^}]*accent-color:\s*var\(--color-accent\)/, 'native form controls take the theme\'s accent');
  assert.match(css, /::selection\s*\{[^}]*background:\s*var\(--color-selection\)/, 'selected text is drawn in the theme\'s selection colour');
});

test('the vendored pdf.js build is the pinned one (issue 374)', () => {
  const pins = {
    'core/kit/vendor/pdfjs/pdf.min.js': '57456c8e0c81e46be31174b499ef77f2b9f5ee46d04412ba627320a36755d4c2',
    'core/kit/vendor/pdfjs/pdf.worker.min.js': '9536359f1b8367850d485731ca1d5e45c159a7b7a0912325e539937aa21ceb18',
  };
  for (const [f, pin] of Object.entries(pins)) assert.equal(createHash('sha256').update(readFileSync(path.join(ROOT, f))).digest('hex'), pin, f);
});

test('the vendored Lit build is the pinned one', () => {
  const h = createHash('sha256').update(readFileSync(path.join(ROOT, 'core/kit/vendor/lit-core.min.js'))).digest('hex');
  assert.equal(h, 'f607f470475d8ab790754cb70f72cdbe2390c4a57ab59df6cdb360eeb72bd87c');
});

test('the API spec is complete and consistent', () => {
  const api = json('core/spec/api.json');
  const known = new Set(['string', 'number', 'boolean', 'object', 'binary', ...Object.keys(api.models)]);
  const base = (t) => t.replace(/\?$/, '').replace(/\[\]$/, '');
  const scopes = new Set(Object.values(api.scopes).flat());
  for (const r of api.routes) {
    assert.ok(r.id && r.method && r.path && r.scope, JSON.stringify(r));
    assert.ok(r.scope === 'none' || r.scope === 'any' || scopes.has(r.scope), r.id + ' has an unknown scope');
    assert.ok(known.has(base(r.returns)), r.id + ' returns an unknown type');
    if (r.body) assert.ok(known.has(r.body), r.id + ' takes an unknown body');
  }
  for (const t of Object.values(api.events)) assert.ok(known.has(t), t);
  for (const [name, p] of Object.entries(api.paging)) assert.ok(Number.isInteger(p.default) && Number.isInteger(p.max) && p.default >= 1 && p.default <= p.max, 'paging for ' + name);
  for (const [name, fields] of Object.entries(api.models)) for (const t of Object.values(fields)) assert.ok(known.has(base(t)), name + ' uses ' + t);
});

test('every log event has a level, a message and typed fields', () => {
  const spec = json('core/spec/log-events.json');
  for (const [name, e] of Object.entries(spec.events)) {
    assert.ok(spec.levels.includes(e.level), name);
    assert.equal(typeof e.msg, 'string', name);
    for (const t of Object.values(e.fields)) assert.match(t, /^(?:string|number|boolean)\??$/, name);
  }
});

test('no em dash anywhere in the repository', () => {
  for (const f of walk('.').filter((f) => /\.(?:c|m)?js$|\.(?:json|md|css|html|ya?ml)$/.test(f))) assert.ok(!read(f).includes('\u2014'), f);
});

test('the app never names the messaging transport', () => {
  // The transport is an implementation fact. The repository says which client it provides (README.md, package.json),
  // the docs explain the engine, the engine adapter maps its JSON, the server drives the Mac app that carries it, and
  // the fixtures, the generated bundle and the server's log spec hold it (issue 56). Everywhere a person reads the
  // app it is not named. These allowed paths are named here, so a match anywhere else fails rather than by accident.
  const NAMES = /\biMessage\b|\bMessages\b/;
  const ALLOWED = ['README.md', 'package.json', 'docs/', 'server/', 'core/test/', 'core/build/', 'core/fixtures/',
    'core/spec/log-events.json', 'core/app/rules/engine-imsg.js', 'scripts/gen-engine-fixtures.mjs'];
  const allowed = (f) => ALLOWED.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
  for (const f of walk('.').filter((f) => /\.(?:c|m)?js$|\.(?:json|md|css|html|ya?ml)$/.test(f))) {
    if (allowed(f)) continue;
    const m = NAMES.exec(read(f));
    assert.equal(m, null, f + ' names the transport: ' + (m && m[0]));
  }
});

// Every button in the app goes through the kit's one press behaviour (issue 140): its click is press(...), or a handler
// the component built with press(...), and a submit button's form submits through press(...). A button that set its
// own busy state or its own busy disabling would be a second behaviour beside the kit's, so both fail here too.
test('every button in core/app goes through the kit press behaviour', () => {
  const tags = (src) => {
    const out = [];
    for (let i = src.indexOf('<button'); i >= 0; i = src.indexOf('<button', i + 1)) {
      let depth = 0;
      let j = i;
      for (; j < src.length; j += 1) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        else if (src[j] === '>' && depth === 0) break;
      }
      out.push(src.slice(i, j + 1));
    }
    return out;
  };
  let seen = 0;
  for (const f of walk('core/app').filter((f) => CODE.test(f))) {
    const src = read(f);
    const built = new Set([...src.matchAll(/this\.(\w+)\s*=\s*press\(/g)].map((m) => m[1]));
    const viaPress = (expr) => /^press\(/.test(expr) || (/^this\.(\w+)$/.test(expr) && built.has(expr.slice(5)));
    for (const tag of tags(src)) {
      seen += 1;
      // A Lit template binds @click=${...}; a React component binds onClick={...} (issue 556).
      const click = /(?:@click=\$\{|onClick=\{)\s*([^\s}]+(?:\([^]*?)?)/.exec(tag);
      if (/type="submit"/.test(tag)) {
        const submit = /(?:@submit=\$\{|onSubmit=\{)\s*([\w.]+\(?)/.exec(src);
        assert.ok(submit && viaPress(submit[1].replace(/\($/, '(')), f + ': a submit button whose form does not submit through press(): ' + tag.slice(0, 80));
      } else {
        assert.ok(click && viaPress(click[1]), f + ': a button that does not go through press(): ' + tag.slice(0, 80));
      }
      assert.ok(!/aria-busy|aria-disabled|data-press/.test(tag), f + ': a button that draws its own press state: ' + tag.slice(0, 80));
      assert.ok(!/\?disabled=\$\{[^}]*(?:busy|Busy|loading|Loading|pending|Pending)/.test(tag), f + ': a button with its own busy disabling: ' + tag.slice(0, 80));
    }
  }
  assert.ok(seen > 20, 'the guard found the buttons');
});

// Every scroll container keeps its place across a re-render and a resize (issue 142): each selector the stylesheet
// lets scroll is the scroller of a keepScroll() in a component.
test('every scrolled view keeps its place through the kit', () => {
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const scrolled = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => /overflow(?:-y|-x)?\s*:\s*(?:auto|scroll)/.test(m[2]))
    .flatMap((m) => m[1].split(',').map((s) => s.trim()))
    .filter((s) => s && !s.startsWith('@'))
    // A text field is not a view of items: the browser scrolls it to its caret, and the message box past its maximum
    // height is the one that does (issue 139), with its text, caret and selection kept by the field itself.
    .filter((s) => !/(?:^|\s)textarea(?:[.:[\s]|$)/.test(s));
  assert.ok(scrolled.length >= 4, 'the guard found the scroll containers: ' + scrolled.join(', '));
  const components = walk('core/app/components').map(read).join('\n');
  const kept = new Set([...components.matchAll(/keepScroll\(this,\s*\{\s*scroller:\s*'([^']+)'/g)].map((m) => m[1]));
  for (const s of scrolled) assert.ok(kept.has(s), s + ' scrolls but no component keeps its place with keepScroll()');
});

// Nothing reloads the page or rebuilds a view from empty (issue 142). No code asks the page or the window to load
// again, and no component empties a list and then waits for its replacement: data is replaced in one step.
test('nothing reloads the page or clears a list before its replacement arrives', () => {
  const RELOAD = /location\.reload|location\.(?:assign|replace)\(|location\.href\s*=|window\.location\s*=|webContents\.reload|\.reloadIgnoringCache|\.loadURL\(/;
  for (const f of [...walk('core/app'), ...walk('core/kit'), ...walk('desktop/src')].filter((f) => CODE.test(f))) {
    const src = read(f);
    const hits = src.split('\n').filter((l) => RELOAD.test(l));
    // The shell loads the page once, when it creates the window.
    const allowed = f === 'desktop/src/main.js' ? hits.filter((l) => !/win\.loadURL\('app:\/\/bundle\/app\/index\.html'\)/.test(l)) : hits;
    assert.deepEqual(allowed, [], f + ' reloads the page');
    if (f === 'desktop/src/main.js') assert.equal(hits.length, 1, 'the window loads the page once');
  }
  for (const f of walk('core/app/components').filter((f) => CODE.test(f))) {
    const src = read(f);
    for (const m of src.matchAll(/\n {2}async (\w+)\([^)]*\)\s*\{([\s\S]*?)\n {2}\}\n/g)) {
      const body = m[2];
      const cleared = /this\.\w+\s*=\s*(?:\[\]|\{\})/.exec(body);
      if (!cleared) continue;
      const waits = body.indexOf('await', cleared.index);
      assert.equal(waits, -1, f + ' ' + m[1] + '() clears ' + cleared[0] + ' and then waits for its replacement');
    }
  }
});

// The Android shell handles a rotation, a split-screen resize, a keyboard and a dark-mode change itself, so none of them
// recreates the activity, which would load the page again from nothing (issue 142). iOS's web view never reloads on
// rotation, so it needs no counterpart.
test('the Android shell keeps its page through rotation and resizing', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  const m = /android:name="\.MainActivity"[\s\S]*?android:configChanges="([^"]+)"/.exec(manifest);
  assert.ok(m, 'MainActivity declares the changes it handles');
  const handled = new Set(m[1].split('|'));
  for (const c of ['orientation', 'screenSize', 'smallestScreenSize', 'screenLayout', 'keyboard', 'keyboardHidden', 'navigation', 'uiMode']) assert.ok(handled.has(c), 'a change of ' + c + ' would reload the page');
});
// A reactive property named like one of the element's own methods replaces that method on the instance, so the next
// render calls a value and throws. It happened once (issue 134: a `section` property over the method that draws a
// section), and only the desktop smoke caught it, so it is held here.
test('no component declares a property with the name of one of its methods', () => {
  for (const f of walk('core/app/components').filter((f) => f.endsWith('.js'))) {
    const src = read(f);
    const block = /static properties = \{([\s\S]*?)\n {2}\};|static properties = \{([^\n]*)\};/.exec(src);
    if (!block) continue;
    const props = [...(block[1] || block[2]).matchAll(/(\w+):\s*\{/g)].map((m) => m[1]);
    const methods = new Set([...src.matchAll(/^ {2}(?:async |get |set |static )?(\w+)\s*\([^)]*\)\s*\{/gm)].map((m) => m[1]));
    for (const p of props) assert.ok(!methods.has(p), f + ': the property ' + p + ' would replace the method ' + p + '()');
  }
});

test('every icon a component draws is one the icon set holds, and no control draws a text glyph for an icon', () => {
  const glyphs = json('core/spec/tokens.json').icons.glyphs;
  const used = new Set();
  for (const f of walk('core/app/components').filter((f) => CODE.test(f))) {
    const src = read(f);
    for (const m of src.matchAll(/data-icon="([^"]+)"/g)) { used.add(m[1]); assert.ok(glyphs[m[1]], f + ' draws ' + m[1] + ', which the set does not hold'); }
    assert.equal(/>[\u2190\u2191\u2193\u270e\u2715\u2261\u21c5\u2699\u2713]</.exec(src.replace(/class="send"[^>]*>\\u2191/, '')), null, f + ' draws an icon as a text glyph');
  }
  for (const name of ['list-filter', 'arrow-up-down', 'settings', 'check', 'arrow-left', 'x', 'chevron-down', 'pencil', 'info', 'paperclip', 'smile-plus']) assert.ok(used.has(name), name + ' is drawn');
});

// The composer's attach and emoji controls are compact icon buttons, and the attach control opens the shell's own
// picker with no menu of ours (issue 187). The filter it hands the picker is the attach rule's token, empty, so the
// platform's own picker decides (a phone asks for a photo, a video, the camera or a document; a desktop opens its file
// dialog) and we keep no type menu. The emoji control still opens the app's own panel, which a system picker cannot
// serve, and it draws the icon set's smiley, never an emoji character.
test('the composer is compact icon buttons, and attach opens the system picker with no menu of ours (issue 187)', () => {
  const tokens = json('core/spec/tokens.json');
  assert.equal(typeof tokens.size.tool, 'string', 'the tool buttons are sized from a token');
  assert.ok(tokens.icons.glyphs.paperclip, 'the attach control draws the icon set paperclip');
  assert.ok(tokens.icons.glyphs['smile-plus'], 'the emoji control draws the icon set smile-plus');
  const src = read('core/app/components/app-composer.js');
  assert.ok(/data-icon="paperclip"/.test(src), 'the attach control draws the paperclip glyph');
  assert.ok(/data-icon="smile-plus"/.test(src), 'the emoji control draws the smiley glyph, not an emoji character');
  assert.equal(/attach-menu|ATTACH_ACTIONS|toggleAttach/.test(src), false, 'the type menu and the code behind it are gone');
  assert.match(src, /aria-label="Attach"[^>]*@click=\$\{press\(\(\) => this\.openAttach\(\)\)\}/, 'the attach control opens the picker on one press');
  assert.match(src, /input\.accept = ATTACH_ACCEPT;/, 'the control hands the picker the attach rule filter');
  assert.match(src, /input\.click\(\);/, 'the control opens the picker itself');
  assert.equal(/aria-haspopup="menu"/.test(src), false, 'the attach control opens no menu of ours');
  assert.equal(/\u{1F642}/.test(src), false, 'no emoji character is drawn as the emoji icon');
  assert.match(src, /aria-label="Emoji" aria-haspopup="dialog"/, 'the emoji control still opens the app panel');
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.tool\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the tool rule exists');
  assert.match(rule[1], /width:\s*var\(--size-tool\)/, 'the control width comes from the token');
  assert.match(rule[1], /height:\s*var\(--size-tool\)/, 'the control height comes from the token');
  assert.equal(/\.attach-menu/.test(css), false, 'the menu styles are gone');
});

// Every close (X) control is the one shared control (issue 213). Only core/app/components/close-button.js draws a
// button with a Close or Dismiss label, a close or dismiss class, or the x glyph (a delete keeps the x glyph, labelled
// Delete, and a backdrop is the press outside, never a close control); the image viewer, the thread card and the
// notices draw theirs through it; and its stylesheet rule makes the whole button the hit area, a square around the
// drawn circle sized from a token, with no window drag on it or on any backdrop or notice card drawn over the headers.
test('every close control is the shared close button, whose whole circle takes the press', () => {
  const SHARED = 'core/app/components/close-button.js';
  const buttonTags = (src) => {
    const out = [];
    for (const m of src.matchAll(/<button\b/g)) {
      let depth = 0;
      let j = m.index;
      for (; j < src.length; j += 1) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        else if (src[j] === '>' && depth === 0) break;
      }
      // The glyph is the button's first child, so it is read with the tag.
      out.push(src.slice(m.index, src.indexOf('</button>', j) + 1 || j + 1));
    }
    return out;
  };
  const isClose = (tag) => /aria-label="?(?:Close|Dismiss)\b/.test(tag) || /class="(?:[^"]*[\s-])?(?:close|dismiss)(?:[\s-][^"]*)?"/.test(tag)
    || (/data-icon="x"/.test(tag) && !/aria-label=\$\{'Delete |aria-label="Delete /.test(tag));
  for (const f of walk('core/app').filter((f) => CODE.test(f) && f !== SHARED)) {
    for (const tag of buttonTags(read(f))) {
      if (/class="scrim"/.test(tag)) continue;
      assert.ok(!isClose(tag), f + ': a close control of its own; draw it with closeButtonHtml from close-button.js: ' + tag.slice(0, 120));
    }
  }
  // A Lit surface draws it with closeButtonHtml, a React one with CloseButton (issue 556); both live in the one file.
  for (const [f, owner] of [['core/app/components/app-image-viewer.js', 'viewer'], ['core/app/components/app-conversation.js', 'thread'], ['core/app/components/app-notices.js', 'notice']]) {
    assert.match(read(f), new RegExp("closeButtonHtml\\(\\{ owner: '" + owner + "'|<CloseButton owner=\"" + owner + "\""), f + ' draws its close control through the shared one');
  }
  const shared = read(SHARED);
  const sharedTags = buttonTags(shared);
  assert.ok(sharedTags.length === 2 && sharedTags.every((t) => /data-icon="x"/.test(t)), 'the shared control is one button in each form, the x glyph');
  assert.ok(/@click=\$\{press\(/.test(sharedTags[0]) && /onClick=\{press\(/.test(sharedTags[1]), 'each goes through the kit press');
  const css = read('core/app/styles/app.css');
  const rule = /^\.close-button \{([^}]*)\}/m.exec(css);
  assert.ok(rule, 'the stylesheet draws the shared control');
  for (const decl of ['width: var(--close-size)', 'height: var(--close-size)', 'padding: 0', 'border-radius: var(--radius-pill)', 'pointer-events: auto', '-webkit-app-region: no-drag']) {
    assert.ok(rule[1].includes(decl), 'the close button rule carries ' + decl);
  }
  assert.match(rule[1], /--close-size: var\(--size-close\)/, 'its size is a token');
  assert.match(css, /^\.sheet-scrim, \.app-notice \{ -webkit-app-region: no-drag; \}$/m, 'no backdrop or notice card takes a window drag');
  assert.ok(!/\.(?:viewer-close|thread-close|app-notice-dismiss)\b/.test(css), 'no close control keeps a rule of its own');
});

// Every popover, menu and modal panel closes through the kit's one outside-dismiss behaviour (issue 170): a press
// outside it or Escape closes it, and the closing press never reaches the control underneath. The inventory is read
// from the templates, so a new panel fails here until it is registered: a menu, dialog or modal, and any element
// named as a menu, popover, picker, pop, modal or sheet, carries data-dismiss with a name its component registers
// with dismissable(), and every control that opens one (aria-haspopup) carries data-dismiss-keep. No component keeps an
// outside-press or scrim-click dismissal of its own beside the kit's.
test('every popover and modal panel dismisses through the kit', () => {
  const openTags = (src) => {
    const out = [];
    for (const m of src.matchAll(/<([A-Za-z][\w.-]*)[\s>]/g)) {
      let depth = 0;
      let j = m.index;
      for (; j < src.length; j += 1) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        else if (src[j] === '>' && depth === 0) break;
      }
      out.push({ name: m[1], tag: src.slice(m.index, j + 1) });
    }
    return out;
  };
  // A Base UI popup from the kit (core/kit/menu.js) is a panel too (issue 556), and a React component names its class
  // with className.
  const PANEL = /role="(?:menu|dialog|alertdialog)"|aria-modal="true"|class(?:Name)?="(?:[^"]*\s)?(?:[\w-]+-(?:menu|popover|picker|pop|modal)|sheet)(?![\w-])|^<(?:Menu|Popover)\.Popup\b/;
  const files = walk('core/app/components').filter((f) => CODE.test(f));
  const sources = Object.fromEntries(files.map((f) => [f, read(f)]));
  const registered = (src) => new Set([...src.matchAll(/dismissable\(this,\s*\{\s*name:\s*'([^']+)'/g)].map((m) => m[1]));
  // A panel component names its root with the name its host hands it (dismiss="..."), so each host registers it.
  const panelComponents = new Set();
  const found = [];
  for (const [f, src] of Object.entries(sources)) {
    const names = registered(src);
    for (const { tag } of openTags(src)) {
      if (PANEL.test(tag)) {
        found.push(f + ' ' + tag.slice(0, 60));
        const literal = /data-dismiss="([^"]+)"/.exec(tag);
        const handed = /data-dismiss=(?:\$\{this\.dismiss\}|\{dismiss\})/.test(tag);
        assert.ok(literal || handed, f + ': a panel that does not dismiss through the kit (no data-dismiss): ' + tag.slice(0, 100));
        if (literal) for (const n of literal[1].split(/\s+/)) assert.ok(names.has(n), f + ': data-dismiss="' + n + '" is not registered with dismissable() in this component');
        if (handed) {
          const el = /customElements\.define\('([\w-]+)'/.exec(src);
          assert.ok(el, f + ': a handed-down panel name outside a custom element');
          panelComponents.add(el[1]);
        }
      }
      if (/aria-haspopup=/.test(tag)) {
        assert.ok(/data-dismiss-keep=/.test(tag), f + ': a control that opens a panel without data-dismiss-keep, so a press on it would close what it toggles: ' + tag.slice(0, 100));
      }
    }
  }
  for (const el of panelComponents) {
    let used = 0;
    for (const [f, src] of Object.entries(sources)) {
      const names = registered(src);
      for (const { name, tag } of openTags(src)) {
        if (name !== el) continue;
        used += 1;
        const handed = /\sdismiss="([^"]+)"/.exec(tag);
        assert.ok(handed && names.has(handed[1]), f + ': <' + el + '> is drawn without a dismiss name this component registers: ' + tag.slice(0, 100));
      }
    }
    assert.ok(used > 0, el + ' is never drawn');
  }
  // The three header menus are now one <app-menu> drawn three times, whose two Base UI popups are counted once each.
  assert.ok(found.length >= 8, 'the guard found the panels: ' + found.join('; '));
  for (const f of files) {
    const src = sources[f];
    assert.equal(/document\.addEventListener\(\s*'(?:pointerdown|mousedown|click|touchstart)'/.exec(src), null, f + ' listens for presses on the whole document beside the kit');
    assert.equal(/@click=\$\{\(e\)\s*=>\s*\{\s*if\s*\(e\.target === e\.currentTarget\)/.exec(src), null, f + ' closes a panel on a scrim click of its own');
    assert.equal(/backdropReturns|onBackdrop(?:Down|Up)/.exec(src), null, f + ' keeps a backdrop rule beside the kit');
  }
});

// Placeholder and hint text is dimmed so it never reads as your own input (issue 185): one rule on every field's
// placeholder, its colour the placeholder token, opaque so no engine's default opacity dims it twice. A component
// that styled a placeholder of its own would be a second rule a theme could miss.

// Every menu, popover and picker wears the shared caret (issue 217): the panel carries data-popover and the edge its
// caret sits on, so the one stylesheet rule draws it, and the component aims it with aimCarets(). A new menu that opens
// bare fails here rather than shipping without a caret, and the placement itself is held by the pure rule
// (core/test/popover.test.js) and, at runtime, by the smoke's carets check.
test('every menu, popover and picker wears the shared caret', () => {
  const openTags = (src) => {
    const out = [];
    for (const m of src.matchAll(/<([A-Za-z][\w.-]*)[\s>]/g)) {
      let depth = 0;
      let j = m.index;
      for (; j < src.length; j += 1) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        else if (src[j] === '>' && depth === 0) break;
      }
      out.push({ name: m[1], tag: src.slice(m.index, j + 1) });
    }
    return out;
  };
  const POP = /class(?:Name)?="(?:[^"]*\s)?(?:[\w-]+-(?:menu|pop|popover|picker))(?![\w-])|^<(?:Menu|Popover)\.Popup\b/;
  // A new menu that names its panel another way still has to wear the caret: menu semantics mark a popover too, so a
  // bare panel with role="menu" fails here rather than shipping without one.
  const MENU_ROLE = /role="(?:menu|menubar)"/;
  const files = walk('core/app/components').filter((f) => CODE.test(f));
  let found = 0;
  for (const f of files) {
    for (const { tag } of openTags(read(f))) {
      if (!POP.test(tag) && !(MENU_ROLE.test(tag) && /data-dismiss/.test(tag))) continue;
      found += 1;
      assert.ok(/data-popover(?:\s|>|\/)/.test(tag), f + ': a popover with no caret (no data-popover): ' + tag.slice(0, 100));
      assert.ok(/data-popover-edge/.test(tag), f + ': a popover whose caret has no side (no data-popover-edge): ' + tag.slice(0, 100));
    }
  }
  assert.ok(found >= 5, 'the guard found the popovers: ' + found);
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\[data-popover\]::before\b/, 'the one caret is drawn from data-popover');
  // Every surface that opens a popover, the emoji panel named with the rest, aims its caret through the kit rule. A
  // surface added without the caret marks, or without an aimCarets() call, fails here.
  // The header's three menus are one <app-menu> (issue 556): app-root hands each its panel class, and app-menu's Base UI
  // popups carry the caret marks and aim it with the kit's useCaret().
  const root = read('core/app/components/app-root.js');
  for (const panel of ['sort-menu', 'filter-menu', 'sort-menu search-menu']) assert.ok(root.includes(".panel=${'" + panel + "'}"), 'the header draws its ' + panel + ' through <app-menu>');
  const menu = read('core/app/components/app-menu.js');
  const popups = [...menu.matchAll(/<(?:Menu|Popover)\.Popup\b[^>]*>/g)].map((m) => m[0]);
  assert.equal(popups.length, 2, 'app-menu draws a menu and a popover');
  for (const p of popups) assert.ok(/data-popover(?:\s|>)/.test(p) && /data-popover-edge="top"/.test(p), 'an app-menu popup wears the caret: ' + p);
  assert.match(menu, /useCaret\(\{ aimOf, anchorOf, open \}\)/, 'app-menu aims its caret');
  assert.equal((menu.match(/ref=\{popup\}/g) || []).length, 2, 'each popup takes the caret ref');
  assert.equal((menu.match(/data-caret-self>/g) || []).length, 2, 'each popup is left to its own aim');
  assert.match(read('core/kit/popover.js'), /\[data-popover\]:not\(\[data-caret-self\]\)/, 'aimCarets leaves a self-aimed popup alone');
  const surfaces = [
    ["the conversation's message menu", 'core/app/components/app-conversation.js', 'message-pop'],
    ['the emoji panel', 'core/app/components/app-emoji-picker.js', 'emoji-picker'],
  ];
  for (const [label, f, cls] of surfaces) {
    assert.match(read(f), new RegExp('class="[^"]*' + cls + '[^"]*"[^>]*data-popover'), label + ' opens without the shared caret');
    assert.match(read(f), /aimCarets\(/, label + ' never aims its caret');
  }
});

// The caret is one shape drawn from the panel's own tokens, never a literal, and sized from one token (issue 217,
// restyled in #227, then made one shape): the drawn width at the panel's edge is the whole --size-caret, so the
// turned square it is cut from has a side of the size token over the diagonal of a square; the shape carries the
// panel's surface token as its fill and the panel's border token at the panel's own one border weight on its two
// outward edges; and it sits lifted by one border width plus half its side, so its body covers the panel's border
// across the span the caret occupies and the outline reads as one stroke with no seam across the base. A caret
// slipped to a gap, to a hard-coded colour, or to a second edge of its own inside the triangle fails here.
test('the caret is one shape, sized and coloured from the panel tokens', () => {
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const size = json('core/spec/tokens.json').size.caret;
  assert.equal(size, '14px', 'the caret is 14px, one value for desktop and the phone width: ' + size);
  const root = /\[data-popover\]\s*\{([^}]*--caret-size:[^}]*)\}/.exec(css);
  assert.ok(root, 'the caret declares its geometry from data-popover');
  assert.match(root[1], /--caret-size:\s*var\(--size-caret\)/, 'the drawn width comes from the size token');
  assert.match(root[1], /--caret-side:\s*calc\(var\(--size-caret\) \/ 1\.41421\)/, 'the square is the width token over the diagonal of a square, so the drawn width is the whole of it');
  assert.match(root[1], /--caret-lift:\s*calc\(\(var\(--size-border\) \+ var\(--caret-side\) \/ 2\) \* -1\)/, 'the body is lifted clear of the panel border by one border plus half its side, so the border is covered where the caret sits');
  const body = /\[data-popover\]::before\s*\{([^}]*)\}/.exec(css)[1];
  assert.match(body, /width:\s*var\(--caret-side\)/, 'the shape is sized from the geometry token');
  assert.match(body, /height:\s*var\(--caret-side\)/, 'the shape is a square, so the turned corner is the caret');
  assert.match(body, /background:\s*var\(--role-menu\)/, 'the fill is the panel surface token');
  for (const side of ['top', 'left']) assert.match(body, new RegExp('border-' + side + ':\\s*var\\(--size-border\\) solid var\\(--role-menu-border\\)'), side + ': the outline is the panel border token at the panel\'s own one border weight');
  for (const [edge, pos, deg] of [['top', 'top', '45deg'], ['bottom', 'bottom', '225deg']]) {
    const rule = new RegExp('\\[data-popover\\]\\[data-popover-edge="' + edge + '"\\]::before\\s*\\{([^}]*)\\}').exec(css)[1];
    assert.ok(rule.includes(pos + ': var(--caret-lift)'), edge + ': the shape sits on the panel edge it points from');
    assert.ok(rule.includes('transform: translateX(-50%) rotate(' + deg + ')'), edge + ': the shape is turned so its corner points at the control');
  }
  assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(|color-mix\(/i, 'the caret carries a hard-coded colour: ' + body);
});

// A popover drawn inside a drag strip takes its own presses (issues 217 and 240). -webkit-app-region is INHERITED, so
// a menu inside the chats or the conversation header computes to drag and a real press on an option starts a window
// drag and never reaches the page; a scripted click skips the region check, so only this rule and the smoke's own
// real-press checks see it at all. Every popover is no-drag, which punches a hole in the strip for the panel and its
// options; the header's own controls keep their no-drag (bar-layout.test.js).
test('a popover is no-drag, so a menu inside a drag header takes its own presses', () => {
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\[data-popover\]\s*\{\s*-webkit-app-region:\s*no-drag;?\s*\}/, 'a popover inside a drag strip would inherit drag and swallow every press');
  assert.match(css, /\.sidebar-head,\s*\.conv-head\s*\{\s*-webkit-app-region:\s*drag;?\s*\}/, 'the two headers stay the drag strip');
});

// The caret is drawn in exactly one place (issue 217, since made one shape): the one data-popover rule in app.css.
// A second caret drawn by hand, as a zero-sized border triangle in the stylesheet or as a component's own element, is
// the drift this fails on: a themed panel would keep the hand-drawn one and miss the shared size, colour and aim.
test('the caret is drawn once, by the shared rule, and never by hand', () => {
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const zero = (body, side) => new RegExp('(?:^|[;{\\s])' + side + ':\\s*0(?:px)?\\s*;').test(body);
  const triangles = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, , body]) => zero(body, 'width') && zero(body, 'height') && /\bsolid\b/.test(body))
    .map((m) => m[1].trim().replace(/\s+/g, ' '));
  assert.deepEqual(triangles, [], 'a caret is drawn as a zero-sized border triangle beside the shared rule: ' + triangles.join(' | '));
  const shapes = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, , body]) => /--caret-size:/.test(body))
    .map((m) => m[1].trim().replace(/\s+/g, ' '));
  assert.deepEqual(shapes, ['[data-popover]'], 'the caret is declared in more than one place: ' + shapes.join(' | '));
  for (const f of walk('core/app/components').filter((f) => CODE.test(f))) {
    assert.doesNotMatch(read(f), /class=["'][^"']*\bcaret\b/, f + ' renders a caret of its own; the caret is data-popover\'s');
  }
});

test('placeholder text is dimmed from its token, on every field', () => {
  const tokens = json('core/spec/tokens.json');
  for (const scheme of ['light', 'dark']) assert.equal(typeof tokens.color[scheme].placeholder, 'string', scheme + ' has a placeholder token');
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]*::placeholder[^{}]*)\{([^}]*)\}/g)];
  assert.equal(rules.length, 1, 'one placeholder rule for the whole app');
  assert.equal(rules[0][1].trim(), '::placeholder', 'the rule reaches every field rather than some');
  assert.match(rules[0][2], /(?:^|;)\s*color:\s*var\(--color-placeholder\)/, 'the colour is the placeholder token');
  assert.match(rules[0][2], /(?:^|;)\s*opacity:\s*1\b/, 'the token is drawn as it is, not faded again');
  for (const f of walk('core/app/components')) assert.equal(/::placeholder|placeholder-shown/.test(read(f)), false, f + ' styles a placeholder of its own');
  const fields = walk('core/app/components').flatMap((f) => [...read(f).matchAll(/<(\w[\w-]*)\b[^>]*\s\.?placeholder=/g)].map((m) => f + ' <' + m[1]));
  assert.ok(fields.length >= 5, 'the guard sees the fields that carry a placeholder: ' + fields.join(', '));
  // A component handed a placeholder (the composer) draws it on a field of its own, which the rule reaches.
  const forwards = (tag) => { try { return /<(?:input|textarea)\b[^>]*\s\.placeholder=\$\{this\.placeholder\}/.test(read('core/app/components/' + tag + '.js')); } catch { return false; } };
  for (const f of fields) assert.ok(/<(?:input|textarea)$/.test(f) || forwards(f.split('<')[1]), f + ' carries a placeholder the rule does not reach');
});

// The conventions catalogue (issue 185) stays true: every rule names the issue it came from, every test it says
// holds it exists under that name, and every smoke check it cites is one the smoke requires. A test renamed or a
// smoke key dropped fails here, so the document cannot quietly claim enforcement that is gone.
test('docs/CONVENTIONS.md names a source for every rule, and every test and smoke check it cites exists', () => {
  const doc = read('docs/CONVENTIONS.md');
  const rules = doc.split('\n').filter((l) => l.startsWith('- **'));
  assert.ok(rules.length >= 60, 'the catalogue holds the rules: ' + rules.length);
  for (const r of rules) assert.match(r, /#\d+/, 'a rule with no issue or pull request: ' + r.slice(0, 100));
  const cited = [...doc.matchAll(/`([\w./-]+\.test\.js)` "([^"]+)"/g)];
  assert.ok(cited.length >= 30, 'the catalogue links the tests that hold its rules: ' + cited.length);
  for (const [, file, title] of cited) {
    const body = read(file);
    assert.ok(body.includes("test('" + title.replace(/'/g, "\\'") + "'") || body.includes('test("' + title + '"'), file + ' has no test named "' + title + '"');
  }
  const smoke = read('desktop/scripts/smoke.mjs');
  const required = new Set([...smoke.matchAll(/report\.(\w+)/g)].map((m) => m[1]));
  const keys = [...doc.matchAll(/`smoke:(\w+)`/g)].map((m) => m[1]);
  assert.ok(keys.length >= 15, 'the catalogue names the smoke checks that hold its rules');
  for (const k of keys) assert.ok(required.has(k), 'the smoke does not require report.' + k);
  for (const f of ['docs/DESIGN.md', 'docs/CONTRIBUTING.md', 'CONVENTIONS.md', '.github/PULL_REQUEST_TEMPLATE.md']) assert.ok(read(f).includes('CONVENTIONS.md'), f + ' does not point at the conventions');
  assert.match(read('.github/PULL_REQUEST_TEMPLATE.md'), /[Cc]onventions/, 'the PR template asks which conventions a UI change follows or changes');
});

// Every change behaves the same on every platform (issue 445): the conventions say so, and the pull request template
// asks every pull request for the platforms its change reaches and what proved each one, naming every platform.
test('every pull request is asked to prove every platform its change reaches', () => {
  const rule = read('docs/CONVENTIONS.md').split('\n').find((l) => l.startsWith('- **Every change behaves the same on every platform**'));
  assert.ok(rule, 'docs/CONVENTIONS.md states the rule');
  const item = read('.github/PULL_REQUEST_TEMPLATE.md').split('\n').find((l) => l.startsWith('- [ ] Every platform behaves the same'));
  assert.ok(item, 'the pull request template carries the checklist item');
  for (const platform of ['iOS', 'Android', 'macOS', 'Windows', 'Linux', 'the web']) {
    assert.ok(rule.includes(platform), 'the rule names ' + platform);
    assert.ok(item.includes(platform), 'the checklist item names ' + platform);
  }
  assert.match(item, /open issue/, 'a platform a change cannot reach yet is named with its issue, not left out');
});

// The composer's controls sit on the field's last line (docs/CONVENTIONS.md): lifted by half the difference between the
// field's one-line height and the control size, with that height worked out from the field's own type, so it holds at
// every text size.
test("the composer's controls are lifted onto the field's last line", () => {
  const css = read('core/app/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const composer = /\.composer\s*\{([^}]*)\}/.exec(css);
  assert.ok(composer, 'the .composer rule exists');
  assert.match(composer[1], /--composer-one-line:\s*calc\(var\(--composer-type\)\s*\*\s*var\(--font-line\)/, 'the one-line height comes from the field type and the line height');
  assert.match(composer[1], /align-items:\s*flex-end/, 'the row is bottom-aligned, so the controls follow the last line as the field grows');
  assert.match(css, /\.composer > \.composer-tools, \.composer > button\.send\s*\{\s*margin-bottom:\s*calc\(\(var\(--composer-one-line\) - var\(--size-tool\)\) \/ 2\)/, 'both sides of the field are lifted by the same amount');
  assert.match(css, /\.composer textarea\s*\{[^}]*font-size:\s*var\(--composer-type\)[^}]*line-height:\s*var\(--font-line\)/, 'the field draws in the type the lift is worked out from');
});

// A component method named like one of the element's own DOM methods replaces it, and the renderer calls those to add
// and take away nodes: app-compose's remove(address) kept the new-conversation sheet on the page after it closed
// (issue 326).
test('no component overrides a DOM method the renderer calls', () => {
  const reserved = ['remove', 'append', 'prepend', 'before', 'after', 'replaceWith', 'insertBefore', 'appendChild', 'removeChild', 'replaceChildren', 'cloneNode', 'contains', 'focus', 'blur', 'click', 'closest', 'matches', 'querySelector', 'querySelectorAll', 'setAttribute', 'getAttribute', 'removeAttribute', 'dispatchEvent', 'addEventListener', 'removeEventListener', 'attachShadow', 'animate', 'scrollIntoView'];
  for (const f of walk('core/app/components').filter((f) => CODE.test(f))) {
    const src = read(f);
    for (const name of reserved) assert.doesNotMatch(src, new RegExp('^  (?:async )?' + name + '\\(', 'm'), f + ' defines ' + name + '(), which is the element\'s own');
  }
});

// 2026-10-12: what we send is one colour whatever the platform (since issue 459 the quiet bubble, the other person's
// wearing the accent). The lock is in the message's menu beside the time, and the Apple-devices mark is beside the
// conversation's name.
test('one colour for what we send, a lock in the menu and a mark by the name', () => {
  const src = read('core/app/components/app-conversation.js');
  const css = read('core/app/styles/app.css');
  assert.doesNotMatch(css, /\.bubble\.sms\b/, 'no second bubble colour');
  assert.match(src, /const kind = mine \? 'me' : 'them';/);
  assert.match(src, /data-icon="lock"[^>]*aria-label="End-to-end encrypted"[^>]*><\/span>` : nothing}<time class="message-time"/, 'the lock sits just before the time in the menu');
  assert.match(src, /class="icon service-mark" data-icon="smartphone" role="img" tabindex="0" aria-label=\$\{note\.label\} title=\$\{note\.label\}/, 'the mark explains itself on hover and to a screen reader');
});
