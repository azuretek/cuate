// Parity is a contract, and this file is what makes it fail loudly (issue 544).
//
// core/spec/parity.json is the one inventory of what the clients share: every page fixture in core/test, every golden
// file in core/fixtures and every spec a shell reads natively is a behaviour, and each behaviour names the test that
// holds it on the desktop, on iOS and on Android. A proof is equal (the same kind of test against the same file) or
// equivalent (the platform does it its own way, and says what it substitutes). A platform with no proof yet is a gap,
// listed by name and linked to the parity issue, and a gap is never quiet: the moment a test on that platform reads
// the behaviour's file, the gap has to become a proof.
//
// The same contract holds the conventions: every rule in docs/CONVENTIONS.md names what holds it, or is a rule gap
// the inventory lists. And it replaces the per-feature "every platform runs the same proof" tests with one rule: a page
// fixture is a test build seam on every shell, run by the proof the inventory names, and never shipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parse } from 'yaml';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INVENTORY = 'core/spec/parity.json';
const NAMING = JSON.parse(readFileSync(path.join(REPO, 'core/spec/naming.json'), 'utf8'));
const ISSUE = 'https://github.com/' + NAMING.repo + '/issues/544';
const IOS = 'ios/' + NAMING.product;
const PLATFORMS = ['desktop', 'ios', 'android'];
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');
const exists = (rel) => existsSync(path.join(REPO, rel));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

// The inventory writes an Android path with <package> for the Kotlin package directory, named once in dotted form.
function inventory() {
  const raw = JSON.parse(read(INVENTORY));
  const dir = raw.platforms.android.package.replace(/\./g, '/');
  return JSON.parse(JSON.stringify(raw).split('<package>').join(dir));
}

function walk(rel, pattern = /\.(js|mjs|swift|kt)$/) {
  if (!exists(rel)) return [];
  const out = [];
  for (const name of readdirSync(path.join(REPO, rel))) {
    const child = rel + '/' + name;
    if (statSync(path.join(REPO, child)).isDirectory()) out.push(...walk(child, pattern));
    else if (pattern.test(name)) out.push(child);
  }
  return out.sort();
}

