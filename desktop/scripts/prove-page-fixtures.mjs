// The desktop's run of the page fixtures the phones run (issue 544): background, late notice, Live Photo, video tile and
// video controls, each the same script the iOS and Android tests inject, run here in the Chromium the app ships, behind
// the desktop's own preload (desktop/src/preload.cjs) and its own bridge handlers (desktop/src/bridge-handlers.js). What
// a phone reads natively is read here the desktop's way: the screen from a capture of the window, a press as real mouse
// input, and a notice's press as the shell's own press of it. Each fixture gets a window and a session of its own, so
// the page boots with nothing stored, as a fresh install does. Synthetic records and media only: no server, token or
// account. Run it with a display; the desktop smoke runs it on every desktop platform:
//
//   xvfb-run -a ./desktop/node_modules/.bin/electron desktop/scripts/prove-page-fixtures.mjs
import { app, BrowserWindow, protocol, ipcMain, session } from 'electron';
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandlers, createSecureStore, mimeFor } from '../src/bridge-handlers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CORE = path.join(ROOT, 'core');
const TESTS = path.join(CORE, 'test');
const output = path.resolve(process.env.PAGE_FIXTURES_OUT || path.join(ROOT, 'desktop/out/page-fixtures'));
mkdirSync(output, { recursive: true });
const profile = mkdtempSync(path.join(os.tmpdir(), 'prove-page-fixtures-'));
app.setPath('userData', profile);
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

// The page is served from core/ as the shell serves it. A fixture asks for its media and its helper module beside the
// script, as the iOS shell bundles them, so those names alone are served from core/test.
const BESIDE = new Set(['/live-photo-fixture.mp4', '/live-photo-observation.js', '/video-controls-portrait.mp4', '/video-controls-landscape.mp4']);
function serve(request) {
  const url = new URL(request.url);
  if (url.host !== 'bundle') return new Response('not found', { status: 404 });
  const name = decodeURIComponent(url.pathname);
  const file = BESIDE.has(name) ? path.join(TESTS, name.slice(1)) : path.resolve(CORE, name.replace(/^\/+/, ''));
  if (!file.startsWith(CORE + path.sep) || !existsSync(file)) return new Response('not found', { status: 404 });
  return new Response(readFileSync(file), { headers: { 'content-type': mimeFor(file) } });
}

// One shell per fixture: the desktop's bridge handlers over a store with no keychain (values stay in memory), a notify
// that keeps what it raised, and the press the shell makes when a notice is clicked (desktop/src/main.js noticePressed):
// the target is held for notify.take and the page is told notify.opened.
const shells = new Map();
function shellFor(name) {
  const notices = [];
  let pressed = null;
  const secure = createSecureStore({ file: path.join(profile, name + '.store'), safeStorage: { isEncryptionAvailable: () => false }, fs: { readFileSync, writeFileSync, existsSync, mkdirSync } });
  const handlers = createHandlers({
    secure,
    notify: (title, body, target) => { notices.push({ title, body, target }); return true; },
    notifyPermission: () => 'granted',
    takeNotice: () => { const t = pressed; pressed = null; return t; },
    info: () => ({ product: 'App', version: '0.0.0', platform: process.platform, contactsEditor: false }),
    openExternal: () => false,
  });
  return { handlers, notices, press: (win, target) => { pressed = target; win.webContents.send('bridge:event:notify.opened', {}); } };
}
ipcMain.handle('bridge', (event, name, args) => {
  const shell = shells.get(event.sender.id);
  if (!shell || !Object.hasOwn(shell.handlers, name)) throw new Error('undeclared bridge command: ' + name);
  return shell.handlers[name](args && typeof args === 'object' ? args : {});
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await sleep(250);
  }
}
// The fixture's marker that starts with a prefix: the same output the iOS test reads from the accessibility tree.
const marker = (win, prefix) => win.webContents.executeJavaScript('(() => { const p = ' + JSON.stringify(prefix) + "; return [...document.querySelectorAll('output')].map((o) => o.getAttribute('aria-label') || o.textContent || '').find((t) => t.startsWith(p)) || null; })()");
const markerIn = (win, prefix, ends, ms) => until(async () => { const m = await marker(win, prefix); return m && ends.some((e) => m.startsWith(e)) ? m : null; }, prefix + ' to reach ' + ends.join(' or '), ms);