// Source with its comments taken out, so a file that only MENTIONS a fixture in a comment is not read as loading it.
// A line comment starts at a line's start or after a space, which leaves the // in a URL alone.
function uncommented(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

// Whether source text reads a shared file. A page fixture is named as its script (x-fixture.js) or as the launch
// argument and bundled resource the iOS shell knows it by (--x-fixture, "x-fixture"), never by a clip or a picture
// that shares its stem (x-fixture.mp4). A spec or a golden file is named with its directory, as a path or joined from
// the directory, and a directory of golden files by its path.
function names(raw, rel) {
  const text = uncommented(raw);
  if (/^core\/test\/[\w-]+-fixture\.js$/.test(rel)) {
    const stem = escape(path.basename(rel, '.js'));
    return new RegExp('(?:^|[^\\w-]|--)' + stem + '(?:\\.js\\b|(?=["\'`]))').test(text);
  }
  const base = escape(path.basename(rel));
  const dir = escape(path.basename(path.dirname(rel)));
  if (!/\.\w+$/.test(rel)) return new RegExp('(?<![\\w-])' + dir + '/' + base + '\\b').test(text);
  return [
    new RegExp('(?<![\\w-])' + dir + '/' + base + '\\b'),
    new RegExp('[\'"]' + dir + '[\'"]\\s*,\\s*[\'"]' + base + '[\'"]'),
  ].some((re) => re.test(text));
}

// Whether a file declares a test by this name, in its own language.
function declares(file, name) {
  const text = uncommented(read(file));
  if (file.endsWith('.swift')) return /XCTestCase/.test(text) && new RegExp('\\bfunc ' + escape(name) + '\\s*\\(').test(text);
  if (file.endsWith('.kt')) return new RegExp('@Test\\b[^{}]*?\\bfun\\s+' + escape(name) + '\\s*\\(').test(text);
  return ['\'', '"', '`'].some((q) => text.includes('test(' + q + name + q) || text.includes('test(' + q + name.replace(/'/g, '\\\'') + q));
}

// The tests a file declares, so a phone suite cannot grow a test the inventory never names.
function declared(file) {
  const text = uncommented(read(file));
  if (file.endsWith('.swift')) return /XCTestCase/.test(text) ? [...text.matchAll(/\bfunc (test\w*)\s*\(/g)].map((m) => m[1]) : [];
  if (file.endsWith('.kt')) return [...text.matchAll(/@Test\b[^{}]*?\bfun\s+(\w+)\s*\(/g)].map((m) => m[1]);
  return [];
}

// The files no shell may ship and every phone must be able to load: the page fixtures, the golden files, and the
// specs a shell reads natively (scanned, so a spec a shell starts reading joins the contract the day it does).
function shared() {
  const files = new Set(walk('core/test', /-fixture\.js$/).filter((f) => path.dirname(f) === 'core/test'));
  for (const name of readdirSync(path.join(REPO, 'core/fixtures'))) files.add('core/fixtures/' + name.replace(/\/$/, ''));
  for (const f of nativeSources()) for (const m of uncommented(read(f)).matchAll(/["']spec\/([\w-]+)\.json["']/g)) files.add('core/spec/' + m[1] + '.json');
  return files;
}
function nativeSources() {
  return [...walk(IOS, /\.swift$/), ...walk(IOS + 'Notify', /\.swift$/), ...walk('android/app/src/main', /\.kt$/)];
}
const isPage = (rel) => /^core\/test\/[\w-]+-fixture\.js$/.test(rel);

function proofsOf(behaviour, platform) {
  return list(behaviour[platform]);
}

test('every shared file is in the parity inventory, and every file it names is on disk', () => {
  const doc = inventory();
  const disk = shared();
  assert.ok(disk.size >= 25, 'the scan sees the shared files: ' + disk.size);
  const defined = new Set(Object.values(doc.behaviours).flatMap((b) => b.defines));
  for (const f of disk) assert.ok(defined.has(f), f + ' is shared by the clients and no behaviour in ' + INVENTORY + ' is defined by it');
  for (const [id, b] of Object.entries(doc.behaviours)) {
    assert.equal(typeof b.what, 'string', id + ' says what the behaviour is');
    assert.ok(Array.isArray(b.defines) && b.defines.length > 0, id + ' names the shared file that defines it');
    for (const f of b.defines) assert.ok(exists(f), id + ' is defined by ' + f + ', which is not on disk');
    for (const key of Object.keys(b)) assert.ok(['what', 'defines', 'all', ...PLATFORMS].includes(key), id + ' carries an unknown key ' + key);
  }
});

test('every behaviour is proven on desktop, iOS and Android, or is a gap the parity issue names', () => {
  const doc = inventory();
  const native = new Set([...shared()].filter((f) => f.startsWith('core/spec/')));
  const gaps = new Map(doc.gaps.map((g) => [g.behaviour + '/' + g.platform, g]));
  assert.equal(gaps.size, doc.gaps.length, 'a gap is listed twice');
  const missing = [];
  for (const [id, b] of Object.entries(doc.behaviours)) {
    if (b.all) {
      // One core test holds a behaviour for every client only where every client runs the same code for it: never a
      // page fixture, which exists because the shells differ, and never a file a shell reads natively.
      for (const f of b.defines) assert.ok(!isPage(f) && !native.has(f) && f !== 'core/fixtures/engine-cases.json', id + ' is proven once for all platforms, but ' + f + ' is read by each shell its own way');
      for (const p of PLATFORMS) assert.equal(b[p], undefined, id + ' is proven for all platforms and on ' + p + ' too');
      assert.ok(list(b.all).length > 0, id + ' names its proof for all platforms');
      continue;
    }
    for (const platform of PLATFORMS) {
      const proven = proofsOf(b, platform).length > 0;
      const gap = gaps.get(id + '/' + platform);
      assert.ok(!(proven && gap), id + ' on ' + platform + ' has a proof and is still listed as a gap: take it off the gap list');
      if (!proven && !gap) missing.push(id + ' on ' + platform);
    }
  }
  assert.deepEqual(missing, [], 'no proof and no gap, so this platform has drifted out of the contract');
  for (const g of doc.gaps) {
    assert.ok(doc.behaviours[g.behaviour], 'a gap names a behaviour the inventory does not hold: ' + g.behaviour);
    assert.ok(PLATFORMS.includes(g.platform), 'a gap names an unknown platform: ' + g.platform);
    assert.equal(g.issue, ISSUE, g.behaviour + ' on ' + g.platform + ' is a gap with no link to the parity issue');
    assert.ok(typeof g.why === 'string' && g.why.length > 20, g.behaviour + ' on ' + g.platform + ' does not say why it is a gap');
  }
});

// Whether a desktop prove script runs: CI runs it, or the desktop smoke CI runs does.
function desktopRuns(file) {
  const name = path.basename(file);
  const ci = read('.github/workflows/ci.yml');
  const smoke = uncommented(read('desktop/scripts/smoke.mjs'));
  return new RegExp('electron scripts/' + escape(name) + '\\b').test(ci) || new RegExp('\'desktop/scripts/' + escape(name) + '\'').test(smoke);
}

test('every named proof exists, runs, and loads the file it claims', () => {
  const doc = inventory();
  const smokeChecks = new Set([...uncommented(read('desktop/scripts/smoke.mjs')).matchAll(/\{ key: '(\w+)'/g)].map((m) => m[1]));
  const reported = uncommented(read('desktop/src/main.js'));
  let count = 0;
  const problems = [];
  const check = (ok, message) => { if (!ok) problems.push(message); return ok; };
  for (const [id, b] of Object.entries(doc.behaviours)) {
    for (const platform of [...PLATFORMS, 'all']) {
      const roots = platform === 'all' ? ['core/test'] : doc.platforms[platform].tests;
      for (const proof of list(b[platform])) {
        count++;
        const where = id + ' on ' + platform + ' (' + (proof.file || 'smoke:' + proof.smoke) + ')';
        check(['equal', 'equivalent'].includes(proof.kind), where + ': a proof is equal or equivalent, never unmarked');
        if (proof.kind === 'equivalent') check(typeof proof.substitutes === 'string' && proof.substitutes.length > 30, where + ': an equivalent proof says what it substitutes');
        if (proof.kind === 'equal') check(proof.substitutes === undefined, where + ': an equal proof substitutes nothing');
        let text;
        if (proof.smoke) {
          check(platform === 'desktop', where + ': only the desktop has a smoke');
          check(smokeChecks.has(proof.smoke), where + ': desktop/scripts/smoke.mjs requires no check named ' + proof.smoke);
          check(new RegExp('report\\.' + escape(proof.smoke) + ' = ').test(reported), where + ': desktop/src/main.js never reports ' + proof.smoke);
          text = read('desktop/scripts/smoke.mjs') + '\n' + read('desktop/src/main.js');
        } else {
          check(roots.some((r) => proof.file.startsWith(r + '/')), where + ': a proof lives in that platform\'s own tests');
          if (!check(exists(proof.file), where + ': the named test file does not exist')) continue;
          text = read(proof.file);
          if (proof.file.startsWith('desktop/scripts/')) {
            check(proof.test === undefined, where + ': a prove script is run whole, so it names no test');
            check(desktopRuns(proof.file), where + ': neither ci.yml nor the desktop smoke runs ' + proof.file);
          } else {
            check(list(proof.test).length > 0, where + ': a proof names the test that holds it');
            for (const t of list(proof.test)) check(declares(proof.file, t), where + ': there is no test named ' + t);
          }
          if (platform === 'desktop' && proof.file.startsWith('core/test/')) {
            check(typeof proof.runs === 'string' && exists(proof.runs) && /^core\/(app|kit)\//.test(proof.runs), where + ': a core test is the desktop\'s proof only for a module of the page the desktop runs, named in runs');
            if (proof.runs) check(text.includes(path.basename(proof.runs)) || text.includes(path.basename(path.dirname(proof.runs))), where + ': the proof does not exercise ' + proof.runs);
          }
        }
        if (proof.kind === 'equal') check(list(proof.loads).length > 0, where + ': an equal proof names what it loads');
        for (const file of list(proof.loads)) {
          check(b.defines.includes(file), where + ': it loads ' + file + ', which does not define ' + id);
          if (proof.through) {
            const src = read(proof.through.file);
            check(new RegExp('(?<![\\w-])' + escape(proof.through.symbol) + '\\b').test(uncommented(text)), where + ': it does not use ' + proof.through.symbol + ', which it claims to read ' + file + ' through');
            check(new RegExp('\\b' + escape(proof.through.symbol) + '\\b').test(src), where + ': ' + proof.through.file + ' does not hold ' + proof.through.symbol);
            check(names(src, file) || (file === 'core/build/engine.js' && /engine/.test(uncommented(src)) && /BUNDLE|forResource: "engine"|build\/engine/.test(src)), where + ': ' + proof.through.file + ' does not read ' + file);
          } else {
            check(names(text, file), where + ': the proof does not load ' + file + ', the file it claims');
          }
        }
      }
    }
  }
  assert.deepEqual(problems, [], 'a proof the inventory names is not there');
  assert.ok(count >= 80, 'the inventory names its proofs: ' + count);
});

test('a gap is closed the moment a test on its platform reads the behaviour\'s file, so the list cannot go stale', () => {
  const doc = inventory();
  // The desktop's own tests and harnesses; core/test is every client's, so a core test reading a fixture says nothing
  // about the desktop.
  const scan = { desktop: ['desktop/test', 'desktop/scripts', 'desktop/src'], ios: doc.platforms.ios.tests, android: doc.platforms.android.tests };
  for (const g of doc.gaps) {
    const files = doc.behaviours[g.behaviour].defines.filter((f) => f !== 'core/spec/host-bridge.json');
    if (!files.length) continue;
    const known = new Set(list(g.partial).map((p) => p.file));
    for (const p of list(g.partial)) {
      assert.ok(exists(p.file), g.behaviour + ' on ' + g.platform + ': the partial test ' + p.file + ' does not exist');
      assert.ok(typeof p.why === 'string' && p.why.length > 10, p.file + ' is excused from ' + g.behaviour + ' without a reason');
      assert.ok(files.some((f) => names(read(p.file), f)), p.file + ' is listed as reading ' + g.behaviour + ' and does not, so the excuse is stale');
    }
    for (const file of scan[g.platform].flatMap((r) => walk(r))) {
      if (known.has(file)) continue;
      assert.ok(!files.some((f) => names(read(file), f)), file + ' reads ' + files.join(' or ') + ', so ' + g.behaviour + ' on ' + g.platform + ' may have a proof now: list it in ' + INVENTORY + ' and take the gap off, or list the file as partial with why');
    }
  }
});

// The rule the per-feature "every platform runs the same proof" tests each wrote by hand, held once for every fixture.
// iOS: the fixture is injected only under #if DEBUG in the shell, and copied into Debug builds only. Android: the test
// APK's assets are core/test, so nothing is copied, and the app itself never names a fixture. The shipped page never
// loads one. The window global an Android proof reads is the one the fixture sets, and a capture it keeps is one the
// leg requires, so a renamed proof or a dropped capture fails here rather than passing silently.
test('a page fixture is a test build seam on every shell, run by the proof the inventory names, and never shipped', () => {
  const doc = inventory();
  const shell = read(IOS + '/ShellView.swift');
  const debug = [];
  let depth = 0; let start = -1; let offset = 0;
  for (const line of shell.split('\n')) {
    const t = line.trim();
    if (/^#if\b/.test(t)) { if (depth === 0 && /^#if DEBUG\b/.test(t)) start = offset; else if (depth === 0) start = -2; depth++; }
    else if (/^#endif\b/.test(t)) { depth--; if (depth === 0) { if (start >= 0) debug.push([start, offset]); start = -1; } }
    offset += line.length + 1;
  }
  const inDebug = (i) => debug.some(([a, z]) => i > a && i < z);
  const project = read('ios/project.yml');
  const copies = [...project.matchAll(/if \[ "\$CONFIGURATION" = Debug \]; then\n([\s\S]*?)\n\s*fi\n/g)].map((m) => m[1]).join('\n');
  const leg = read('.github/workflows/android.yml');
  const shipped = [...walk('core/app'), ...walk('core/kit'), ...walk('android/app/src/main', /\.kt$/), ...walk('desktop/src')];
  const pages = Object.entries(doc.behaviours).filter(([, b]) => b.defines.some(isPage));
  assert.ok(pages.length >= 20, 'the guard sees the page fixtures: ' + pages.length);
  for (const [id, b] of pages) {
    const fixture = b.defines.find(isPage);
    const stem = path.basename(fixture, '.js');
    for (const f of shipped) assert.ok(!names(read(f), fixture) || (f === 'desktop/src/main.js' && proofsOf(b, 'desktop').some((p) => p.smoke && list(p.loads).includes(fixture))), f + ' ships ' + fixture + ', a test build seam');
    if (proofsOf(b, 'ios').length) {
      const arg = shell.indexOf('"--' + stem + '"');
      assert.ok(arg >= 0 && inDebug(arg), id + ': the iOS shell injects ' + fixture + ' only under #if DEBUG');
      assert.ok(new RegExp('forResource: "' + escape(stem) + '", withExtension: "js"').test(shell), id + ': the iOS shell loads the bundled ' + stem + '.js');
      assert.ok(copies.includes('"$SRCROOT/../' + fixture + '"'), id + ': ios/project.yml copies ' + fixture + ' into Debug builds only');
      // A fixture that reports a pass verdict is read for it: an equal iOS proof waits on that verdict, so a proof that
      // only launched the fixture cannot pass.
      const verdicts = [...new Set([...uncommented(read(fixture)).matchAll(/['"`]([\w-]+):pass\b/g)].map((m) => m[1]))];
      for (const proof of proofsOf(b, 'ios').filter((p) => p.kind === 'equal' && verdicts.length)) {
        assert.ok(verdicts.some((v) => uncommented(read(proof.file)).includes(v + ':pass')), id + ': ' + proof.file + ' never reads the fixture\'s pass verdict (' + verdicts.join(', ') + ')');
      }
    }
    for (const proof of proofsOf(b, 'android')) {
      const text = read(proof.file);
      for (const [, asset, global] of text.matchAll(/PageFixture\.run\(scenario, "([\w-]+\.js)", "(\w+)"/g)) {
        assert.equal('core/test/' + asset, fixture, id + ': ' + proof.file + ' runs ' + asset + ', not the fixture it claims');
        assert.match(read(fixture), new RegExp('window\\.' + escape(global) + ' = '), id + ': ' + fixture + ' never sets window.' + global + ', which ' + proof.file + ' reads');
      }
      // The leg keeps the capture a proof takes, so the evidence of a green run is never silently dropped. A capture
      // named from a variable (video-controls-$shape.png) stands for each name the leg requires in that shape.
      const shots = [...uncommented(text).matchAll(/keepScreenshot\("([\w.$-]+\.(?:png|json))"\)/g)].map((m) => m[1]);
      const required = shots.some((s) => new RegExp('/' + s.split(/\$\w+/).map(escape).join('[\\w-]+') + '\\b').test(leg));
      assert.ok(!shots.length || required, id + ': ' + proof.file + ' keeps ' + shots.join(', ') + ', none of which the Android leg requires');
    }
  }
  assert.ok(!exists('android/app/src/main/assets') || !walk('android/app/src/main/assets').some((f) => /-fixture\.js$/.test(f)), 'the app assets carry no fixture');
});

test('every test in the phone suites is named by a proof, or is a support file that declares none', () => {
  const doc = inventory();
  const named = new Map();
  for (const b of Object.values(doc.behaviours)) for (const p of [...PLATFORMS, 'all'].flatMap((k) => list(b[k]))) if (p.file) named.set(p.file, new Set([...(named.get(p.file) || []), ...list(p.test)]));
  const unnamed = [];
  for (const platform of ['ios', 'android']) {
    for (const file of doc.platforms[platform].tests.flatMap((r) => walk(r, /\.(swift|kt)$/))) {
      const tests = declared(file);
      if (doc.support[file]) {
        assert.deepEqual(tests, [], file + ' is listed as support, so it declares no test');
        continue;
      }
      const ui = file.startsWith(doc.platforms[platform].ui + '/');
      if (!ui && !named.has(file)) continue;
      // A UI suite file is the phones' shared contract: each one is a proof, and each test it declares is named, so
      // a test added to one phone and not the other shows up here as a test with no behaviour.
      if (!named.has(file)) { unnamed.push(file + ' (no proof names this file)'); continue; }
      if (ui) for (const t of tests) if (!named.get(file).has(t) && !(doc.unpaired || {})[file + '#' + t]) unnamed.push(file + ' ' + t);
    }
  }
  for (const [key, why] of Object.entries(doc.unpaired || {})) {
    const [file, t] = key.split('#');
    assert.ok(exists(file) && declares(file, t), key + ' is excused as unpaired and is not there');
    assert.ok(typeof why === 'string' && why.length > 30, key + ' is excused without saying why');
  }
  for (const f of Object.keys(doc.support)) assert.ok(exists(f), 'a support file the inventory lists is not on disk: ' + f);
  assert.deepEqual(unnamed, [], 'a phone UI test the parity inventory does not name: add it to the behaviour it proves, with its counterpart on the other platforms');
});

// A rule is a bullet that leads with its bold statement. Its key is that statement, which is what the inventory's
// rule gaps name.
function rules() {
  return read('docs/CONVENTIONS.md').split('\n').filter((l) => l.startsWith('- **')).map((line) => ({ line, rule: /^- \*\*(.+?)\*\*/.exec(line)[1] }));
}

test('every rule in docs/CONVENTIONS.md names what holds it, or is a rule gap the parity issue lists', () => {
  const doc = inventory();
  const all = rules();
  assert.ok(all.length >= 150, 'the guard reads the rules: ' + all.length);
  const listed = new Map(doc.ruleGaps.map((g) => [g.rule, g]));
  assert.equal(listed.size, doc.ruleGaps.length, 'a rule gap is listed twice');
  const keys = new Set(all.map((r) => r.rule));
  const unheld = [];
  for (const r of all) {
    const held = /\bHeld by: \S/.test(r.line);
    const gap = listed.get(r.rule);
    if (held) {
      assert.ok(!gap, '"' + r.rule + '" names what holds it and is still a rule gap in ' + INVENTORY + ': take it off');
      assert.match(r.line.slice(r.line.indexOf('Held by:')), /`[^`]+`|\breview \(/, '"' + r.rule + '" is held by nothing it names: a test, a smoke check, a harness, or review with why');
    } else if (!gap) unheld.push(r.rule);
  }
  assert.deepEqual(unheld, [], 'a rule with no "Held by:" line: name the test that holds it');
  for (const g of doc.ruleGaps) {
    assert.ok(keys.has(g.rule), 'a rule gap names no rule in docs/CONVENTIONS.md: ' + g.rule);
    assert.equal(g.issue, ISSUE, g.rule + ' is a rule gap with no link to the parity issue');
    assert.ok(typeof g.why === 'string' && g.why.length > 20, g.rule + ' is a rule gap that does not say why');
  }
});

test('the conventions state the equal-or-equivalent rule and point at the inventory', () => {
  const rule = rules().find((r) => r.rule.startsWith('Every shared behaviour is proven on every platform'));
  assert.ok(rule, 'docs/CONVENTIONS.md states the parity rule');
  assert.ok(rule.line.includes(INVENTORY), 'the rule points at the inventory');
  assert.match(rule.line, /equivalent/, 'the rule says what an equivalent proof is');
  assert.match(rule.line, /Held by: `core\/test\/parity\.test\.js`/, 'the rule is held by this guard');
});

// CI runs this guard on every pull request, whatever it touches: the test job has no path filter and no condition, and
// the test script runs every core test. A pull request that only removes an iOS or Android proof, or only drops a
// Held by line, runs it too, so removing a proof is never green.
test('CI runs this guard on every pull request, whatever it changes', () => {
  const ci = parse(read('.github/workflows/ci.yml'));
  const on = ci.on || ci[true];
  assert.ok(on && 'pull_request' in on, 'ci runs on pull requests');
  for (const trigger of ['pull_request', 'push']) {
    const t = on[trigger] || {};
    assert.equal(t.paths, undefined, 'ci filters its ' + trigger + ' trigger by path, so a change to one platform\'s tests could skip the guard');
    assert.equal(t['paths-ignore'], undefined, 'ci ignores paths on ' + trigger);
  }
  const job = ci.jobs.test;
  assert.ok(job, 'ci has its test job');
  assert.equal(job.if, undefined, 'the test job runs on every pull request');
  assert.ok(job.steps.some((s) => s.run === 'pnpm run test' && s.if === undefined), 'the test job runs the tests');
  const script = JSON.parse(read('package.json')).scripts.test;
  assert.match(script, /"core\/test\/\*\.test\.js"/, 'the test script runs every core test, this guard included');
  assert.ok(ci.jobs.gate.needs.includes('test'), 'the merge gate waits on the test job');
});