// The fixtures this proof runs, by the names the phones' tests inject them under.
const FIXTURES = { background: 'background-fixture.js', 'late-notice': 'late-notice-fixture.js', 'live-photo': 'live-photo-fixture.js', 'video-tile': 'video-tile-fixture.js', 'video-controls': 'video-controls-fixture.js' };
async function open(name, prelude = '') {
  // Nothing one fixture stored is there for the next: the page boots empty, as a fresh install does.
  await session.defaultSession.clearStorageData();
  const win = new BrowserWindow({ show: true, width: 420, height: 860, webPreferences: { preload: path.join(ROOT, 'desktop/src/preload.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  const shell = shellFor(name);
  shells.set(win.webContents.id, shell);
  await win.loadURL('app://bundle/app/index.html');
  await until(() => win.webContents.executeJavaScript("document.querySelector('app-root')?.phase === 'onboarding'"), 'the empty page to boot', 30000);
  const source = readFileSync(path.join(TESTS, FIXTURES[name]), 'utf8');
  await win.webContents.executeJavaScript(prelude + '\n' + source + '\n;true');
  return { win, shell };
}

// A capture of the window and the scale from the page's own pixels to the capture's.
async function capture(win) {
  const image = await win.webContents.capturePage();
  const width = await win.webContents.executeJavaScript('innerWidth');
  return { image, bitmap: image.toBitmap(), size: image.getSize(), scale: image.getSize().width / width };
}
// One pixel of a capture as red, green and blue (the bitmap is BGRA).
function pixel(shot, x, y) {
  const px = Math.round(x * shot.scale);
  const py = Math.round(y * shot.scale);
  if (px < 0 || py < 0 || px >= shot.size.width || py >= shot.size.height) return null;
  const i = (py * shot.size.width + px) * 4;
  return [shot.bitmap[i + 2], shot.bitmap[i + 1], shot.bitmap[i]];
}
// What a tile shows, read as the phones read it: the top half inset from every edge, its brightness spread and its
// coarse colours, so a blank tile (one flat colour) never reads as a picture.
function tileReading(shot, [left, top, width, height]) {
  let sum = 0; let squares = 0; let count = 0;
  const colours = new Set();
  for (let y = top + height / 10; y < top + height / 2; y += 2) {
    for (let x = left + width / 10; x < left + width - width / 10; x += 2) {
      const p = pixel(shot, x, y);
      if (!p) continue;
      const lum = 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];
      sum += lum; squares += lum * lum; count += 1;
      colours.add((p[0] >> 4) << 8 | (p[1] >> 4) << 4 | (p[2] >> 4));
    }
  }
  const mean = count ? sum / count : 0;
  const spread = count ? Math.sqrt(Math.max(0, squares / count - mean * mean)) : 0;
  return { width, height, spread: Math.round(spread * 10) / 10, distinct: colours.size, pictured: width >= 40 && height >= 40 && spread >= 12 && colours.size >= 8 };
}
const keep = async (win, file) => writeFileSync(path.join(output, file), (await win.capturePage()).toPNG());
// A press as a person's: the mouse down and up the window receives, at a point in the page's coordinates.
function click(win, x, y) {
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
}

const proofs = {
  // Issue 417: the backdrop drawn behind the messages, read from the screen at a point of bare conversation.
  async background() {
    const { win } = await open('background');
    const proof = await until(() => win.webContents.executeJavaScript('window.backgroundProof || null'), 'the background verdict', 90000);
    if (!proof.ok) throw new Error('the conversation did not draw its background: ' + JSON.stringify(proof));
    if (proof.line !== 'Sam Example changed the background') throw new Error('the change reads ' + JSON.stringify(proof.line));
    const where = (await marker(win, 'where:backdrop ')).split(' ').slice(1).map(Number);
    const colour = [230, 30, 160];
    const seen = await until(async () => { const p = pixel(await capture(win), where[0], where[1]); return p && p.every((c, i) => Math.abs(c - colour[i]) <= 40) ? p : null; }, 'the backdrop colour on screen', 30000)
      .catch(async (error) => { throw new Error(error.message + ': the screen shows ' + pixel(await capture(win), where[0], where[1])); });
    await keep(win, 'background.png');
    return { line: proof.line, pixel: seen };
  },
  // Issue 414: a notice pressed before its message reached the server opens the conversation and reveals the message
  // once it lands. The press is the shell's own, as the desktop makes it when the system reports a click.
  async 'late-notice'() {
    const { win, shell } = await open('late-notice');
    await markerIn(win, 'late-notice:', ['late-notice:posted', 'late-notice:fail'], 90000).then((m) => { if (m !== 'late-notice:posted') throw new Error(m); });
    const notice = shell.notices.find((n) => n.body === 'Late fixture message');
    if (!notice || !notice.target) throw new Error('the shell was not asked for the notice with its target: ' + JSON.stringify(shell.notices));
    shell.press(win, notice.target);
    const verdict = await markerIn(win, 'late-notice:', ['late-notice:pass', 'late-notice:fail'], 60000);
    await keep(win, 'late-notice.png');
    if (verdict !== 'late-notice:pass') throw new Error(verdict);
    return { verdict, proof: await win.webContents.executeJavaScript('window.lateNoticeProof || null') };
  },
  // Issue 386: a real press on LIVE plays the motion over the still and brings the still back.
  async 'live-photo'() {
    const { win } = await open('live-photo');
    const ready = await markerIn(win, 'live:', ['live:ready', 'live:pressed', 'live:pass', 'live:fail'], 120000);
    if (ready !== 'live:ready') throw new Error('the Live Photo did not get ready: ' + ready);
    let state = ready;
    const presses = [];
    while (state === 'live:ready' && presses.length < 3) {
      const [x, y] = (await marker(win, 'where:live ')).split(' ').slice(1).map(Number);
      click(win, x, y);
      presses.push(x + ',' + y);
      state = await markerIn(win, 'live:', ['live:pressed', 'live:pass', 'live:fail'], 10000).catch(() => state);
    }
    if (state === 'live:ready') throw new Error('LIVE was pressed ' + presses.join(' | ') + ' and the click never reached the page');
    const verdict = await markerIn(win, 'live:', ['live:pass', 'live:fail'], 100000);
    await keep(win, 'live-photo.png');
    if (!verdict.startsWith('live:pass')) throw new Error(verdict);
    return { verdict };
  },
  // Issue 415: both video tiles, with the server's poster and without one, show a picture on screen.
  async 'video-tile'() {
    const { win } = await open('video-tile');
    const drawn = await markerIn(win, 'video:', ['video:ready', 'video:fail'], 120000);
    if (!drawn.startsWith('video:ready')) throw new Error(drawn);
    let readings = {};
    await until(async () => {
      const report = JSON.parse((await marker(win, 'video:ready ')).slice('video:ready '.length));
      const shot = await capture(win);
      readings = Object.fromEntries(report.tiles.map((t) => [t.label, tileReading(shot, t.box)]));
      return report.tiles.length === 2 && Object.values(readings).every((r) => r.pictured);
    }, 'both tiles to show a picture', 30000).catch((error) => { throw new Error(error.message + ': ' + JSON.stringify(readings)); });
    await keep(win, 'video-tile.png');
    return readings;
  },
  // Issue 416: a video in the media viewer, portrait and landscape, keeps the viewer's own controls where a press
  // reaches them and clear of each other and of the strip the player draws its controls in.
  async 'video-controls'() {
    const results = {};
    for (const shape of ['portrait', 'landscape']) {
      const { win } = await open('video-controls', 'window.fixtureVideo = ' + JSON.stringify(shape) + ';');
      const empty = await markerIn(win, 'vc:', ['vc:empty', 'vc:ready', 'vc:fail'], 120000);
      if (!empty.startsWith('vc:empty')) throw new Error(shape + ': ' + empty);
      await win.webContents.executeJavaScript('window.videoControlsRelease()');
      const ready = await markerIn(win, 'vc:', ['vc:ready', 'vc:fail'], 120000);
      if (!ready.startsWith('vc:ready')) throw new Error(shape + ': ' + ready);
      const report = JSON.parse(ready.slice('vc:ready '.length));
      const reachable = await win.webContents.executeJavaScript('window.videoControlsDrawn()');
      const ours = ['close', 'prev', 'next', 'bar'].filter((k) => report[k]);
      const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      // Chromium draws its player controls along the foot of the video element.
      const strip = report.video ? { x: report.video.x, y: report.video.y + report.video.h - 48, w: report.video.w, h: 48 } : null;
      const problems = [];
      for (const k of ours) if (!reachable[k]) problems.push(k + ' is not where a press at its middle reaches it');
      // The step controls sit inside the bar (issue 416), so the bar is held clear of the close control only.
      const within = (inner, outer) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
      for (const k of ['prev', 'next']) if (report[k] && report.bar && !within(report[k], report.bar)) problems.push(k + ' is not inside the bar');
      const apart = ['close', 'prev', 'next'].filter((k) => report[k]);
      for (let i = 0; i < apart.length; i++) for (let j = i + 1; j < apart.length; j++) if (overlap(report[apart[i]], report[apart[j]])) problems.push(apart[i] + ' overlaps ' + apart[j]);
      if (report.close && report.bar && overlap(report.close, report.bar)) problems.push('close overlaps the bar');
      for (const k of ours) if (strip && overlap(report[k], strip)) problems.push(k + ' covers the player\'s controls');
      if (!(report.decoded > 0)) problems.push('the clip never decoded a frame');
      await keep(win, 'video-controls-' + shape + '.png');
      if (problems.length) throw new Error(shape + ': ' + problems.join('; ') + ' ' + JSON.stringify(report));
      results[shape] = { reachable, decoded: report.decoded };
    }
    return results;
  },
};

// Each fixture's window is closed before the next opens, which must not end the run: only the verdict below does.
app.on('window-all-closed', () => {});
// Quitting any other way is a failure, never a pass: a run that stops early has proven nothing about what it skipped.
let finished = false;
app.on('will-quit', () => { if (!finished) { console.error('PAGE FIXTURES PROOF FAILED: the app quit before every fixture reported'); process.exitCode = 1; } });
const bound = setTimeout(() => { console.error('PAGE FIXTURES PROOF FAILED: exceeded its deadline'); app.exit(2); }, 600000);
app.whenReady().then(async () => {
  protocol.handle('app', serve);
  const only = (process.env.PAGE_FIXTURES_ONLY || '').split(',').filter(Boolean);
  const report = { platform: process.platform };
  const failures = [];
  for (const [name, run] of Object.entries(proofs)) {
    if (only.length && !only.includes(name)) continue;
    try {
      report[name] = await run();
      console.log('page fixture ' + name + ': pass ' + JSON.stringify(report[name]));
    } catch (error) {
      failures.push(name + ': ' + error.message);
      console.error('page fixture ' + name + ': FAIL ' + error.message);
    }
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
  }
  const ran = Object.keys(report).filter((k) => k !== 'platform').length + failures.length;
  const asked = only.length || Object.keys(proofs).length;
  if (ran !== asked) failures.push('only ' + ran + ' of ' + asked + ' fixtures reported');
  writeFileSync(path.join(output, 'page-fixtures.json'), JSON.stringify({ ...report, failures }, null, 2));
  finished = true;
  clearTimeout(bound);
  // Windows keeps the profile's files open until the app has exited, so a profile that cannot be removed yet is named
  // and left; it never stands between the run and its verdict.
  try { rmSync(profile, { recursive: true, force: true }); } catch (error) { console.log('left the scratch profile at ' + profile + ' (' + error.code + ')'); }
  if (failures.length) { console.error('PAGE FIXTURES PROOF FAILED: ' + failures.join(' | ')); app.exit(1); return; }
  console.log('PAGE FIXTURES PROOF ok');
  app.exit(0);
});
