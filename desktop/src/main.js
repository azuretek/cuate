// The desktop shell: one window hosting core's app page over app://bundle, plus the host bridge. Nothing about the
// app lives here; the name comes from core/spec/naming.json.
import { app, BrowserWindow, protocol, ipcMain, Menu, Tray, nativeImage, safeStorage, Notification, shell, nativeTheme, dialog } from 'electron';
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandlers, createSecureStore, createFileOpener, mimeFor } from './bridge-handlers.js';
import { openContact } from './contacts.js';
import { readTextScale, watchTextScale } from './text-scale.js';
import { windowOptions } from './window-chrome.js';
import { clientReport } from '../../core/kit/rules/build.js';
import { controlLayout } from '../../core/app/rules/bar-layout.js';
import { CHATS_MIN, CONVERSATION_MIN, CHATS_DEFAULT, KEY_STEP } from '../../core/app/rules/divider.js';
import { contrastRatio } from '../../core/app/rules/theme.js';
import { settingsTabs, settingsFields } from '../../core/app/rules/settings.js';
import { tokenMismatches, expectedTokens } from './surface.js';
import updaterPackage from 'electron-updater';
import { startUpdates, checkForUpdates } from './updates.js';
import { createLifecycle, trayTemplate, trayIcon, appMenuTemplate } from './tray.js';
import { loadMasters, shellIcons, encodePng } from './icon-images.js';
import { renderIcon } from '../../core/app/rules/icon.js';
import { fixedPalette, themeMatch } from '../../core/app/rules/app-icons.js';
import { lockZoom } from './zoom-lock.js';
import { runDesign } from './design-capture.js';
import { retainSmokeFailure, captureRenderer, smokeTraceInstaller, drawerTraceInstaller, listClosedBy, surfaceLeftBy, sanitizeText } from './smoke-failure.js';
import { awaitNotice, dismissNotice } from './smoke-notice.js';
import { runRegionProbe } from './region-probe.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = app.isPackaged ? path.join(process.resourcesPath, 'core') : path.resolve(here, '../../core');
const naming = JSON.parse(readFileSync(path.join(CORE, 'spec/naming.json'), 'utf8'));
const bridgeSpec = JSON.parse(readFileSync(path.join(CORE, 'spec/host-bridge.json'), 'utf8'));
const tokenSpec = JSON.parse(readFileSync(path.join(CORE, 'spec/tokens.json'), 'utf8'));
const versionSpec = JSON.parse(readFileSync(path.join(CORE, 'spec/version.json'), 'utf8'));
const version = app.getVersion();
// The packaging step stamps the commit and the build date into the app's own package.json; a source run carries none.
function buildStamp() {
  try {
    const pkg = JSON.parse(readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
    return { commit: pkg.buildCommit || null, builtAt: pkg.buildTime || null };
  } catch { return {}; }
}
const SMOKE = process.env.SMOKE_OUT || '';
// Every notice the shell is asked to show while smoking, so the smoke can prove one fired and one was suppressed.
const smokeNotices = [];
// The notices on screen, and the target of the one last pressed, held until the page takes it (issue 331).
const liveNotices = new Set();
let pressedNotice = null;
function noticePressed(target) {
  if (!target) return;
  pressedNotice = target;
  const w = win && !win.isDestroyed() ? win : createWindow();
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  // A window still loading boots and takes the press itself; one already up is told now.
  if (!w.webContents.isLoading()) w.webContents.send('bridge:event:notify.opened', {});
}
// Every bridge command the page calls while smoking, so the smoke can prove the banner's action called the command it
// says it does rather than trusting the button's label.
const smokeCalls = [];
// Every document the page asked to save while smoking, so the smoke can prove the press reached the shell under the
// file's real name rather than opening anything (issue 219).
const smokeSaves = [];
// Open in, while smoking (issue 374): the copy is written as it is for a person, and what was written is recorded in
// place of opening another app, so the run proves the copy and never launches anything on the machine it runs on.
const smokeOpens = [];
const fileOpener = createFileOpener({
  root: path.join(app.getPath('temp'), naming.slug + '-open-' + process.pid),
  fs: { mkdirSync, mkdtempSync, writeFileSync, rmSync },
  openPath: async (file) => {
    if (!SMOKE) return shell.openPath(file);
    smokeOpens.push({ file, name: path.basename(file), bytes: existsSync(file) ? statSync(file).size : -1 });
    return '';
  },
});

app.setName(naming.product);
if (SMOKE) app.setPath('userData', path.join(SMOKE, 'user-data'));
if (SMOKE && process.env.SMOKE_SOFTWARE_RENDERING) app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();

let win = null;
// The messaging link the platform last opened the app with (issue 333), until the page takes it.
const LINK_SCHEMES = ['sms', 'smsto', 'mms', 'mmsto', 'im', 'imessage'];
const linkFrom = (argv) => (argv || []).find((a) => typeof a === 'string' && LINK_SCHEMES.some((s) => a.toLowerCase().startsWith(s + ':'))) || null;
let pendingLink = linkFrom(process.argv);
// macOS hands a link over open-url, before or after the app is ready; Windows and Linux hand it as an argument.
function handOverLink(url) {
  pendingLink = url;
  if (win && !win.isDestroyed()) win.webContents.send('bridge:event:app.link', {});
}
// The app icon chosen in Settings (issue 167): Follow theme, the default, leaves the icons to the theme (applyIcons,
// below); a fixed palette from core/spec/app-icons.json stands in for the theme's colours in every image the shell
// redraws, and on macOS, where the theme leaves the Dock to the bundle, it is drawn on the Dock while the app runs.
// The launcher's or the installed bundle's own icon is the platform's, and docs/FEATURES.md says so.
const appIconSpec = JSON.parse(readFileSync(path.join(CORE, 'spec/app-icons.json'), 'utf8'));
// Every colour is one family with a paper Light and a bright Dark variant (issue 246); Follow theme carries no colours.
const appIconVariants = appIconSpec.families.flatMap((family) => ['light', 'dark'].map((key) => family.variants[key]));
const appIconCount = appIconVariants.length + 1;
let appIconApplied = appIconSpec.default;
let appIconFixed = null;
function setAppIcon(icon) {
  const choice = appIconVariants.find((i) => i.id === icon);
  const followTheme = icon === appIconSpec.followTheme.id;
  if (!choice && !followTheme) return { applied: false, icon };
  // The choice's palette comes from the one rule the page uses (rules/app-icons.js): a fixed variant's is its own,
  // and Follow theme (no colours of its own) answers null, clearing the fixed palette so the tray, the window icon
  // and the Dock draw from the active theme again rather than keeping the last colour picked.
  appIconFixed = fixedPalette(icon, appIconSpec);
  appIconApplied = icon;
  applyIcons();
  return { applied: true, icon };
}
// Set once the updater starts; the page calls updates.configure to apply the server's setting to it.
let updateControl = null;
// The last update state the shell reported. The check at start can finish before the page is listening, and a reload
// starts a page that heard nothing, so the state is told again once the page has loaded; the page announces a release
// once, so hearing it twice raises one notice.
let lastUpdateState = null;
// Every update state goes to the page the same way, whether the schedule's check, the tray's or a build that cannot
// update saying so.
const reportUpdate = (state) => {
  lastUpdateState = state;
  if (win && !win.isDestroyed()) win.webContents.send('bridge:event:update.state', state);
};
const updateFacts = () => ({ platform: process.platform, packaged: app.isPackaged, appImage: Boolean(process.env.APPIMAGE) });
// The tray, and the menu it carries. Closing the window hides it there; see tray.js.
let tray = null;
let trayMenu = null;
// The app's icons follow the active theme, the scheme and the unread count (issue 189): the page reports all three
// through icon.redraw, and the tray image, the window icon and the taskbar overlay are drawn again from the Flor de
// muerto masters whenever one of them would change. Until the page reports, the generated default-theme files stand.
const iconMasters = loadMasters(CORE);
let iconState = { scheme: 'light', colors: {}, unread: 0 };
let iconKey = null;
let windowIconKey = null;
let dockIconKey = null;
// The icon every desktop notification carries on Windows and Linux (issue 360), redrawn with the window icon so a
// notice wears the app icon in force; null on macOS, where the bundle's icon is the notification's.
let noticeIcon = null;
let noticeIconKey = null;
function refreshNoticeIcon(out) {
  const key = out.notice ? JSON.stringify(out.palette) : null;
  if (key === noticeIconKey) return;
  noticeIcon = out.notice ? { image: nativeFrom([{ scale: 1, image: out.notice }]), raw: out.notice, mark: out.palette.mark } : null;
  noticeIconKey = key;
}
const smokeIcons = [];
// The badge the smoke draws at a count, whatever the page's own unread is, so the proof always has a counted image.
let smokeBadge = null;
const nativeFrom = (reps) => {
  const image = nativeImage.createEmpty();
  for (const r of reps) image.addRepresentation({ scaleFactor: r.scale, width: r.image.width, height: r.image.height, buffer: encodePng(r.image) });
  return image;
};
function applyIcons(next = {}) {
  iconState = { ...iconState, ...next };
  const out = shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, ...iconState, fixed: appIconFixed });
  // macOS: the Dock wears a fixed palette while the app runs, and the bundle's icon (the default theme's) once the
  // choice is Follow theme again.
  if (process.platform === 'darwin' && app.dock && (appIconFixed || dockIconKey)) {
    const dockKey = appIconFixed ? JSON.stringify(out.palette) : null;
    if (dockKey !== dockIconKey) {
      const palette = appIconFixed ? out.palette : shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color }).palette;
      app.dock.setIcon(nativeFrom([{ scale: 1, image: renderIcon({ masters: iconMasters, palette, kind: 'app', size: 512 }) }]));
      dockIconKey = dockKey;
    }
  }
  refreshNoticeIcon(out);
  if (out.key === iconKey) return true;
  iconKey = out.key;
  if (tray) {
    const image = nativeFrom(out.tray.reps);
    if (out.tray.template) image.setTemplateImage(true);
    tray.setImage(image);
    tray.setToolTip(out.description ? naming.product + ', ' + out.description : naming.product);
  }
  if (win && !win.isDestroyed()) {
    // The window icon depends on the palette alone, so a new count leaves it as it is.
    const paletteKey = JSON.stringify(out.palette);
    if (out.window && paletteKey !== windowIconKey) { win.setIcon(nativeFrom([{ scale: 1, image: out.window }])); windowIconKey = paletteKey; }
    if (process.platform === 'win32') win.setOverlayIcon(out.overlay ? nativeFrom(out.overlay) : null, out.description);
  }
  // macOS's Dock and a Linux launcher draw their own badge over the app icon; the shell gives them the same label
  // the overlay draws, so all three read alike: exact to 9, then 9+.
  if (process.platform === 'darwin' && app.dock) app.dock.setBadge(out.badgeText);
  else if (process.platform === 'linux') app.setBadgeCount(out.badgeCount);
  if (SMOKE) {
    // The badge at a count the taskbar shows, drawn whatever the page's own unread happens to be, so the proof always
    // has a counted image: the Windows overlay, or the tray macOS and the Linux panel draw.
    if (!smokeBadge) {
      const counted = shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, ...iconState, unread: 12, fixed: appIconFixed });
      const shot = counted.overlay ? counted.overlay[counted.overlay.length - 1] : counted.tray.reps[counted.tray.reps.length - 1];
      try { writeFileSync(path.join(SMOKE, 'icon-badge-12.png'), encodePng(shot.image)); } catch { /* a capture never fails the smoke */ }
      smokeBadge = { badgeText: counted.badgeText, overlay: Boolean(counted.overlay), unread: 12 };
    }
    smokeIcons.push({
      scheme: iconState.scheme,
      accent: iconState.colors.accent || null,
      unread: out.badgeCount,
      badge: out.badgeText,
      mark: out.palette.mark,
      tray: out.tray.reps.map((r) => r.image.data.reduce((s, v, i) => (s + v * ((i % 251) + 1)) % 1000003, 0)).join(','),
    });
  }
  return true;
}
const lifecycle = createLifecycle({
  getWindow: () => win,
  createWindow: () => createWindow(),
  send: (w, name, payload) => w.webContents.send('bridge:event:' + name, payload),
  quitApp: () => app.quit(),
  checkUpdates: () => checkForUpdates(updateControl, updateFacts(), reportUpdate),
});
const secure = createSecureStore({ file: () => path.join(app.getPath('userData'), 'secure-store.json'), safeStorage, fs: { readFileSync, writeFileSync, existsSync, mkdirSync } });
const handlers = createHandlers({
  secure,
  // The system's text size (issue 369); a change is sent as display.textScale where the window is made.
  textScale: () => readTextScale(),
  takeLink: () => { const l = pendingLink; pendingLink = null; return l; },
  notify: (title, body, target) => {
    // Pressing a message notice raises the window and tells the page, which takes the target (issue 331).
    const pressed = () => noticePressed(target);
    // The app icon in force, drawn as the window icon is (issue 360); before the page has reported its theme, the
    // state the shell holds.
    if (!noticeIconKey && process.platform !== 'darwin') refreshNoticeIcon(shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, ...iconState, fixed: appIconFixed }));
    const icon = noticeIcon;
    if (SMOKE) smokeNotices.push({ title, body, target, pressed, icon: icon ? icon.mark : null, image: icon ? icon.raw : null });
    if (!Notification.isSupported()) return false;
    const n = new Notification(icon ? { title, body, icon: icon.image } : { title, body });
    // Held until it is pressed or closed: a notice nothing references is collected, and its press then reaches nothing.
    liveNotices.add(n);
    n.on('click', () => { liveNotices.delete(n); pressed(); });
    n.on('close', () => liveNotices.delete(n));
    n.show();
    return true;
  },
  notifyPermission: () => (Notification.isSupported() ? 'granted' : 'unsupported'),
  takeNotice: () => { const t = pressedNotice; pressedNotice = null; return t; },
  // The client's own half of the build report: the version the bundle carries, the runtime versions only the shell
  // knows, and the commit and build date the packaging step stamped into the app. Nothing here reads the server.
  info: () => {
    const stamp = buildStamp();
    // contactsEditor: the desktop reaches the Mac's Contacts only where it runs on the Mac (issue 393).
    return { ...clientReport({
      product: naming.product,
      version,
      channel: versionSpec.channel,
      commit: stamp.commit || null,
      builtAt: stamp.builtAt || null,
      versions: process.versions,
      platform: process.platform,
      arch: process.arch,
      packaged: app.isPackaged,
      appImage: Boolean(process.env.APPIMAGE),
    }), contactsEditor: process.platform === 'darwin' };
  },
  // Edit contact (issue 393): the system's own editor on the person the conversation is with.
  contactsEdit: (handle) => openContact(handle),
  openExternal: (url) => {
    if (!/^https?:\/\//i.test(url)) return false;
    shell.openExternal(url);
    return true;
  },
  appIcon: (icon) => setAppIcon(icon),
  // A document is offered for saving under its real name (issue 219). While smoking, the dialog is not opened: the
  // request is recorded and answered, so the run never blocks on a modal the way a person's press would not.
  saveFile: async ({ name, mime, data }) => {
    if (SMOKE) { smokeSaves.push({ name, mime, bytes: data.length }); return true; }
    if (!win || win.isDestroyed()) return false;
    const picked = await dialog.showSaveDialog(win, { defaultPath: name || 'Attachment' });
    if (picked.canceled || !picked.filePath) return false;
    writeFileSync(picked.filePath, Buffer.from(data, 'base64'));
    return true;
  },
  // Open in (issue 374): a temporary copy, opened in the system's default app for its type and removed when the app
  // quits.
  openFile: ({ name, mime, data }) => fileOpener.open({ name, mime, data }),
  // About's Check for updates runs the tray's own check and answers the state it reported, so the page draws the same
  // notice the event carries (issue 171).
  checkUpdates: () => {
    const before = lastUpdateState;
    checkForUpdates(updateControl, updateFacts(), reportUpdate);
    return lastUpdateState !== before ? lastUpdateState : null;
  },
  configureUpdates: (autoDownload) => (updateControl ? updateControl.setAutoDownload(autoDownload) : false),
  downloadUpdates: () => (updateControl ? updateControl.download() : false),
  installUpdate: () => (updateControl ? updateControl.install() : false),
  icons: (state) => applyIcons(state),
  // The window bar's controls: the page asks, and only the shell touches the BrowserWindow. On a platform with no
  // window the phones answer false, so the one bridge spec serves every shell.
  windowControls: {
    minimize: () => { if (!win || win.isDestroyed()) return false; win.minimize(); return true; },
    toggleMaximize: () => {
      if (!win || win.isDestroyed()) return false;
      if (win.isMaximized()) win.unmaximize(); else win.maximize();
      return win.isMaximized();
    },
    close: () => { if (!win || win.isDestroyed()) return false; win.close(); return true; },
  },
});

ipcMain.handle('bridge', (event, name, args) => {
  if (!win || event.sender !== win.webContents) throw new Error('bridge call from an unknown page');
  if (!Object.hasOwn(bridgeSpec.commands, name) || !Object.hasOwn(handlers, name)) throw new Error('undeclared bridge command: ' + name);
  if (SMOKE) smokeCalls.push(name);
  return handlers[name](args && typeof args === 'object' ? args : {});
});

function serve(req) {
  const url = new URL(req.url);
  const file = path.resolve(CORE, decodeURIComponent(url.pathname).replace(/^\/+/, ''));
  if (url.host !== 'bundle' || !file.startsWith(CORE + path.sep) || !existsSync(file)) return new Response('not found', { status: 404 });
  return new Response(readFileSync(file), { headers: { 'content-type': mimeFor(file) } });
}

async function runSmoke(w) {
  const wc = w.webContents;
  // Every read the page asks the server for, from before the page loads (issue 373): a fresh start must ask none.
  const reads = [];
  wc.session.webRequest.onCompleted({ urls: ['*://*/*'] }, (d) => { if (/\/api\/v1\/chats\/[^/]+\/read$/.test(new URL(d.url).pathname)) reads.push({ url: new URL(d.url).pathname, at: Date.now() }); });
  await new Promise((resolve) => wc.once('did-finish-load', resolve));
  const js = (code) => wc.executeJavaScript(code, true);
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (expr, ms = 30000) => {
    const t0 = Date.now();
    for (;;) {
      if (await js(expr)) return;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + expr);
      await pause(200);
    }
  };
  // Captures are evidence and the report is the check, so a capture never fails or stalls the smoke.
  const within = (p, ms) => Promise.race([p, pause(ms).then(() => null)]);
  const captured = [];
  const shot = async (name) => {
    let png = null;
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      const r = await within(wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' }), 8000);
      if (r && r.data) png = Buffer.from(r.data, 'base64');
    } catch { /* fall back to capturePage */ }
    if (!png) {
      try {
        const image = await within(wc.capturePage(), 8000);
        if (image && !image.isEmpty()) png = image.toPNG();
      } catch { /* no capture on this host */ }
    }
    if (png) {
      writeFileSync(path.join(SMOKE, name), png);
      captured.push(name);
    }
  };
  const report = { info: await js("window.bridge.call('app.info')"), packaged: app.isPackaged };
  await waitFor("document.querySelector('app-root')?.dataset.state === 'ready' && document.querySelectorAll('.chat-row').length > 0");
  // A fresh start opens nothing and reads nothing (issue 373): the list is there with nothing selected, the pane asks
  // for a choice, and past the page's read coalescing no read has gone to the server.
  await pause(1200);
  const fresh = await js(`(() => {
    const root = document.querySelector('app-root');
    const empty = document.querySelector('.main .empty');
    return { open: root.openChatId, selecting: root.selecting, selected: document.querySelectorAll('.chat-row.selected').length, conversation: Boolean(document.querySelector('app-conversation')), empty: empty ? empty.textContent.trim() : null, unread: root.chats.reduce((n, c) => n + (c.unread || 0), 0) };
  })()`);
  fresh.reads = reads.map((r) => r.url);
  report.freshStart = fresh.open === null && fresh.selecting === null && fresh.selected === 0 && !fresh.conversation && /^Choose a conversation/.test(fresh.empty || '') && fresh.reads.length === 0 && fresh.unread > 0;
  if (!report.freshStart) console.error('fresh start: ' + JSON.stringify(fresh));
  wc.session.webRequest.onCompleted(null);
  // Every change of what decides the phone's drawer (the list, the view, a sheet's departure) is recorded from here on
  // with the step in force (issue 380), so a check that finds the drawer shut can name the step that shut it rather than
  // only the check that noticed.
  const smokeStep = (name) => js('(() => { window.__smokeStep = ' + JSON.stringify(name) + '; return true; })()');
  await js(drawerTraceInstaller());
  await smokeStep('boot');
  // No window bar: the app's surfaces reach the top edge and the top strip drags. The platform's arrangement is core's
  // own rules, so the smoke reads the DOM back and holds it to that answer: macOS keeps its traffic lights and leaves
  // room for them, while Windows and Linux draw min, max, close at the right of the contact header, and at the right of
  // the empty pane's strip while nothing is open (issue 373). Nothing renders the product name, a bar or an icon over
  // the top.
  const readBar = () => js(`(() => {
    if (document.querySelector('.window-bar') || document.querySelector('.window-title') || document.querySelector('.window-icon')) return null;
    const side = document.querySelector('.sidebar-head');
    const head = document.querySelector('.conv-head');
    if (!side || !head) return null;
    const group = head.querySelector('.window-controls');
    const c = group ? [...group.querySelectorAll('.window-control')] : [];
    const region = (el) => (el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : null);
    const rect = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, left: b.left, right: b.right, height: b.height }; };
    return {
      sidebarTop: rect(side).top, headTop: rect(head).top, sideRegion: region(side), headRegion: region(head),
      controls: Boolean(group), groupRegion: region(group), labelled: c.every((el) => (el.getAttribute('aria-label') || '').length > 0),
      order: c.map((el) => el.className.split(' ').find((k) => ['minimize', 'maximize', 'close'].includes(k))),
      head: rect(head), group: group ? rect(group) : null,
    };
  })()`);
  const barLayout = controlLayout({ platform: process.platform });
  const barHolds = (bar) => {
    const top = Boolean(bar) && bar.sidebarTop === 0 && bar.headTop === 0 && bar.sideRegion === 'drag' && bar.headRegion === 'drag'
      && JSON.stringify(bar.order) === JSON.stringify(barLayout.drawn ? barLayout.order : []);
    if (barLayout.drawn) return top && bar.controls && bar.labelled && bar.groupRegion === 'no-drag' && bar.group.right <= bar.head.right + 0.5;
    return top && !bar.controls;
  };
  const emptyBar = await readBar();
  // Nothing opened itself, so the conversation every later step reads is opened here, as a person would: a press on the
  // top row.
  await js("(() => { const id = document.querySelector('app-root').chats[0].id; document.querySelector('.chat-row[data-chat=\"' + CSS.escape(String(id)) + '\"]').click(); return id; })()");
  await waitFor("document.querySelector('app-root').openChatId !== null && document.querySelectorAll('.bubble-row').length > 0");
  await pause(600);
  const bar = await readBar();
  report.windowBar = barHolds(emptyBar) && barHolds(bar);
  if (!report.windowBar) console.error('window chrome: ' + JSON.stringify({ emptyBar, bar, barLayout }));
  // No application menu on Windows and Linux (issue 109); on macOS the minimal one, whose Quit carries Cmd+Q.
  const appMenu = Menu.getApplicationMenu();
  if (process.platform === 'darwin') {
    const quitItem = appMenu && appMenu.getMenuItemById('quit');
    const editRoles = appMenu && appMenu.items[1] && appMenu.items[1].submenu ? appMenu.items[1].submenu.items.map((i) => String(i.role).toLowerCase()) : [];
    report.appMenu = Boolean(appMenu) && appMenu.items.length === 2 && Boolean(quitItem) && quitItem.accelerator === 'Command+Q'
      && Boolean(appMenu.getMenuItemById('settings')) && Boolean(appMenu.getMenuItemById('about')) && ['copy', 'paste', 'cut', 'selectall'].every((r) => editRoles.includes(r));
    if (!report.appMenu) console.error('app menu: ' + JSON.stringify({ items: appMenu ? appMenu.items.map((i) => i.label) : null, quit: quitItem ? quitItem.accelerator : null, editRoles }));
  } else {
    report.appMenu = appMenu === null;
  }
  report.chats = await js("document.querySelectorAll('.chat-row').length");
  report.bubbles = await js("document.querySelectorAll('.bubble-row').length");
  // A preview's <img> is drawn only once its attachment has been fetched (app-attachment.js load()), so the count waits
  // for the first one, bounded, rather than reading the page once: a slow runner otherwise counts the placeholders' moment.
  try { await waitFor("document.querySelectorAll('img.attachment-image').length > 0", 15000); } catch { /* measured below */ }
  report.images = await js("document.querySelectorAll('img.attachment-image').length");
  // A chat's people and Edit contact (issue 393). A group's details lists every member with an avatar and a name; the
  // Edit contact control is drawn on a one-to-one chat exactly when the shell reports a contact editor (the Mac's
  // Contacts), and never on a group. The control is read, never pressed, so no system editor opens on a runner.
  const openRow = async (name) => {
    await js("(() => { const r = [...document.querySelectorAll('.chat-row')].find((x) => x.querySelector('.chat-name')?.textContent.trim() === " + JSON.stringify(name) + "); r.click(); return true; })()");
    await waitFor("document.querySelector('.conv-head .chat-name')?.textContent.trim() === " + JSON.stringify(name));
    await pause(300);
  };
  const editorDrawn = () => js("Boolean(document.querySelector('.conv-head .conv-edit-contact'))");
  const firstChat = await js("document.querySelector('app-root').openChatId");
  await openRow('Weekend plans');
  const groupEditor = await editorDrawn();
  await js("document.querySelector('.conv-head .conv-info').click()");
  await waitFor("document.querySelectorAll('app-group-info .group-info-person').length > 0");
  await pause(400);
  const people = await js("[...document.querySelectorAll('app-group-info .group-info-person')].map((p) => ({ address: p.dataset.address, avatar: Boolean(p.querySelector('app-avatar .avatar')), name: (p.querySelector('.group-info-person-name')?.textContent || '').trim() }))");
  const served = await js("(document.querySelector('app-root').chats.find((c) => c.name === 'Weekend plans') || {}).members || []");
  await js("document.querySelector('app-group-info .confirm-actions .button.primary').click()");
  await waitFor("!document.querySelector('app-group-info .group-info-person')");
  await openRow('Avery Quinn');
  const directEditor = await editorDrawn();
  await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(String(" + JSON.stringify(firstChat) + ")) + '\"]').click(); return true; })()");
  await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(String(firstChat)) + " && document.querySelectorAll('.bubble-row').length > 0");
  await pause(300);
  const expectEditor = report.info && report.info.contactsEditor === true;
  report.contacts = people.length === 3 && people.every((p) => p.avatar && p.name.length > 0 && p.address)
    && served.length === 3 && served.every((m) => m && typeof m.handle === 'string' && typeof m.name === 'string')
    && groupEditor === false && directEditor === expectEditor;
  if (!report.contacts) console.error('contacts: ' + JSON.stringify({ people, served, groupEditor, directEditor, expectEditor }));
  // Every popover wears the shared caret (issue 217). The guard reads each open panel back from the page: it must carry
  // the popover marks and its --caret-x must be a real offset inside the panel, aimed at the control that opened it.
  const carets = [];
  const caretOf = async (sel) => { const r = await js("(() => { const p = document.querySelector(" + JSON.stringify(sel) + "); if (!p) return { ok: false, why: 'no panel' }; const x = getComputedStyle(p).getPropertyValue('--caret-x').trim(); const m = /^(-?[0-9.]+)px$/.exec(x); const box = p.getBoundingClientRect(); return { ok: Boolean(p.hasAttribute('data-popover')) && Boolean(p.getAttribute('data-popover-edge')) && Boolean(m) && parseFloat(m[1]) >= 0 && parseFloat(m[1]) <= box.width, why: x }; })()"); carets.push({ sel, ...r }); return r; };
  // A resync refetches the open conversation in place: every DOM change while it runs is watched, and the conversation
  // never drops to no messages on the way. Emptying it first was what let a late first-connection resync read as none.
  const resync = await js(`(async () => {
    const root = document.querySelector('app-root');
    const count = () => document.querySelectorAll('.bubble-row').length;
    let least = count();
    const watch = new MutationObserver(() => { least = Math.min(least, count()); });
    watch.observe(document, { childList: true, subtree: true });
    await root.reload();
    await root.updateComplete;
    await new Promise((r) => setTimeout(r, 50));
    watch.disconnect();
    return { least, after: count() };
  })()`);
  report.resyncKeeps = resync.least > 0 && resync.after > 0;
  if (!report.resyncKeeps) console.error('resync: ' + JSON.stringify(resync));
  // The chats header is a search field with its mode, a filter icon, a sort icon and a gear, and no heading text, no
  // Settings text button and no pencil Edit button (issue 137).
  report.header = await js("(() => { const h = document.querySelector('.sidebar-head'); if (!h) return false; const gone = !h.querySelector('.title') && !h.querySelector('.text-button') && !h.querySelector('h1') && !h.querySelector('.edit-button'); return Boolean(h.querySelector('.search-box .search-mode-button') && h.querySelector('.search-box .chat-search') && h.querySelector('.filter-button') && h.querySelector('.sort-button') && h.querySelector('.gear-button') && gone); })()");
  const setSearch = (v) => js("(() => { const i = document.querySelector('.sidebar-head .chat-search'); i.value = " + JSON.stringify(v) + "; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  // The search field's arrow opens our own menu (issue 173); a mode is chosen from it, and the caret is read while it is open.
  const setMode = async (v) => {
    await js("document.querySelector('.sidebar-head .search-mode-button').click()");
    await waitFor("Boolean(document.querySelector('.search-menu'))");
    await caretOf('.search-menu');
    await js("[...document.querySelectorAll('.search-menu .sort-choice')].find((b) => b.textContent.includes(" + JSON.stringify(v === 'text' ? 'Full text' : 'Contact') + ")).click()");
    await waitFor("!document.querySelector('.search-menu')");
  };
  const pressEnter = () => js("(() => { const i = document.querySelector('.sidebar-head .chat-search'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()");
  const rowNames = "[...document.querySelectorAll('.chat-row .chat-name')].map((n) => n.textContent)";
  const namesAre = (list) => 'JSON.stringify(' + rowNames + ') === ' + JSON.stringify(JSON.stringify(list));
  // Typing narrows the list live: Contact reads the chat's name, Full text its messages.
  await setMode('contact');
  await setSearch('weekend');
  await waitFor(namesAre(['Weekend plans']));
  report.headerSearchName = true;
  await setMode('text');
  await setSearch('thank');
  await waitFor(namesAre(['+15555550142']));
  report.headerSearchMessage = true;
  await setSearch('');
  await setMode('contact');
  await waitFor("document.querySelectorAll('.chat-row').length >= 3");
  // Enter makes a term of what was typed and each later term refines, each in its own mode (issue 133): a Contact
  // "a" keeps the two chats whose names or people carry it, then a Full text "corner" keeps the one whose messages do.
  // Switching that chip to Contact empties the list and the empty text names both terms; removing chips widens it again.
  await setSearch('a');
  await pressEnter();
  await waitFor("document.querySelectorAll('.search-term').length === 1 && document.querySelector('.sidebar-head .chat-search').value === '' && " + namesAre(['Avery Quinn', 'Weekend plans']));
  await setMode('text');
  await setSearch('corner');
  await pressEnter();
  await waitFor("document.querySelectorAll('.search-term').length === 2 && " + namesAre(['Weekend plans']));
  const termModes = await js("JSON.stringify([...document.querySelectorAll('.search-term')].map((t) => [t.querySelector('.term-text').textContent, t.dataset.mode, t.querySelector('.term-mode').value]))");
  const termPad = await js("(() => { const s = getComputedStyle(document.querySelector('.search-term')); return { top: s.paddingTop, left: s.paddingLeft, right: s.paddingRight, gap: getComputedStyle(document.querySelector('.search-terms')).gap }; })()");
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('13-search-terms-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('13b-search-terms-dark.png');
  nativeTheme.themeSource = 'light';
  await js("(() => { const s = document.querySelectorAll('.search-term .term-mode')[1]; s.value = 'contact'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  await waitFor("document.querySelectorAll('.chat-row').length === 0 && Boolean(document.querySelector('.list-empty'))");
  const emptyText = await js("document.querySelector('.list-empty').textContent.trim()");
  await js("document.querySelectorAll('.search-term .chip-clear')[1].click()");
  await waitFor("document.querySelectorAll('.search-term').length === 1 && " + namesAre(['Avery Quinn', 'Weekend plans']));
  await js("document.querySelector('.search-term .chip-clear').click()");
  await waitFor("document.querySelectorAll('.search-term').length === 0 && document.querySelectorAll('.chat-row').length >= 3");
  await setMode('contact');
  const searchChecks = {
    modes: termModes === JSON.stringify([['a', 'contact', 'contact'], ['corner', 'text', 'text']]),
    padded: parseFloat(termPad.top) > 0 && parseFloat(termPad.left) > 0 && parseFloat(termPad.gap) > 0,
    emptyNames: emptyText === 'No conversations match "a" (Contact) and "corner" (Contact).',
  };
  report.searchTerms = Object.values(searchChecks).every(Boolean);
  console.log('search terms: ' + JSON.stringify({ checks: searchChecks, termModes, termPad, emptyText }));
  // The sort icon is one of the header's icons (issue 136): its computed look matches the filter button's, and its
  // menu orders the list Recent, Name A to Z and Name Z to A, marks the choice and stores it on the server.
  const iconStyle = await js(`(() => {
    const keys = ['backgroundColor', 'color', 'fontSize', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderTopStyle', 'borderTopLeftRadius', 'boxShadow', 'cursor'];
    const read = (sel) => { const s = getComputedStyle(document.querySelector(sel)); return Object.fromEntries(keys.map((k) => [k, s[k]])); };
    return { sort: read('.sidebar-head .sort-button'), filter: read('.sidebar-head .filter-button'), gear: read('.sidebar-head .gear-button') };
  })()`);
  const sortHeld = async () => (await (await fetch(process.env.SMOKE_SERVER_URL + '/api/v1/settings', { headers: { authorization: 'Bearer ' + process.env.SMOKE_TOKEN } })).json()).values || {};
  const recentNames = await js('JSON.stringify(' + rowNames + ')');
  const byName = await js("JSON.stringify(" + rowNames + ".sort(new Intl.Collator(navigator.language, { sensitivity: 'base', numeric: true }).compare))");
  const chooseSort = async (label, value) => {
    await js("document.querySelector('.sidebar-head .sort-button').click()");
    await waitFor("Boolean(document.querySelector('.sort-menu'))");
    await caretOf('.sort-menu');
    const menu = await js("JSON.stringify([...document.querySelectorAll('.sort-menu .sort-choice')].map((b) => b.textContent.replace(/\\u2713/g, '').trim()))");
    if (label === 'Name A to Z') {
      nativeTheme.themeSource = 'light';
      await pause(300);
      await shot('14-sort-menu-light.png');
      nativeTheme.themeSource = 'dark';
      await pause(300);
      await shot('14b-sort-menu-dark.png');
      nativeTheme.themeSource = 'light';
    }
    await js("[...document.querySelectorAll('.sort-menu .sort-choice')].find((b) => b.textContent.includes(" + JSON.stringify(label) + ")).click()");
    await waitFor("!document.querySelector('.sort-menu')");
    const t0 = Date.now();
    while ((await sortHeld())['chats.sort'] !== value && Date.now() - t0 < 10000) await pause(200);
    await js("document.querySelector('.sidebar-head .sort-button').click()");
    await waitFor("Boolean(document.querySelector('.sort-menu'))");
    const marked = await js("[...document.querySelectorAll('.sort-menu .sort-choice[aria-checked=true]')].map((b) => b.textContent.replace(/\\u2713/g, '').trim()).join('|')");
    await js("document.querySelector('.sidebar-head .sort-button').click()");
    return { menu, marked, held: (await sortHeld())['chats.sort'], names: await js('JSON.stringify(' + rowNames + ')') };
  };
  const sortAZ = await chooseSort('Name A to Z', 'name');
  const sortZA = await chooseSort('Name Z to A', 'name-desc');
  const sortRecent = await chooseSort('Recent', 'recent');
  const sameLook = JSON.stringify(iconStyle.sort) === JSON.stringify(iconStyle.filter) && JSON.stringify(iconStyle.gear) === JSON.stringify(iconStyle.filter);
  const sortChecks = {
    sameLook,
    menu: sortAZ.menu === JSON.stringify(['Recent', 'Name A to Z', 'Name Z to A']),
    az: sortAZ.names === byName && sortAZ.marked === 'Name A to Z' && sortAZ.held === 'name',
    za: sortZA.names === JSON.stringify(JSON.parse(byName).reverse()) && sortZA.marked === 'Name Z to A' && sortZA.held === 'name-desc',
    recent: sortRecent.names === recentNames && sortRecent.marked === 'Recent' && sortRecent.held === 'recent',
    changes: byName !== recentNames,
  };
  report.sort = Object.values(sortChecks).every(Boolean);
  console.log('sort: ' + JSON.stringify({ checks: sortChecks, iconStyle, recentNames, byName, sortAZ, sortZA, sortRecent }));
  // The header's icons are the icon set (core/spec/tokens.json icons, issue 59): each control draws its glyph as a mask
  // painted in its own text colour at icon.size, so the glyph follows the scheme. Read in light and in dark.
  const iconRead = () => js(`(() => {
    const root = getComputedStyle(document.documentElement);
    return ['.filter-button', '.sort-button', '.gear-button'].map((sel) => {
      const b = document.querySelector('.sidebar-head ' + sel);
      const i = b && b.querySelector('.icon[data-icon]');
      if (!i) return { sel, icon: null, text: b ? b.textContent.trim() : null };
      const s = getComputedStyle(i);
      const r = i.getBoundingClientRect();
      return { sel, icon: i.dataset.icon, mask: (s.maskImage || s.webkitMaskImage || '').slice(0, 30), paint: s.backgroundColor, color: getComputedStyle(b).color, width: r.width, size: parseFloat(root.getPropertyValue('--icon-size')), text: b.textContent.trim() };
    });
  })()`);
  // Each read waits for the page to draw the scheme it was switched to, read from the scheme the page wrote on its root
  // (app-root's applyTheme), never from matchMedia: the query's answer flips before its change event reaches the page,
  // and the page's own data-scheme wins over the media query in the stylesheet, so a read taken on matchMedia alone saw
  // the dark icons still painted light on a busy macOS runner, with nothing wrong in the icons.
  nativeTheme.themeSource = 'light';
  await waitFor("document.documentElement.dataset.scheme === 'light'", 5000);
  await pause(300);
  const iconsLight = await iconRead();
  nativeTheme.themeSource = 'dark';
  await waitFor("document.documentElement.dataset.scheme === 'dark'", 5000);
  await pause(300);
  const iconsDark = await iconRead();
  nativeTheme.themeSource = 'light';
  const iconOk = (list) => list.every((x) => x.icon && x.mask.startsWith('url("data:image/svg+xml') && x.paint === x.color && x.width === x.size && x.text === '');
  const iconChecks = {
    light: iconOk(iconsLight),
    dark: iconOk(iconsDark),
    names: JSON.stringify(iconsLight.map((x) => x.icon)) === JSON.stringify(['list-filter', 'arrow-up-down', 'settings']),
    follows: iconsLight.every((x, n) => x.paint !== iconsDark[n].paint),
  };
  report.icons = Object.values(iconChecks).every(Boolean);
  console.log('icons: ' + JSON.stringify({ checks: iconChecks, iconsLight, iconsDark }));
  // The filter icon opens a dropdown holding the filters, the filter in force shows as a clearable chip, and clearing
  // the chip lifts it.
  await js("document.querySelector('.sidebar-head .filter-button').click()");
  await waitFor("Boolean(document.querySelector('.filter-menu'))");
  await caretOf('.filter-menu');
  await js("[...document.querySelectorAll('.filter-menu .chip')].find((c) => c.textContent.trim() === 'Unread').click()");
  report.headerFilter = await js("Boolean(document.querySelector('.filter-menu .chip[aria-pressed=true]')) && Boolean(document.querySelector('.active-chip'))");
  await js("document.querySelector('.active-chip .chip-clear').click()");
  await waitFor("!document.querySelector('.active-chip')");
  await js("document.querySelector('.sidebar-head .filter-button').click()");
  report.header = report.header && report.headerSearchName && report.headerSearchMessage && report.headerFilter;
  // The header's four controls take a REAL pointer press (issue 240). -webkit-app-region is inherited, so a menu drawn
  // inside the drag header computes to drag and a real press on an option moves the window and never reaches the page;
  // the scripted .click() checks above skip the region check and cannot see the fault, and a synthetic dispatched event
  // cannot either. Each control opens its menu on a real press, that same press does not dismiss it, a chosen option
  // takes effect, and the open menu's own region is no-drag where the header is drag.
  const hmAt = (sel) => js("(() => { const e = document.querySelector(" + JSON.stringify(sel) + "); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()");
  const hmPressAt = async (p) => { if (!p) return false; wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y }); await pause(30); wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 }); await pause(30); wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 }); await pause(180); return true; };
  const hmPress = async (sel) => hmPressAt(await hmAt(sel));
  const hmRegionAt = async (sel) => js("(() => { const els = [...document.querySelectorAll('*')].filter((e) => { const m = (getComputedStyle(e).getPropertyValue('-webkit-app-region') || '').trim(); return m === 'drag' || m === 'no-drag'; }); const t = document.querySelector(" + JSON.stringify(sel) + "); if (!t) return null; const r = t.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; let region = null; for (const e of els) { const q = e.getBoundingClientRect(); if (q.width && q.height && x >= q.left && x < q.right && y >= q.top && y < q.bottom) region = (getComputedStyle(e).getPropertyValue('-webkit-app-region') || '').trim(); } return region || 'none'; })()");
  const hmShutMenus = async () => { await js("(() => { const r = document.querySelector('app-root'); r.filterOpen = false; r.sortOpen = false; r.searchOpen = false; if (r.view === 'settings' || r.view === 'about') r.view = 'messages'; return true; })()"); await pause(150); };
  const hmOpenOnPress = async (trigger, menu) => { await hmShutMenus(); await hmPress(trigger); return { opened: await js("Boolean(document.querySelector(" + JSON.stringify(menu) + "))"), region: await hmRegionAt(menu) }; };
  const headerMenuChecks = {};
  const search = await hmOpenOnPress('.sidebar-head .search-mode-button', '.search-menu');
  search.chose = (await hmPressAt(await hmAt('.search-menu .sort-choice:nth-child(2)'))) && await js("(document.querySelector('.search-mode-button').getAttribute('aria-label') || '').includes('Full text')");
  headerMenuChecks.search = search.opened && search.region === 'no-drag' && search.chose;
  // Put the mode back to Contact through the same menu, so the steps after this one see the list the earlier ones left.
  await hmOpenOnPress('.sidebar-head .search-mode-button', '.search-menu');
  await hmPressAt(await hmAt('.search-menu .sort-choice:nth-child(1)'));
  const filter = await hmOpenOnPress('.sidebar-head .filter-button', '.filter-menu');
  filter.chose = (await hmPressAt(await hmAt('.filter-menu .chip'))) && await js("Boolean(document.querySelector('.active-chip'))");
  headerMenuChecks.filter = filter.opened && filter.region === 'no-drag' && filter.chose;
  await js("(() => { const c = document.querySelector('.active-chip .chip-clear'); if (c) c.click(); return true; })()");
  await pause(150);
  const sort = await hmOpenOnPress('.sidebar-head .sort-button', '.sort-menu');
  sort.chose = (await hmPressAt(await hmAt('.sort-menu .sort-choice:nth-child(2)'))) && await js("document.querySelector('app-root').settings['chats.sort'] === 'name'");
  headerMenuChecks.sort = sort.opened && sort.region === 'no-drag' && sort.chose;
  // Back to Recent, which the earlier sort step left and which the phone steps below select the first row under.
  await hmOpenOnPress('.sidebar-head .sort-button', '.sort-menu');
  await hmPressAt(await hmAt('.sort-menu .sort-choice:nth-child(1)'));
  await waitFor("document.querySelector('app-root').settings['chats.sort'] === 'recent'", 5000);
  await hmShutMenus();
  await hmPress('.sidebar-head .gear-button');
  headerMenuChecks.gear = await js("Boolean(document.querySelector('.sheet')) && document.querySelector('app-root').view === 'settings'");
  await hmShutMenus();
  report.headerMenus = Object.values(headerMenuChecks).every(Boolean);
  console.log('header menus: ' + JSON.stringify({ checks: headerMenuChecks, search, filter, sort }));
  nativeTheme.themeSource = 'light';
  await pause(400);
  await shot('01-conversation-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('02-conversation-dark.png');
  nativeTheme.themeSource = 'light';
  const live = process.env.SMOKE_LIVE_TEXT;
  if (live) {
    await waitFor(`[...document.querySelectorAll('.bubble')].some((b) => b.textContent.includes(${JSON.stringify(live)}))`, 20000);
    report.live = true;
  }
  // Every send waits for the send button to finish the one before: a press while a send is in flight is dropped
  // (core/kit/press.js, issue 140), which is the point, so the smoke does not race its own earlier send.
  const sendIdle = "document.querySelector('app-composer button.send')?.dataset.press !== 'pending'";
  const sendText = async (value) => {
    await waitFor(sendIdle, 20000);
    await js(`(() => { const t = document.querySelector('app-composer textarea'); t.value = ${JSON.stringify(value)}; document.querySelector('app-composer button.send').click(); return true; })()`);
  };
  const text = process.env.SMOKE_SEND_TEXT;
  if (text) {
    // A double press sends once (issue 140): the field is filled again and Send pressed again while the first send is
    // in flight. The second press is dropped and its text stays in the field; the server holds one message.
    const srvUrl = process.env.SMOKE_SERVER_URL;
    const srvAuth = { authorization: 'Bearer ' + process.env.SMOKE_TOKEN };
    const sentCount = async () => {
      const chatId = await js("document.querySelector('app-root').openChatId");
      const page = await (await fetch(srvUrl + '/api/v1/chats/' + encodeURIComponent(chatId) + '/messages?limit=100', { headers: srvAuth })).json();
      return (page.messages || []).filter((m) => m.text === text).length;
    };
    await waitFor(sendIdle, 20000);
    const double = await js(`(() => {
      const t = document.querySelector('app-composer textarea');
      const b = document.querySelector('app-composer button.send');
      t.value = ${JSON.stringify(text)};
      b.click();
      const first = { press: b.dataset.press || 'idle', busy: b.getAttribute('aria-busy') };
      t.value = ${JSON.stringify(text)};
      b.click();
      const kept = t.value;
      t.value = '';
      return { ...first, kept };
    })()`);
    await waitFor(`[...document.querySelectorAll('.bubble-row.mine')].some((r) => r.textContent.includes(${JSON.stringify(text)}) && !r.dataset.id.startsWith('local:'))`, 20000);
    await waitFor(sendIdle, 20000);
    await pause(800);
    const bubblesSent = await js(`[...document.querySelectorAll('.bubble-row.mine')].filter((r) => r.textContent.includes(${JSON.stringify(text)})).length`);
    const serverHeld = await sentCount();
    report.sendOnce = double.press === 'pending' && double.busy === 'true' && double.kept === text && bubblesSent === 1 && serverHeld === 1;
    console.log('send once: ' + JSON.stringify({ double, bubblesSent, serverHeld }));
    report.sent = true;
    // The bubbles from both sides in each scheme (issue 459): the other person's in the theme's accent, ours the quiet
    // tint. The choice contrast check measures them; these are the pictures.
    for (const scheme of ['light', 'dark']) {
      nativeTheme.themeSource = scheme;
      await pause(400);
      await shot('02c-bubbles-' + scheme + '.png');
    }
    nativeTheme.themeSource = 'light';
    await pause(300);
  }
  // Edits (issue 391). The live message's sender edits it on their phone once we have answered it (the fake engine's
  // FAKE_LIVE_EDIT): the new words replace the old in the open conversation, live, marked Edited, and a reload keeps
  // them. Then our own message, just sent, is edited from its menu: Edit puts its words in the composer, Send saves the
  // change, and the new words replace the old in the conversation, in the chat list's preview and on the server.
  const liveEdit = process.env.SMOKE_LIVE_EDIT;
  const ownEdit = process.env.SMOKE_EDIT_TEXT;
  if (live && liveEdit && text && ownEdit) {
    await smokeStep('edit made on another device');
    const q = JSON.stringify;
    const rowWith = (words) => "[...document.querySelectorAll('.messages .bubble-row')].find((r) => (r.querySelector('.bubble')?.textContent || '').trim() === " + q(words) + ")";
    const markedRow = (words) => "(() => { const r = " + rowWith(words) + "; return Boolean(r && r.querySelector('.edited-mark')?.textContent.trim() === 'Edited'); })()";
    await waitFor(markedRow(liveEdit), 20000);
    const editChecks = { remote: true };
    editChecks.remoteOldGone = await js("!(" + rowWith(live) + ")");
    await js("document.querySelector('app-root').reload()");
    await pause(800);
    editChecks.remoteKept = await js(markedRow(liveEdit));
    await smokeStep('edit our own message');
    const ownSel = await js("(() => { const r = " + rowWith(text) + "; return r ? '.bubble-row[data-id=\"' + r.dataset.id + '\"]' : null; })()");
    editChecks.ownFound = Boolean(ownSel);
    if (ownSel) {
      await js("(() => { const b = document.querySelector(" + q(ownSel + ' .bubble') + "); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 4, clientY: r.top + 4 })); return true; })()");
      await waitFor("Boolean(document.querySelector(" + q(ownSel + ' .message-menu .message-action[aria-label="Edit"]') + "))", 10000);
      editChecks.menuIcon = await js("document.querySelector(" + q(ownSel + ' .message-menu .message-action[aria-label="Edit"] .icon') + ")?.dataset.icon === 'pencil'");
      await js("document.querySelector(" + q(ownSel + ' .message-menu .message-action[aria-label="Edit"]') + ").click()");
      await waitFor("document.querySelector('app-composer textarea').value === " + q(text), 10000);
      editChecks.composer = await js("(() => { const t = document.querySelector('app-composer textarea'); return t.placeholder === 'Edit message' && !document.querySelector('.message-menu'); })()");
      await shot('03b-editing.png');
      await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = " + q(ownEdit) + "; document.querySelector('app-composer button.send').click(); return true; })()");
      await waitFor(markedRow(ownEdit), 20000);
      editChecks.ownOldGone = await js("!(" + rowWith(text) + ")");
      editChecks.composerCleared = await js("document.querySelector('app-composer textarea').value === '' && document.querySelector('app-composer textarea').placeholder !== 'Edit message'");
      editChecks.preview = await js("(() => { const r = document.querySelector('app-root'); const c = r.chats.find((x) => x.id === r.openChatId); return Boolean(c && c.lastMessage && c.lastMessage.text === " + q(ownEdit) + ") && [...document.querySelectorAll('.chat-preview')].some((p) => p.textContent.includes(" + q(ownEdit) + ")); })()");
      const chatId = await js("document.querySelector('app-root').openChatId");
      const held = await (await fetch(process.env.SMOKE_SERVER_URL + '/api/v1/chats/' + encodeURIComponent(chatId) + '/messages?limit=100', { headers: { authorization: 'Bearer ' + process.env.SMOKE_TOKEN } })).json();
      editChecks.server = (held.messages || []).some((m) => m.text === ownEdit && m.edited === true) && !(held.messages || []).some((m) => m.text === text);
      await shot('03c-edited.png');
    }
    report.edit = Object.values(editChecks).every(Boolean);
    console.log('edit: ' + JSON.stringify({ checks: editChecks }));
    // Edit history (issue 437): each edit above carried the words it replaced, so Edited under both is a control.
    // Pressing it shows the earlier words above the message and reads Hide edits; pressing that folds them away.
    await smokeStep('edit history');
    const historyOf = (sel) => js("(() => { const r = document.querySelector(" + q(sel) + "); if (!r) return null; const t = r.querySelector('button.edited-toggle'); const cur = r.querySelector('.bubble:not(.edit-version)'); const v = [...r.querySelectorAll('.edit-version')]; return { toggle: t ? t.textContent.trim() : null, expanded: t ? t.getAttribute('aria-expanded') : null, versions: v.map((x) => x.textContent), above: v.every((x) => cur && x.getBoundingClientRect().bottom <= cur.getBoundingClientRect().top + 1), quieter: v.every((x) => cur && getComputedStyle(x).color !== getComputedStyle(cur).color && getComputedStyle(x).backgroundColor !== getComputedStyle(cur).backgroundColor) }; })()");
    const pressToggle = (sel) => js("(() => { const t = document.querySelector(" + q(sel + ' button.edited-toggle') + "); if (!t) return false; t.scrollIntoView({ block: 'center' }); t.click(); return true; })()");
    const remoteSel = await js("(() => { const r = " + rowWith(liveEdit) + "; return r ? '.bubble-row[data-id=\\\"' + r.dataset.id + '\\\"]' : null; })()");
    const historyChecks = {};
    for (const [name, sel, before] of [['remote', remoteSel, live], ['own', ownSel, text]]) {
      if (!sel) { historyChecks[name] = false; continue; }
      const folded = await historyOf(sel);
      await pressToggle(sel);
      await waitFor("document.querySelectorAll(" + q(sel + ' .edit-version') + ").length > 0", 10000).catch(() => {});
      const shown = await historyOf(sel);
      if (name === 'own') await shot('03e-edit-history.png');
      await pause(700);
      await pressToggle(sel);
      await waitFor("document.querySelectorAll(" + q(sel + ' .edit-version') + ").length === 0", 10000).catch(() => {});
      const hidden = await historyOf(sel);
      historyChecks[name] = Boolean(folded && folded.toggle === 'Edited' && folded.expanded === 'false' && folded.versions.length === 0
        && shown && shown.toggle === 'Hide edits' && shown.expanded === 'true' && shown.versions[shown.versions.length - 1] === before && shown.above && shown.quieter
        && hidden && hidden.toggle === 'Edited' && hidden.versions.length === 0);
      console.log('edit history ' + name + ': ' + JSON.stringify({ folded, shown, hidden }));
    }
    report.editHistory = Object.values(historyChecks).every(Boolean);
    console.log('edit history: ' + JSON.stringify({ checks: historyChecks }));
  }
  await pause(300);
  await shot('03-after-send.png');

  // Bubble and screen effects (issue 442). The fake engine's group holds Jordan's plan for Saturday sent with Confetti,
  // which the server reads from the store. Opening the group names it under the message and plays nothing (the history
  // is a place, not news); Replay plays it over the conversation, a layer that takes no press. Each message that arrives
  // through the page's own event handler, the path the server's message.new takes, plays as it lands: Slam on its
  // bubble, Love over the conversation, and Invisible Ink veils its words, in the list preview too, until pressed.
  // Under reduced motion nothing plays and nothing is offered to replay, and the line still names the effect.
  {
    await smokeStep('send effects');
    const sfxCdp = (method, params) => { if (!wc.debugger.isAttached()) wc.debugger.attach('1.3'); return wc.debugger.sendCommand(method, params); };
    const sfxMotionWas = await js("matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference'");
    const sfxBack = await js("document.querySelector('app-root').openChatId");
    const sfxOpen = async (id) => {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(id) + ") + '\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(id) + " && document.querySelectorAll('.bubble-row').length > 0", 15000);
    };
    const sfxLayer = () => js(`(() => {
      const layer = document.querySelector('.screen-effect');
      const pieces = layer ? [...layer.querySelectorAll('.fx-piece')] : [];
      return { effect: layer ? layer.dataset.effect || null : null, pieces: pieces.length, running: pieces.flatMap((p) => p.getAnimations()).filter((a) => a.playState === 'running' && a.id === 'send-' + (layer.dataset.effect || '')).length, pointer: layer ? getComputedStyle(layer).pointerEvents : null };
    })()`);
    const sfxRow = (id) => js(`(() => {
      const r = document.querySelector('.messages .bubble-row[data-id=' + JSON.stringify(${JSON.stringify(id)}) + ']');
      if (!r) return { found: false };
      r.scrollIntoView({ block: 'center' });
      const b = r.querySelector('.bubble');
      const replay = r.querySelector('.send-effect-replay');
      const words = b && b.querySelector('.ink-words');
      return { found: true, line: (r.querySelector('.send-effect-name') || {}).textContent || '', replay: Boolean(replay), replayShown: Boolean(replay && replay.offsetParent), running: b ? b.getAnimations().filter((a) => a.playState === 'running' && String(a.id).startsWith('send-')).length : 0, ink: b ? b.dataset.ink || null : null, filter: words ? getComputedStyle(words).filter : null, text: b ? b.textContent.trim() : '' };
    })()`);
    const sfxArrive = (id, sendEffect, text) => js(`(() => {
      const r = document.querySelector('app-root');
      r.onEvent({ name: 'message.new', data: { message: { id: ${JSON.stringify(id)}, chatId: '2', fromMe: false, sender: 'jordan@example.com', senderName: 'Jordan Lee', text: ${JSON.stringify(text)}, sentAt: new Date().toISOString(), replyTo: null, read: false, attachments: [], link: null, payloads: 0, reactions: [], sendEffect: ${JSON.stringify(sendEffect)} } } });
      return true;
    })()`);
    const sfxQuiet = () => waitFor("!document.querySelector('.screen-effect .fx-piece')", 15000).catch(() => {});
    await sfxCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await sfxOpen('1');
    await sfxOpen('2');
    await pause(400);
    const history = await sfxRow('FAKE-0007');
    const opened = await sfxLayer();
    await js("document.querySelector('.messages .bubble-row[data-id=\"FAKE-0007\"] .send-effect-replay').click()");
    await waitFor("document.querySelector('.screen-effect')?.dataset.effect === 'confetti' && document.querySelectorAll('.screen-effect .fx-piece').length > 0", 5000).catch(() => {});
    await pause(500);
    const replayed = await sfxLayer();
    await shot('03e-send-effect-confetti.png');
    await sfxQuiet();
    await sfxArrive('SMOKE-FX-SLAM', 'slam', 'Slammed in by the smoke');
    await waitFor("Boolean(document.querySelector('.messages .bubble-row[data-id=\"SMOKE-FX-SLAM\"] .bubble'))", 5000).catch(() => {});
    const slam = await sfxRow('SMOKE-FX-SLAM');
    const slamLayer = await sfxLayer();
    await sfxArrive('SMOKE-FX-LOVE', 'love', 'Sent with love by the smoke');
    await waitFor("document.querySelector('.screen-effect')?.dataset.effect === 'love'", 5000).catch(() => {});
    await pause(300);
    const love = await sfxLayer();
    await shot('03f-send-effect-love.png');
    await sfxQuiet();
    await sfxArrive('SMOKE-FX-INK', 'invisible-ink', 'A secret from the smoke');
    await waitFor("Boolean(document.querySelector('.messages .bubble-row[data-id=\"SMOKE-FX-INK\"] .bubble'))", 5000).catch(() => {});
    const veiled = await sfxRow('SMOKE-FX-INK');
    const preview = await js("(() => { const p = document.querySelector('.chat-row[data-chat=\"2\"] .chat-preview'); return p ? p.textContent : ''; })()");
    await shot('03g-send-effect-ink.png');
    await js("document.querySelector('.messages .bubble-row[data-id=\"SMOKE-FX-INK\"] .bubble').click()");
    await pause(200);
    const shown = await sfxRow('SMOKE-FX-INK');
    await sfxCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await pause(200);
    await js("document.querySelector('.messages .bubble-row[data-id=\"FAKE-0007\"] .send-effect-replay').click()");
    await pause(300);
    const reducedLayer = await sfxLayer();
    const reducedLine = await sfxRow('FAKE-0007');
    await sfxArrive('SMOKE-FX-GENTLE', 'gentle', 'Gently from the smoke');
    await waitFor("Boolean(document.querySelector('.messages .bubble-row[data-id=\"SMOKE-FX-GENTLE\"] .bubble'))", 5000).catch(() => {});
    const gentle = await sfxRow('SMOKE-FX-GENTLE');
    await sfxCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: sfxMotionWas }] });
    // The arrivals were the page's own; reading the server again puts back what it holds, for the steps after this one.
    await js("document.querySelector('app-root').reload()");
    await pause(800);
    if (sfxBack !== null && String(sfxBack) !== '2') await sfxOpen(String(sfxBack));
    const sfxChecks = {
      named: history.found && history.line === 'Sent with Confetti' && history.replay && history.replayShown,
      historyStill: opened.pieces === 0,
      replays: replayed.effect === 'confetti' && replayed.running > 0 && replayed.pointer === 'none',
      bubbleArrives: slam.found && slam.running > 0 && slam.line === 'Sent with Slam' && slamLayer.pieces === 0,
      screenArrives: love.effect === 'love' && love.running > 0,
      inkVeiled: veiled.ink === 'veiled' && Boolean(veiled.filter) && veiled.filter !== 'none' && veiled.line === 'Sent with Invisible Ink',
      inkPreview: preview.includes('Sent with Invisible Ink') && !preview.includes('A secret from the smoke'),
      inkPressed: shown.ink === 'shown' && shown.text === 'A secret from the smoke',
      reducedStill: reducedLayer.pieces === 0 && reducedLine.line === 'Sent with Confetti' && !reducedLine.replayShown && gentle.found && gentle.running === 0 && gentle.line === 'Sent with Gentle',
    };
    report.sendEffects = Object.values(sfxChecks).every(Boolean);
    console.log('send effects: ' + JSON.stringify({ checks: sfxChecks, history, opened, replayed, slam, slamLayer, love, veiled, preview, shown, reducedLayer, reducedLine, gentle }));
  }

  // The other person typing (issue 390): an incoming bubble of three dots at the foot of the conversation, under the
  // newest message, gone when typing stops. The event goes through the page's own event handler, the path the server's
  // typing event takes. A view at its end follows the bubble in, a reader scrolled up stays on their message, the dots
  // move only where motion is allowed, and our own other device typing is a quiet header note, never the bubble.
  {
    const typingEvent = (kind, on) => js(`(() => { const r = document.querySelector('app-root'); r.onEvent({ name: 'typing', data: { chatId: r.openChatId, kind: ${JSON.stringify(kind)}, typing: ${on} } }); return true; })()`);
    const typingState = () => js(`(() => {
      const list = document.querySelector('.messages');
      const row = document.querySelector('.messages > .typing-row');
      const bubble = row && row.querySelector('.typing-bubble');
      const rows = [...list.querySelectorAll('.bubble-row')];
      const lastRow = rows[rows.length - 1];
      const dots = row ? [...row.querySelectorAll('.typing-dot')] : [];
      return {
        shown: Boolean(row), last: Boolean(row) && list.lastElementChild === row,
        below: Boolean(row && lastRow) && row.getBoundingClientRect().top >= lastRow.getBoundingClientRect().bottom - 1,
        role: bubble ? bubble.getAttribute('role') : null, label: bubble ? bubble.getAttribute('aria-label') : null,
        dots: dots.length, moving: dots.filter((d) => d.getAnimations().some((a) => a.playState === 'running')).length,
        drawn: dots.length > 0 && dots.every((d) => { const b = d.getBoundingClientRect(); return b.width > 0 && b.height > 0; }),
        headerLine: document.querySelector('.conv-head .typing')?.textContent || '',
        fromEnd: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight), scrollTop: Math.round(list.scrollTop),
      };
    })()`);
    const typingCdp = (method, params) => { if (!wc.debugger.isAttached()) wc.debugger.attach('1.3'); return wc.debugger.sendCommand(method, params); };
    const typingMotionWas = await js("matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference'");
    await typingCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    // At the end of the conversation: the bubble appears under the newest message and the view follows it in.
    await js("(() => { const l = document.querySelector('.messages'); l.scrollTop = l.scrollHeight; return true; })()");
    await pause(300);
    await typingEvent('contact', true);
    await waitFor("Boolean(document.querySelector('.messages > .typing-row'))", 5000).catch(() => {});
    await pause(400);
    const atEnd = await typingState();
    await shot('03b-typing.png');
    await typingEvent('contact', false);
    await waitFor("!document.querySelector('.messages > .typing-row')", 5000).catch(() => {});
    await pause(200);
    const cleared = await typingState();
    // A reader scrolled up is not moved when it appears or goes.
    await js("(() => { const l = document.querySelector('.messages'); l.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 })); l.scrollTop = Math.max(0, l.scrollHeight - l.clientHeight * 2 - 200); return true; })()");
    await pause(400);
    const upBefore = await typingState();
    await typingEvent('contact', true);
    await pause(400);
    const upShown = await typingState();
    await typingEvent('contact', false);
    await pause(400);
    const upGone = await typingState();
    // Reduced motion: the bubble still shows and its dots are still.
    await typingCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await typingEvent('contact', true);
    await pause(400);
    const reduced = await typingState();
    await typingEvent('contact', false);
    await typingCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: typingMotionWas }] });
    // Our own other device typing: a quiet header note, never the other person's bubble.
    await typingEvent('device', true);
    await pause(300);
    const device = await typingState();
    await typingEvent('device', false);
    await pause(300);
    const deviceGone = await typingState();
    await js("(() => { const l = document.querySelector('.messages'); l.dispatchEvent(new WheelEvent('wheel', { deltaY: 400 })); l.scrollTop = l.scrollHeight; return true; })()");
    await pause(300);
    const typingChecks = {
      appears: atEnd.shown && atEnd.last && atEnd.below && atEnd.role === 'status' && atEnd.label === 'typing' && atEnd.dots === 3 && atEnd.drawn,
      followsEnd: atEnd.fromEnd <= 2,
      animates: atEnd.moving === 3,
      noHeaderLine: atEnd.headerLine === '',
      clears: !cleared.shown,
      readerKept: upShown.shown && Math.abs(upShown.scrollTop - upBefore.scrollTop) <= 1 && Math.abs(upGone.scrollTop - upBefore.scrollTop) <= 1 && upBefore.fromEnd > 2,
      reducedStill: reduced.shown && reduced.dots === 3 && reduced.moving === 0,
      deviceNote: !device.shown && /another device/.test(device.headerLine) && !deviceGone.shown && deviceGone.headerLine === '',
    };
    report.typingBubble = Object.values(typingChecks).every(Boolean);
    console.log('typing bubble: ' + JSON.stringify({ checks: typingChecks, atEnd, cleared, upBefore, upShown, upGone, reduced, device, deviceGone }));
  }

  // Text effects (issue 433): the fake engine's birthday wishes carry Bloom over "birthday to you!", which the server
  // reads from the store. Opening the conversation draws that stretch with its effect playing and the rest plain; it
  // settles back to the words as sent; and under reduced motion it is drawn still.
  {
    await smokeStep('text effects');
    const fxCdp = (method, params) => { if (!wc.debugger.isAttached()) wc.debugger.attach('1.3'); return wc.debugger.sendCommand(method, params); };
    const fxMotionWas = await js("matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference'");
    const fxBack = await js("document.querySelector('app-root').openChatId");
    const fxOpen = async (id) => {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(id) + ") + '\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(id) + " && document.querySelectorAll('.bubble-row').length > 0", 15000);
    };
    const fxRead = () => js(`(() => {
      const el = document.querySelector('.bubble-row[data-id="FAKE-0021"] .text-effect');
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center' });
      return { found: true, effect: el.dataset.effect, words: el.textContent, bubble: el.closest('.bubble').textContent, running: el.getAnimations().filter((a) => a.playState === 'running').length, name: getComputedStyle(el).animationName, stretches: document.querySelectorAll('.text-effect').length };
    })()`);
    await fxCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await fxOpen('2');
    await fxOpen('1');
    const playing = await fxRead();
    await pause(2200);
    const settled = await fxRead();
    await shot('03d-text-effect.png');
    await fxCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await fxOpen('2');
    await fxOpen('1');
    const reduced = await fxRead();
    await fxCdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: fxMotionWas }] });
    if (fxBack !== null && String(fxBack) !== '1') await fxOpen(String(fxBack));
    const fxChecks = {
      drawn: playing.found && playing.effect === 'bloom' && playing.words === 'birthday to you!' && playing.bubble === 'Happy birthday to you!' && playing.stretches === 1,
      plays: playing.running > 0 && playing.name === 'text-bloom',
      settles: settled.found && settled.running === 0 && settled.bubble === 'Happy birthday to you!',
      reducedStill: reduced.found && reduced.running === 0 && reduced.name === 'none',
    };
    report.textEffects = Object.values(fxChecks).every(Boolean);
    console.log('text effects: ' + JSON.stringify({ checks: fxChecks, playing, settled, reduced }));
  }

  // Bold, italic, underline and strikethrough (issue 447): the fake engine's campsite question carries bold over "book",
  // underline over "campsite" and italic over "weekend", which the server reads from the store. Each stretch draws with
  // its own style, the rest plain, and the bubble reads the words as sent.
  {
    await smokeStep('text formatting');
    const fmtBack = await js("document.querySelector('app-root').openChatId");
    if (String(fmtBack) !== '1') {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"1\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === '1' && document.querySelectorAll('.bubble-row').length > 0", 15000);
    }
    await waitFor("Boolean(document.querySelector('.bubble-row[data-id=\"FAKE-0016\"] .fmt'))", 15000).catch(() => {});
    const fmt = await js(`(() => {
      const row = document.querySelector('.bubble-row[data-id="FAKE-0016"]');
      if (!row) return { found: false };
      row.scrollIntoView({ block: 'center' });
      const bubble = row.querySelector('.bubble');
      const plain = Number(getComputedStyle(bubble).fontWeight);
      const read = (cls) => { const el = row.querySelector('.fmt.' + cls); if (!el) return null; const cs = getComputedStyle(el); return { words: el.textContent, bold: Number(cs.fontWeight) > plain, italic: cs.fontStyle === 'italic', lines: cs.textDecorationLine }; };
      return { found: true, bubble: bubble.textContent, stretches: row.querySelectorAll('.fmt').length, bold: read('fmt-bold'), underline: read('fmt-underline'), italic: read('fmt-italic') };
    })()`);
    await shot('03f-text-format.png');
    if (fmtBack !== null && String(fmtBack) !== '1') {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(String(fmtBack)) + ") + '\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(String(fmtBack)), 15000).catch(() => {});
    }
    const fmtChecks = {
      drawn: fmt.found && fmt.bubble === 'Did you book the campsite for the weekend?' && fmt.stretches === 3,
      bold: Boolean(fmt.bold && fmt.bold.words === 'book' && fmt.bold.bold && !fmt.bold.italic),
      underline: Boolean(fmt.underline && fmt.underline.words === 'campsite' && /underline/.test(fmt.underline.lines) && !fmt.underline.bold),
      italic: Boolean(fmt.italic && fmt.italic.words === 'weekend' && fmt.italic.italic && !fmt.italic.bold),
    };
    report.textFormat = Object.values(fmtChecks).every(Boolean);
    console.log('text formatting: ' + JSON.stringify({ checks: fmtChecks, fmt }));
  }

  // A mention in a group (issue 453): the fake engine's group carries Priya mentioning Jordan, which the server reads from
  // the store. The name draws set apart, titled with the contact name the chat knows Jordan by, the rest plain, and the
  // accessibility tree a screen reader reads names Jordan there.
  {
    await smokeStep('mention');
    const menBack = await js("document.querySelector('app-root').openChatId");
    await js("(() => { document.querySelector('.chat-row[data-chat=\"2\"]').click(); return true; })()");
    await waitFor("String(document.querySelector('app-root').openChatId) === '2' && document.querySelectorAll('.bubble-row').length > 0", 15000);
    await waitFor("Boolean(document.querySelector('.bubble-row[data-id=\"FAKE-0022\"] .mention'))", 15000).catch(() => {});
    const men = await js(`(() => {
      const cv = document.createElement('canvas'); cv.width = 1; cv.height = 1; const g = cv.getContext('2d', { willReadFrequently: true });
      const rgbOf = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3).map((n) => n / 255); };
      const row = document.querySelector('.bubble-row[data-id="FAKE-0022"]');
      if (!row) return { found: false };
      row.scrollIntoView({ block: 'center' });
      const bubble = row.querySelector('.bubble');
      const el = row.querySelector('.mention');
      const chat = document.querySelector('app-root').chats.find((c) => c.id === '2');
      const known = ((chat && chat.members) || []).find((m) => m.handle === 'jordan@example.com');
      return { found: true, bubble: bubble.textContent, mentions: row.querySelectorAll('.mention').length, words: el && el.textContent, title: el && el.getAttribute('title'), label: el && el.getAttribute('aria-label'), expected: (known && known.name) || 'jordan@example.com', apart: Boolean(el) && Number(getComputedStyle(el).fontWeight) > Number(getComputedStyle(bubble).fontWeight), fg: el && rgbOf(getComputedStyle(el).color), bg: rgbOf(getComputedStyle(bubble).backgroundColor) };
    })()`);
    // The mention reads on its bubble (issue 459): the received bubble is the accent, so the name keeps its text colour.
    men.ratio = men.fg && men.bg ? Math.round(contrastRatio(men.fg, men.bg) * 100) / 100 : 0;
    // What Chromium hands a screen reader: the mention's node in the accessibility tree, by its role and computed name.
    const menSpoken = await (async () => {
      try {
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
        await within(wc.debugger.sendCommand('Accessibility.enable', {}), 8000);
        const tree = await within(wc.debugger.sendCommand('Accessibility.getFullAXTree', {}), 8000);
        return ((tree && tree.nodes) || []).filter((n) => !n.ignored && n.name && /, mention of /.test(String(n.name.value))).map((n) => ({ role: n.role && n.role.value, name: n.name.value }));
      } catch (e) {
        return [{ error: String((e && e.message) || e) }];
      }
    })();
    await shot('03g-mention.png');
    if (menBack !== null && String(menBack) !== '2') {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(String(menBack)) + ") + '\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(String(menBack)), 15000).catch(() => {});
    }
    const menChecks = {
      drawn: men.found && men.bubble === 'Jordan, can you grab ice on the way?' && men.mentions === 1 && men.words === 'Jordan',
      named: Boolean(men.title) && men.title === men.expected,
      spoken: men.label === 'Jordan, mention of ' + men.expected && menSpoken.some((n) => (n.role === 'image' || n.role === 'img') && n.name === men.label),
      apart: Boolean(men.apart),
      readable: Boolean(men.ratio) && men.ratio >= 4.5,
    };
    report.mention = Object.values(menChecks).every(Boolean);
    console.log('mention: ' + JSON.stringify({ checks: menChecks, men, spoken: menSpoken }));
  }

  // The message box (issue 139) grows a line at a time with its text and scrolls only past its maximum, with the app's
  // themed bar. One, three and many lines are typed into it; each reading is the field's height and whether it draws a
  // bar, which is the width the bar takes from the field's box. Shift+Enter is pressed as a real key and adds a line,
  // Enter sends, and the send brings the field back to one line.
  const fieldReading = (value) => js(`(() => {
    const t = document.querySelector('app-composer textarea');
    t.value = ${JSON.stringify(value)};
    t.dispatchEvent(new Event('input', { bubbles: true }));
    const s = getComputedStyle(t);
    const edge = parseFloat(s.borderLeftWidth) + parseFloat(s.borderRightWidth);
    return { h: t.offsetHeight, max: parseFloat(s.maxHeight), bar: t.offsetWidth - t.clientWidth - edge, overflow: s.overflowY, hidden: t.scrollHeight - t.clientHeight, color: s.scrollbarColor };
  })()`);
  const empty = await fieldReading('');
  const one = await fieldReading('one line');
  const three = await fieldReading('first line\nsecond line\nthird line');
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('03e-composer-three-lines-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('03f-composer-three-lines-dark.png');
  const many = await fieldReading(Array.from({ length: 30 }, (_, i) => 'line ' + (i + 1)).join('\n'));
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.scrollTop = t.scrollHeight; return true; })()");
  await pause(300);
  await shot('03g-composer-many-lines-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('03h-composer-many-lines-light.png');
  const cleared = await fieldReading('');
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.focus(); return document.activeElement === t; })()");
  for (const ch of 'Typed in') wc.sendInputEvent({ type: 'char', keyCode: ch });
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] });
  wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers: ['shift'] });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['shift'] });
  for (const ch of 'the smoke') wc.sendInputEvent({ type: 'char', keyCode: ch });
  await pause(200);
  const typed = await js("(() => { const t = document.querySelector('app-composer textarea'); return { value: t.value, h: t.offsetHeight }; })()");
  // Enter sends on its key press, so no character follows it into the emptied field.
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  await waitFor(`[...document.querySelectorAll('.bubble-row.mine')].some((r) => r.textContent.includes('Typed in') && r.textContent.includes('the smoke') && !r.dataset.id.startsWith('local:'))`, 20000);
  const sentBack = await js("(() => { const t = document.querySelector('app-composer textarea'); return { value: t.value, h: t.offsetHeight }; })()");
  const composerChecks = {
    oneLine: one.h === empty.h && one.bar === 0 && one.hidden <= 0,
    threeLines: three.h > one.h * 2 && three.h < three.max && three.bar === 0 && three.hidden <= 0 && three.overflow === 'hidden',
    atMaximum: Math.abs(many.h - many.max) < 1 && many.hidden > 0 && many.overflow === 'auto',
    themedBar: many.color !== 'auto' && many.color !== '',
    shrinks: cleared.h === empty.h && cleared.overflow === 'hidden',
    shiftEnter: typed.value === 'Typed in\nthe smoke' && typed.h > empty.h,
    enterSends: sentBack.value === '' && sentBack.h === empty.h,
  };
  report.composerGrows = Object.values(composerChecks).every(Boolean);
  console.log('composer grows: ' + JSON.stringify({ checks: composerChecks, empty, one, three, many, cleared, typed, sentBack }));

  // Close goes to the tray (issue 115). A send is started and the window closed before it lands, through the control the
  // platform's user would press: the close in the contact header on Windows and Linux, the native close on macOS. The
  // window must hide rather than close, the app keep running, the server answer a request from outside while it is
  // hidden, the page's own event stream keep delivering, and the send finish.
  const traySrv = process.env.SMOKE_SERVER_URL;
  const trayAuth = { authorization: 'Bearer ' + process.env.SMOKE_TOKEN, 'content-type': 'application/json' };
  const IN_FLIGHT = 'Sent as the window closed';
  const visibleWithin = async (want, ms = 5000) => {
    for (const t0 = Date.now(); w.isVisible() !== want && Date.now() - t0 < ms;) await pause(100);
    return w.isVisible() === want;
  };
  // Restoring a minimised window is asynchronous on macOS: the window stays minimised until the restore animation ends,
  // which can be after the page has already drawn what the click asked for. The raise is read as a state the window
  // reaches, the same way the minimise is, never sampled once.
  const raisedWithin = async (ms = 5000) => {
    const raised = () => w.isVisible() && !w.isMinimized();
    for (const t0 = Date.now(); !raised() && Date.now() - t0 < ms;) await pause(100);
    return raised();
  };
  const closeWindow = barLayout.drawn
    ? () => js("(() => { document.querySelector('.conv-head .window-control.close').click(); return true; })()")
    : () => { w.close(); };
  await sendText(IN_FLIGHT);
  await closeWindow();
  const hid = await visibleWithin(false);
  const kept = !w.isDestroyed() && !lifecycle.quitting;
  const answered = (await fetch(traySrv + '/api/v1/settings', { headers: trayAuth })).ok;
  await fetch(traySrv + '/api/v1/settings', { method: 'PUT', headers: trayAuth, body: JSON.stringify({ values: { 'notifications.updateReady': false } }) });
  await waitFor("document.querySelector('app-root')?.settings?.['notifications.updateReady'] === false", 15000);
  const streamed = !w.isVisible();
  await fetch(traySrv + '/api/v1/settings', { method: 'PUT', headers: trayAuth, body: JSON.stringify({ values: { 'notifications.updateReady': true } }) });
  await waitFor(`[...document.querySelectorAll('.bubble-row.mine')].some((r) => r.textContent.includes(${JSON.stringify(IN_FLIGHT)}) && !r.dataset.id.startsWith('local:'))`, 20000);
  const finished = !w.isVisible();
  const closeChecks = { hid, kept, answered, streamed, finished };
  report.closeToTray = Object.values(closeChecks).every(Boolean);
  console.log('close to tray: ' + JSON.stringify(closeChecks));

  // The tray's menu opens screens in the app. Each item is clicked on the real tray menu, the one the icon carries, and
  // each must raise the window first: shown from hidden, restored from minimised. Check for updates runs the existing
  // check, and its outcome is drawn where the scheduled check reports, the update banner; a run from source cannot
  // update itself, so it says that in the app.
  const trayItem = (id) => trayMenu.getMenuItemById(id);
  // About is its OWN sheet (issues 171, 253): a second card stacked above the Settings sheet, which steps aside
  // underneath it, so two cards and two backdrops are up, the About one on top, and its arrival has finished.
  const aboutShown = "(() => { const about = document.querySelector('.sheet[data-view=about]'); const settings = document.querySelector('.sheet[data-view=settings]'); const a = document.querySelector('app-about'); const top = document.querySelector('.sheet-scrim[data-sheet=about]'); const under = document.querySelector('.sheet-scrim[data-sheet=settings]'); return Boolean(about && a && a.querySelector('.about-row') && settings && top && under && document.querySelectorAll('.sheet').length === 2 && document.querySelectorAll('.sheet-scrim').length === 2 && Number(getComputedStyle(top).zIndex) > Number(getComputedStyle(under).zIndex) && !about.getAnimations().some((x) => x.playState === 'running')); })()";
  const trayOrder = trayMenu.items.filter((i) => i.type !== 'separator').map((i) => i.id).join('|');
  trayItem('settings').click();
  const settingsRaised = await visibleWithin(true);
  await waitFor("Boolean(document.querySelector('app-settings [data-close=sheet]'))", 10000);
  w.minimize();
  for (const t0 = Date.now(); !w.isMinimized() && Date.now() - t0 < 3000;) await pause(100);
  const minimised = w.isMinimized();
  // The tray's About opens the About page (issue 171); with Settings up it is pushed over Settings.
  trayItem('about').click();
  await waitFor(aboutShown, 10000);
  const aboutRaised = await raisedWithin();
  const aboutState = { visible: w.isVisible(), minimised: w.isMinimized() };
  w.close();
  const hidAgain = await visibleWithin(false);
  trayItem('checkUpdates').click();
  const updatesRaised = await visibleWithin(true);
  await waitFor("!document.querySelector('.sheet') && (document.querySelector('.app-notice')?.textContent || '').includes('does not update itself')", 10000);
  await pause(300);
  await shot('04-tray-check-updates.png');
  await dismissNotice({ js });
  await waitFor("!document.querySelector('.app-notice')", 5000);
  w.close();
  await visibleWithin(false);
  trayItem('show').click();
  const trayShown = await visibleWithin(true);
  const trayChecks = { order: trayOrder === 'show|settings|about|checkUpdates|quit', settingsRaised, aboutRaised, hidAgain, updatesRaised, shown: trayShown, quitting: !lifecycle.quitting };
  report.tray = Object.values(trayChecks).every(Boolean);
  console.log('tray: ' + JSON.stringify({ checks: trayChecks, minimised, aboutState }));

  // The emoji panel: the grid draws first, the search field and the categories sit below it, the recently used row
  // (once there is one) sits last, nearest the emoji button, and the panel keeps one height, so typing a query
  // narrows the grid without moving the composer or the grid's top edge. The order the eye reads is the order the
  // keyboard walks: the grid, then the field, then the tabs, then the recents.
  await js("document.querySelector('app-composer button.tool[aria-label=\"Emoji\"]').click()");
  await waitFor("Boolean(document.querySelector('app-emoji-picker .emoji-grid'))");
  await caretOf('.emoji-picker');
  await pause(250);
  const emojiBefore = await js("(() => { const picker = document.querySelector('app-emoji-picker'); const grid = picker.querySelector('.emoji-grid'); const panel = picker.querySelector('.emoji-picker'); return { composerTop: document.querySelector('app-composer').getBoundingClientRect().top, gridTop: grid.getBoundingClientRect().top, rows: picker.querySelectorAll('.emoji-grid .emoji-cell').length, tabs: picker.querySelectorAll('.emoji-tab').length, active: picker.querySelectorAll('.emoji-tab.active').length, order: [...panel.children].map((n) => n.className) }; })()");
  await js("(() => { const f = document.querySelector('app-emoji-picker .emoji-search'); f.value = 'heart'; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  await pause(250);
  const emojiAfter = await js("(() => { const picker = document.querySelector('app-emoji-picker'); const grid = picker.querySelector('.emoji-grid'); return { composerTop: document.querySelector('app-composer').getBoundingClientRect().top, gridTop: grid ? grid.getBoundingClientRect().top : null, rows: picker.querySelectorAll('.emoji-grid .emoji-cell').length, tabs: picker.querySelectorAll('.emoji-tab').length }; })()");
  // With recents present (issue 123), the recently used row is the edge of the panel facing the emoji button: the
  // panel opens upward from the composer, so the row is its last child and sits at its bottom, just above the composer.
  await js("(() => { const f = document.querySelector('app-emoji-picker .emoji-search'); f.value = ''; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  await pause(150);
  await js("(() => { const cells = [...document.querySelectorAll('app-emoji-picker .emoji-grid .emoji-cell')].slice(0, 3); cells.forEach((c) => c.click()); cells[0].click(); return cells.length; })()");
  await waitFor("Boolean(document.querySelector('app-emoji-picker .emoji-row'))", 5000);
  await pause(250);
  const emojiRecents = await js("(() => { const picker = document.querySelector('app-emoji-picker'); const panel = picker.querySelector('.emoji-picker'); const row = picker.querySelector('.emoji-row'); const grid = picker.querySelector('.emoji-grid'); const button = document.querySelector('app-composer button.tool[aria-label=\"Emoji\"]').getBoundingClientRect(); const r = row.getBoundingClientRect(); const p = panel.getBoundingClientRect(); return { side: panel.dataset.side, last: panel.lastElementChild === row, cells: row.querySelectorAll('.emoji-cell').length, rowBottom: r.bottom, panelBottom: p.bottom, gridBottom: grid.getBoundingClientRect().bottom, rowTop: r.top, buttonTop: button.top, order: [...panel.children].map((n) => n.className) }; })()");
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('03c-emoji-recents-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('03d-emoji-recents-dark.png');
  nativeTheme.themeSource = 'light';
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  const emojiOrder = emojiBefore.order.join('|');
  const emojiPanelChecks = {
    recentsNearButton: emojiRecents.side === 'above' && emojiRecents.last && emojiRecents.cells === 3 && emojiRecents.rowTop > emojiRecents.gridBottom && emojiRecents.panelBottom - emojiRecents.rowBottom < 40 && emojiRecents.rowBottom <= emojiRecents.buttonTop,
    order: emojiOrder.indexOf('emoji-grid') >= 0 && emojiOrder.indexOf('emoji-grid') < emojiOrder.indexOf('emoji-search') && emojiOrder.indexOf('emoji-search') < emojiOrder.indexOf('emoji-tabs'),
    active: emojiBefore.active === 1,
    tabs: emojiBefore.tabs > 4 && emojiAfter.tabs === emojiBefore.tabs,
    narrowed: emojiBefore.rows > emojiAfter.rows && emojiAfter.rows > 0,
    gridHeld: Math.abs(emojiBefore.gridTop - emojiAfter.gridTop) < 1,
    composerHeld: Math.abs(emojiBefore.composerTop - emojiAfter.composerTop) < 1,
  };
  report.emojiPanel = Object.values(emojiPanelChecks).every(Boolean);
  console.log('emoji panel: ' + JSON.stringify({ checks: emojiPanelChecks, before: emojiBefore, after: emojiAfter, recents: emojiRecents, order: emojiOrder }));

  // Skin tones (issue 392): an emoji with tones is one slot; a right click and a long press each open its tones over
  // it, wearing the caret; the release that ends a long press inserts nothing; a tone chosen is inserted, drawn in the
  // slot from then on, and closes the tones; Escape closes the tones and leaves the panel open.
  const toneTab = await js("(() => { const tab = [...document.querySelectorAll('app-emoji-picker .emoji-tab')].find((t) => t.textContent.trim() === 'People'); if (!tab) return false; tab.click(); return true; })()");
  const waveCell = "document.querySelector('app-emoji-picker .emoji-cell.toned[data-base=\"\u{1F44B}\"]')";
  await waitFor('Boolean(' + waveCell + ')', 5000);
  const toneSlots = await js("(() => { const cells = [...document.querySelectorAll('app-emoji-picker .emoji-grid .emoji-cell')]; return { cells: cells.length, toned: cells.filter((c) => /[\u{1F3FB}-\u{1F3FF}]/u.test(c.textContent)).length, waves: cells.filter((c) => c.dataset.base === '\u{1F44B}').length }; })()");
  const fieldValue = "document.querySelector('app-composer textarea').value";
  await js('(() => { const c = ' + waveCell + '; c.scrollIntoView({ block: "center" }); c.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })); return true; })()');
  await waitFor("Boolean(document.querySelector('app-emoji-picker .emoji-tones'))", 5000);
  await pause(400);
  const toneOpen = await js('(() => { const pop = document.querySelector("app-emoji-picker .emoji-tones"); const cell = ' + waveCell + '; const panel = document.querySelector("app-emoji-picker .emoji-picker").getBoundingClientRect(); const p = pop.getBoundingClientRect(); const c = cell.getBoundingClientRect(); return { choices: pop.querySelectorAll(".emoji-cell").length, expanded: cell.getAttribute("aria-expanded"), caret: pop.hasAttribute("data-popover") && pop.style.getPropertyValue("--caret-x") !== "", inside: p.left >= panel.left - 1 && p.right <= panel.right + 1, over: p.bottom <= c.top + 1 || p.top >= c.bottom - 1, field: ' + fieldValue + ' }; })()');
  await shot('03e-emoji-tones-light.png');
  await js("(() => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true; })()");
  await pause(150);
  const toneEscape = await js("({ tones: Boolean(document.querySelector('app-emoji-picker .emoji-tones')), panel: Boolean(document.querySelector('app-emoji-picker .emoji-picker')) })");
  await js('(() => { const c = ' + waveCell + '; const r = c.getBoundingClientRect(); const at = { bubbles: true, cancelable: true, pointerId: 7, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }; c.dispatchEvent(new PointerEvent("pointerdown", at)); window.toneRelease = () => { c.dispatchEvent(new PointerEvent("pointerup", at)); c.dispatchEvent(new MouseEvent("click", { ...at, detail: 1 })); }; return true; })()');
  await pause(800);
  await js('(() => { window.toneRelease(); return true; })()');
  await pause(150);
  const toneHeld = await js('({ tones: Boolean(document.querySelector("app-emoji-picker .emoji-tones")), field: ' + fieldValue + ' })');
  const tonePick = await js("(() => { const cells = [...document.querySelectorAll('app-emoji-picker .emoji-tones .emoji-cell')]; const c = cells[3]; if (!c) return null; const char = c.textContent; c.click(); return char; })()");
  await pause(300);
  const toneAfter = await js('({ tones: Boolean(document.querySelector("app-emoji-picker .emoji-tones")), field: ' + fieldValue + ', slot: ' + waveCell + '?.textContent })');
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  const emojiToneChecks = {
    tab: toneTab === true,
    oneSlot: toneSlots.waves === 1 && toneSlots.toned === 0 && toneSlots.cells > 50,
    rightClick: toneOpen.choices === 6 && toneOpen.expanded === 'true' && toneOpen.caret && toneOpen.inside && toneOpen.over && toneOpen.field === '',
    escape: !toneEscape.tones && toneEscape.panel,
    longPress: toneHeld.tones && toneHeld.field === '',
    picked: typeof tonePick === 'string' && /[\u{1F3FB}-\u{1F3FF}]/u.test(tonePick) && toneAfter.field === tonePick && !toneAfter.tones,
    remembered: toneAfter.slot === tonePick,
  };
  report.emojiTones = Object.values(emojiToneChecks).every(Boolean);
  console.log('emoji tones: ' + JSON.stringify({ checks: emojiToneChecks, slots: toneSlots, open: toneOpen, escape: toneEscape, held: toneHeld, pick: tonePick, after: toneAfter }));
  await js("document.querySelector('app-composer button.tool[aria-label=\"Emoji\"]').click()");

  // The composer's attach and emoji controls (issue 187): compact icon buttons, sized and spaced from the tokens, the
  // emoji control drawing the icon set's smiley and the attach control opening the shell's own picker on one press,
  // with no type menu of ours. A smoke cannot drive the OS dialog, so the input's own click is counted instead: the
  // press must hand the picker the attach rule's filter (empty) and click the file input exactly once.
  const composerProbe = () => js(`(() => { const c = document.querySelector('app-composer'); const tools = [...c.querySelectorAll('.composer-tools button.tool')]; const attach = tools[0]; const emoji = tools[1]; const field = c.querySelector('textarea'); const cs = getComputedStyle(document.documentElement); const token = parseFloat(cs.getPropertyValue('--size-tool')); const gapToken = parseFloat(cs.getPropertyValue('--space-1')); const a = attach.getBoundingClientRect(); const e = emoji.getBoundingClientRect(); const f = field.getBoundingClientRect(); const ai = attach.querySelector('.icon'); const ei = emoji.querySelector('.icon'); return { attachIcon: ai ? ai.getAttribute('data-icon') : '', emojiIcon: ei ? ei.getAttribute('data-icon') : '', attachText: attach.textContent.trim(), emojiText: emoji.textContent.trim(), menu: document.querySelectorAll('.attach-menu').length, token, gapToken, w: a.width, h: a.height, gap: e.left - a.right, fieldGap: f.left - e.right, labels: tools.map((b) => b.getAttribute('aria-label')).join('|'), haspopup: attach.getAttribute('aria-haspopup') }; })()`)
  const pickerProbe = await js(`(() => { const c = document.querySelector('app-composer'); const attach = c.querySelector('.composer-tools button.tool'); const input = c.querySelector('input[type=file]'); let clicks = 0; let accept = null; const original = HTMLInputElement.prototype.click; HTMLInputElement.prototype.click = function () { clicks += 1; accept = this.accept; }; try { attach.click(); } finally { HTMLInputElement.prototype.click = original; } return { clicks, accept, menu: document.querySelectorAll('.attach-menu').length }; })()`)
  const composerTools = await composerProbe();
  const composerToolChecks = {
    labels: composerTools.labels === 'Attach|Emoji',
    attachIcon: composerTools.attachIcon === 'paperclip',
    emojiIcon: composerTools.emojiIcon === 'smile-plus',
    noGlyphText: composerTools.attachText === '' && composerTools.emojiText === '',
    noMenu: composerTools.menu === 0,
    size: Math.abs(composerTools.w - composerTools.token) < 1 && Math.abs(composerTools.h - composerTools.token) < 1,
    gap: Math.abs(composerTools.gap - composerTools.gapToken) < 1,
    noPopup: composerTools.haspopup === null,
    pickerOnce: pickerProbe.clicks === 1 && pickerProbe.accept === '' && pickerProbe.menu === 0,
  };
  report.composerTools = Object.values(composerToolChecks).every(Boolean);
  console.log('composer tools: ' + JSON.stringify({ checks: composerToolChecks, tools: composerTools, picker: pickerProbe }));
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('03i-composer-tools-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('03j-composer-tools-dark.png');
  nativeTheme.themeSource = 'light';
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 390', 5000);
  await pause(300);
  const composerToolsPhone = await composerProbe();
  await shot('03k-composer-tools-phone-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('03l-composer-tools-phone-dark.png');
  nativeTheme.themeSource = 'light';
  await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride', {});
  await waitFor('window.innerWidth > 390', 5000);
  const phoneChecks = {
    size: Math.abs(composerToolsPhone.w - composerToolsPhone.token) < 1 && Math.abs(composerToolsPhone.h - composerToolsPhone.token) < 1,
    gap: Math.abs(composerToolsPhone.gap - composerToolsPhone.gapToken) < 1,
    icons: composerToolsPhone.attachIcon === 'paperclip' && composerToolsPhone.emojiIcon === 'smile-plus',
    labels: composerToolsPhone.labels === 'Attach|Emoji',
  };
  console.log('composer tools 390: ' + JSON.stringify({ checks: phoneChecks, tools: composerToolsPhone }));
  report.composerTools = report.composerTools && Object.values(phoneChecks).every(Boolean);
  // The staged file still stages, uploads and sends with its caption; that path is unchanged (issue 72), only the menu
  // before it is gone. The file is handed to the input the way the system picker would, since a smoke cannot drive the
  // OS dialog.
  const ATTACH_CAPTION = 'smoke caption 👋🏽';
  await js(`(() => { const c = document.querySelector('app-composer'); const input = c.querySelector('input[type=file]'); const dt = new DataTransfer(); dt.items.add(new File(['synthetic smoke file'], 'smoke-note.txt', { type: 'text/plain' })); input.files = dt.files; input.dispatchEvent(new Event('change')); return true; })()`)
  await waitFor(`Boolean(document.querySelector('app-composer .staged-file'))`);
  const staged = await js(`document.querySelector('app-composer .staged-name').textContent`);
  await sendText(ATTACH_CAPTION);
  await waitFor(`[...document.querySelectorAll('.bubble-row.mine')].some((r) => r.textContent.includes(${JSON.stringify(ATTACH_CAPTION)}) && r.textContent.includes('smoke-note.txt') && !r.dataset.id.startsWith('local:'))`, 20000);
  const sendChecks = {
    staged: staged === 'smoke-note.txt',
    cleared: await js(`!document.querySelector('app-composer .staged-file')`),
  };
  report.composerTools = report.composerTools && Object.values(sendChecks).every(Boolean);
  console.log('attach send: ' + JSON.stringify(sendChecks));
  await shot('03b-after-file-send.png');


  // A message's actions (issues 138 and 169). A right click, or a long click with the mouse, opens one menu on a
  // message: its time, then Reply in thread and React as icons from the shared set, and on your own message the time and
  // React only. React opens the composer's own emoji panel, never a second picker in the list; a standard tapback chosen
  // there goes out through the server and shows on the bubble as yours, choosing it again takes it off, and an emoji the
  // engine cannot send is refused under the message. Reply in thread fades every message outside the thread, the
  // composer says it is replying without repeating the message, and cancelling brings the conversation back.
  const TARGET = 'FAKE-0013';
  const OWN = 'FAKE-0012';
  const REPLY = 'Replying from the desktop smoke';
  const row = '.bubble-row[data-id="' + TARGET + '"]';
  const ownRow = '.bubble-row[data-id="' + OWN + '"]';
  const q = (s) => JSON.stringify(s);
  const rightClick = (sel) => js(`(() => { const b = document.querySelector(${q(sel + ' .bubble')}); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 4, clientY: r.top + 4 })); return true; })()`);
  const escape = () => js("(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()");
  const menuOf = (sel) => js(`(() => {
    const m = document.querySelector(${q(sel + ' .message-menu')});
    if (!m) return null;
    const list = document.querySelector('.messages').getBoundingClientRect();
    const r = m.getBoundingClientRect();
    const icons = [...m.querySelectorAll('.message-action .icon')];
    return {
      time: (m.querySelector('.message-time')?.textContent || '').trim(), datetime: m.querySelector('.message-time')?.getAttribute('datetime') || '',
      labels: [...m.querySelectorAll('.message-action')].map((x) => x.getAttribute('aria-label')), icons: icons.map((i) => i.dataset.icon),
      drawn: icons.every((i) => { const s = getComputedStyle(i); return (s.maskImage || s.webkitMaskImage || 'none') !== 'none' && i.getBoundingClientRect().width > 0; }),
      tapbacks: m.querySelectorAll('.tapback').length, inside: r.top >= list.top - 1 && r.bottom <= list.bottom + 1,
    };
  })()`);
  const both = async (name) => {
    await pause(250);
    await shot(name + '-light.png');
    nativeTheme.themeSource = 'dark';
    await pause(400);
    await shot(name + '-dark.png');
    nativeTheme.themeSource = 'light';
    await pause(250);
  };
  await rightClick(row);
  await waitFor(`Boolean(document.querySelector(${q(row + ' .message-menu')}))`, 10000);
  const theirMenu = await menuOf(row);
  await caretOf('.message-menu');
  await both('13-message-menu');
  await escape();
  await waitFor(`!document.querySelector(${q(row + ' .message-menu')})`, 5000);
  // A long click: the main mouse button held on your own message, then released, opens the menu and presses nothing.
  await js(`(() => { const b = document.querySelector(${q(ownRow + ' .bubble')}); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 3, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: r.left + 6, clientY: r.top + 6 })); return true; })()`);
  await pause(700);
  await js(`(() => { const b = document.querySelector(${q(ownRow + ' .bubble')}); const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 3, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: r.left + 6, clientY: r.top + 6 })); b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); return true; })()`);
  await waitFor(`Boolean(document.querySelector(${q(ownRow + ' .message-menu')}))`, 10000);
  const ownMenu = await menuOf(ownRow);
  await both('13c-own-message-menu');
  await escape();
  // React opens the composer's emoji panel; the panel's pick is the reaction.
  const reactFrom = async (query) => {
    await rightClick(row);
    await waitFor(`Boolean(document.querySelector(${q(row + ' .message-menu .message-action[aria-label="React"]')}))`, 10000);
    await js(`document.querySelector(${q(row + ' .message-menu .message-action[aria-label="React"]')}).click()`);
    await waitFor("Boolean(document.querySelector('app-composer app-emoji-picker .emoji-grid .emoji-cell'))", 10000);
    await pause(300); // the list makes room above the panel and brings the message into it
    const state = await js(`({ composer: Boolean(document.querySelector('app-composer app-emoji-picker')), inList: Boolean(document.querySelector('.messages app-emoji-picker')), menu: Boolean(document.querySelector(${q(row + ' .message-menu')})), targeted: document.querySelector(${q(row)}).classList.contains('targeted'), clear: document.querySelector(${q(row + ' .bubble')}).getBoundingClientRect().bottom <= document.querySelector('app-composer .emoji-picker').getBoundingClientRect().top })`);
    await js(`(() => { const f = document.querySelector('app-composer .emoji-search'); f.value = ${q(query)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await pause(250);
    return state;
  };
  const pick = (glyph) => js(`(() => { const cells = [...document.querySelectorAll('app-composer app-emoji-picker .emoji-grid .emoji-cell')]; const c = cells.find((x) => x.textContent === ${q(glyph)}); if (!c) return null; c.click(); return c.textContent; })()`);
  const panel = await reactFrom('thumbs up');
  await both('14-react-panel');
  // Reactions float at the bubble's top outer corner with no background, and adding one moves no message (issue 182).
  const layout = () => js("[...document.querySelectorAll('.messages .bubble-row')].map((r) => [r.dataset.id, r.offsetTop, r.offsetHeight])");
  const corner = (sel) => js(`(() => { const body = document.querySelector(${q(sel + ' .bubble-body')}); const re = body && body.querySelector('.reactions'); if (!re) return null; const b = body.getBoundingClientRect(); const r = re.getBoundingClientRect(); const s = getComputedStyle(re.querySelector('.reaction')); return { dx: Math.round(r.left + r.width / 2 - b.left), dy: Math.round(r.top + r.height / 2 - b.top), w: Math.round(b.width), bg: s.backgroundColor, border: s.borderTopWidth, shadow: s.boxShadow }; })()`);
  const beforeReact = await layout();
  const liked = await pick('\u{1F44D}');
  await waitFor(`[...document.querySelectorAll(${q(row + ' .reaction.mine')})].some((r) => r.textContent.includes('\u{1F44D}'))`, 10000);
  const reacted = Boolean(liked) && await js("!document.querySelector('app-composer app-emoji-picker') && !document.querySelector('.message-menu') && !document.querySelector('.bubble-row.targeted')");
  const afterReact = await layout();
  const receivedCorner = await corner(row);
  const sentCorner = await corner(ownRow);
  const floats = (c, side) => Boolean(c) && Math.abs(c.dy) <= 4 && (side === 'right' ? Math.abs(c.dx - c.w) <= 6 : Math.abs(c.dx) <= 6) && c.bg === 'rgba(0, 0, 0, 0)' && c.border === '0px' && c.shadow === 'none';
  const reactionGeometry = { received: floats(receivedCorner, 'right'), sent: floats(sentCorner, 'left'), noShift: JSON.stringify(beforeReact) === JSON.stringify(afterReact) };
  console.log('reaction geometry: ' + JSON.stringify({ checks: reactionGeometry, received: receivedCorner, sent: sentCorner }));
  await both('14-reacted');
  await reactFrom('thumbs up');
  await pick('\u{1F44D}');
  await waitFor(`!document.querySelector(${q(row + ' .reaction.mine')})`, 10000);
  const unreacted = await js("!document.querySelector('app-composer app-emoji-picker')");
  // The smoke's engine advertises tapback.emoji version 2 (FAKE_TAPBACK_EMOJI), so this conversation on the message service
  // is offered the full panel and any emoji goes as itself (issue 533); it comes off again so the row is as it was.
  await reactFrom('party');
  const customPicked = await pick('\u{1F389}');
  await waitFor(`[...document.querySelectorAll(${q(row + ' .reaction.mine')})].some((r) => r.textContent.includes('\u{1F389}'))`, 10000);
  const sentCustom = await js(`!document.querySelector('app-emoji-picker') && !document.querySelector(${q(row + ' .message-note')})`);
  await reactFrom('party');
  await pick('\u{1F389}');
  await waitFor(`!document.querySelector(${q(row + ' .reaction.mine')})`, 10000);
  // Any emoji someone else reacted with arrives as a reaction on the message it names (issue 188): the fixture's raised
  // hands on your own message, drawn at the bubble's corner like a tapback and not marked as yours, on a desktop window
  // and at a phone's width, light and dark.
  const EMOJI_TARGET = '.bubble-row[data-id="FAKE-0009"]';
  const emojiOn = () => js(`(() => { const row = document.querySelector(${q(EMOJI_TARGET)}); if (!row) return null; row.querySelector('.bubble').scrollIntoView({ block: 'center' }); return [...row.querySelectorAll('.reaction')].map((r) => ({ text: r.textContent.trim(), mine: r.classList.contains('mine') })); })()`);
  const emojiDesktop = await emojiOn();
  await pause(1200); // the refused pick's failure mark on the emoji control settles back to idle before the capture
  await both('14e-emoji-reaction');
  // A phone's width is emulated, as the phone checks below do, since the window has a minimum width. The conversation is
  // the pane there, and the drawer is left as it was found, since a later check opens it.
  await smokeStep('emoji reaction at phone width');
  const emojiListOpen = await js("document.querySelector('app-root').listOpen");
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 390', 5000);
  await js("(() => { const root = document.querySelector('app-root'); if (root.listOpen) root.closeDrawer(); return true; })()");
  await waitFor("document.querySelector('.shell')?.dataset.pane === 'conversation'", 5000);
  await pause(400);
  const emojiPhone = await emojiOn();
  await both('14f-emoji-reaction-phone');
  await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride', {});
  await js(`(() => { document.querySelector('app-root').listOpen = ${JSON.stringify(emojiListOpen)}; return true; })()`);
  await pause(300);
  const shows = (list) => Array.isArray(list) && list.some((r) => r.text.includes('\u{1F64C}') && !r.mine);
  const receivedEmoji = shows(emojiDesktop) && shows(emojiPhone);
  console.log('emoji reaction: ' + JSON.stringify({ desktop: emojiDesktop, phone: emojiPhone }));
  const reactChecks = {
    menu: Boolean(theirMenu) && Boolean(theirMenu.time) && theirMenu.datetime.length > 0 && theirMenu.labels.join('|') === 'Reply in thread|React' && theirMenu.icons.join('|') === 'reply|smile-plus' && theirMenu.drawn && theirMenu.tapbacks === 0,
    inside: Boolean(theirMenu) && theirMenu.inside,
    ownNoReply: Boolean(ownMenu) && Boolean(ownMenu.time) && ownMenu.labels.join('|') === 'React',
    composerPanel: panel.composer && !panel.inList && !panel.menu && panel.targeted && panel.clear,
    reacted, unreacted, sentCustom: Boolean(customPicked) && sentCustom, receivedEmoji,
  };
  report.react = Object.values(reactChecks).every(Boolean);
  console.log('react: ' + JSON.stringify({ checks: reactChecks, theirMenu, ownMenu, panel, customPicked }));

  // React offers exactly what a conversation carries, and a reaction that arrives as text shows as a reaction (issue 533):
  // the shared fixture the iOS and Android tests run (core/test/reaction-choices-fixture.js), run here in this window's
  // own page, draws an SMS, an RCS and two message-service conversations, opens React in each and folds every cited
  // phrasing; its verdict is the page's own. Its conversations are taken away again so the rest of the smoke sees the app.
  await smokeStep('reaction choices');
  await js(readFileSync(process.env.SMOKE_REACTIONS_FIXTURE || path.join(CORE, 'test/reaction-choices-fixture.js'), 'utf8') + ';true');
  await waitFor('Boolean(window.reactionChoicesProof)', 30000);
  const reactionChoices = await js('window.reactionChoicesProof');
  await both('14g-reaction-choices');
  await js("(() => { document.querySelectorAll('body > app-conversation, [data-reactions-fixture]').forEach((e) => e.remove()); return true; })()");
  report.reactionChoices = Boolean(reactionChoices && reactionChoices.ok);
  console.log('reaction choices: ' + JSON.stringify(reactionChoices));

  // Reply in thread opens the thread as its own conversation over the rest, which blurs behind it; the composer repeats
  // none of the message (issues 169 and 183).
  const inThread = '.thread-view ' + row;
  const startReply = async () => {
    await rightClick(row);
    await waitFor(`Boolean(document.querySelector(${q(row + ' .message-action[aria-label="Reply in thread"]')}))`, 10000);
    await js(`document.querySelector(${q(row + ' .message-action[aria-label="Reply in thread"]')}).click()`);
    await waitFor(`document.querySelector('.conv-body')?.dataset.thread === ${q(TARGET)} && Boolean(document.querySelector(${q(inThread)}))`, 10000);
    await pause(400); // the thread arrives on --motion-normal; read it settled, not a frame of it.
  };
  const focusState = () => js(`(() => {
    const view = document.querySelector('.thread-view');
    const list = document.querySelector('.messages');
    const c = document.querySelector('app-composer');
    const sharp = view ? [...view.querySelectorAll('.bubble-row')] : [];
    return {
      thread: document.querySelector('.conv-body').dataset.thread || null,
      ids: sharp.map((r) => r.dataset.id), sharp: sharp.every((r) => { for (let e = r; e; e = e.parentElement) if (getComputedStyle(e).filter !== 'none') return false; return true; }),
      blurred: getComputedStyle(list).filter.includes('blur'), inert: list.inert, behind: list.querySelectorAll('.bubble-row').length,
      indicator: (c.querySelector('.composer-thread')?.textContent || '').trim(), repeats: c.textContent.includes('See you soon'), banner: Boolean(c.querySelector('.composer-reply')),
      placeholder: c.querySelector('textarea')?.placeholder || '', close: Boolean(document.querySelector('.thread-view .thread-list > .thread-card-head .close-button')) && !document.querySelector('.conv-head .close-button'), back: Boolean(document.querySelector('.conv-head .conv-back')),
      separators: view ? view.querySelectorAll('.separator').length : 0,
      focused: document.activeElement === c.querySelector('textarea'), animation: view ? getComputedStyle(view).animationName : null, labels: document.querySelectorAll('.messages .reply-link').length + [...list.querySelectorAll('.bubble-row')].filter((r) => /Reply to/.test(r.textContent)).length,
    };
  })()`);
  await pause(1200); // the refused reaction's failure mark on the emoji button runs out before the capture
  // Motion is pinned both ways rather than inherited: a Windows runner reports reduced motion of its own.
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await startReply();
  const focused = await focusState();
  await both('15-thread-focus');
  await js("document.querySelector('.thread-view .close-button').click()");
  await waitFor("!document.querySelector('.conv-body').dataset.thread && !document.querySelector('.thread-view')", 5000);
  await pause(400);
  const cancelled = await focusState();
  await shot('15b-thread-cancelled-light.png');
  // Reduced motion keeps the thread without its arrival animation.
  await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await startReply();
  const still = await focusState();
  await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { media: '', features: [] });
  const threadChecks = {
    view: focused.thread === TARGET && focused.ids.join('|') === TARGET && focused.sharp && focused.blurred && focused.inert && focused.behind > 1,
    noBanner: !focused.indicator && focused.placeholder === 'Reply' && !focused.repeats && !focused.banner,
    header: focused.close && focused.back && focused.separators === focused.ids.length,
    noLabels: focused.labels === 0,
    focused: focused.focused,
    restored: !cancelled.thread && !cancelled.blurred && !cancelled.inert && !cancelled.indicator && cancelled.ids.length === 0 && cancelled.placeholder === 'Message' && !cancelled.close,
    reduced: still.animation === 'none' && focused.animation === 'thread-in' && still.blurred,
  };
  console.log('thread view: ' + JSON.stringify({ checks: threadChecks, focused, cancelled, still }));
  const replyFocused = Object.values(threadChecks).every(Boolean);

  // The message box grows while the conversation is scrolled back and while it is at its end, and the conversation keeps
  // its place through both (issues 139 and 142). The reply is typed as real keys, Shift+Enter between its lines, with the
  // conversation scrolled back: the first message in view must stay within 2px, the reply's quote must stay above the
  // field, and the text, caret and a selection must survive the growth and window resizes that rewrap its long line,
  // with the field growing and shrinking to fit each width. At the end of the conversation the same growth and resize
  // must leave it at its end. The field is then emptied and the reply below is sent as before, still threaded.
  const typeKeys = async (lines) => {
    lines.forEach((line, i) => {
      if (i) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] });
        wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers: ['shift'] });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['shift'] });
      }
      for (const ch of line) wc.sendInputEvent({ type: 'char', keyCode: ch });
    });
    await pause(400);
  };
  const growPlace = () => js(`(() => {
    const m = document.querySelector('.messages');
    const top = m.getBoundingClientRect().top;
    const first = [...m.querySelectorAll('.bubble-row')].find((r) => r.getBoundingClientRect().bottom - top > 0);
    const t = document.querySelector('app-composer textarea');
    const s = getComputedStyle(t);
    return {
      key: first ? first.dataset.id : null, offset: first ? Math.round(first.getBoundingClientRect().top - top) : null,
      scrollTop: Math.round(m.scrollTop), fromEnd: Math.round(m.scrollHeight - m.clientHeight - m.scrollTop),
      text: t.value, start: t.selectionStart, end: t.selectionEnd, focused: document.activeElement === t,
      h: t.offsetHeight, max: parseFloat(s.maxHeight), hidden: t.scrollHeight - t.clientHeight, overflow: s.overflowY,
      thread: document.querySelector('.conv-body').dataset.thread || '', indicator: t.placeholder === 'Reply',
    };
  })()`);
  const fits = (s) => s.hidden <= 0 || (s.overflow === 'auto' && Math.abs(s.h - s.max) < 1);
  const sameRow = (a, b) => Boolean(a.key) && a.key === b.key && Math.abs(a.offset - b.offset) <= 2;
  const [w0, h0] = w.getSize();
  const BACK = ['Typed while', 'scrolled back', 'and a last line long enough that a narrower window has to wrap it onto more lines than the wide window needed, so the field must grow again'];
  await js("(() => { const m = document.querySelector('.messages'); m.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 })); m.scrollTop = Math.round((m.scrollHeight - m.clientHeight) / 2); document.querySelector('app-composer textarea').focus(); return true; })()");
  await pause(400);
  const backBefore = await growPlace();
  await typeKeys(BACK);
  const backGrown = await growPlace();
  await shot('15c-composer-scrolled-back-light.png');
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.setSelectionRange(6, 19); return true; })()");
  const backSteps = [];
  for (const [width, height] of [[760, 600], [900, 640], [w0, h0]]) {
    w.setSize(width, height);
    await pause(600);
    backSteps.push({ step: width + 'x' + height, ...(await growPlace()) });
  }
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); const m = document.querySelector('.messages'); m.scrollTop = m.scrollHeight; t.focus(); return true; })()");
  await pause(500);
  const END = ['At the end', 'it stays', 'at the end'];
  const endBefore = await growPlace();
  await typeKeys(END);
  const endGrown = await growPlace();
  await shot('15d-composer-at-end-light.png');
  w.setSize(760, 600);
  await pause(600);
  const endResized = await growPlace();
  w.setSize(w0, h0);
  await pause(600);
  const endBack = await growPlace();
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); return true; })()");
  await pause(300);
  const keepChecks = {
    scrolledBack: backBefore.scrollTop > 0 && backBefore.fromEnd > 100,
    grewBack: backGrown.h > backBefore.h * 2 && backGrown.text === BACK.join('\n') && backGrown.start === backGrown.text.length && backGrown.end === backGrown.text.length && backGrown.focused,
    placeOnGrowth: sameRow(backGrown, backBefore),
    threadKept: [backGrown, ...backSteps, endGrown, endResized].every((s) => s.thread === TARGET && s.indicator),
    placeOnResize: backSteps.every((s) => sameRow(s, backGrown)),
    draftOnResize: backSteps.every((s) => s.text === backGrown.text && s.start === 6 && s.end === 19),
    fitsEveryWidth: [backGrown, ...backSteps].every(fits),
    rewraps: backSteps[0].h > backGrown.h && Math.abs(backSteps[2].h - backGrown.h) <= 1,
    endStays: endBefore.fromEnd <= 2 && endGrown.fromEnd <= 2 && endResized.fromEnd <= 2 && endBack.fromEnd <= 2,
    grewAtEnd: endGrown.h > endBefore.h * 2 && endGrown.text === END.join('\n') && endGrown.start === endGrown.text.length && fits(endResized),
  };
  report.composerGrows = report.composerGrows && Object.values(keepChecks).every(Boolean);
  console.log('composer keeps place: ' + JSON.stringify({ checks: keepChecks, backBefore, backGrown, backSteps, endBefore, endGrown, endResized, endBack }));
  await js(`(() => { const t = document.querySelector('app-composer textarea'); t.value = ${q(REPLY)}; document.querySelector('app-composer button.send').click(); return true; })()`);
  const replySel = `[...document.querySelectorAll('.messages .bubble-row.mine')].find((r) => r.textContent.includes(${q(REPLY)}) && !r.dataset.id.startsWith('local:'))`;
  await waitFor(`Boolean(${replySel}) && Boolean(document.querySelector(${q(row)})?.nextElementSibling?.classList.contains('thread-replies'))`, 20000);
  const replied = await js(`(() => {
    const r = ${replySel};
    const host = document.querySelector(${q(row)});
    const sum = host && host.nextElementSibling && host.nextElementSibling.matches('.thread-replies') ? host.nextElementSibling : null;
    return { id: r.dataset.id, root: r.dataset.thread, marked: r.classList.contains('thread-reply'), text: r.textContent, summary: sum ? { root: sum.dataset.thread, count: (sum.querySelector('.thread-count')?.textContent || '').trim(), side: sum.classList.contains('theirs') ? 'theirs' : 'mine', enabled: !sum.querySelector('.thread-count').disabled } : null, cleared: !document.querySelector('.conv-body').dataset.thread && !document.querySelector('.messages.behind') && document.querySelector('app-composer textarea').placeholder === 'Message' }; })()`);
  await js(`(() => { const r = ${replySel}; r.scrollIntoView({ block: 'center' }); return true; })()`);
  await pause(300);
  await shot('16-replied-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('16b-replied-dark.png');
  nativeTheme.themeSource = 'light';
  // The reply count opens its thread, and the reply sent from the thread is in it, after its first message.
  await js(`document.querySelector(${q(row)}).nextElementSibling.querySelector('.thread-count').click()`);
  await waitFor(`Boolean(document.querySelector(${q('.thread-view .bubble-row[data-id="' + TARGET + '"]')}))`, 5000);
  await pause(400);
  const landed = await js(`[...document.querySelectorAll('.thread-view .bubble-row')].map((r) => r.dataset.id)`);
  await both('16c-thread-with-reply');
  await escape();
  await waitFor("!document.querySelector('.thread-view')", 5000);
  // The fixture's own threads (issues 195 and 208): the message each thread answers carries one quiet count line under
  // it, each reply is marked once and links only to its own original, and the ordinary messages, which the engine chains
  // to the message before them, carry nothing; no line is drawn between two messages. The thread opens from the count,
  // and on a phone from the reply itself, with exactly its three messages, on a desktop window and at a phone's width,
  // light and dark.
  const FIXTURE_ROOT = 'FAKE-0009';
  const FIXTURE_REPLY = 'FAKE-0014';
  const marksState = () => js(`(() => {
    const list = document.querySelector('.messages');
    const rows = [...list.querySelectorAll('.bubble-row')];
    const first = list.querySelector('.bubble-row[data-id="${FIXTURE_REPLY}"]');
    if (first) first.scrollIntoView({ block: 'center' });
    return {
      lines: list.querySelectorAll('.thread-line').length,
      summaries: [...list.querySelectorAll('.thread-replies')].map((g) => ({ root: g.dataset.thread, side: g.classList.contains('mine') ? 'mine' : 'theirs', count: (g.querySelector('.thread-count')?.textContent || '').trim() })),
      marked: rows.filter((r) => r.classList.contains('thread-reply')).map((r) => ({ id: r.dataset.id, root: r.dataset.thread })),
    };
  })()`);
  const marks = await marksState();
  await both('16d-thread-marks');
  await js(`document.querySelector('.messages .thread-replies[data-thread="${FIXTURE_ROOT}"] .thread-count').click()`);
  await waitFor(`document.querySelector('.conv-body')?.dataset.thread === ${q(FIXTURE_ROOT)}`, 5000);
  await pause(400);
  const fixtureThread = await focusState();
  await both('16e-fixture-thread');
  await js("document.querySelector('.thread-view .close-button').click()");
  await waitFor("!document.querySelector('.thread-view')", 5000);
  await smokeStep('marks at phone width');
  const marksListOpen = await js("document.querySelector('app-root').listOpen");
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 390', 5000);
  await js("(() => { const root = document.querySelector('app-root'); if (root.listOpen) root.closeDrawer(); return true; })()");
  await waitFor("document.querySelector('.shell')?.dataset.pane === 'conversation'", 5000);
  await pause(400);
  const phoneMarks = await marksState();
  await both('16f-thread-marks-phone');
  await js(`document.querySelector('.messages .bubble-row[data-id="${FIXTURE_REPLY}"] .bubble').click()`);
  await waitFor(`document.querySelector('.conv-body')?.dataset.thread === ${q(FIXTURE_ROOT)}`, 5000);
  await pause(400);
  const fixturePhoneThread = await focusState();
  await both('16g-fixture-thread-phone');
  await js("document.querySelector('.thread-view .close-button').click()");
  await waitFor("!document.querySelector('.thread-view')", 5000);
  await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride', {});
  await js(`(() => { document.querySelector('app-root').listOpen = ${JSON.stringify(marksListOpen)}; return true; })()`);
  await pause(300);
  const fixtureIds = [FIXTURE_ROOT, FIXTURE_REPLY, 'FAKE-0015'].join('|');
  // Two interleaved threads (issues 195 and 208): each keeps its own count and its own path, every reply links only to
  // its own original, nothing is inferred from adjacency, and no message outside a thread (the document included) is
  // marked.
  const marksOk = (m) => {
    const count = (root) => m.summaries.find((s) => s.root === root) || null;
    const answers = { 'FAKE-0014': 'FAKE-0009', 'FAKE-0015': 'FAKE-0009', 'FAKE-0017': 'FAKE-0016', 'FAKE-0018': 'FAKE-0016' };
    const markedOk = Object.entries(answers).every(([id, root]) => m.marked.some((x) => x.id === id && x.root === root))
      && m.marked.some((x) => x.id === replied.id && x.root === TARGET)
      && !m.marked.some((x) => x.id === 'FAKE-0013') && !m.marked.some((x) => x.id === 'FAKE-0019');
    return m.lines === 0 && markedOk && m.summaries.length === 3
      && count('FAKE-0009')?.count === '2 Replies' && count('FAKE-0009')?.side === 'mine'
      && count('FAKE-0013')?.count === '1 Reply' && count('FAKE-0013')?.side === 'theirs'
      && count('FAKE-0016')?.count === '2 Replies' && count('FAKE-0016')?.side === 'theirs';
  };
  const threadOk = (t) => t.ids.join('|') === fixtureIds && t.close && t.back && t.placeholder === 'Reply' && t.separators === 3 && t.blurred;
  const replyChecks = { focused: replyFocused, relationship: replied.root === TARGET && replied.marked && Boolean(replied.summary) && replied.summary.root === TARGET && replied.summary.count === '1 Reply' && replied.summary.side === 'theirs' && !/Reply to/.test(replied.text), enabled: Boolean(replied.summary?.enabled), cleared: replied.cleared, landsInThread: landed[0] === TARGET && landed.includes(replied.id) && landed.length === 2, marks: marksOk(marks), phoneMarks: marksOk(phoneMarks), fixtureThread: threadOk(fixtureThread), phoneThread: threadOk(fixturePhoneThread) };
  report.reply = Object.values(replyChecks).every(Boolean) && Object.values(reactionGeometry).every(Boolean);
  console.log('reply: ' + JSON.stringify({ checks: replyChecks, replied, landed, marks, phoneMarks, fixtureThread, fixturePhoneThread }));

  // A document (issues 219 and 374): the booking PDF is a file control on a message in no thread; pressing it opens it
  // in the media viewer, never a thread, and the viewer draws its pages with the bundled pdf.js, zooms them, and
  // offers Open in and Save. Every press here is a real pointer press, which is what a person's is.
  const docSel = '.messages .bubble-row[data-id="FAKE-0019"]';
  // A wait that answers whether the state was reached, so a missed state is a failed check with its measurements,
  // not a thrown run.
  const reached = async (expr, ms) => { try { await waitFor(expr, ms); return true; } catch { return false; } };
  const docPressAt = async (sel) => {
    const p = await js(`(() => { const el = document.querySelector(${q(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    if (!p) return false;
    wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
    await pause(30);
    wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await pause(30);
    wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await pause(180);
    return true;
  };
  // The conversation follows its newest message and leaves its end only for the person (core/kit/scroll.js), so a
  // scrollIntoView is put straight back and a pointer press would land on nothing. The document is scrolled to as a
  // person does, with the wheel over the conversation, until it is in view. Electron's wheel sign is the platform's,
  // so a turn that moved the row further away is reversed.
  const docRowAt = () => js(`(() => { const r = document.querySelector(${q(docSel)}); const m = document.querySelector('.messages'); if (!r || !m) return null; const b = r.getBoundingClientRect(); const v = m.getBoundingClientRect(); return { top: b.top - v.top, bottom: v.bottom - b.bottom, x: Math.round(v.left + v.width / 2), y: Math.round(v.top + v.height / 2) }; })()`);
  const docMiss = (p) => (p ? Math.max(0, -p.top) + Math.max(0, -p.bottom) : Infinity);
  let wheelSign = 1;
  for (const t0 = Date.now(); Date.now() - t0 < 10000;) {
    const p = await docRowAt();
    if (!p || docMiss(p) === 0) break;
    const deltaY = (p.top < 0 ? 1 : -1) * wheelSign * 120;
    wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
    wc.sendInputEvent({ type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY });
    await pause(150);
    if (docMiss(await docRowAt()) > docMiss(p)) wheelSign = -wheelSign;
  }
  await pause(300);
  await both('16h-document');
  const docMark = await js(`(() => { const r = document.querySelector(${q(docSel)}); if (!r) return null; const b = r.querySelector('.attachment-file'); return { marked: r.classList.contains('thread-reply'), tag: b && b.tagName, label: b && b.getAttribute('aria-label'), opens: b && b.dataset.opens }; })()`);
  await docPressAt(docSel + ' .attachment-file');
  const docViewerOpen = await reached("document.querySelector('app-image-viewer .viewer')?.dataset.kind === 'pdf'", 5000);
  const docDrawn = await reached("document.querySelectorAll('app-image-viewer .viewer-page[data-drawn=\"true\"]').length >= 1", 15000);
  // The first page is one filled square (server/src/engine/fake.js): its middle pixel is that colour once it is drawn.
  const pdfState = () => js(`(() => {
    const v = document.querySelector('app-image-viewer .viewer');
    const pages = [...document.querySelectorAll('app-image-viewer .viewer-page')];
    const canvas = pages[0] && pages[0].querySelector('canvas');
    let pixel = null;
    if (canvas && canvas.width) { const d = canvas.getContext('2d').getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data; pixel = [d[0], d[1], d[2]]; }
    const bar = v && v.querySelector('.viewer-bar');
    return { kind: v && v.dataset.kind, state: v && v.dataset.docState, scale: v && Number(v.dataset.scale), pages: pages.length, drawn: pages.filter((p) => p.dataset.drawn === 'true').length, width: pages[0] ? pages[0].getBoundingClientRect().width : 0, bitmap: canvas ? canvas.width : 0, pixel, count: bar && bar.querySelector('.viewer-count')?.textContent, open: Boolean(bar && bar.querySelector('.viewer-open')), save: Boolean(bar && bar.querySelector('.viewer-save')), thread: Boolean(document.querySelector('.thread-view')) };
  })()`);
  const pdfAtFit = await pdfState();
  await both('16i-pdf-viewer');
  await docPressAt('app-image-viewer .viewer-zoom-in');
  await reached("Number(document.querySelector('app-image-viewer .viewer')?.dataset.scale) > 1", 3000);
  await reached(`(() => { const c = document.querySelector('app-image-viewer .viewer-page canvas'); return Boolean(c) && c.width > ${pdfAtFit.bitmap || 0}; })()`, 5000);
  const pdfZoomed = await pdfState();
  await both('16j-pdf-zoomed');
  smokeSaves.length = 0;
  smokeOpens.length = 0;
  await docPressAt('app-image-viewer .viewer-save');
  for (let i = 0; i < 40 && !smokeSaves.length; i += 1) await pause(100);
  await docPressAt('app-image-viewer .viewer-open');
  for (let i = 0; i < 40 && !smokeOpens.length; i += 1) await pause(100);
  const docSave = smokeSaves[0] || null;
  const docOpen = smokeOpens[0] || null;
  await docPressAt('app-image-viewer .close-button');
  await reached("!document.querySelector('app-image-viewer')", 5000);
  const docAfter = await js(`({ viewer: Boolean(document.querySelector('app-image-viewer')), thread: Boolean(document.querySelector('.thread-view')), marked: document.querySelector(${q(docSel)})?.classList.contains('thread-reply') })`);
  // The copies Open in wrote are removed with the run's folder when the app quits.
  const openRoot = docOpen ? path.dirname(path.dirname(docOpen.file)) : '';
  const copyWritten = Boolean(docOpen) && existsSync(docOpen.file);
  const cleaned = fileOpener.cleanup() && Boolean(openRoot) && !existsSync(openRoot);
  const nearColour = (p, want) => Array.isArray(p) && p.every((v, i) => Math.abs(v - want[i]) <= 12);
  const documentChecks = { found: Boolean(docMark), button: docMark?.tag === 'BUTTON', label: docMark?.label === 'Open booking.pdf', opensViewer: docMark?.opens === 'viewer', unmarked: docMark ? docMark.marked === false : false, noThread: docAfter.thread === false && docAfter.marked === false && pdfAtFit.thread === false, closed: docAfter.viewer === false };
  report.document = Object.values(documentChecks).every(Boolean);
  console.log('document: ' + JSON.stringify({ checks: documentChecks, docMark, docAfter }));
  const pdfChecks = {
    opened: docViewerOpen && pdfAtFit.kind === 'pdf' && pdfAtFit.state === 'ready',
    everyPage: pdfAtFit.pages === 2 && pdfAtFit.count === '2 pages',
    drawn: docDrawn && pdfAtFit.drawn >= 1 && nearColour(pdfAtFit.pixel, [204, 77, 51]),
    zoomed: pdfZoomed.scale === 1.25 && pdfZoomed.width > pdfAtFit.width * 1.2 && pdfZoomed.bitmap > pdfAtFit.bitmap && nearColour(pdfZoomed.pixel, [204, 77, 51]),
    actions: pdfAtFit.open && pdfAtFit.save,
    saved: docSave?.name === 'booking.pdf' && docSave?.mime === 'application/pdf' && docSave.bytes > 0,
    openedIn: docOpen?.name === 'booking.pdf' && docOpen.bytes > 0 && copyWritten,
    cleaned,
  };
  report.pdfPreview = Object.values(pdfChecks).every(Boolean);
  console.log('pdf preview: ' + JSON.stringify({ checks: pdfChecks, pdfAtFit, pdfZoomed, docSave, docOpen: docOpen && { name: docOpen.name, bytes: docOpen.bytes } }));

  // Pictures (issue 126): a received picture and a staged one both show an aspect-correct, dressed preview, and the
  // viewer opens over the sheet's own blurred, darkened backdrop. The desktop drives the viewer with real mouse input
  // (sendInputEvent): a left click zooms in, a right click zooms out with no context menu, the wheel zooms about the
  // pointer. A finger's pinch, drag and double tap are driven as touch pointers through the same component the phone
  // shells host. Each reading is the scale the viewer says it drew, so a click that did nothing fails.
  const previewOf = (sel) => js('(() => { const img = document.querySelector(' + JSON.stringify(sel) + '); if (!img || !img.complete || !img.naturalWidth) return null; const box = img.closest(".attachment-preview") || img; const r = img.getBoundingClientRect(); const s = getComputedStyle(box); return { w: r.width, h: r.height, nw: img.naturalWidth, nh: img.naturalHeight, shadow: s.boxShadow, radius: parseFloat(s.borderTopLeftRadius), border: s.borderTopWidth }; })()');
  const dressed = (p) => Boolean(p) && Math.abs(p.w / p.h - p.nw / p.nh) < 0.02 && p.shadow !== 'none' && p.radius > 0 && p.border !== '0px';
  await js("(() => { const img = document.querySelector('app-attachment .attachment-preview img'); if (img) img.scrollIntoView({ block: 'center' }); return true; })()");
  await waitFor("Boolean(document.querySelector('app-attachment .attachment-preview img.attachment-image')?.naturalWidth)", 10000);
  const received = await previewOf('app-attachment .attachment-preview img.attachment-image');
  await pause(200);
  await shot('10-image-received-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('10b-image-received-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);
  // A picture staged in the composer, drawn on a canvas in the page so the smoke carries no image file of its own.
  await js("(() => { const c = document.createElement('canvas'); c.width = 360; c.height = 240; const g = c.getContext('2d'); const grad = g.createLinearGradient(0, 0, 360, 240); grad.addColorStop(0, 'rgb(40, 90, 160)'); grad.addColorStop(1, 'rgb(240, 170, 90)'); g.fillStyle = grad; g.fillRect(0, 0, 360, 240); c.toBlob((blob) => { const input = document.querySelector('app-composer input[type=file]'); const dt = new DataTransfer(); dt.items.add(new File([blob], 'smoke-picture.png', { type: 'image/png' })); input.files = dt.files; input.dispatchEvent(new Event('change')); }, 'image/png'); return true; })()");
  await waitFor("Boolean(document.querySelector('app-composer .staged-preview-image')?.naturalWidth)", 10000);
  const composed = await previewOf('app-composer .staged-preview-image');
  await pause(200);
  await shot('11-image-composer-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('11b-image-composer-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);
  const imagePreviewChecks = { received: dressed(received), composer: dressed(composed) };
  report.imagePreview = Object.values(imagePreviewChecks).every(Boolean);
  console.log('image preview: ' + JSON.stringify({ checks: imagePreviewChecks, received, composed }));
  // The staged picture opens the viewer too; then it comes back off, so nothing is sent.
  await js("document.querySelector('app-composer .staged-preview').click()");
  await waitFor("Boolean(document.querySelector('app-image-viewer .viewer-image')?.naturalWidth)", 10000);
  const stagedOpens = await js("document.querySelector('app-image-viewer .viewer-image').alt === 'smoke-picture.png'");
  await js("document.querySelector('app-image-viewer .close-button').click()");
  await waitFor("!document.querySelector('app-image-viewer')", 5000);
  await js("document.querySelector('app-composer .staged-remove').click()");

  const scale = () => js("Number(document.querySelector('app-image-viewer .viewer')?.dataset.scale || 0)");
  const openViewer = async () => {
    await js("document.querySelector('app-attachment .attachment-preview').click()");
    await waitFor("Boolean(document.querySelector('app-image-viewer .viewer-image')?.naturalWidth)", 10000);
    await pause(350);
  };
  const imageCentre = () => js("(() => { const r = document.querySelector('app-image-viewer .viewer-image').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height }; })()");
  const mouse = async (button, x, y) => {
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 });
    await pause(60);
    wc.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 });
    await pause(450);
  };
  let electronMenus = 0;
  const onMenu = () => { electronMenus += 1; };
  wc.on('context-menu', onMenu);
  wc.focus();
  await openViewer();
  const backdrop = await js("(() => { const v = document.querySelector('app-image-viewer .viewer'); const s = getComputedStyle(v); const probe = document.createElement('div'); probe.className = 'sheet-scrim'; probe.hidden = true; document.body.appendChild(probe); const p = getComputedStyle(probe); const same = { background: s.backgroundColor === p.backgroundColor, blur: s.backdropFilter === p.backdropFilter }; probe.remove(); return { background: s.backgroundColor, filter: s.backdropFilter, sheetClass: v.classList.contains('sheet-scrim'), same, label: v.getAttribute('aria-label'), focus: document.activeElement && document.activeElement.className }; })()");
  await shot('12-viewer-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('12b-viewer-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);
  await js("(() => { window.__ctx = { fired: 0, prevented: 0 }; document.addEventListener('contextmenu', (e) => { window.__ctx.fired += 1; if (e.defaultPrevented) window.__ctx.prevented += 1; }); return true; })()");
  const fit = await scale();
  const geometry = await js("(() => { const v = document.querySelector('app-image-viewer'); const i = v.picture(); return { ...v.box(), naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight }; })()");
  const c0 = await imageCentre();
  await mouse('left', c0.x + Math.round(c0.w / 6), c0.y);
  const afterLeft = await scale();
  await shot('12c-viewer-zoomed.png');
  await mouse('right', c0.x, c0.y);
  const afterRight = await scale();
  const ctx = await js('window.__ctx');
  wc.sendInputEvent({ type: 'mouseMove', x: c0.x, y: c0.y });
  // Electron's wheel sign is the platform's; one turn each way, and the scale must have moved on one of them.
  wc.sendInputEvent({ type: 'mouseWheel', x: c0.x, y: c0.y, deltaX: 0, deltaY: 240 });
  await pause(400);
  const wheelOne = await scale();
  wc.sendInputEvent({ type: 'mouseWheel', x: c0.x, y: c0.y, deltaX: 0, deltaY: -240 });
  await pause(400);
  const wheelTwo = await scale();
  const afterWheel = wheelOne !== afterRight ? wheelOne : wheelTwo;
  const key = (k) => js('document.dispatchEvent(new KeyboardEvent("keydown", { key: ' + JSON.stringify(k) + ', bubbles: true, cancelable: true }))');
  await key('0');
  await pause(300);
  const afterReset = await scale();
  await key('+');
  await pause(300);
  const afterPlus = await scale();
  // The 480px fixture is still narrower than this stage at 2x. Test that it stays centred,
  // then zoom again before requiring a pan; do not mistake the correct clamp for a lost input.
  await key('ArrowLeft');
  const smallPan = await js("document.querySelector('app-image-viewer').view.x");
  await key('+');
  await pause(300);
  const panScale = await scale();
  const panBefore = await js("document.querySelector('app-image-viewer .viewer-image').style.getPropertyValue('--zoom-x')");
  await key('ArrowLeft');
  await pause(300);
  const panAfter = await js("document.querySelector('app-image-viewer .viewer-image').style.getPropertyValue('--zoom-x')");
  await key('-');
  await pause(300);
  const afterMinus = await scale();

  await key('0');
  await pause(300);

  // A finger: two touch pointers spread from 80 to 160 apart pinch to twice the scale; a one-finger drag then pans;
  // two quick taps go back to fit, and two more zoom in again about the tap.
  const touch = (type, id, x, y) => js('(() => { const v = document.querySelector("app-image-viewer .viewer"); const t = document.elementFromPoint(' + x + ', ' + y + ') || v; t.dispatchEvent(new PointerEvent(' + JSON.stringify(type) + ', { bubbles: true, cancelable: true, pointerId: ' + id + ', pointerType: "touch", isPrimary: ' + (id === 31) + ', clientX: ' + x + ', clientY: ' + y + ', button: 0, buttons: ' + (type === 'pointerup' ? 0 : 1) + ' })); return true; })()');
  const c1 = await imageCentre();
  await touch('pointerdown', 31, c1.x - 40, c1.y);
  await touch('pointerdown', 32, c1.x + 40, c1.y);
  await touch('pointermove', 32, c1.x + 120, c1.y);
  const afterPinch = await scale();
  await touch('pointerup', 32, c1.x + 120, c1.y);
  await touch('pointerup', 31, c1.x - 40, c1.y);
  await pause(300);
  // Keep the 2x pinch assertion, then make room to pan the small fixture.
  await key('+');
  await pause(300);
  const dragScale = await scale();
  const mouseFrom = await js("document.querySelector('app-image-viewer').view.x");
  wc.sendInputEvent({ type: 'mouseDown', button: 'left', x: c1.x, y: c1.y, clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseMove', x: c1.x + 60, y: c1.y });
  wc.sendInputEvent({ type: 'mouseUp', button: 'left', x: c1.x + 60, y: c1.y, clickCount: 1 });
  await pause(300);
  const mouseTo = await js("document.querySelector('app-image-viewer').view.x");
  const dragFrom = await js("document.querySelector('app-image-viewer .viewer-image').style.getPropertyValue('--zoom-x')");
  await touch('pointerdown', 31, c1.x, c1.y);
  await touch('pointermove', 31, c1.x + 30, c1.y);
  await touch('pointermove', 31, c1.x + 60, c1.y);
  await touch('pointerup', 31, c1.x + 60, c1.y);
  await pause(300);
  const dragTo = await js("document.querySelector('app-image-viewer .viewer-image').style.getPropertyValue('--zoom-x')");
  const doubleTap = async (x, y) => {
    await touch('pointerdown', 31, x, y);
    await touch('pointerup', 31, x, y);
    await touch('pointerdown', 31, x, y);
    await touch('pointerup', 31, x, y);
    await pause(350);
  };
  await doubleTap(c1.x, c1.y);
  const afterDoubleOut = await scale();
  await doubleTap(c1.x, c1.y);
  const afterDoubleIn = await scale();
  await key('0');
  await pause(200);

  // The three ways out: Escape, the close control and a real click on the backdrop beside the picture.
  // The viewer shrinks back into its preview before it goes (issue 316), so each way out is read once the viewer has
  // finished leaving, bounded, rather than after a fixed pause.
  const closed = async () => { try { await waitFor("!document.querySelector('app-image-viewer')", 3000); return true; } catch { return false; } };
  await key('Escape');
  const escapeCloses = await closed();
  await openViewer();
  await js("document.querySelector('app-image-viewer .close-button').click()");
  const closeCloses = await closed();
  await openViewer();
  await mouse('left', 6, Math.round(c0.y));
  const backdropCloses = await closed();
  wc.removeListener('context-menu', onMenu);
  const imageViewerChecks = {
    backdrop: backdrop.sheetClass && backdrop.same.background && backdrop.same.blur && /blur/.test(backdrop.filter),
    labelled: backdrop.label === 'sunset.png',
    stagedOpens,
    fit: fit === 1,
    leftZoomsIn: afterLeft > fit,
    rightZoomsOut: afterRight < afterLeft,
    noContextMenu: electronMenus === 0 && ctx.fired === ctx.prevented,
    wheel: afterWheel !== afterRight,
    smallImageCentred: geometry.width * afterPlus < geometry.stageWidth && smallPan === 0,
    panOverflows: geometry.width * panScale > geometry.stageWidth && geometry.width * dragScale > geometry.stageWidth,
    keys: afterReset === 1 && afterPlus > 1 && Number(panAfter) > Number(panBefore) && afterMinus < panScale,
    mouseDrag: mouseTo > mouseFrom,
    pinch: afterPinch > 1.9 && afterPinch < 2.1,
    drag: Number(dragTo) > Number(dragFrom),
    doubleTap: afterDoubleOut === 1 && afterDoubleIn > 1,
    escapeCloses, closeCloses, backdropCloses,
  };
  report.imageViewer = Object.values(imageViewerChecks).every(Boolean);
  console.log('image viewer: ' + JSON.stringify({ checks: imageViewerChecks, geometry, backdrop, scales: { fit, afterLeft, afterRight, wheelOne, wheelTwo, afterReset, afterPlus, afterMinus, afterPinch, afterDoubleOut, afterDoubleIn }, pan: { smallPan, panScale, panBefore, panAfter, dragScale, mouseFrom, mouseTo, dragFrom, dragTo }, ctx, electronMenus }));

  // The media viewer steps through the conversation's own media (issue 181): the on-screen controls, the left and
  // right arrow keys at fit (a zoomed picture pans instead) and a finger's horizontal swipe each move one item in the
  // conversation's order and stop at the ends, rather than wrapping. A long press on a media item opens the one
  // message menu with Save beside Reply in thread and React, whose Save writes the item's own bytes through the same
  // control a document's press uses. Captured at a desktop window and a phone's width, in both schemes.
  const viewerState = () => js("(() => { const v = document.querySelector('app-image-viewer'); if (!v) return null; const el = v.querySelector('.viewer') || v; const p = v.querySelector('.viewer-prev'); const n = v.querySelector('.viewer-next'); return { index: Number(el.dataset.index), count: Number(el.dataset.count), kind: el.dataset.kind, tag: (v.querySelector('.viewer-image') || {}).tagName || '', prevDisabled: p ? p.disabled : null, nextDisabled: n ? n.disabled : null, hasPrev: Boolean(p), hasNext: Boolean(n) }; })()");
  const openFirstMedia = async () => {
    await js("document.querySelector('.messages app-attachment .attachment-preview').click()");
    await waitFor("Boolean(document.querySelector('app-image-viewer .viewer-image'))", 10000);
    await pause(350);
  };
  await openFirstMedia();
  const atFirst = await viewerState();
  await shot('12d-media-first-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('12e-media-first-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);
  await key('ArrowRight');
  await pause(400);
  const afterKeyNext = await viewerState();
  await js("document.querySelector('app-image-viewer .viewer-prev').click()");
  await pause(400);
  const afterButtonPrev = await viewerState();
  const swipe = (dx) => js("(() => { const v = document.querySelector('app-image-viewer .viewer'); const r = v.getBoundingClientRect(); const x = Math.round(r.left + r.width / 2); const y = Math.round(r.top + r.height / 2); const fire = (t, cx) => v.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 41, pointerType: 'touch', isPrimary: true, clientX: cx, clientY: y, button: 0, buttons: t === 'pointerup' ? 0 : 1 })); fire('pointerdown', x); fire('pointermove', x + " + dx + "); fire('pointermove', x + " + dx + "); fire('pointerup', x + " + dx + "); return true; })()");
  await swipe(-120);
  await pause(400);
  const afterSwipeNext = await viewerState();
  await swipe(120);
  await pause(400);
  const afterSwipeBack = await viewerState();
  await js("document.querySelector('app-image-viewer .close-button').click()");
  await waitFor("!document.querySelector('app-image-viewer')", 5000);
  const mediaRow = '.bubble-row[data-id="FAKE-0011"]';
  await js("(() => { const b = document.querySelector(" + q(mediaRow + ' .attachment-preview') + "); if (b) b.scrollIntoView({ block: 'center' }); return true; })()");
  await pause(250);
  const touchPress = (t) => js("(() => { const b = document.querySelector(" + q(mediaRow + ' .attachment-preview') + "); const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent(" + JSON.stringify(t) + ", { bubbles: true, cancelable: true, pointerId: 21, pointerType: 'touch', isPrimary: true, button: 0, buttons: " + (t === 'pointerdown' ? 1 : 0) + ", clientX: r.left + 8, clientY: r.top + 8 })); return true; })()");
  await touchPress('pointerdown');
  await pause(700);
  await touchPress('pointerup');
  await waitFor("Boolean(document.querySelector(" + q(mediaRow + ' .message-menu') + "))", 10000);
  const mediaMenu = await js("(() => { const m = document.querySelector(" + q(mediaRow + ' .message-menu') + "); return m ? [...m.querySelectorAll('.message-action')].map((x) => x.getAttribute('aria-label')) : []; })()");
  await shot('12h-media-menu-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('12i-media-menu-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(250);
  smokeSaves.length = 0;
  await js("document.querySelector(" + q(mediaRow + ' .message-action[aria-label="Save"]') + ").click()");
  for (let i = 0; i < 40 && !smokeSaves.length; i += 1) await pause(100);
  const mediaSave = smokeSaves[0] || null;
  // The media menu and the viewer at a phone's width, in both schemes. The list's own open state is put back, so the
  // phone section below finds the drawer as it left it.
  await smokeStep('media at phone width');
  const listOpenBefore = await js("document.querySelector('app-root').listOpen");
  await js("(() => { const r = document.querySelector('app-root'); if (r.listOpen) r.closeDrawer(); return true; })()");
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 390', 5000);
  await pause(300);
  await shot('12j-media-menu-phone-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('12k-media-menu-phone-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(250);
  await escape();
  await pause(200);
  await openFirstMedia();
  await shot('12l-media-viewer-phone-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(400);
  await shot('12m-media-viewer-phone-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(250);
  await js("document.querySelector('app-image-viewer .close-button').click()");
  await waitFor("!document.querySelector('app-image-viewer')", 5000);
  await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride', {});
  await pause(200);
  await js("(() => { const r = document.querySelector('app-root'); if (r.listOpen !== " + listOpenBefore + ") r.listOpen = " + listOpenBefore + "; return true; })()");
  const mediaViewerChecks = {
    controls: Boolean(atFirst) && atFirst.hasPrev && atFirst.hasNext && atFirst.prevDisabled === true && atFirst.nextDisabled === false && atFirst.count === 2,
    keyNext: Boolean(afterKeyNext) && afterKeyNext.index === atFirst.index + 1 && afterKeyNext.tag === 'IMG',
    buttonPrev: Boolean(afterButtonPrev) && afterButtonPrev.index === afterKeyNext.index - 1,
    swipeNext: Boolean(afterSwipeNext) && afterSwipeNext.index === afterButtonPrev.index + 1,
    swipeBack: Boolean(afterSwipeBack) && afterSwipeBack.index === afterSwipeNext.index - 1,
    menu: mediaMenu.join('|') === 'Save|Reply in thread|React',
    saved: Boolean(mediaSave) && mediaSave.name === 'sunset.png' && mediaSave.mime === 'image/png' && mediaSave.bytes > 0,
  };
  report.mediaViewer = Object.values(mediaViewerChecks).every(Boolean);
  console.log('media viewer: ' + JSON.stringify({ checks: mediaViewerChecks, atFirst, afterKeyNext, afterButtonPrev, afterSwipeNext, afterSwipeBack, mediaMenu, mediaSave }));

  // Settings: the page reads what the server holds, writes a change back, and redraws when a change arrives on the
  // event stream from anywhere. Values are checked at the server, not from the page's own copy.
  const srv = process.env.SMOKE_SERVER_URL;
  const auth = { authorization: 'Bearer ' + process.env.SMOKE_TOKEN };
  const held = async () => (await (await fetch(srv + '/api/v1/settings', { headers: auth })).json()).values || {};
  const cdp = (method, params) => wc.debugger.sendCommand(method, params);
  const putSettings = (values) => fetch(srv + '/api/v1/settings', { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ values }) });

  // Edit is a small text control at the left of the row above the list (issue 137), and the new-conversation control sits
  // at the row's right end (issue 326). Edit shows a checkbox on every row; Group on two chats opens the compose sheet
  // with both people in it, and a named group conversation is created through the server, opened, and listed (issue
  // 326); then one chat is deleted, and only carrying the slider to the end deletes it: a press on the thumb and a
  // drag let go halfway both leave everything as it was. Values are checked at the server.
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  const editTheme = async (name) => {
    nativeTheme.themeSource = 'light';
    await pause(300);
    await shot(name + '-light.png');
    nativeTheme.themeSource = 'dark';
    await pause(300);
    await shot(name + '-dark.png');
    nativeTheme.themeSource = 'light';
  };
  const rowCheck = (name) => js("(() => { const r = [...document.querySelectorAll('.chat-row')].find((x) => x.querySelector('.chat-name').textContent === " + JSON.stringify(name) + "); r.querySelector('.chat-check').click(); return r.dataset.chat; })()");
  const editLayout = await js(`(() => {
    const row = document.querySelector('.sidebar .list-tools');
    const t = row && row.querySelector('.edit-toggle');
    if (!t) return null;
    const pad = parseFloat(getComputedStyle(row).paddingLeft);
    return {
      label: t.textContent.trim(), first: row.firstElementChild === t, inset: t.getBoundingClientRect().left - row.getBoundingClientRect().left - pad,
      gone: !document.querySelector('.edit-button') && !document.querySelector('.new-group-name') && !document.querySelector('.add-group-button') && !document.querySelector('.add-group'),
      newChat: (() => { const n = row.querySelector('.new-chat'); if (!n) return null; const nb = n.getBoundingClientRect(); const rb = row.getBoundingClientRect(); const tb = t.getBoundingClientRect(); return { right: Math.round(rb.right - parseFloat(getComputedStyle(row).paddingRight) - nb.right), sameLine: Math.abs((nb.top + nb.height / 2) - (tb.top + tb.height / 2)) <= 2, label: n.getAttribute('aria-label') }; })(),
      radius: getComputedStyle(t).borderTopLeftRadius,
    };
  })()`);
  await js("document.querySelector('.list-tools .edit-toggle').click()");
  await waitFor("document.querySelector('.list-tools .edit-toggle').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('.chat-row .chat-check').length === document.querySelectorAll('.chat-row').length");
  const activeBg = await js("getComputedStyle(document.querySelector('.list-tools .edit-toggle')).backgroundColor");
  const groupIds = [await rowCheck('Avery Quinn'), await rowCheck('+15555550142')];
  await waitFor("document.querySelector('.edit-count').textContent.trim() === '2 selected'");
  // Edit, select-all, the count and the three actions share one row.
  const editRowTops = await js("[...document.querySelectorAll('.list-tools.editing > *, .list-tools.editing .edit-actions > *')].map((el) => { const b = el.getBoundingClientRect(); return Math.round(b.top + b.height / 2); })");
  await editTheme('15-edit-mode');
  await js("document.querySelector('.edit-group').click()");
  await waitFor("Boolean(document.querySelector('app-compose .compose .compose-name'))");
  await pause(900);
  // The sheet sits on the sheet backdrop, centred in the window, holding both chosen people.
  const prompt = await js("(() => { const p = document.querySelector('app-compose .compose'); const b = p.getBoundingClientRect(); return { backdrop: p.parentElement.classList.contains('sheet-scrim') && getComputedStyle(p.parentElement).position === 'fixed', dx: Math.abs(b.left + b.width / 2 - window.innerWidth / 2), dy: Math.abs(b.top + b.height / 2 - window.innerHeight / 2), people: [...p.querySelectorAll('.compose-person')].map((x) => x.dataset.address) }; })()");
  await editTheme('16-group-compose');
  await js("(() => { const n = document.querySelector('app-compose .compose-name'); n.value = 'Smoke group'; n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  await js("document.querySelector('app-compose .compose-start').click()");
  await waitFor("!document.querySelector('app-compose') && document.querySelector('.list-tools .edit-toggle').getAttribute('aria-pressed') === 'false' && document.querySelector('.conv-head .chat-name')?.textContent === 'Smoke group'", 10000);
  const madeGroup = ((await (await fetch(srv + '/api/v1/chats', { headers: auth })).json()).chats || []).find((c) => c.name === 'Smoke group') || {};
  const grouped = madeGroup.isGroup === true && prompt.people.length === 2 && [...madeGroup.participants].sort().join() === [...prompt.people].sort().join() && Boolean(await js("Boolean(document.querySelector('.conv-head .conv-info'))"));
  await js("document.querySelector('.list-tools .edit-toggle').click()");
  await waitFor("document.querySelectorAll('.chat-row .chat-check').length > 0");
  const deleteId = await rowCheck('Weekend plans');
  await js("document.querySelector('.edit-delete').click()");
  await waitFor("Boolean(document.querySelector('.confirm-modal app-slide-confirm .slide-thumb'))");
  // The card rises on the sheet's own motion; the thumb is measured once it has settled.
  await pause(900);
  const modal = await js("({ title: document.querySelector('#confirm-title').textContent.trim(), what: document.querySelector('.confirm-what').textContent.trim(), backdrop: document.querySelector('.confirm-modal').parentElement.classList.contains('sheet-scrim'), button: Boolean(document.querySelector('.confirm-modal .confirm-delete, .confirm-modal .danger-button')) })");
  await editTheme('17-delete-confirm');
  const thumbBox = () => js("(() => { const t = document.querySelector('.confirm-modal .slide-thumb').getBoundingClientRect(); const k = document.querySelector('.confirm-modal .slide-track').getBoundingClientRect(); return { x: t.left + t.width / 2, y: t.top + t.height / 2, end: k.right - 2, start: k.left }; })()");
  const slideMouse = (type, x, y) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  const slideTo = async (fraction, release = true) => {
    const b = await thumbBox();
    const to = b.x + (b.end - b.x) * fraction;
    await slideMouse('mousePressed', b.x, b.y);
    for (let i = 1; i <= 8; i += 1) await slideMouse('mouseMoved', b.x + ((to - b.x) * i) / 8, b.y);
    if (release) await slideMouse('mouseReleased', to, b.y);
  };
  // A press alone is not a slide.
  const pressAt = await thumbBox();
  await slideMouse('mousePressed', pressAt.x, pressAt.y);
  await slideMouse('mouseReleased', pressAt.x, pressAt.y);
  await pause(400);
  const afterPress = { open: await js("Boolean(document.querySelector('.confirm-modal'))"), hidden: (await held())['chats.hidden'] || [] };
  // Let go halfway and the thumb returns to the start; the delete has not happened.
  await slideTo(0.5, false);
  await pause(150);
  await shot('17c-delete-sliding.png');
  const b2 = await thumbBox();
  await slideMouse('mouseReleased', b2.x, b2.y);
  await pause(500);
  const afterHalf = { open: await js("Boolean(document.querySelector('.confirm-modal'))"), value: await js("document.querySelector('.confirm-modal .slide-thumb').getAttribute('aria-valuenow')"), hidden: (await held())['chats.hidden'] || [] };
  // Carried to the end, it deletes.
  await slideTo(1);
  await waitFor("!document.querySelector('.confirm-modal')", 10000);
  const t2 = Date.now();
  let deletedHeld = await held();
  while (!(deletedHeld['chats.hidden'] || []).includes(deleteId) && Date.now() - t2 < 10000) { await pause(200); deletedHeld = await held(); }
  const leftNames = await js('JSON.stringify(' + rowNames + ')');
  const editChecks = {
    layout: Boolean(editLayout) && editLayout.label === 'Edit' && editLayout.first && Math.abs(editLayout.inset) < 1 && editLayout.gone && parseFloat(editLayout.radius) > 0,
    active: activeBg !== 'rgba(0, 0, 0, 0)' && activeBg !== 'transparent',
    oneRow: editRowTops.length >= 5 && Math.max(...editRowTops) - Math.min(...editRowTops) <= 2,
    prompt: prompt.backdrop && prompt.dx < 2 && prompt.dy < 2,
    newChat: Boolean(editLayout && editLayout.newChat) && Math.abs(editLayout.newChat.right) < 1 && editLayout.newChat.sameLine && editLayout.newChat.label === 'New conversation',
    grouped,
    modal: modal.title === 'Are you sure?' && modal.what === 'Delete 1 conversation?' && modal.backdrop && !modal.button,
    pressIsNotSlide: afterPress.open && !afterPress.hidden.includes(deleteId),
    halfReturns: afterHalf.open && afterHalf.value === '0' && !afterHalf.hidden.includes(deleteId),
    deleted: (deletedHeld['chats.hidden'] || []).includes(deleteId) && !JSON.parse(leftNames).includes('Weekend plans'),
  };
  report.editMode = Object.values(editChecks).every(Boolean);
  console.log('edit mode: ' + JSON.stringify({ checks: editChecks, editLayout, activeBg, editRowTops, prompt, groupIds, madeGroup, deleteId, modal, afterPress, afterHalf, leftNames }));
  // The smoke's own changes go back, so every later step sees the three chats ungrouped. The page's own delete write
  // has to have answered first: an answer is taken for the keys it wrote (settingsAfterWrite), so one landing after the
  // reset would draw the deleted chat as hidden again.
  await waitFor("document.querySelector('app-root').settingsBusy === false", 10000);
  const reset = await putSettings({ 'chats.hidden': madeGroup.id ? [madeGroup.id] : [] });
  if (!reset.ok) throw new Error('the server refused the chat arrangement reset: ' + reset.status);
  try {
    // Only the list's rows count: the conversation header draws a .chat-name too, and the group may still be the one open.
    await waitFor("document.querySelectorAll('.chat-row').length >= 3 && ![...document.querySelectorAll('.chat-row .chat-name')].some((n) => n.textContent === 'Smoke group')", 10000);
  } catch (e) {
    const page = await js("(() => { const s = document.querySelector('app-root').settings; return { hidden: s['chats.hidden'], rows: document.querySelectorAll('.chat-row').length, busy: document.querySelector('app-root').settingsBusy }; })()");
    console.error('chat arrangement reset: ' + JSON.stringify({ page, held: await held() }));
    throw e;
  }
  // Starting the group left it as the conversation open, and it holds no messages; every later step reads a
  // conversation's messages, so the first listed conversation is opened again, as it was before this step.
  // Opened as the boot opens it, with the list still showing, so the phone-width steps later find the drawer open.
  await js("(() => { const root = document.querySelector('app-root'); const id = document.querySelector('.chat-row')?.dataset.chat; if (id) { root.open(id); root.listOpen = true; } return id; })()");
  await waitFor("document.querySelectorAll('.messages .bubble-row').length > 2", 10000);

  // A group renamed (issue 439). The fake engine's group holds Sam naming it, which the server reads from the store: the
  // conversation draws it as a quiet centred line naming who did it, never an empty message. A rename made here, through
  // a group's details, is the same line from You, the list row and the header take the new name at once, and the list
  // preview says the same; removing the name is a line too. A rename is the group's newest message and moves it to the
  // top of the list, so the renames are made on a group of the smoke's own, hidden afterwards as the edit step's is, and
  // every later step finds the list in the order it had.
  {
    await smokeStep('group rename');
    const rnQuote = (n) => '\u201c' + n + '\u201d';
    const rnOpen = async (id) => {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(id) + ") + '\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(id) + " && Boolean(document.querySelector('.messages'))", 15000);
    };
    const rnLine = (text) => js("(() => { const r = [...document.querySelectorAll('.messages .bubble-row.event')].find((x) => x.textContent.trim() === " + JSON.stringify(text) + "); return r ? { id: r.dataset.id, bubble: Boolean(r.querySelector('.bubble')) } : null; })()");
    const rnSettle = async (expr, ms = 15000) => { try { await waitFor(expr, ms); return true; } catch { return false; } };
    const rnRename = async (name) => {
      const want = name ? 'You named the conversation ' + rnQuote(name) : 'You removed the name from the conversation';
      await js("document.querySelector('.conv-head .conv-info').click()");
      await waitFor("Boolean(document.querySelector('app-group-info .group-info-name'))");
      await js("(() => { const n = document.querySelector('app-group-info .group-info-name'); n.value = " + JSON.stringify(name) + "; n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
      await waitFor("Boolean(document.querySelector('app-group-info .group-info-rename')) && !document.querySelector('app-group-info .group-info-rename').disabled");
      await js("document.querySelector('app-group-info .group-info-rename').click()");
      const drawn = await rnSettle("[...document.querySelectorAll('.messages .bubble-row.event')].some((x) => x.textContent.trim() === " + JSON.stringify(want) + ")");
      await js("document.querySelector('app-group-info .confirm-actions .button.primary').click()");
      await waitFor("!document.querySelector('app-group-info .group-info-person')");
      return { want, drawn };
    };
    const rnRowIs = (id, title, preview) => "(() => { const r = document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(id) + ") + '\"]'); return Boolean(r) && " + (title === null ? 'true' : "r.querySelector('.chat-name').textContent === " + JSON.stringify(title)) + " && (r.querySelector('.chat-preview') || {}).textContent === " + JSON.stringify(preview) + "; })()";
    const rnBefore = await js('JSON.stringify(' + rowNames + ')');
    await rnOpen('2');
    const rnIncoming = await rnLine('Sam Rivera named the conversation ' + rnQuote('Weekend plans'));
    const rnEmpty = await js("[...document.querySelectorAll('.messages .bubble-row')].filter((r) => !r.classList.contains('event') && !r.textContent.trim()).length");
    const rnMade = await (await fetch(srv + '/api/v1/chats', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ addresses: ['jordan@example.com', 'priya@example.com'], name: 'Smoke rename group' }) })).json();
    const rnId = String(rnMade.id || '');
    await waitFor("Boolean(document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(rnId) + ") + '\"]'))", 10000);
    await rnOpen(rnId);
    const RN_NAME = 'Smoke renamed group';
    const rnMine = await rnRename(RN_NAME);
    const rnListed = await rnSettle(rnRowIs(rnId, RN_NAME, rnMine.want), 10000);
    const rnHead = await js("(document.querySelector('.conv-head .chat-name') || {}).textContent || ''");
    const rnMineLine = await rnLine(rnMine.want);
    await shot('03e-group-rename.png');
    const rnCleared = await rnRename('');
    const rnClearedListed = await rnSettle(rnRowIs(rnId, null, rnCleared.want), 10000);
    // The smoke's group goes, as the edit step's does, and the list is in the order it had.
    await waitFor("document.querySelector('app-root').settingsBusy === false", 10000);
    const rnHidden = (await held())['chats.hidden'] || [];
    const rnReset = await putSettings({ 'chats.hidden': [...new Set([...rnHidden, rnId])] });
    if (!rnReset.ok) throw new Error('the server refused hiding the rename group: ' + rnReset.status);
    const rnGone = await rnSettle("!document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(rnId) + ") + '\"]') && JSON.stringify(" + rowNames + ") === " + JSON.stringify(rnBefore), 10000);
    await js("(() => { const root = document.querySelector('app-root'); const id = document.querySelector('.chat-row')?.dataset.chat; if (id) { root.open(id); root.listOpen = true; } return id; })()");
    await waitFor("document.querySelectorAll('.messages .bubble-row').length > 2", 10000);
    const rnChecks = {
      incomingLine: Boolean(rnIncoming) && !rnIncoming.bubble,
      noEmptyMessage: rnEmpty === 0,
      mineLine: rnMine.drawn && Boolean(rnMineLine) && !rnMineLine.bubble,
      listTitleAndPreview: rnListed,
      header: rnHead === RN_NAME,
      removedLine: rnCleared.drawn && rnClearedListed,
      orderKept: rnGone,
    };
    report.groupRename = Object.values(rnChecks).every(Boolean);
    console.log('group rename: ' + JSON.stringify({ checks: rnChecks, rnIncoming, rnEmpty, rnId, rnMine, rnHead, rnMineLine, rnCleared, rnBefore }));
  }

  // A group's people changing (issue 456). The fake engine's group holds Sam adding Riley and Riley leaving, which the
  // server reads from the store: the conversation draws each as a quiet centred line naming who did it and whom, never
  // an empty message. A person added or removed here, through a group's details, is the same line from You, and the
  // details and the list preview follow at once. A change is the group's newest message and moves it to the top of the
  // list, so the changes are made on a group of the smoke's own, hidden afterwards as the edit step's is, and every later
  // step finds the list in the order it had.
  {
    await smokeStep('group members');
    const MB_PERSON = 'riley@example.com';
    const mbOpen = async (id) => {
      await js("(() => { document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(id) + ") + '\"]').click(); return true; })()");
      await waitFor("String(document.querySelector('app-root').openChatId) === " + JSON.stringify(id) + " && Boolean(document.querySelector('.messages'))", 15000);
    };
    const mbLine = (text) => js("(() => { const r = [...document.querySelectorAll('.messages .bubble-row.event')].find((x) => x.textContent.trim() === " + JSON.stringify(text) + "); return r ? { id: r.dataset.id, bubble: Boolean(r.querySelector('.bubble')) } : null; })()");
    const mbSettle = async (expr, ms = 15000) => { try { await waitFor(expr, ms); return true; } catch { return false; } };
    const mbLined = (text) => "[...document.querySelectorAll('.messages .bubble-row.event')].some((x) => x.textContent.trim() === " + JSON.stringify(text) + ")";
    const mbListed = (address) => "Boolean(document.querySelector('app-group-info .group-info-person[data-address=\"' + CSS.escape(" + JSON.stringify(address) + ") + '\"]'))";
    const mbPreview = (id, preview) => "(() => { const r = document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(id) + ") + '\"]'); return Boolean(r) && (r.querySelector('.chat-preview') || {}).textContent === " + JSON.stringify(preview) + "; })()";
    const mbBefore = await js('JSON.stringify(' + rowNames + ')');
    await mbOpen('2');
    const mbAdded = await mbLine('Sam Rivera added riley@example.com to the conversation');
    const mbLeft = await mbLine('riley@example.com left the conversation');
    const mbEmpty = await js("[...document.querySelectorAll('.messages .bubble-row')].filter((r) => !r.classList.contains('event') && !r.textContent.trim()).length");
    const mbMade = await (await fetch(srv + '/api/v1/chats', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ addresses: ['jordan@example.com', 'priya@example.com'], name: 'Smoke members group' }) })).json();
    const mbId = String(mbMade.id || '');
    await waitFor("Boolean(document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(mbId) + ") + '\"]'))", 10000);
    await mbOpen(mbId);
    await js("document.querySelector('.conv-head .conv-info').click()");
    await waitFor("Boolean(document.querySelector('app-group-info .group-info-add'))");
    // Added from here: the line from You, the person in the details and the list preview, at once.
    const MB_ADD = 'You added ' + MB_PERSON + ' to the conversation';
    await js("(() => { const n = document.querySelector('app-group-info .group-info-add'); n.value = " + JSON.stringify(MB_PERSON) + "; n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
    await waitFor("Boolean(document.querySelector('app-group-info .group-info-add-button')) && !document.querySelector('app-group-info .group-info-add-button').disabled");
    await js("document.querySelector('app-group-info .group-info-add-button').click()");
    const mbAddDrawn = await mbSettle(mbLined(MB_ADD));
    const mbAddPerson = await mbSettle(mbListed(MB_PERSON), 10000);
    const mbAddPreview = await mbSettle(mbPreview(mbId, MB_ADD), 10000);
    const mbMineLine = await mbLine(MB_ADD);
    await shot('03e-group-members.png');
    // Removed from here: the same, and the person leaves the details.
    const MB_REMOVE = 'You removed ' + MB_PERSON + ' from the conversation';
    await js("document.querySelector('app-group-info .group-info-person[data-address=\"' + CSS.escape(" + JSON.stringify(MB_PERSON) + ") + '\"] .group-info-remove').click()");
    const mbRemoveDrawn = await mbSettle(mbLined(MB_REMOVE));
    const mbRemovePerson = await mbSettle('!' + mbListed(MB_PERSON), 10000);
    const mbRemovePreview = await mbSettle(mbPreview(mbId, MB_REMOVE), 10000);
    // What the page shows once the removal has settled, so a red check says which part failed and why.
    const mbRemoved = { drawn: mbRemoveDrawn, person: mbRemovePerson, preview: mbRemovePreview, ...(await js("(() => { const r = document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(mbId) + ") + '\"]'); return { lines: [...document.querySelectorAll('.messages .bubble-row.event')].map((x) => x.textContent.trim()), listed: r ? (r.querySelector('.chat-preview') || {}).textContent : null, problem: (document.querySelector('app-group-info .compose-problem') || {}).textContent || null }; })()")) };
    await js("document.querySelector('app-group-info .confirm-actions .button.primary').click()");
    await waitFor("!document.querySelector('app-group-info .group-info-person')");
    // The smoke's group goes, as the edit step's does, and the list is in the order it had.
    await waitFor("document.querySelector('app-root').settingsBusy === false", 10000);
    const mbHidden = (await held())['chats.hidden'] || [];
    const mbReset = await putSettings({ 'chats.hidden': [...new Set([...mbHidden, mbId])] });
    if (!mbReset.ok) throw new Error('the server refused hiding the members group: ' + mbReset.status);
    const mbGone = await mbSettle("!document.querySelector('.chat-row[data-chat=\"' + CSS.escape(" + JSON.stringify(mbId) + ") + '\"]') && JSON.stringify(" + rowNames + ") === " + JSON.stringify(mbBefore), 10000);
    await js("(() => { const root = document.querySelector('app-root'); const id = document.querySelector('.chat-row')?.dataset.chat; if (id) { root.open(id); root.listOpen = true; } return id; })()");
    await waitFor("document.querySelectorAll('.messages .bubble-row').length > 2", 10000);
    const mbChecks = {
      incomingLines: Boolean(mbAdded) && !mbAdded.bubble && Boolean(mbLeft) && !mbLeft.bubble,
      noEmptyMessage: mbEmpty === 0,
      addedHere: mbAddDrawn && Boolean(mbMineLine) && !mbMineLine.bubble && mbAddPerson && mbAddPreview,
      removedHere: mbRemoveDrawn && mbRemovePerson && mbRemovePreview,
      orderKept: mbGone,
    };
    report.groupMembers = Object.values(mbChecks).every(Boolean);
    console.log('group members: ' + JSON.stringify({ checks: mbChecks, mbAdded, mbLeft, mbEmpty, mbId, mbMineLine, mbBefore, mbRemoved }));
  }

  // The Edit control stays one line (it replaced Add group, which issue 122 held to this): at the smallest window the
  // shell allows and at every text size from 50% to 300%, its label renders as one line, in full. The line count is
  // read from the label's own text boxes and checked against the control's height, so a wrap fails here on whichever
  // platform drew it.
  const [minW, minH] = w.getMinimumSize();
  await cdp('Emulation.setDeviceMetricsOverride', { width: minW, height: minH, deviceScaleFactor: 1, mobile: false });
  const editLine = () => js(`(() => {
    const b = document.querySelector('.list-tools .edit-toggle');
    if (!b) return null;
    const s = getComputedStyle(b);
    const size = parseFloat(s.fontSize);
    const line = parseFloat(s.lineHeight) || size * 1.2;
    const inner = b.getBoundingClientRect().height - ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((n, k) => n + (parseFloat(s[k]) || 0), 0);
    const range = document.createRange();
    range.selectNodeContents(b);
    const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
    return { size, line, inner, lines, full: b.scrollWidth <= b.clientWidth, label: b.textContent.trim(), wide: window.innerWidth };
  })()`);
  const editSizes = {};
  const labelPx = "parseFloat(getComputedStyle(document.querySelector('.list-tools .edit-toggle')).fontSize)";
  const plainLabel = await js(labelPx);
  for (const scale of [50, 100, 200, 300]) {
    const scaleSet = await putSettings({ 'appearance.textScale': scale });
    if (!scaleSet.ok) throw new Error('the server refused the text size write: ' + scaleSet.status);
    await waitFor('Math.abs(' + labelPx + ' - ' + (plainLabel * scale / 100) + ') < 0.6', 10000);
    await pause(200);
    editSizes[scale] = await editLine();
    if (scale !== 50) await shot('10-edit-row-' + scale + '.png');
  }
  await putSettings({ 'appearance.textScale': 100 });
  await waitFor('Math.abs(' + labelPx + ' - ' + plainLabel + ') < 0.6', 10000);
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  report.editLine = Object.values(editSizes).every((m) => m && m.lines === 1 && m.inner < m.line * 1.5 && m.label === 'Edit' && m.full && m.wide === minW);
  console.log('edit line: ' + JSON.stringify({ minW, minH, sizes: editSizes }));

  // The press states (issue 140), drawn on real controls in both schemes: the send button and a text button are each
  // put through pending, success and failure by the kit itself, with the hold token stretched so each capture shows
  // the state it names. The page's own module is imported, so this is the same press the app runs.
  const pressStates = {};
  await js("document.documentElement.style.setProperty('--motion-press-hold', '60s'); true");
  await js("import('../kit/press.js').then((m) => { window.__press = m; return true; })");
  const pressAll = (outcome) => js('(() => { const settle = ' + JSON.stringify(outcome) + '; window.__settle = []; for (const sel of ["app-composer button.send", ".edit-toggle"]) { const b = document.querySelector(sel); window.__press.runPress(b, () => new Promise((ok, no) => window.__settle.push(() => (settle === "failure" ? no(new Error("synthetic")) : ok(true))))); } return true; })()');
  // Motion is asked for explicitly: a runner whose platform has animations switched off (the Windows one) otherwise
  // reports reduced motion, and every state would rightly draw still.
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const readPress = () => js("[...document.querySelectorAll('app-composer button.send, .edit-toggle')].map((b) => { const a = getComputedStyle(b, '::after'); return { state: b.dataset.press || 'idle', busy: b.getAttribute('aria-busy'), content: a.content, animation: a.animationName }; })");
  for (const scheme of ['light', 'dark']) {
    nativeTheme.themeSource = scheme;
    await waitFor('document.documentElement.dataset.scheme === ' + JSON.stringify(scheme), 10000);
    await pressAll('success');
    await pause(150);
    const pending = await readPress();
    await shot('13-press-pending-' + scheme + '.png');
    await js('window.__settle.forEach((s) => s()); true');
    await pause(250);
    const success = await readPress();
    await shot('13b-press-success-' + scheme + '.png');
    await pressAll('failure');
    await js('window.__settle.forEach((s) => s()); true');
    await pause(250);
    const failure = await readPress();
    await shot('13c-press-failure-' + scheme + '.png');
    pressStates[scheme] = { pending, success, failure };
  }
  // Reduced motion: still pending, still busy, and nothing turns.
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await pressAll('success');
  await pause(150);
  const pressReduced = await readPress();
  await js('window.__settle.forEach((s) => s()); true');
  await cdp('Emulation.setEmulatedMedia', { media: '', features: [] });
  await js("document.documentElement.style.removeProperty('--motion-press-hold'); for (const b of document.querySelectorAll('[data-press]')) { delete b.dataset.press; b.removeAttribute('aria-busy'); b.removeAttribute('aria-disabled'); } true");
  nativeTheme.themeSource = 'light';
  const every = (list, check) => Array.isArray(list) && list.length === 2 && list.every(check);
  report.pressStates = ['light', 'dark'].every((s) => {
    const p = pressStates[s];
    return every(p.pending, (b) => b.state === 'pending' && b.busy === 'true' && b.animation === 'spin')
      && every(p.success, (b) => b.state === 'success' && b.busy === null && b.content.includes('\u2713'))
      && every(p.failure, (b) => b.state === 'failure' && b.busy === null && b.content.includes('!'));
  }) && every(pressReduced, (b) => b.state === 'pending' && b.busy === 'true' && b.animation === 'none');
  console.log('press states: ' + JSON.stringify({ states: pressStates, reduced: pressReduced }));

  // Resizing keeps your place (issue 142). The conversation and the chat list are scrolled back, text is typed in the
  // composer with the caret inside it, and then the window is resized several times and the text size changed: each
  // view must still show the same message or row at the same height, and the composer the same text and caret. The
  // list is made long enough to scroll with group conversations made for it, which are hidden afterwards.
  const keptBefore = await held();
  const smokeGroups = [];
  for (let i = 0; i < 12; i += 1) {
    const made = await fetch(srv + '/api/v1/chats', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ addresses: ['+1555555' + String(2000 + i * 2), '+1555555' + String(2001 + i * 2)], name: 'Scroll group ' + (i + 1) }) });
    if (!made.ok) throw new Error('the server refused a scroll group: ' + made.status);
    smokeGroups.push((await made.json()).id);
  }
  await putSettings({ 'appearance.textScale': 200 });
  await waitFor("document.querySelectorAll('.chat-row').length >= 15 && document.documentElement.style.getPropertyValue('--font-size-md') !== ''", 10000);
  await pause(400);
  const COMPOSED = 'Kept through\nevery resize';
  const place = () => js(`(() => {
    const at = (view, sel, key) => {
      const top = view.getBoundingClientRect().top;
      const rows = [...view.querySelectorAll(sel)];
      const first = rows.find((r) => r.getBoundingClientRect().bottom - top > 0);
      return first ? { key: first.dataset[key], offset: Math.round(first.getBoundingClientRect().top - top), scrollTop: Math.round(view.scrollTop), room: view.scrollHeight - view.clientHeight } : null;
    };
    const t = document.querySelector('app-composer textarea');
    return {
      conversation: at(document.querySelector('.messages'), '.bubble-row', 'id'),
      list: at(document.querySelector('app-chat-list'), '.chat-row', 'chat'),
      open: document.querySelector('app-root').openChatId,
      text: t.value, caret: t.selectionStart, caretEnd: t.selectionEnd, fieldHidden: t.scrollHeight - t.clientHeight, fieldScrolls: getComputedStyle(t).overflowY === 'auto',
      width: window.innerWidth, height: window.innerHeight,
    };
  })()`);
  await js(`(() => {
    const m = document.querySelector('.messages');
    const rows = [...m.querySelectorAll('.bubble-row')];
    const row = rows[Math.min(2, rows.length - 1)];
    // The person's wheel first: a view at its end leaves it only for the person (core/kit/scroll.js).
    m.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    m.scrollTop = row.getBoundingClientRect().top - m.getBoundingClientRect().top + m.scrollTop - 7;
    const l = document.querySelector('app-chat-list');
    const room = l.scrollHeight - l.clientHeight;
    const targets = [...l.querySelectorAll('.chat-row')].map((c) => c.getBoundingClientRect().top - l.getBoundingClientRect().top + l.scrollTop - 9);
    l.scrollTop = targets.find((y) => y > 0 && y < room - 20) ?? Math.round(room / 2);
    const t = document.querySelector('app-composer textarea');
    t.value = ${JSON.stringify(COMPOSED)};
    t.dispatchEvent(new Event('input', { bubbles: true }));
    t.focus();
    t.setSelectionRange(5, 15);
    return true;
  })()`);
  await pause(300);
  const start = await place();
  const steps = [];
  for (const [width, height] of [[900, 540], [760, 500], [1040, 560], [820, 520]]) {
    w.setSize(width, height);
    await pause(500);
    steps.push({ step: width + 'x' + height, ...(await place()) });
  }
  // Text sizes at or above the one the views were scrolled at, so neither view is ever too short to hold its place.
  for (const scale of [300, 200]) {
    await putSettings({ 'appearance.textScale': scale });
    await pause(700);
    steps.push({ step: scale + '%', ...(await place()) });
  }
  await shot('14-resize-kept.png');
  const same = (a, b) => Boolean(a && b) && a.key === b.key && Math.abs(a.offset - b.offset) <= 2;
  const resizeChecks = {
    scrolledBack: Boolean(start.conversation) && start.conversation.scrollTop > 0 && start.conversation.room - start.conversation.scrollTop > 100 && Boolean(start.list) && start.list.scrollTop > 0,
    conversation: steps.every((s) => same(s.conversation, start.conversation)),
    list: steps.every((s) => same(s.list, start.list)),
    open: steps.every((s) => s.open === start.open),
    composer: steps.every((s) => s.text === COMPOSED && s.caret === 5 && s.caretEnd === 15 && (s.fieldHidden <= 0 || s.fieldScrolls)),
    resized: new Set(steps.map((s) => s.width)).size >= 3,
  };
  report.resizeKeeps = Object.values(resizeChecks).every(Boolean);
  console.log('resize keeps: ' + JSON.stringify({ checks: resizeChecks, start, steps }));

  // The divider between the chats list and the conversation resizes both panes (issue 215). The pointer drags the seam
  // across its whole range and far past both ends: the chats list stops at CHATS_MIN and the conversation stops at
  // CONVERSATION_MIN, so neither pane is ever dragged to nothing. A resize moves neither pane's place: the conversation,
  // at its end, keeps its bottom message, and the chat list keeps its top row, both within 2px, the tolerance the resize
  // check above uses. A double click and the Home key reset the divider to the default, and the width a person chose is
  // held on the server and read back when the app opens afresh (its own boot reads the settings again, a restart with no
  // page load, which issue 142's rule keeps from happening).
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  w.setSize(1100, 720);
  await pause(500);
  const dividerState = () => js("(() => { const d = document.querySelector('.conv-divider'); const s = document.querySelector('.shell'); if (!d || !s) return null; const dr = d.getBoundingClientRect(); const list = document.querySelector('.sidebar').getBoundingClientRect(); const conv = document.querySelector('.main').getBoundingClientRect(); return { x: dr.left + dr.width / 2, y: dr.top + dr.height / 2, viewport: window.innerWidth, chatW: Math.round(list.width), convW: Math.round(conv.width), role: d.getAttribute('role'), label: d.getAttribute('aria-label'), orientation: d.getAttribute('aria-orientation'), tabindex: d.getAttribute('tabindex'), cursor: getComputedStyle(d).cursor, valueNow: Number(d.getAttribute('aria-valuenow')), valueMin: Number(d.getAttribute('aria-valuemin')), valueMax: Number(d.getAttribute('aria-valuemax')) }; })()");
  const dividerPlace = () => js("(() => { const m = document.querySelector('.messages'); const rows = [...m.querySelectorAll('.bubble-row')]; const last = rows[rows.length - 1]; const l = document.querySelector('app-chat-list'); const ltop = l.getBoundingClientRect().top; const first = [...l.querySelectorAll('.chat-row')].find((r) => r.getBoundingClientRect().bottom - ltop > 0); return { bottom: last ? { id: last.dataset.id, gap: Math.round(m.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom) } : null, listTop: first ? { chat: first.dataset.chat, offset: Math.round(first.getBoundingClientRect().top - ltop) } : null }; })()");
  // Every step below is read once the width it asked for has LANDED, never after a fixed pause or the first change of the
  // divider's value (issue 382). Each width write is optimistic and comes back twice, as the write's answer and as a
  // settings.changed event, and either can land after the next step has started: on a Windows runner (run 38678597263)
  // the drag's chosen width read 320 while the stored and reopened width was 480. A step has landed when the server
  // holds the width it asked for, the page's last delivered settings.changed carries that width (events arrive in
  // order, so no older width can follow it), the page's own write has answered, and the divider shows it. A step that
  // has not landed in 20 s is named in the log with what it saw and how long it waited.
  const storedOf = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const widthSeenFrom = storedOf((await held())['chats.width']);
  await js("(() => { const root = document.querySelector('app-root'); root.widthSeen = []; root.onEvent = (ev) => { const v = ev && ev.name === 'settings.changed' && ev.data && ev.data.values; if (v && Object.hasOwn(v, 'chats.width')) root.widthSeen.push(v['chats.width']); return Object.getPrototypeOf(root).onEvent.call(root, ev); }; return true; })()");
  const dividerSteps = [];
  const settleDivider = async (step, { shown, stored, before }) => {
    const t0 = Date.now();
    let seen;
    let landed;
    for (;;) {
      const page = await js("(() => { const root = document.querySelector('app-root'); const seen = root.widthSeen; return { valueNow: Number(document.querySelector('.conv-divider').getAttribute('aria-valuenow')), busy: root.settingsBusy, delivered: seen.length ? seen[seen.length - 1] : undefined }; })()");
      seen = { valueNow: page.valueNow, busy: page.busy, delivered: page.delivered === undefined ? widthSeenFrom : storedOf(page.delivered), held: storedOf((await held())['chats.width']) };
      landed = seen.valueNow === shown && seen.held === stored && seen.delivered === stored && seen.busy === false;
      if (landed || Date.now() - t0 > 20000) break;
      await pause(100);
    }
    const out = { step, landed, waitedMs: Date.now() - t0, before, shown, stored, seen };
    dividerSteps.push(out);
    if (!landed) console.log('divider resize: step ' + step + ' did not land in ' + out.waitedMs + ' ms: ' + JSON.stringify(out));
    return out;
  };
  // The drag's committed width is the one it drew at its last move, which the release writes: the width it started at
  // plus the pointer's travel, held between the divider's own bounds.
  const dragDivider = async (step, dx) => {
    const at = await dividerState();
    const committed = Math.min(at.valueMax, Math.max(at.valueMin, at.valueNow + dx));
    const x0 = Math.round(at.x), y0 = Math.round(at.y);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 5; i += 1) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x0 + (dx * i) / 5), y: y0, button: 'left', buttons: 1 });
      await pause(40);
    }
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(x0 + dx), y: y0, button: 'left', buttons: 0, clickCount: 1 });
    await settleDivider(step, { shown: committed, stored: committed, before: at.valueNow });
  };
  // A key lands the same way: an arrow stores the stepped width, and Home stores none, so the default is drawn.
  const keyDivider = async (key, { shown, stored }) => {
    const before = Number(await js("document.querySelector('.conv-divider').getAttribute('aria-valuenow')"));
    await js("(() => { const d = document.querySelector('.conv-divider'); d.focus(); d.dispatchEvent(new KeyboardEvent('keydown', { key: " + JSON.stringify(key) + ", bubbles: true, cancelable: true })); return true; })()");
    await settleDivider('key ' + key, { shown, stored, before });
  };
  // The conversation is left at its end (what was at the bottom stays there) and the list scrolled back, so each pane's
  // anchor has something to hold across every drag below.
  await js("(() => { const m = document.querySelector('.messages'); m.scrollTop = m.scrollHeight; const l = document.querySelector('app-chat-list'); l.scrollTop = Math.round((l.scrollHeight - l.clientHeight) / 2); return true; })()");
  await pause(400);
  const dividerStart = await dividerState();
  const placeStart = await dividerPlace();
  const movedApart = (a, b) => Boolean(a && b) && a.chatW !== b.chatW;
  const sameBottom = (a, b) => Boolean(a && b) && a.id === b.id && Math.abs(a.gap - b.gap) <= 2;
  const sameListTop = (a, b) => Boolean(a && b) && a.chat === b.chat && Math.abs(a.offset - b.offset) <= 2;
  await dragDivider('drag to the chats minimum', -2000);
  const dividerLeft = await dividerState();
  const placeLeft = await dividerPlace();
  await shot('17-divider-min-light.png');
  await dragDivider('drag to the conversation minimum', 2000);
  const dividerRight = await dividerState();
  const placeRight = await dividerPlace();
  await shot('17-divider-wide-light.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('17-divider-wide-dark.png');
  await dragDivider('drag to the chats minimum, dark', -2000);
  await shot('17-divider-min-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(300);
  // Reset by double click, a step and a reset by key, then a chosen width to reopen on.
  const beforeDbl = (await dividerState()).valueNow;
  await js("(() => { const d = document.querySelector('.conv-divider'); d.focus(); d.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); return true; })()");
  await settleDivider('double click', { shown: CHATS_DEFAULT, stored: null, before: beforeDbl });
  const dividerDbl = await dividerState();
  await keyDivider('ArrowRight', { shown: CHATS_DEFAULT + KEY_STEP, stored: CHATS_DEFAULT + KEY_STEP });
  const dividerStep = await dividerState();
  await keyDivider('Home', { shown: CHATS_DEFAULT, stored: null });
  const dividerHome = await dividerState();
  await dragDivider('drag to a chosen width', 160);
  const dividerChosen = await dividerState();
  const placeChosen = await dividerPlace();
  // A width change must not leave the composer short (issue 139): its field watches its own width, so a three-line draft
  // over the new width grows the box and hides nothing behind a bar.
  const composerEmpty = await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); return t.offsetHeight; })()");
  const composerThree = await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = 'one\\ntwo\\nthree'; t.dispatchEvent(new Event('input', { bubbles: true })); return { h: t.offsetHeight, hidden: t.scrollHeight - t.clientHeight }; })()");
  await pause(200);
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  const storedWidth = async () => Number((await held())['chats.width']);
  let persistedWidth = await storedWidth();
  for (let i = 0; i < 25 && persistedWidth !== dividerChosen.chatW; i += 1) { await pause(100); persistedWidth = await storedWidth(); }
  // Reopen: the page's own boot reads the settings from the server again, the way a restart does, so the chosen width
  // must come back with no page load (issue 142's rule keeps the page from being built again from nothing).
  await js("(async () => { const root = document.querySelector('app-root'); const token = await root.bridge('storage.get', { key: 'server.token' }); await root.start(root.serverUrl, token); return true; })()");
  await waitFor("document.querySelector('app-root')?.dataset.state === 'ready' && document.querySelectorAll('.bubble-row').length > 0", 20000);
  await pause(500);
  const dividerReopened = await dividerState();
  const dividerChecks = {
    separator: dividerStart.role === 'separator' && /resize/i.test(dividerStart.label || '') && dividerStart.orientation === 'vertical' && dividerStart.tabindex === '0' && dividerStart.cursor === 'col-resize',
    // The divider reports the width and the two bounds it holds to, so a screen reader can read the separator.
    values: Number.isFinite(dividerStart.valueNow) && dividerStart.valueMin === CHATS_MIN && dividerStart.valueMax === dividerStart.viewport - CONVERSATION_MIN && dividerStart.valueNow === dividerStart.chatW,
    chatsMinimum: dividerLeft.chatW === CHATS_MIN && dividerLeft.chatW === dividerLeft.valueMin && dividerLeft.convW >= CONVERSATION_MIN,
    conversationMinimum: dividerRight.convW === CONVERSATION_MIN && dividerRight.chatW === dividerRight.valueMax && dividerRight.chatW >= CHATS_MIN,
    keepsPlace: [placeLeft, placeRight, placeChosen].every((p) => sameBottom(p.bottom, placeStart.bottom) && sameListTop(p.listTop, placeStart.listTop)),
    moved: movedApart(dividerStart, dividerLeft) && movedApart(dividerLeft, dividerRight),
    doubleClickResets: dividerDbl.chatW === CHATS_DEFAULT && dividerDbl.valueNow === CHATS_DEFAULT,
    keyResets: dividerHome.chatW === CHATS_DEFAULT,
    keySteps: dividerStep.chatW === CHATS_DEFAULT + KEY_STEP,
    composerFit: composerThree.h > composerEmpty && composerThree.hidden <= 0,
    persists: persistedWidth === dividerChosen.chatW && dividerReopened.chatW === dividerChosen.chatW && dividerReopened.valueNow === dividerChosen.chatW,
  };
  report.dividerResize = Object.values(dividerChecks).every(Boolean);
  console.log('divider resize: ' + JSON.stringify({ checks: dividerChecks, dividerSteps, dividerStart, dividerLeft, dividerRight, dividerDbl, dividerStep, dividerHome, dividerChosen, persistedWidth, dividerReopened, placeStart, placeLeft, placeRight, placeChosen }));
  await js("(() => { const root = document.querySelector('app-root'); delete root.onEvent; delete root.widthSeen; return true; })()");
  await putSettings({ 'chats.width': null });

  // The seam must TRACK the pointer THROUGH the drag, not only land where it ended (issue 288). The pointer presses the
  // seam and moves in steps; at each step the pointer's own x and the seam's drawn centre are read TOGETHER, and the
  // seam must sit within a couple of pixels of the pointer. A move far past the handle's own 12px box is still tracked
  // (the drag holds pointer capture), and no transition runs while the pointer is down: reading only where the drag
  // ended would pass a seam that jumped there, which is exactly the hole the first check left.
  await pause(250);
  const trackState = () => js("(() => { const d = document.querySelector('.conv-divider'); const s = document.querySelector('.shell'); if (!d || !s) return null; const dr = d.getBoundingClientRect(); return { seam: dr.left + dr.width / 2, id: d.dataset.capture || '', held: d.dataset.capture ? d.hasPointerCapture(Number(d.dataset.capture)) : false, transition: getComputedStyle(s).transitionDuration, drag: s.dataset.drag || '' }; })()");
  const trackAt = await trackState();
  const ty = Math.round((await dividerState()).y);
  const tx = Math.round(trackAt.seam);
  const trace = [];
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: tx, y: ty, button: 'left', buttons: 1, clickCount: 1 });
  for (const step of [24, 48, 72, 96, 120]) {
    const x = Math.round(tx + step);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: ty, button: 'left', buttons: 1 });
    await pause(25);
    const s = await trackState();
    trace.push({ pointer: x, seam: Math.round(s.seam), held: s.held, drag: s.drag, transition: s.transition });
  }
  // One move far past the handle's own box: the seam is the pointer's to the end, not a 12px strip's.
  const far = Math.round(tx + 420);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: far, y: ty, button: 'left', buttons: 1 });
  await pause(25);
  const sFar = await trackState();
  trace.push({ pointer: far, seam: Math.round(sFar.seam), held: sFar.held, drag: sFar.drag, transition: sFar.transition });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: far, y: ty, button: 'left', buttons: 0, clickCount: 1 });
  await pause(250);
  report.dividerTracks = trace.length === 6
    && trace.every((t) => Math.abs(t.seam - t.pointer) <= 2)
    && trace.every((t) => t.held === true)
    && trace.every((t) => t.drag === 'divider')
    && trace.every((t) => parseFloat(t.transition) === 0);
  if (!report.dividerTracks) console.error('divider tracks: ' + JSON.stringify({ start: { tx, ty }, trace }));
  await putSettings({ 'chats.width': null });

  // Switching conversations returns each to the place you left it, at once, without waiting on the server (issue 200).
  // Chat A is scrolled back, we switch to B and back, and A must show the same message at the same height; then, with
  // the server's answer held open, a switch to a conversation we already hold must still draw at once and the search
  // field and the composer must answer while it is held.
  w.setSize(1000, 560);
  // The switch check clicks chats on a desktop, which closes the list drawer (open with show). Put it back as it was,
  // since a later check reads an open drawer on a phone; the same way the marks and emoji sections above restore it.
  await smokeStep('switch place');
  const switchListWasOpen = await js("document.querySelector('app-root').listOpen");
  await js("(() => { const root = document.querySelector('app-root'); root.listOpen = true; root.view = 'messages'; return true; })()");
  await pause(400);
  const SWITCH_A = 'Avery Quinn';
  const SWITCH_B = 'Weekend plans';
  const clickRow = (name) => js("(() => { const r = [...document.querySelectorAll('.chat-row')].find((x) => x.querySelector('.chat-name').textContent === " + JSON.stringify(name) + "); if (!r) return null; r.click(); return r.dataset.chat; })()");
  const firstRow = () => js("(() => { const m = document.querySelector('.messages'); if (!m) return null; const top = m.getBoundingClientRect().top; const r = [...m.querySelectorAll('.bubble-row')].find((x) => x.getBoundingClientRect().bottom - top > 0); return r ? { id: r.dataset.id, offset: Math.round(r.getBoundingClientRect().top - top), room: m.scrollHeight - m.clientHeight } : null; })()");
  const showsName = (name) => "document.querySelector('.conv-head .chat-name') && document.querySelector('.conv-head .chat-name').textContent === " + JSON.stringify(name);
  await clickRow(SWITCH_A);
  await waitFor(showsName(SWITCH_A), 10000);
  await pause(300);
  // A scrolled back, a few messages down, so it sits at neither end. The person's wheel comes first: a view at its end
  // leaves it only for the person (core/kit/scroll.js).
  await js("(() => { const m = document.querySelector('.messages'); m.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 })); const rows = [...m.querySelectorAll('.bubble-row')]; const r = rows[Math.min(3, rows.length - 1)]; m.scrollTop = r.getBoundingClientRect().top - m.getBoundingClientRect().top + m.scrollTop - 6; m.dispatchEvent(new Event('scroll')); return true; })()");
  await pause(250);
  const placeA = await firstRow();
  const switchT0 = Date.now();
  await clickRow(SWITCH_B);
  await waitFor(showsName(SWITCH_B), 10000);
  const switchMs = Date.now() - switchT0;
  await pause(200);
  const placeB = await firstRow();
  await clickRow(SWITCH_A);
  await waitFor(showsName(SWITCH_A), 10000);
  await pause(200);
  const placeA2 = await firstRow();
  report.switchPlace = Boolean(placeA && placeA2 && placeA.room > 0 && placeA.id === placeA2.id && Math.abs(placeA.offset - placeA2.offset) <= 2) && Boolean(placeB && placeB.room >= 0);
  console.log('switch place: ' + JSON.stringify({ placeA, placeB, placeA2, switchMs }));
  // The server's answer to a conversation we already hold is held open on purpose: the pane must still draw the other
  // conversation at once, and the search field and the composer must take input, so a switch never waits on a fetch.
  const heldSwitch = await js("(async () => { const root = document.querySelector('app-root'); const real = root.client.messages.bind(root.client); let release; const gate = new Promise((r) => { release = r; }); let asked = 0; root.client.messages = async (...args) => { asked += 1; await gate; return real(...args); }; const title = () => { const t = document.querySelector('.conv-head .chat-name'); return t ? t.textContent : null; }; [...document.querySelectorAll('.chat-row')].find((x) => x.querySelector('.chat-name').textContent === " + JSON.stringify(SWITCH_B) + ").click(); const t0 = performance.now(); while (title() !== " + JSON.stringify(SWITCH_B) + " && performance.now() - t0 < 1000) await new Promise((r) => requestAnimationFrame(r)); const swappedMs = performance.now() - t0; const swapped = title() === " + JSON.stringify(SWITCH_B) + "; const search = document.querySelector('.sidebar-head .chat-search'); search.focus(); search.value = 'q'; search.dispatchEvent(new Event('input', { bubbles: true })); const typed = search.value === 'q'; search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); const ta = document.querySelector('app-composer textarea'); ta.focus(); ta.value = 'hi'; ta.dispatchEvent(new Event('input', { bubbles: true })); const composed = ta.value === 'hi'; ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); const current = Boolean(root.cache && root.upToDate && root.cache.heldNow(root.openChatId)?.current); release(); root.client.messages = real; await new Promise((r) => setTimeout(r, 50)); return { asked, current, swapped, swappedMs: Math.round(swappedMs), typed, composed }; })()");
  // A conversation the device's store holds and is current is not read again at all (issue 441); any other is refreshed.
  report.switchInstant = Boolean(heldSwitch) && (heldSwitch.asked >= 1 || heldSwitch.current) && heldSwitch.swapped && heldSwitch.swappedMs < 900 && heldSwitch.typed && heldSwitch.composed;
  console.log('switch instant: ' + JSON.stringify(heldSwitch));
  await clickRow(SWITCH_A);
  await waitFor(showsName(SWITCH_A), 10000);
  w.setSize(1100, 720);
  await pause(300);
  await js("(() => { const t = document.querySelector('app-composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  // Each chat click above opens with show, which closes the list drawer, and the last chat's page closes it once more
  // as its fetch lands, after a restore placed here first would have run; so the drawer is put back after that page has
  // settled, the way the marks and emoji sections above restore theirs.
  await pause(400);
  await js("document.querySelector('app-root').listOpen = " + JSON.stringify(Boolean(switchListWasOpen)));

  // The conversation header stays pinned and nothing but media zooms (issue 180). A long conversation is scrolled to
  // each end, the page itself is told to scroll and a field takes focus, then a pinch (ctrl and the wheel) and the zoom
  // keys are tried over the messages; at a desktop width and at a phone's, in light and dark, the header must still sit
  // at the top with the name and the way back, the page must not have moved, and the scale must still be 1.
  const pinSrv = process.env.SMOKE_SERVER_URL;
  const pinAuth = { authorization: 'Bearer ' + process.env.SMOKE_TOKEN };
  const skinBefore = ((await (await fetch(pinSrv + '/api/v1/settings', { headers: pinAuth })).json()).values || {})['appearance.skin'] || 'system';
  const putSkin = (skin) => fetch(pinSrv + '/api/v1/settings', { method: 'PUT', headers: { ...pinAuth, 'content-type': 'application/json' }, body: JSON.stringify({ values: { 'appearance.skin': skin } }) });
  const pinMinimum = w.getMinimumSize();
  await smokeStep('pinned header');
  const pinListWasOpen = await js("document.querySelector('app-root').listOpen");
  const pinned = [];
  for (const [label, width, height] of [['desktop', 1100, 720], ['phone', 390, 760]]) {
    if (label === 'phone') w.setMinimumSize(320, 400);
    w.setSize(width, height);
    await pause(500);
    // On a phone the conversation is the pane under test, so the list's drawer is put away first.
    if (label === 'phone') { await js("(() => { document.querySelector('app-root').closeDrawer(); return true; })()"); await pause(600); }
    const box = await js(String.raw`(() => {
      const m = document.querySelector('.messages');
      const before = m.scrollHeight - m.clientHeight;
      m.scrollTop = 0; m.dispatchEvent(new Event('scroll'));
      m.scrollTop = m.scrollHeight; m.dispatchEvent(new Event('scroll'));
      window.scrollTo(0, 100000);
      document.scrollingElement.scrollTop = 100000;
      document.querySelector('app-composer textarea').focus();
      const r = m.getBoundingClientRect();
      return { room: before, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    for (const deltaY of [-240, 240]) wc.sendInputEvent({ type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY, modifiers: ['control'] });
    for (const keyCode of ['=', 'Plus', '-']) {
      for (const mod of ['control', 'meta']) {
        wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: [mod] });
        wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: [mod] });
      }
    }
    await pause(400);
    for (const skin of ['light', 'dark']) {
      await putSkin(skin);
      await pause(500);
      const state = await js("(() => { const h = document.querySelector('.conv-head'); const r = h.getBoundingClientRect(); const back = document.querySelector('.conv-back'); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { visible: Boolean(hit) && h.contains(hit), top: r.top, bottom: r.bottom, scrollY: window.scrollY, doc: document.scrollingElement.scrollTop, scale: window.visualViewport ? window.visualViewport.scale : 1, name: Boolean(h.querySelector('.conv-title') && h.querySelector('.conv-title').textContent.trim()), back: Boolean(back) && getComputedStyle(back).display !== 'none', scheme: document.documentElement.dataset.scheme }; })()");
      pinned.push({ label, skin, room: box.room, factor: wc.getZoomFactor(), ...state });
      await shot('15-pinned-header-' + label + '-' + skin + '.png');
    }
  }
  await putSkin(skinBefore);
  w.setSize(1100, 720);
  w.setMinimumSize(...pinMinimum);
  await js("document.querySelector('app-root').listOpen = " + JSON.stringify(Boolean(pinListWasOpen)));
  await pause(300);
  report.headerPinned = pinned.length === 4 && pinned.every((p) => p.room > 0 && p.visible && Math.abs(p.top) <= 0.5 && p.bottom > 0 && p.scrollY === 0 && p.doc === 0 && p.name && p.scheme === p.skin)
    && pinned.filter((p) => p.label === 'phone').every((p) => p.back);
  report.noPageZoom = pinned.length === 4 && pinned.every((p) => p.factor === 1 && p.scale === 1);
  console.log('header pinned: ' + JSON.stringify(pinned));
  await js("(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); return true; })()");

  // Nothing refreshes or shows a loading page (issue 142): while the stream reconnects, a resync runs, the theme
  // changes and a setting changes, every DOM change is watched, and no view may drop to empty, no splash may appear and
  // nothing but a pressed button may say it is busy.
  await js(`(() => {
    const count = (sel) => document.querySelectorAll(sel).length;
    const seen = { bubbles: count('.bubble-row'), rows: count('.chat-row'), splash: false, busy: [] };
    const look = () => {
      seen.bubbles = Math.min(seen.bubbles, count('.bubble-row'));
      seen.rows = Math.min(seen.rows, count('.chat-row'));
      if (document.querySelector('.splash')) seen.splash = true;
      for (const el of document.querySelectorAll('[aria-busy="true"]')) if (el.tagName !== 'BUTTON') seen.busy.push(el.className || el.tagName);
    };
    window.__blank = seen;
    window.__blankWatch = new MutationObserver(look);
    window.__blankWatch.observe(document, { childList: true, subtree: true, attributes: true });
    return true;
  })()`);
  await js("(() => { const root = document.querySelector('app-root'); window.__conn = []; const was = root.onConnState.bind(root); root.onConnState = (s) => { window.__conn.push(s); was(s); }; root.client.reconnect(); return true; })()");
  await waitFor("window.__conn.includes('reconnecting') && document.querySelector('app-root').conn === 'open'", 15000);
  const connStates = await js('window.__conn');
  await js("document.querySelector('app-root').onEvent({ name: 'resync', data: {} }); true");
  await pause(1500);
  await putSettings({ 'appearance.theme': { name: 'smoke blank', color: { light: { accent: '#2a6f4b' }, dark: { accent: '#7fd6a8' } } } });
  await waitFor("getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() === '#2a6f4b'", 10000);
  await putSettings({ 'appearance.theme': null, 'appearance.textScale': 125 });
  await waitFor("getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() !== '#2a6f4b'", 10000);
  await pause(500);
  const blank = await js('(() => { window.__blankWatch.disconnect(); return window.__blank; })()');
  report.noBlank = blank.bubbles > 0 && blank.rows > 0 && !blank.splash && blank.busy.length === 0 && connStates.includes('reconnecting');
  console.log('no blank: ' + JSON.stringify({ blank, connStates }));
  await putSettings({ 'chats.hidden': [...(keptBefore['chats.hidden'] ?? []), ...smokeGroups], 'appearance.textScale': 100 });
  await waitFor("![...document.querySelectorAll('.chat-name')].some((n) => n.textContent.startsWith('Scroll group'))", 10000);

  await js("document.querySelector('.sidebar-head .gear-button').click()");
  // The skin is a three-position switch (System, Light, Dark), one radio per position, not a dropdown (issue 112).
  const skinInput = (v) => "document.querySelector('app-settings input[data-key=\"appearance.skin\"][value=\"" + v + "\"]')";
  // The page disables its controls while a write is in flight, and a click on a disabled radio does nothing (a
  // dispatched change on the old select went through regardless), so a pick waits for the control to take input. A
  // pick made while the previous write was still answering is what timed out on ubuntu (run 37066896432).
  const clickSkin = async (v) => {
    await waitFor('Boolean(' + skinInput(v) + ') && !' + skinInput(v) + '.disabled', 10000);
    await js(skinInput(v) + '.click()');
  };
  await waitFor("Boolean(document.querySelector('app-settings .segmented[data-key=\"appearance.skin\"]'))");
  const shown = await js("document.querySelector('app-settings input[data-key=\"appearance.skin\"]:checked')?.value");
  report.settingsRead = shown === ((await held())['appearance.skin'] || 'system');
  report.skinSwitch = await js("[...document.querySelectorAll('app-settings .segmented[data-key=\"appearance.skin\"] .segment')].map((l) => l.textContent.trim()).join('|')") === 'System|Light|Dark'
    && await js("!document.querySelector('app-settings select[data-key=\"appearance.skin\"]')");
  await clickSkin('dark');
  for (let i = 0; i < 50 && (await held())['appearance.skin'] !== 'dark'; i += 1) await pause(200);
  report.settingsWrote = (await held())['appearance.skin'] === 'dark';
  // This step flaked on macOS (run 37000805003): the page's own answer to the skin write above landed after a change
  // made at the server, and put the old value back. The page now takes only the written keys from an answer
  // (settingsAfterWrite), so a change made elsewhere survives a late answer, and this step is the live check of that.
  // It wrote the density until issue 112 removed it; the text size is the setting it changes now.
  // A refused write would leave the wait below timing out on a value that was never stored, so it fails here instead.
  const scaleWrite = await fetch(srv + '/api/v1/settings', { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ values: { 'appearance.textScale': 150 } }) });
  if (!scaleWrite.ok) throw new Error('the server refused the text size write: ' + scaleWrite.status);
  await waitFor("document.querySelector('app-settings .scale-range')?.getAttribute('aria-valuetext') === '150 percent'", 10000);
  report.settingsStreamed = true;
  // Text size is a percentage of the type tokens: at 150% the page and the chat list both draw their text half as
  // large again, and back at 100% they draw exactly what the tokens say (the surface check below holds that).
  const fontPx = (sel) => js("(() => { const e = document.querySelector(" + JSON.stringify(sel) + "); return e ? parseFloat(getComputedStyle(e).fontSize) : 0; })()");
  report.textScaleChoices = await js("[...document.querySelectorAll('app-settings .scale-slider datalist option')].map((o) => o.getAttribute('label')).join('|')");
  // The text size is a slider (issue 244): a range that announces the percentage, reads it beside the track, and lands
  // only on a stop. Its stops come from the schema, so this holds the control the schema draws.
  report.textScaleSlider = await js("(() => { const r = document.querySelector('app-settings .scale-range'); const v = document.querySelector('app-settings .scale-value'); return Boolean(r) && r.getAttribute('type') === 'range' && r.getAttribute('aria-valuetext') === '150 percent' && Boolean(v) && v.textContent.trim() === '150%'; })()");
  const scaledList = await fontPx('.chat-row .chat-name');
  const scaledPage = await fontPx('app-settings .setting-label');
  await putSettings({ 'appearance.textScale': 100 });
  await waitFor("document.querySelector('app-settings .scale-range')?.getAttribute('aria-valuetext') === '100 percent'", 10000);
  const plainList = await fontPx('.chat-row .chat-name');
  const plainPage = await fontPx('app-settings .setting-label');
  const near = (a, b) => Math.abs(a - b) < 0.6;
  report.textScale = report.textScaleChoices === '50%|75%|100%|125%|150%|200%|300%' && report.textScaleSlider && plainList > 0 && plainPage > 0 && near(scaledList, plainList * 1.5) && near(scaledPage, plainPage * 1.5)
    && await js("!document.querySelector('app-settings [data-key=\"appearance.density\"]')");
  console.log('text scale: ' + JSON.stringify({ choices: report.textScaleChoices, scaledList, plainList, scaledPage, plainPage }));
  report.settings = report.settingsRead && report.skinSwitch && report.settingsWrote && report.settingsStreamed && report.textScale;

  // The rendered surface: the values the page RESOLVES must be the ones the one spec holds, in each scheme. The
  // colour scheme follows the platform's, so the shell drives nativeTheme and the page is read back. A platform whose
  // chrome did not take the tokens, or a scheme a change only half applied, fails here and names the scheme and the
  // token rather than being assumed to match the platform it was written on.
  // The scheme the page resolves follows the platform only while the skin is 'system',
  // and the settings step above pinned that skin to dark. Put it back, and wait for the
  // page to report a scheme it resolved, so a pinned skin cannot make every light token
  // read dark and fail a check about the scheme the platform is driving.
  await fetch(srv + '/api/v1/settings', { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ values: { 'appearance.skin': 'system' } }) });
  await waitFor("document.documentElement.dataset.scheme === 'light' || document.documentElement.dataset.scheme === 'dark'");
  const platformAccent = {};
  const surface = async (scheme) => {
    const expected = expectedTokens(tokenSpec, scheme);
    nativeTheme.themeSource = scheme;
    await waitFor(`document.documentElement.dataset.scheme === ${JSON.stringify(scheme)}`);
    const resolved = await js(`(() => { const s = getComputedStyle(document.documentElement); const out = {}; for (const n of ${JSON.stringify(Object.keys(expected))}) out[n] = s.getPropertyValue(n).trim(); return out; })()`);
    // The caret and native controls wear the scheme's accent, never the platform's system blue (issue 59): what the
    // root resolves for each is compared with the accent token drawn as a colour in the same scheme.
    const accent = await js("(() => { const p = document.createElement('i'); p.style.color = 'var(--color-accent)'; document.body.append(p); const want = getComputedStyle(p).color; p.remove(); const s = getComputedStyle(document.documentElement); return { want, caret: s.caretColor, control: s.accentColor }; })()");
    platformAccent[scheme] = accent.caret === accent.want && accent.control === accent.want;
    if (!platformAccent[scheme]) console.error('platform accent ' + scheme + ': ' + JSON.stringify(accent));
    return tokenMismatches({ expected, resolved });
  };
  const surfaceFound = { light: await surface('light'), dark: await surface('dark') };
  report.surfaceLight = surfaceFound.light.length === 0;
  report.surfaceDark = surfaceFound.dark.length === 0;
  report.platformAccent = platformAccent.light === true && platformAccent.dark === true;
  report.surface = report.surfaceLight && report.surfaceDark && report.platformAccent;
  if (!report.surface) console.error('surface mismatches: ' + JSON.stringify(surfaceFound));
  // A theme the server holds reaches the page without a rebuild, and both schemes render it: the accent the theme
  // sets is what the page resolves, whether the skin in force is the explicit light or the explicit dark one.
  const pickSkin = (skin) => clickSkin(skin);
  // Follow theme is put in force: the tray follows the active theme only while the icon choice does (issue 246), since a
  // fixed choice (Orange, the default) stands in for the theme in every image the shell draws.
  await putSettings({ 'appearance.appIcon': 'theme', 'appearance.theme': { name: 'smoke', color: { light: { accent: '#2a6f4b' }, dark: { accent: '#7fd6a8' } } } });
  await pickSkin('light');
  await waitFor("document.documentElement.dataset.scheme === 'light' && getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() === '#2a6f4b'", 10000);
  // The shell skips a drawing identical to the last, so what is on screen is the latest drawing, whatever theme it was
  // reported under; it counts once the icon Follow theme picked for this accent is the one applied.
  const wantLight = shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, fixed: fixedPalette(themeMatch('#2a6f4b')) }).palette.mark;
  for (let i = 0; i < 50 && !(appIconApplied === themeMatch('#2a6f4b') && smokeIcons.length && smokeIcons.at(-1).mark === wantLight); i += 1) await pause(100);
  const settledLight = { ...(smokeIcons.at(-1) || {}), applied: appIconApplied, seen: smokeIcons.slice(-4).map((i) => i.scheme + ':' + i.mark) };
  report.themeLight = true;
  await pickSkin('dark');
  await waitFor("document.documentElement.dataset.scheme === 'dark' && getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() === '#7fd6a8'", 10000);
  // The shell skips a drawing identical to the last, so what is on screen is the latest drawing, whatever theme it was
  // reported under; it counts once the icon Follow theme picked for this accent is the one applied.
  const wantDark = shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, fixed: fixedPalette(themeMatch('#7fd6a8')) }).palette.mark;
  for (let i = 0; i < 50 && !(appIconApplied === themeMatch('#7fd6a8') && smokeIcons.length && smokeIcons.at(-1).mark === wantDark); i += 1) await pause(100);
  const settledDark = { ...(smokeIcons.at(-1) || {}), applied: appIconApplied, seen: smokeIcons.slice(-4).map((i) => i.scheme + ':' + i.mark) };
  report.themeDark = true;
  report.theme = report.themeLight && report.themeDark;
  // The app's icons follow the theme and the scheme (issue 189): the page reported each to the shell, which drew the
  // tray again in that theme's colours. macOS's template is a silhouette the menu bar recolours, so there only the
  // palette is compared.
  // Each scheme's drawing was read once the icon Follow theme picked for it was in force (above).
  const matchedMark = (accent) => { const v = fixedPalette(themeMatch(accent)); return shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, fixed: v }).palette.mark; };
  const trayMarks = { light: matchedMark('#2a6f4b'), dark: matchedMark('#7fd6a8'), lightPick: themeMatch('#2a6f4b'), darkPick: themeMatch('#7fd6a8') };
  const lightIcon = settledLight;
  const darkIcon = settledDark;
  // Under Follow theme the shell draws the offered icon nearest the theme's accent (issue 337), so each scheme's mark is
  // that icon's palette, and a light and a dark theme that pick different icons draw different marks.
  report.trayIcon = Boolean(lightIcon && darkIcon) && lightIcon.applied === trayMarks.lightPick && darkIcon.applied === trayMarks.darkPick && lightIcon.mark === trayMarks.light && darkIcon.mark === trayMarks.dark && (trayMarks.lightPick === trayMarks.darkPick || (lightIcon.mark !== darkIcon.mark && (process.platform === 'darwin' || lightIcon.tray !== darkIcon.tray)));
  if (!report.trayIcon) console.error('tray marks: ' + JSON.stringify(trayMarks));
  console.log('tray icon: ' + JSON.stringify({ lightIcon, darkIcon, redraws: smokeIcons.length }));
  // The unread count on the icon (issue 218): the shell drew the badge at a count, exact to 9 then 9+, and kept it
  // beside the report; on Windows that is the taskbar overlay, on macOS and Linux the tray's own badge.
  report.overlayIcon = Boolean(smokeBadge && smokeBadge.badgeText === '9+' && smokeBadge.unread === 12 && (process.platform !== 'win32' || smokeBadge.overlay));
  console.log('overlay icon: ' + JSON.stringify({ smokeBadge, redraws: smokeIcons.length }));
  if (!report.overlayIcon) console.error('overlay icon: no counted badge');

  // The theme section is above the app icon selector, and a URL is the only import path (issue 492): no paste field
  // and no local file control remain. The URL import itself is exercised below against a loopback server, so nothing
  // here reaches a live site.
  report.themeOrder = await js("(() => { const s = document.querySelector('app-settings'); const t = s.querySelector('.theme-section'); const i = s.querySelector('[data-key=\"appearance.appIcon\"]'); return Boolean(t && i) && (t.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0; })()");
  report.themeUrlOnly = await js("(() => { const s = document.querySelector('app-settings'); return Boolean(s.querySelector('.theme-url-input')) && s.querySelectorAll('input[type=\"text\"], input[type=\"url\"]').length === 1 && !s.querySelector('textarea') && !s.querySelector('input[type=\"file\"]'); })()");
  if (!report.themeOrder) console.error('theme order: the theme section is not above the app icon selector');
  if (!report.themeUrlOnly) console.error('theme import: the page still offers a path other than a URL');

  // Importing a theme by URL: the server fetches it, converts it and offers it in the picker without putting it in
  // force; the card shows the theme's own colours; a URL that answers with no theme is refused with the reason and
  // stores nothing. The theme is served from a loopback server this smoke owns, in tweakcn's registry shape.
  const registry = { name: 'smoke-url', title: 'Smoke URL', cssVars: { theme: { radius: '0.5rem' }, light: { primary: '#1d4ed8', background: '#f0f4ff' }, dark: { primary: '#93c5fd', background: '#0b1020' } } };
  let themeFetches = 0;
  // The same host also answers as tweakcn does for Elegant Luxury (issue 132): its editor page is HTML, and its theme is
  // a registry item at /r/themes/elegant-luxury.json (a fixture copy of tweakcn's own), so pasting the page URL
  // proves the page is read from its registry.
  // The runner names the fixture, since a packaged app carries no fixtures of its own.
  const elegant = readFileSync(process.env.SMOKE_THEME_FIXTURE || path.join(CORE, 'fixtures/themes/elegant-luxury.json'), 'utf8');
  const themeHost = http.createServer((req, res) => {
    if (req.url === '/theme.json') themeFetches += 1;
    if (req.url === '/theme.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(registry)); return; }
    if (req.url === '/r/themes/elegant-luxury.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(elegant); return; }
    if (req.url.startsWith('/editor/theme')) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>tweakcn</title>'); return; }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no theme here');
  });
  await new Promise((resolve) => themeHost.listen(0, '127.0.0.1', resolve));
  const themeBase = 'http://127.0.0.1:' + themeHost.address().port;
  // The Import button shows the import in flight (issue 140), so the step waits for its press to settle. presses is how
  // many times it is pressed at once: the double press must reach the theme's host once.
  const importButton = "document.querySelector('app-settings .theme-url-action')";
  // A theme page's import also fetches its fonts from Google Fonts through the server (server/src/theme-fonts.js): each
  // family it names is asked in turn, its stylesheet and then its files each bounded at 10 s, beside the page and the
  // registry item at 10 s each. Elegant Luxury names two families, so the server may take up to a minute before it
  // answers, and the wait for that press covers the server's own bound rather than a slow font service failing the smoke.
  const THEME_PAGE_IMPORT_MS = 60000;
  const importUrl = async (url, presses = 1, settleMs = 15000) => {
    await waitFor(importButton + ".dataset.press !== 'pending'", 15000);
    await js(`(() => { const i = document.querySelector('app-settings .theme-url-input'); i.value = ${JSON.stringify(url)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await waitFor('!' + importButton + '.disabled');
    const states = await js('(() => { const b = ' + importButton + '; const seen = []; for (let i = 0; i < ' + presses + '; i += 1) { b.click(); seen.push(b.dataset.press || \'idle\'); } return seen; })()');
    await waitFor(importButton + ".dataset.press !== 'pending' && Boolean(document.querySelector('app-settings .theme-url-note'))", settleMs);
    return { note: await js("document.querySelector('app-settings .theme-url-note').textContent"), states };
  };
  try {
    const before = ((await held())['appearance.themes'] || []).length;
    const bad = await importUrl(themeBase + '/missing.json');
    const badNote = bad.note;
    report.themeUrlRefused = badNote.includes('404') && ((await held())['appearance.themes'] || []).length === before;
    const good = await importUrl(themeBase + '/theme.json', 2);
    const goodNote = good.note;
    // Pressed twice at once: the first press is pending when the second lands, and the host is fetched once.
    report.importOnce = good.states.join('|') === 'pending|pending' && themeFetches === 1;
    console.log('import once: ' + JSON.stringify({ states: good.states, themeFetches }));
    const themes = (await held())['appearance.themes'] || [];
    report.themeUrlHeld = themes.some((t) => t.id === 'smoke-url' && t.color.light.accent === '#1d4ed8') && (await held())['appearance.theme']?.id !== 'smoke-url';
    await waitFor("Boolean(document.querySelector('app-settings .theme-card[data-theme-id=\"smoke-url\"]'))", 10000);
    const scheme = await js('document.documentElement.dataset.scheme');
    const cardAccent = await js("getComputedStyle(document.querySelector('app-settings .theme-card[data-theme-id=\"smoke-url\"] .theme-swatch[data-token=\"accent\"]')).backgroundColor");
    report.themeUrlCard = cardAccent === (scheme === 'dark' ? 'rgb(147, 197, 253)' : 'rgb(29, 78, 216)');
    report.themeUrl = report.themeUrlRefused && report.themeUrlHeld && report.themeUrlCard;
    console.log('theme url: ' + JSON.stringify({ badNote, goodNote, scheme, cardAccent, refused: report.themeUrlRefused, held: report.themeUrlHeld, card: report.themeUrlCard }));

    // Deleting a theme asks first, removes it from the picker and from the server, and leaves what is in use alone
    // (issue 492). Cancel leaves it held; the slide, driven here by the End key, is what deletes it.
    const deleteSmokeUrl = "document.querySelector('app-settings [data-action=\"theme-delete\"][data-theme-id=\"smoke-url\"]')";
    const heldHas = async (id) => ((await held())['appearance.themes'] || []).some((t) => t.id === id);
    await js(deleteSmokeUrl + '.click()');
    await waitFor("Boolean(document.querySelector('app-settings .theme-delete-gate'))", 10000);
    report.themeDeleteAsked = await heldHas('smoke-url');
    await js("document.querySelector('app-settings [data-action=\"theme-delete-cancel\"]').click()");
    report.themeDeleteCancelled = !(await js("Boolean(document.querySelector('app-settings .theme-delete-gate'))")) && await heldHas('smoke-url');
    await js(deleteSmokeUrl + '.click()');
    await waitFor("Boolean(document.querySelector('app-settings .theme-delete-gate'))", 10000);
    await js("(() => { const t = document.querySelector('app-settings app-slide-confirm .slide-thumb'); t.focus(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); return true; })()");
    for (let i = 0; i < 50 && await heldHas('smoke-url'); i += 1) await pause(200);
    report.themeDelete = report.themeDeleteAsked && report.themeDeleteCancelled && !(await heldHas('smoke-url')) && !(await js("Boolean(document.querySelector('app-settings .theme-item[data-theme-id=\"smoke-url\"]'))"));
    console.log('theme delete: ' + JSON.stringify({ asked: report.themeDeleteAsked, cancelled: report.themeDeleteCancelled, removed: report.themeDelete }));
    if (!report.themeDelete) console.error('theme delete: a theme was removed without its gate, or stayed after it');

    // A tweakcn theme PAGE URL imports the theme the page shows, its whole design language: put in force from the
    // picker, light and dark each resolve its colours, and both share its type, radius, spacing and shadows (issue
    // 132). Its fonts come from Google Fonts through the server, so whether they drew is logged, not required: a
    // runner without the network still imports the theme, named in the note. The System, Light, Dark switch and the
    // text size chips are read in each scheme, in this theme and in the default palette, and every label must hold
    // 4.5:1 against what it is drawn on, with the thumb under the selected label (issue 135).
    const pageStarted = Date.now();
    const pageNote = await importUrl(themeBase + '/editor/theme?theme=elegant-luxury', 1, THEME_PAGE_IMPORT_MS);
    console.log('theme page import: ' + JSON.stringify({ ms: Date.now() - pageStarted }));
    const lux = ((await held())['appearance.themes'] || []).find((t) => t.id === 'elegant-luxury');
    report.themePageHeld = Boolean(lux) && lux.name === 'Elegant Luxury' && lux.font?.family === 'Poppins, sans-serif' && lux.radius?.md === '0.375rem' && Boolean(lux.shadow?.md);
    await waitFor("Boolean(document.querySelector('app-settings .theme-card[data-theme-id=\"elegant-luxury\"]'))", 10000);
    await waitFor("!document.querySelector('app-settings').busy", 10000);
    await js("document.querySelector('app-settings .theme-card[data-theme-id=\"elegant-luxury\"]').click()");
    for (let i = 0; i < 50 && (await held())['appearance.theme']?.id !== 'elegant-luxury'; i += 1) await pause(200);
    const readVars = "(() => { const s = getComputedStyle(document.documentElement); const v = (n) => s.getPropertyValue(n).trim(); return { accent: v('--color-accent'), bg: v('--color-bg'), radius: v('--radius-md'), family: v('--font-family'), shadow: v('--shadow-md'), space: v('--space-5'), tracking: v('--font-tracking'), poppins: document.fonts.check('16px Poppins') }; })()";
    const choicePairs = `(() => {
      const cv = document.createElement('canvas'); cv.width = 1; cv.height = 1; const g = cv.getContext('2d', { willReadFrequently: true });
      const rgb = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3).map((n) => n / 255); };
      const s = document.querySelector('app-settings');
      const seg = s.querySelector('.segmented[data-key="appearance.skin"]');
      const thumb = seg.querySelector('.segment-thumb');
      const track = getComputedStyle(seg).backgroundColor;
      const fill = getComputedStyle(thumb).backgroundColor;
      const out = [];
      for (const l of seg.querySelectorAll('.segment')) {
        const on = l.hasAttribute('data-selected');
        const a = l.getBoundingClientRect(); const b = thumb.getBoundingClientRect();
        out.push({ what: 'switch ' + l.textContent.trim(), on, under: on ? Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2) < 2 : true, fg: rgb(getComputedStyle(l).color), bg: rgb(on ? fill : track) });
      }
      const sv = s.querySelector('.scale-value'); const srows = sv && sv.closest('.sheet-rows'); if (sv) out.push({ what: 'text size', on: false, under: true, fg: rgb(getComputedStyle(sv).color), bg: rgb(getComputedStyle(srows || sv).backgroundColor) });
      // Both bubbles of the open conversation (issue 459): each keeps its text, and the received one is the accent bubble
      // the theme resolves, read from the token itself on a probe, against the page it sits on.
      const bubble = (sel) => [...document.querySelectorAll('.messages ' + sel)].find((b) => !/\\bstate-/.test(b.className));
      const them = bubble('.bubble.them'); const me = bubble('.bubble.me');
      if (them) out.push({ what: 'received bubble', on: false, under: true, fg: rgb(getComputedStyle(them).color), bg: rgb(getComputedStyle(them).backgroundColor) });
      if (me) out.push({ what: 'sent bubble', on: false, under: true, fg: rgb(getComputedStyle(me).color), bg: rgb(getComputedStyle(me).backgroundColor) });
      const probe = document.createElement('div'); probe.style.cssText = 'position:fixed;width:0;height:0;background:var(--color-bubble-me);color:var(--color-bubble-me-fg)'; document.body.append(probe);
      const accent = { bg: rgb(getComputedStyle(probe).backgroundColor), fg: rgb(getComputedStyle(probe).color) };
      probe.style.background = 'var(--role-page)'; const page = rgb(getComputedStyle(probe).backgroundColor); probe.remove();
      return { pairs: out, accent, page };
    })()`;
    const contrastIn = async (label) => {
      await pause(400);
      const { pairs, accent, page } = await js(choicePairs);
      const rows = pairs.map((p) => ({ what: p.what, on: p.on, under: p.under, ratio: Math.round(contrastRatio(p.fg, p.bg) * 100) / 100 }));
      const near = (a, b) => Boolean(a && b) && a.every((v, i) => Math.abs(v - b[i]) <= 2 / 255);
      const received = pairs.find((p) => p.what === 'received bubble');
      const sent = pairs.find((p) => p.what === 'sent bubble');
      const bubbles = {
        receivedIsAccent: Boolean(received) && near(received.bg, accent.bg) && near(received.fg, accent.fg),
        sentIsQuiet: Boolean(sent) && !near(sent.bg, accent.bg),
        receivedStandsOut: Boolean(received && sent) && contrastRatio(received.bg, page) > contrastRatio(sent.bg, page),
      };
      const ok = rows.length >= 6 && rows.filter((r) => r.on).length === 1 && rows.every((r) => r.under && r.ratio >= 4.5) && Object.values(bubbles).every(Boolean);
      console.log('choice contrast ' + label + ': ' + JSON.stringify({ ok, bubbles, rows }));
      return ok;
    };
    const drawn = {};
    const contrast = {};
    for (const skin of ['light', 'dark']) {
      await clickSkin(skin);
      await waitFor(`document.documentElement.dataset.scheme === ${JSON.stringify(skin)} && getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() === ${JSON.stringify(lux?.color?.[skin]?.accent ?? '')}`, 10000);
      // A font the server fetched is added by the page once it is read; give it the moment it takes before the capture.
      for (let i = 0; i < 20 && lux?.fonts?.length && !(await js("document.fonts.check('16px Poppins')")); i += 1) await pause(200);
      const v = await js(readVars);
      drawn[skin] = v.bg === lux.color[skin].bg && v.radius === '0.375rem' && v.family === 'Poppins, sans-serif' && v.shadow === lux.shadow.md && v.space === 'calc(0.25rem * 6)' && v.tracking === '0em';
      contrast['elegant-' + skin] = await contrastIn('elegant luxury ' + skin);
      console.log('theme page ' + skin + ': ' + JSON.stringify({ drawn: drawn[skin], ...v, fontsHeld: (lux.fonts || []).length }));
      await shot('05c-theme-page-' + skin + '.png');
    }
    report.themePage = report.themePageHeld && drawn.light && drawn.dark;
    console.log('theme page: ' + JSON.stringify({ pageNote, held: report.themePageHeld, drawn }));
    await putSettings({ 'appearance.theme': null });
    await waitFor("document.querySelector('app-settings .theme-card[data-theme-id=\"default\"]')?.getAttribute('aria-checked') === 'true'", 10000);
    for (const skin of ['light', 'dark']) {
      await clickSkin(skin);
      await waitFor(`document.documentElement.dataset.scheme === ${JSON.stringify(skin)}`, 10000);
      contrast['default-' + skin] = await contrastIn('default ' + skin);
      await shot('05d-switch-default-' + skin + '.png');
    }
    report.choiceContrast = Object.values(contrast).length === 4 && Object.values(contrast).every(Boolean);
  } finally {
    themeHost.close();
  }

  // The picker lists EVERY held theme and previews each in its own colours (issue 186). Four more themes arrive by
  // URL from a loopback registry, since a URL is the only import path (issue 492), each with its own light and dark
  // palette: with the one left from the earlier steps that is five held themes, all distinct. Each card is read against the server's own
  // list, in light and dark, before and after leaving Settings and coming back (a fresh page, which drew every card in
  // the default palette before), at desktop width and at a phone's.
  const pickerPalettes = {
    '/picker-1.json': { title: 'Picker Teal', light: { primary: '#0f766e', background: '#ecfdf5' }, dark: { primary: '#5eead4', background: '#04201c' } },
    '/picker-2.json': { title: 'Picker Rose', light: { primary: '#9d174d', background: '#fdf2f8' }, dark: { primary: '#f9a8d4', background: '#2a0a18' } },
    '/picker-3.json': { title: 'Picker Navy', light: { primary: '#1e3a8a', background: '#eff6ff' }, dark: { primary: '#93c5fd', background: '#0b1020' } },
    '/picker-4.json': { title: 'Picker Amber', light: { primary: '#b45309', background: '#fffbeb' }, dark: { primary: '#fcd34d', background: '#1c1405' } },
  };
  const pickerHost = http.createServer((req, res) => {
    const item = pickerPalettes[req.url];
    if (item) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: req.url.slice(1, -5), title: item.title, cssVars: { light: item.light, dark: item.dark } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no theme here');
  });
  await new Promise((resolve) => pickerHost.listen(0, '127.0.0.1', resolve));
  const pickerBase = 'http://127.0.0.1:' + pickerHost.address().port;
  try {
    for (const name of Object.keys(pickerPalettes)) {
      const count = ((await held())['appearance.themes'] || []).length;
      await importUrl(pickerBase + name, 1, 20000);
      for (let i = 0; i < 50 && ((await held())['appearance.themes'] || []).length === count; i += 1) await pause(200);
    }
  } finally {
    pickerHost.close();
  }
  const pickerThemes = (await held())['appearance.themes'] || [];
  // What the page draws, read against what the server holds: the cards in order, and each card's background and
  // accent swatches as the page resolves them, next to the theme's own colour resolved the same way.
  const pickerRead = (scheme) => js(`(() => {
    const themes = ${JSON.stringify(pickerThemes)};
    const probe = document.createElement('span');
    document.body.append(probe);
    const resolve = (v) => { probe.style.backgroundColor = ''; probe.style.backgroundColor = v; return getComputedStyle(probe).backgroundColor; };
    const cards = [...document.querySelectorAll('app-settings .theme-card')].map((c) => {
      const t = themes.find((x) => x.id === c.dataset.themeId);
      const sw = (token) => getComputedStyle(c.querySelector('.theme-swatch[data-token="' + token + '"]')).backgroundColor;
      const own = t && t.color && t.color[${JSON.stringify(scheme)}];
      return { id: c.dataset.themeId, name: c.querySelector('.theme-card-name').textContent.trim(), bg: sw('bg'), accent: sw('accent'), wantBg: own && own.bg ? resolve(own.bg) : null, wantAccent: own && own.accent ? resolve(own.accent) : null };
    });
    probe.remove();
    return cards;
  })()`);
  const pickerOk = (cards) => cards.map((c) => c.id).join('|') === ['default', ...pickerThemes.map((t) => t.id)].join('|')
    && cards.every((c) => c.id === 'default' || ((c.wantAccent === null || c.accent === c.wantAccent) && (c.wantBg === null || c.bg === c.wantBg)))
    && new Set(cards.map((c) => c.bg + ' ' + c.accent)).size === cards.length;
  const reopenSettings = async () => {
    await js("document.querySelector('app-settings [data-close=sheet]').click()");
    await waitFor("!document.querySelector('.sheet')", 10000);
    await js("document.querySelector('.sidebar-head .gear-button').click()");
    await waitFor("document.querySelectorAll('app-settings .theme-card').length > 0 && !document.querySelector('.sheet').getAnimations().some((a) => a.playState === 'running')", 10000);
    await pause(300);
  };
  const showPicker = () => js("(() => { document.querySelector('app-settings .theme-grid').scrollIntoView({ block: 'start' }); return true; })()");
  const picker = {};
  for (const skin of ['light', 'dark']) {
    await clickSkin(skin);
    await waitFor(`document.documentElement.dataset.scheme === ${JSON.stringify(skin)}`, 10000);
    await pause(300);
    const before = await pickerRead(skin);
    await reopenSettings();
    const after = await pickerRead(skin);
    await showPicker();
    await pause(200);
    await shot('05e-theme-picker-' + skin + '.png');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await waitFor('window.innerWidth === 390', 5000);
    await pause(300);
    const phone = await pickerRead(skin);
    await showPicker();
    await pause(200);
    await shot('05f-theme-picker-phone-' + skin + '.png');
    await cdp('Emulation.clearDeviceMetricsOverride', {});
    await waitFor('window.innerWidth > 390', 5000);
    picker[skin] = { before: pickerOk(before), after: pickerOk(after), phone: pickerOk(phone), cards: after };
  }
  report.themePicker = pickerThemes.length >= 5 && new Set(pickerThemes.map((t) => t.id)).size === pickerThemes.length && Object.values(picker).every((p) => p.before && p.after && p.phone);
  console.log('theme picker: ' + JSON.stringify({ held: pickerThemes.map((t) => t.id), picker }));

  // Deleting the theme in use falls back to the default in the same write and says so (issue 492). The card is chosen
  // first so the delete is aimed at the theme in force; the slide's End key is the confirmation.
  const doomed = pickerThemes[0];
  const doomedCard = JSON.stringify('app-settings .theme-card[data-theme-id="' + doomed.id + '"]');
  const doomedDelete = JSON.stringify('app-settings [data-action="theme-delete"][data-theme-id="' + doomed.id + '"]');
  await js("document.querySelector(" + doomedCard + ").click()");
  for (let i = 0; i < 50 && (await held())['appearance.theme']?.id !== doomed.id; i += 1) await pause(200);
  await waitFor("!document.querySelector('app-settings').busy", 10000);
  await js("document.querySelector(" + doomedDelete + ").click()");
  await waitFor("Boolean(document.querySelector('app-settings .theme-delete-gate'))", 10000);
  const inUseAsked = ((await held())['appearance.themes'] || []).some((t) => t.id === doomed.id);
  await js("(() => { const t = document.querySelector('app-settings app-slide-confirm .slide-thumb'); t.focus(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); return true; })()");
  for (let i = 0; i < 50 && (await held())['appearance.theme'] !== null; i += 1) await pause(200);
  report.themeDeleteInUse = inUseAsked && (await held())['appearance.theme'] === null
    && !((await held())['appearance.themes'] || []).some((t) => t.id === doomed.id)
    && await js("document.querySelector(" + JSON.stringify('app-settings .theme-card[data-theme-id="default"]') + ")?.getAttribute('aria-checked') === 'true'")
    && await js("Boolean((document.querySelector(" + JSON.stringify('app-settings .theme-note') + ")?.textContent || '').match(/default theme/i))");
  console.log('theme delete in use: ' + JSON.stringify({ asked: inUseAsked, ok: report.themeDeleteInUse, doomed: doomed.id }));
  await putSettings({ 'appearance.theme': null });
  await waitFor("document.querySelector('app-settings .theme-card[data-theme-id=\"default\"]')?.getAttribute('aria-checked') === 'true'", 10000);

  // Notices: an update state raises a native notice over the same bridge the message notices use, and a type the
  // server has switched off raises none. The shell records every notice it is asked to show.
  smokeNotices.length = 0;
  wc.send('bridge:event:update.state', { state: 'available', version: '9.9.9' });
  for (let i = 0; i < 50 && !smokeNotices.some((n) => n.title === 'Update available'); i += 1) await pause(100);
  report.noticeFired = smokeNotices.some((n) => n.title === 'Update available');
  await putSettings({ 'notifications.updateAvailable': false });
  await waitFor("document.querySelector('app-root')?.settings?.['notifications.updateAvailable'] === false", 10000);
  smokeNotices.length = 0;
  wc.send('bridge:event:update.state', { state: 'available', version: '9.9.9' });
  await pause(600);
  report.noticeSuppressed = smokeNotices.length === 0;
  await putSettings({ 'notifications.updateAvailable': true });
  report.notices = report.noticeFired && report.noticeSuppressed;

  // A pressed message notice opens its conversation at its message (issue 331): a notice raised through the bridge for
  // the oldest message of a listed conversation that is not open (a hidden one, such as the group members step's, is
  // never drawn, so its message can never be in view), pressed through the same handler the system's press calls,
  // leaves that conversation open with that message in view and focused, and never marked (issue 368): no ring on the
  // row or its bubble, and nothing animating it.
  await smokeStep('notice opens');
  // The notice is for a message in a conversation the list shows: a chat an earlier step made and hid is still held by
  // the page, and a conversation's rows include event lines, such as a rename, that no notice is raised for (issue 439).
  const pressFrom = await js("document.querySelector('app-root').openChatId");
  // The press closes whatever sheet is up, as it should; the steps after this one expect the page as it was, so the view
  // in force (Settings, for the steps that follow) is put back once the press is checked.
  const pressView = await js("document.querySelector('app-root').view");
  const pressList = await js("document.querySelector('app-root').listOpen");
  const pressTo = await js("(async () => { const r = document.querySelector('app-root'); const hidden = (r.settings && r.settings['chats.hidden']) || []; const other = r.chats.find((c) => c.id !== r.openChatId && !hidden.includes(c.id)); if (!other) return null; const { messages } = await r.client.messages(other.id, { limit: 50 }); const first = messages.find((m) => !m.event); return first ? { chatId: other.id, messageId: first.id } : null; })()");
  smokeNotices.length = 0;
  let pressSeen = null;
  if (pressTo) {
    await js("window.bridge.call('notify', " + JSON.stringify({ title: 'Smoke notice', body: 'Pressed', ...pressTo }) + ')');
    const raised = smokeNotices.find((n) => n.title === 'Smoke notice');
    if (raised) raised.pressed();
    const rowSel = '.bubble-row.revealed[data-id=' + JSON.stringify(pressTo.messageId) + ']';
    try {
      await waitFor("document.querySelector('app-root').openChatId === " + JSON.stringify(pressTo.chatId) + ' && Boolean(document.querySelector(' + JSON.stringify(rowSel) + '))', 10000);
    } catch { /* measured below */ }
    pressSeen = await js("(() => { const row = document.querySelector(" + JSON.stringify(rowSel) + "); const open = document.querySelector('app-root').openChatId; if (!row) return { row: false, open }; const view = row.closest('.thread-view') || row.closest('.messages'); const a = row.getBoundingClientRect(); const b = view.getBoundingClientRect(); const none = (el) => !el || getComputedStyle(el).outlineStyle === 'none'; const body = row.querySelector('.bubble-body'); const still = row.getAnimations({ subtree: true }).every((x) => x.playState === 'finished'); return { row: true, open, inView: a.top >= b.top - 1 && a.top < b.bottom, focused: document.activeElement === row, unmarked: none(row) && none(body) && still }; })()");
  }
  const pressChecks = {
    target: Boolean(pressTo),
    raised: smokeNotices.some((n) => n.title === 'Smoke notice' && n.target && n.target.chatId === pressTo?.chatId && n.target.messageId === pressTo?.messageId),
    opened: pressSeen?.open === pressTo?.chatId,
    inView: pressSeen?.inView === true,
    found: pressSeen?.row === true,
    unmarked: pressSeen?.unmarked === true,
    focused: pressSeen?.focused === true,
    takenOnce: (await js("window.bridge.call('notify.take', {})")) === null,
  };
  report.noticeOpens = Object.values(pressChecks).every(Boolean);
  console.log('notice opens: ' + JSON.stringify({ checks: pressChecks, pressTo, pressSeen }));
  if (pressFrom) await js("document.querySelector('app-root').open(" + JSON.stringify(pressFrom) + ', { show: true })');
  // Opening to show a conversation closes the phone's list drawer; the later steps expect it as it was.
  await js("document.querySelector('app-root').listOpen = " + JSON.stringify(Boolean(pressList)));
  if (pressView && pressView !== 'messages') {
    // The press took the sheet down with its departure; once it has gone, the gear brings Settings back as a person would.
    // Putting the drawer back re-renders the sidebar, so the gear is waited for too, not assumed (issue 349).
    await waitFor("!document.querySelector('.sheet') && Boolean(document.querySelector('.sidebar-head .gear-button'))", 10000);
    await js("document.querySelector('.sidebar-head .gear-button').click()");
    const sheetState = () => js("JSON.stringify({ view: document.querySelector('app-root').view, sheet: Boolean(document.querySelector('.sheet')), gear: Boolean(document.querySelector('.sidebar-head .gear-button')), tabs: document.querySelectorAll('app-settings .settings-tab').length, moving: document.querySelector('.sheet') ? document.querySelector('.sheet').getAnimations().some((a) => a.playState === 'running') : null })");
    let back = false;
    for (const t0 = Date.now(); !back && Date.now() - t0 < 8000;) { back = await js("Boolean(document.querySelector('app-settings .settings-tab')) && !(document.querySelector('.sheet') ? document.querySelector('.sheet').getAnimations().some((a) => a.playState === 'running') : false)"); if (!back) await pause(200); }
    if (!back) console.error('settings back: ' + (await sheetState()));
    report.settingsBack = back;
  } else { report.settingsBack = true; }

  await smokeStep('updates');
  // The update banner runs the whole flow in the app: an available state offers the download, the button's action
  // calls the bridge command it says it does, the download shows its progress, ready offers the restart, and a failure
  // says so. The shell records every bridge command the page calls, so the assertion reads the command actually sent.
  const bannerCommand = () => js("(() => { const b = document.querySelector('.app-notice .app-notice-action'); if (!b) return null; const c = b.dataset.command; b.click(); return c; })()");
  const called = async (name) => { for (let i = 0; i < 50 && !smokeCalls.includes(name); i += 1) await pause(100); return smokeCalls.includes(name); };
  smokeCalls.length = 0;
  wc.send('bridge:event:update.state', { state: 'available', version: '9.9.9', canInstall: true });
  await waitFor("Boolean(document.querySelector('.app-notice .app-notice-action'))", 10000);
  const downloadCommand = await bannerCommand();
  report.updateDownloadAction = downloadCommand === 'updates.download' && (await called('updates.download'));
  wc.send('bridge:event:update.state', { state: 'downloading', version: '9.9.9', percent: 0.5, detail: '5.0 MB of 12 MB', canInstall: true });
  await waitFor("Boolean(document.querySelector('.app-notice .app-notice-progress'))", 10000);
  report.updateBanner = await js("(() => { const p = document.querySelector('.app-notice-progress'); return Boolean(p) && Number(p.value) > 0 && Number(p.value) < 1; })()");
  smokeCalls.length = 0;
  wc.send('bridge:event:update.state', { state: 'ready', version: '9.9.9', canInstall: true });
  await waitFor("Boolean(document.querySelector('.app-notice .app-notice-action'))", 10000);
  const installCommand = await bannerCommand();
  report.updateInstallAction = installCommand === 'updates.install' && (await called('updates.install'));
  wc.send('bridge:event:update.state', { state: 'error', version: '9.9.9', detail: 'The download was interrupted.', canInstall: true });
  // Wait for the failure itself: the ready card is already on screen, and the page redraws it a moment after the event.
  await waitFor("(document.querySelector('.app-notice')?.textContent || '').includes('interrupted')", 10000).catch(() => {});
  report.updateFailure = await js("(() => { const b = document.querySelector('.app-notice'); return Boolean(b) && b.textContent.includes('interrupted') && Boolean(b.querySelector('.app-notice-action')); })()");
  // A new check replaces the failure with the check in progress, which offers nothing to press, and a check that finds
  // nothing newer says so and is dismissed in the page, which clears the banner.
  wc.send('bridge:event:update.state', { state: 'checking' });
  await waitFor("(document.querySelector('.app-notice')?.textContent || '').includes('Checking for updates') && !document.querySelector('.app-notice .app-notice-action')", 10000);
  // The check in progress is a transient state, so its answer waits out the min-visible floor rather than flashing it.
  const checkSeen = Date.now();
  wc.send('bridge:event:update.state', { state: 'current', version: '0.0.0', canInstall: true });
  await waitFor("(document.querySelector('.app-notice')?.textContent || '').includes('latest version')", 10000);
  const floorMs = Number.parseFloat(await js("getComputedStyle(document.documentElement).getPropertyValue('--motion-min-visible')"));
  report.noticeFloor = Number.isFinite(floorMs) && floorMs > 0 && Date.now() - checkSeen >= floorMs / 2;
  smokeCalls.length = 0;
  await dismissNotice({ js });
  await pause(300);
  // Closing marks the notice read on every device (issue 342): it writes a setting, so the page re-applies its settings to
  // the shell, but it never runs an update command.
  report.updateBannerCleared = await js("!document.querySelector('.app-notice')") && !smokeCalls.some((c) => /^updates\.(download|install|check)/.test(c));
  // The same update event updates one card and its progress node, without replaying arrival.
  await js("document.querySelector('app-root').onUpdate({state:'downloading',version:'9.9.10',percent:0.2,canInstall:true})");
  await waitFor("Boolean(document.querySelector('.app-notice-progress'))");
  await js("window.noticeProofNode = document.querySelector('.app-notice-progress'); document.querySelector('app-root').onUpdate({state:'downloading',version:'9.9.10',percent:0.8,canInstall:true})");
  await waitFor("document.querySelector('.app-notice-progress')?.value === 0.8");
  report.noticeInPlace = await js("window.noticeProofNode === document.querySelector('.app-notice-progress') && document.querySelectorAll('.app-notice').length === 1");
  await dismissNotice({ js });
  await waitFor("!document.querySelector('.app-notice')");
  await js("document.querySelector('app-root').onUpdate({state:'downloading',version:'9.9.10',percent:0.9,canInstall:true})");
  report.noticeDismissed = await js("!document.querySelector('.app-notice')");
  report.updates = report.updateDownloadAction && report.updateBanner && report.updateInstallAction && report.updateFailure && report.updateBannerCleared && report.noticeInPlace && report.noticeDismissed && report.noticeFloor;
  // A red updates check names the step that failed, and the bridge calls a close made, rather than one bare false.
  if (!report.updates) console.error('updates: ' + JSON.stringify({ download: report.updateDownloadAction, banner: report.updateBanner, install: report.updateInstallAction, failure: report.updateFailure, cleared: report.updateBannerCleared, inPlace: report.noticeInPlace, dismissed: report.noticeDismissed, floor: report.noticeFloor, calls: smokeCalls }));

  // Issue 167: the sections are tabs, one per section the schema declares and in its order, and every setting is
  // reached from one. Each tab is pressed in turn: its section alone shows, and every key it offers is drawn inside
  // the window. The same walk runs at a phone's width below, so a setting the desktop offers and a phone does not
  // fails here rather than ships.
  const tabSel = (id) => "document.querySelector('app-settings .settings-tab[data-tab=\"" + id + "\"]')";
  const showTab = async (id) => {
    await js(tabSel(id) + '.click()');
    await waitFor(tabSel(id) + ".getAttribute('aria-selected') === 'true'", 5000);
    await pause(200);
  };
  // Issue 253: the About row is the last thing in EVERY tab's own body, reached by scrolling that tab's body to its
  // end. The walk presses each tab the schema declares, scrolls its body to the bottom and reads the row (its label,
  // its version on the right and its chevron), so a tab added later without one fails here at both widths.
  const aboutInPanel = "(() => { const s = document.querySelector('app-settings'); const body = s.querySelector('.sheet-body'); const panel = s.querySelector('.sheet-section:not([hidden])'); const row = panel && panel.lastElementChild; const isRow = Boolean(row && row.classList.contains('settings-about-row')); const btn = isRow ? row.querySelector('button[data-action=about]') : null; const labelEl = btn ? btn.querySelector('.setting-label') : null; const value = btn ? btn.querySelector('.setting-nav-value') : null; const chevron = btn ? btn.querySelector('.icon[data-icon=chevron-right]') : null; body.scrollTop = body.scrollHeight; const br = body.getBoundingClientRect(); const rr = btn ? btn.getBoundingClientRect() : null; const valueRight = Boolean(value && labelEl && value.getBoundingClientRect().left > labelEl.getBoundingClientRect().left); return { last: isRow, label: labelEl ? labelEl.textContent.trim() : '', value: Boolean(value && value.textContent.trim().length > 0), valueRight, chevron: Boolean(chevron), reached: Boolean(rr && rr.height > 0 && rr.top >= br.top - 1 && rr.bottom <= br.bottom + 1) }; })()";
  const walkAbout = (w) => Boolean(w && w.about && w.about.last && w.about.label === 'About' && w.about.value && w.about.valueRight && w.about.chevron && w.about.reached);
  const tabWalk = async () => {
    const out = {};
    for (const tab of settingsTabs()) {
      await showTab(tab.id);
      out[tab.id] = await js("(() => { const keys = " + JSON.stringify(tab.keys) + "; const s = document.querySelector('app-settings'); const shown = [...s.querySelectorAll('.sheet-section')].filter((x) => !x.hidden && x.getBoundingClientRect().height > 0).map((x) => x.dataset.section); const seen = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= innerWidth + 0.5; }; const panel = s.querySelector('.sheet-section:not([hidden])'); const missing = keys.filter((k) => !seen(panel.querySelector('[data-key=\"' + k + '\"]'))); const extra = " + JSON.stringify(tab.kind) + " === 'about' ? seen(panel.querySelector('[data-action=about]')) : " + JSON.stringify(tab.kind) + " === 'device' ? seen(panel.querySelector('[data-action=signout]')) : true; return { shown: shown.join('|'), missing, extra, doc: document.documentElement.scrollWidth <= innerWidth }; })()");
      out[tab.id].about = await js(aboutInPanel);
    }
    return out;
  };
  const tabsOk = (walk) => settingsTabs().every((t) => walk[t.id] && walk[t.id].shown === t.id && walk[t.id].missing.length === 0 && walk[t.id].extra && walk[t.id].doc && walkAbout(walk[t.id]));
  const tabLabels = await js("[...document.querySelectorAll('app-settings [role=tablist] [role=tab]')].map((t) => t.textContent.trim()).join('|')");
  const desktopWalk = await tabWalk();
  report.settingsTabs = tabLabels === settingsTabs().map((t) => t.label).join('|') && tabsOk(desktopWalk);
  if (!report.settingsTabs) console.error('settings tabs: ' + JSON.stringify({ tabLabels, desktopWalk }));
  // The app icon: Follow theme, drawn by the page in the theme in force, then the fixed palettes; a choice is written to
  // the server like any setting and applied by this shell to the images it draws (and the Dock on macOS). Put back to
  // the default after.
  await showTab('appearance');
  const iconChoice = (id) => "document.querySelector('app-settings .app-icon-choice[data-icon-id=\"" + id + "\"]')";
  await waitFor("[...document.querySelectorAll('app-settings .app-icon-choice img')].every((i) => i.complete && i.naturalWidth > 0)", 10000).catch(() => {});
  const iconPictures = await js("[...document.querySelectorAll('app-settings .app-icon-choice img')].length === " + appIconCount + " && [...document.querySelectorAll('app-settings .app-icon-choice img')].every((i) => i.complete && i.naturalWidth > 0)");
  // Follow theme shows the picture of the offered icon nearest the theme's accent (issue 337), its own generated picture.
  const accentNow = await js("getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim()");
  const themePicture = await js(iconChoice('theme') + ".querySelector('img').getAttribute('src')") === 'assets/app-icons/' + themeMatch(accentNow) + '.png';
  const iconPick = 'rosa_dark';
  const fixedOf = (id) => { const c = appIconVariants.find((i) => i.id === id); return { scheme: c.scheme, colors: c.colors }; };
  await waitFor('Boolean(' + iconChoice(iconPick) + ') && !' + iconChoice(iconPick) + '.disabled', 10000);
  await js(iconChoice(iconPick) + '.click()');
  for (let i = 0; i < 50 && ((await held())['appearance.appIcon'] !== iconPick || appIconApplied !== iconPick); i += 1) await pause(200);
  const iconHeld = (await held())['appearance.appIcon'] === iconPick;
  const iconApplied = appIconApplied === iconPick;
  // A fixed palette stands in for the theme in the images the shell draws (the tray's mark is the palette's).
  const fixedMark = shellIcons({ platform: process.platform, masters: iconMasters, tokens: tokenSpec.color, fixed: fixedOf(iconPick) }).palette.mark;
  const iconDrawn = smokeIcons.length > 0 && smokeIcons.at(-1).mark === fixedMark;
  const iconMarked = await js(iconChoice(iconPick) + ".getAttribute('aria-checked') === 'true'");
  // A desktop notification wears the app icon in force (issue 360): on Windows and Linux the fixed palette's, drawn
  // as the window icon is; on macOS none of ours, so the bundle's icon stands. Raised through the page's own bridge.
  const noticeIconOf = async (title) => {
    smokeNotices.length = 0;
    await js("window.bridge.call('notify', " + JSON.stringify({ title, body: 'Icon' }) + ')');
    const raised = smokeNotices.find((n) => n.title === title);
    return raised ? { icon: raised.icon, image: raised.image } : { icon: undefined };
  };
  const noticeFixed = await noticeIconOf('Icon notice fixed');
  if (noticeFixed.image) { try { writeFileSync(path.join(SMOKE, 'notice-icon-' + iconPick + '.png'), encodePng(noticeFixed.image)); } catch { /* a capture never fails the smoke */ } }
  await waitFor('!' + iconChoice(appIconSpec.default) + '.disabled', 10000);
  await js(iconChoice(appIconSpec.default) + '.click()');
  for (let i = 0; i < 50 && appIconApplied !== appIconSpec.default; i += 1) await pause(200);
  const themeAgain = smokeIcons.at(-1).mark !== fixedMark;
  const noticeDefault = await noticeIconOf('Icon notice default');
  if (noticeDefault.image) { try { writeFileSync(path.join(SMOKE, 'notice-icon-' + appIconSpec.default + '.png'), encodePng(noticeDefault.image)); } catch { /* a capture never fails the smoke */ } }
  const noticeWant = process.platform === 'darwin' ? { fixed: null, default: null } : { fixed: fixedMark, default: smokeIcons.at(-1).mark };
  report.noticeIcon = noticeFixed.icon === noticeWant.fixed && noticeDefault.icon === noticeWant.default && (process.platform === 'darwin' || noticeFixed.icon !== noticeDefault.icon);
  console.log('notice icon: ' + JSON.stringify({ platform: process.platform, fixed: noticeFixed.icon, default: noticeDefault.icon, want: noticeWant }));
  report.appIcon = iconPictures && themePicture && iconHeld && iconApplied && iconDrawn && iconMarked && themeAgain && appIconApplied === appIconSpec.default && (await held())['appearance.appIcon'] === appIconSpec.default;
  if (!report.appIcon) console.error('app icon: ' + JSON.stringify({ iconPictures, themePicture, iconHeld, iconApplied, iconDrawn, iconMarked, themeAgain, now: appIconApplied }));

  await putSettings({ 'appearance.theme': null, 'appearance.skin': 'system' });
  await showTab('behavior');
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('05e-settings-behavior.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('05f-settings-behavior-dark.png');
  await showTab('appearance');
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('05-settings.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('05b-settings-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);

  await smokeStep('sheet');
  // The sheet's shape: the whole top strip is the back control, and the ways back are the strip, Escape and a press
  // on the backdrop. The hit area is read with elementFromPoint, so it is the real click target at the strip's own
  // corners rather than the label alone. A press INSIDE the card, and a drag that starts inside and is released over
  // the backdrop, must both leave the page where it is; only a press that both starts and ends on the backdrop
  // returns. This is the desktop smoke's check for what the sibling app proves with its own per-page overflow probes.
  const sheetHit = (tag) => js('(() => { const b = document.querySelector("' + tag + ' [data-close=sheet]"); if (!b) return false; const r = b.getBoundingClientRect(); const cx = r.left + r.width / 2; const cy = r.top + r.height / 2; const k = r.width * 0.35; const pts = [[cx, cy], [cx - k, cy], [cx + k, cy], [cx, cy - k], [cx, cy + k]]; return pts.every(function (q) { const el = document.elementFromPoint(q[0], q[1]); return Boolean(el) && b.contains(el); }); })()');
  const pressSheet = (downSel, upSel) => js('(() => {' +
    ' var down = ' + JSON.stringify(downSel) + '; var up = ' + JSON.stringify(upSel) + ';' +
    ' var scrim = document.querySelector(".sheet-scrim");' +
    ' var card = document.querySelector(".sheet");' +
    ' var sr = scrim.getBoundingClientRect(); var cr = card.getBoundingClientRect();' +
    ' var at = function (sel) { return sel === "backdrop" ? [sr.left + 6, sr.top + 6] : [cr.left + 14, cr.top + 14]; };' +
    ' var a = at(down); var b = at(up);' +
    ' var ev = function (type, q, buttons) { return new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 21, pointerType: "mouse", isPrimary: true, clientX: q[0], clientY: q[1], button: 0, buttons: buttons }); };' +
    ' (down === "backdrop" ? scrim : card).dispatchEvent(ev("pointerdown", a, 1));' +
    ' (up === "backdrop" ? scrim : card).dispatchEvent(ev("pointerup", b, 0));' +
    ' return true; })()');
  const proveAppNotices = async () => {
    const originalSize = w.getSize();
    const originalMinimum = w.getMinimumSize();
    w.setMinimumSize(320, 400);
    const originalTheme = nativeTheme.themeSource;
    const geometry = "(() => { const card = document.querySelector('.app-notice'); if (!card) return false; const r = card.getBoundingClientRect(); const mac = document.querySelector('.app-window')?.dataset.platform === 'darwin'; const lights = { left: 0, top: 0, right: 16 + 56, bottom: 32 }; const controls = [...document.querySelectorAll('.window-control, app-composer button, app-composer textarea')]; const clearOf = (q) => !q.width || !q.height || r.right <= q.left || r.left >= q.right || r.bottom <= q.top || r.top >= q.bottom; window.__noticeTop = Math.round(r.top); return (!mac || (r.top <= 16 && clearOf(lights))) && r.width > 200 && r.left >= 0 && r.right <= innerWidth && controls.every((b) => { const q = b.getBoundingClientRect(); return !q.width || !q.height || r.right <= q.left || r.left >= q.right || r.bottom <= q.top || r.top >= q.bottom; }); })()";
    // On a phone the notice must clear EVERY control the visible surface offers, the open drawer's included: its Edit
    // control, its rows and the conversation's own header and composer. Each state is read once it has settled, and
    // what the card lands on is named in the report, so a failure says which control was covered rather than only that
    // one was. The scrim is the drawer's backdrop, not a control on the surface, and the card's own buttons are its own.
    // A control counts where it can be seen: its box is cut to every scrolling or clipping ancestor and to the window,
    // so a message's actions scrolled out of the list above are not read as sitting under the card. A control the
    // notice overlaps is not a failure when the notice is the topmost thing where they overlap (issue 253): a floating
    // card may cover part of a control, but it takes the press at every point it covers, so only a control with an
    // overlapped point still reachable beside the card fails.
    const covered = () => js("(() => { const card = document.querySelector('.app-notice'); if (!card) return ['no notice']; const r = card.getBoundingClientRect(); const shown = (el) => { const q = el.getBoundingClientRect(); let l = Math.max(q.left, 0), t = Math.max(q.top, 0), rt = Math.min(q.right, innerWidth), b = Math.min(q.bottom, innerHeight); for (let a = el.parentElement; a; a = a.parentElement) { const s = getComputedStyle(a); if (s.overflowX === 'visible' && s.overflowY === 'visible') continue; const c = a.getBoundingClientRect(); l = Math.max(l, c.left); t = Math.max(t, c.top); rt = Math.min(rt, c.right); b = Math.min(b, c.bottom); } return rt > l && b > t ? { left: l, top: t, right: rt, bottom: b } : null; }; return [...document.querySelectorAll('button, input, select, textarea, a[href], [role=button], [role=option], .chat-row')].filter((el) => !card.contains(el) && !el.classList.contains('scrim') && getComputedStyle(el).visibility !== 'hidden').filter((el) => { const q = shown(el); if (!q) return false; const l = Math.max(q.left, r.left), t0 = Math.max(q.top, r.top), rt = Math.min(q.right, r.right), b = Math.min(q.bottom, r.bottom); if (rt <= l || b <= t0) return false; const t = document.elementFromPoint((l + rt) / 2, (t0 + b) / 2); return !(t && t.closest && t.closest('.app-notice')); }).map((el) => (el.className || el.tagName.toLowerCase()) + ':' + (el.getAttribute('aria-label') || el.textContent.trim().slice(0, 24))); })()");
    const pane = (want) => js("(() => { const root = document.querySelector('app-root'); if (" + JSON.stringify(want) + " === 'list') root.listOpen = true; else root.closeDrawer(); return true; })()");
    const clear = {};
    const listWasOpen = await js("document.querySelector('app-root').listOpen");
    for (const [label, width, height, theme, drawer] of [['light', 1100, 800, 'light'], ['dark', 1100, 800, 'dark'], ['mobile', 390, 844, 'light', 'list'], ['mobile-conversation', 390, 844, 'light', 'conversation']]) {
      w.setSize(width, height);
      nativeTheme.themeSource = theme;
      if (drawer) {
        await pane(drawer);
        await waitFor("document.querySelector('.shell')?.dataset.pane === " + JSON.stringify(drawer), 5000);
        await pause(400); // the drawer slides on a 160ms transition; read the settled surface, not a frame of it.
      }
      await js("document.querySelector('app-root').onUpdate({state:'downloading',version:'9.9.11',percent:0.6,detail:'6 MB of 10 MB',canInstall:true})");
      await waitFor("Boolean(document.querySelector('.app-notice-progress'))");
      if (drawer) {
        let hits = await covered();
        for (const t0 = Date.now(); hits.length && Date.now() - t0 < 3000; hits = await covered()) await pause(100);
        clear[label] = hits;
      } else {
        await waitFor(geometry);
      }
      await shot('05-notices-' + label + '.png');
    }
    await js("document.querySelector('app-root').listOpen = " + JSON.stringify(Boolean(listWasOpen)));
    report.noticeClearMobile = Object.values(clear).every((hits) => hits.length === 0);
    report.noticeCovers = clear;
    report.updates = report.updates && report.noticeClearMobile;
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    // The motion is Sonner's (issue 556): under reduced motion its own stylesheet stills the card that moves.
    report.noticeReducedMotion = await js("(() => { const t = document.querySelector('[data-sonner-toast]'); if (!t) return false; const s = getComputedStyle(t); return s.animationName === 'none' && s.transitionDuration.split(',').every((d) => parseFloat(d) === 0); })()");
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    report.updates = report.updates && report.noticeReducedMotion;
    await dismissNotice({ js });
    await waitFor("!document.querySelector('.app-notice')");
    w.setMinimumSize(...originalMinimum);
    w.setSize(...originalSize);
    nativeTheme.themeSource = originalTheme;
  };
  const sheetVisible = () => js("Boolean(document.querySelector('.sheet'))");
  const sideways = async () => js("(() => { const d = document.documentElement; return { inner: window.innerWidth, doc: d.scrollWidth, body: document.body.scrollWidth }; })()");

  await waitFor("Boolean(document.querySelector('app-settings [data-close=sheet]'))");
  report.sheetHitArea = await sheetHit('app-settings');
  await pressSheet('card', 'card');
  await pause(200);
  report.sheetInsideKeeps = await sheetVisible();
  await pressSheet('card', 'backdrop');
  await pause(200);
  report.sheetDragKeeps = await sheetVisible();
  await pressSheet('backdrop', 'backdrop');
  await waitFor("!document.querySelector('.sheet')", 10000);
  await smokeStep('app notices');
  await proveAppNotices();
  await smokeStep('sheet');
  report.sheetBackdropReturns = !(await sheetVisible());

  // Escape is the keyboard's own way back, and the strip names the key that does it.
  await js("document.querySelector('.sidebar-head .gear-button').click()");
  await waitFor("Boolean(document.querySelector('app-settings [data-close=sheet]'))");
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await waitFor("!document.querySelector('.sheet')", 10000);
  report.sheetEscapeReturns = !(await sheetVisible());

  // The card is only as wide as its content needs: at a narrow window the page and the card must not scroll sideways.
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  await js("document.querySelector('.sidebar-head .gear-button').click()");
  await waitFor("Boolean(document.querySelector('app-settings [data-close=sheet]'))");
  await cdp('Emulation.setDeviceMetricsOverride', { width: 400, height: 720, deviceScaleFactor: 1, mobile: false });
  await pause(300);
  const narrowSettings = await sideways();
  report.sheetWidthSettings = narrowSettings.doc <= narrowSettings.inner && narrowSettings.body <= narrowSettings.inner;

  await smokeStep('phone settings and about');
  // Issue 167: on a phone Settings is a page that fills the screen, not a card, with the same tabs and every setting the
  // desktop offers; issue 168: its way back to the chats list is the chats icon, labelled with where it goes.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  await pause(400);
  const phonePage = await js("(() => { const sheet = document.querySelector('.sheet'); const s = sheet.getBoundingClientRect(); const x = document.querySelector('app-settings [data-close=sheet]'); const vis = (e) => Boolean(e) && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; const icon = x && x.querySelector('.icon'); const cs = getComputedStyle(sheet); return { floats: s.left > 1 && s.right < innerWidth - 1 && s.top > 1 && s.bottom < innerHeight, rounded: parseFloat(cs.borderTopLeftRadius) > 0 && parseFloat(cs.borderBottomLeftRadius) > 0, handle: vis(document.querySelector('app-settings .sheet-handle')), x: vis(x), label: x ? x.getAttribute('aria-label') : '', icon: icon ? icon.dataset.icon : '', iconDrawn: vis(icon), blur: (() => { const sc = getComputedStyle(document.querySelector('.sheet-scrim')); return /blur/.test(sc.backdropFilter || sc.webkitBackdropFilter || ''); })() }; })()");
  const phoneWalk = await tabWalk();
  await showTab('appearance');
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('05g-settings-phone.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('05h-settings-phone-dark.png');
  await showTab('behavior');
  await shot('05j-settings-phone-behavior-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('05i-settings-phone-behavior.png');
  report.phoneSettings = phonePage.floats && phonePage.rounded && phonePage.handle && phonePage.blur && phonePage.x && phonePage.label === 'Close settings' && phonePage.icon === 'x' && phonePage.iconDrawn && tabsOk(phoneWalk);
  if (!report.phoneSettings) console.error('phone settings: ' + JSON.stringify({ phonePage, phoneWalk }));
  // Issue 253: the About row is the last thing in every tab's own body at 390px too, reached by scrolling that tab's
  // body to its end; the walk above runs the same check at the phone's 375.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 390', 5000);
  await pause(300);
  const aboutWalk390 = await tabWalk();
  report.aboutEverywhere = tabsOk(aboutWalk390);
  if (!report.aboutEverywhere) console.error('about everywhere: ' + JSON.stringify(aboutWalk390));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  await pause(200);
  // About is reached from the About row, which is the last thing in every tab's own body rather than a tab
  // (issues 244, 253): open it with the last tab in force, so the way back can be checked to land there.
  await showTab('device');

  // The way into About and back out, at a phone's width (2026-10-12, 2026-10-13): the About row sits apart from
  // the section above it, About rises from the bottom edge while the Settings card slides down out of the way, and the
  // back press slides Settings straight back up while About goes down: one travel each way, never a resize, and
  // nothing moving once About has gone. Every frame is sampled where each card is drawn.
  // Motion is measured with motion on: a CI host with animation off reports reduced motion, where a sheet cuts
  // straight to its place by design, so the earlier preference is put back afterwards.
  const motionWas = await js("matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference'");
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  // A host with animation off had cut each sheet into place; switching motion on restarts that arrival, so it is let
  // finish before anything is measured.
  await js("(() => { for (const a of document.getAnimations()) a.finish(); return true; })()");
  await pause(300);
  report.aboutRowGap = await js("(() => { const panel = document.querySelector('app-settings .sheet-section:not([hidden])'); const row = panel && panel.querySelector('.settings-about-row'); const prev = row && row.previousElementSibling; if (!prev) return null; return Math.round(row.getBoundingClientRect().top - prev.getBoundingClientRect().bottom); })()");
  const settingsRest = await js("Math.round(document.querySelector('.sheet[data-view=settings]').getBoundingClientRect().top)");
  // Each sheet motion is read on its own clock, never on whatever frames the runner happens to draw (issue 535): the press
  // and the render it asks for run in one evaluation, before any frame, and the motions that render started (the card
  // arriving or leaving, the card under it sliding, their dims; never a finished one an earlier arrival left, which
  // would be sought back too) are paused and stepped from their start to their end,
  // each step read where the cards are drawn. An Intel runner once drew no frame for 430 ms around a 350 ms motion and
  // the check saw nothing move; stepped this way the motion is read as designed on any runner. The motions then play
  // out, so a departure still ends on its own animationend, as it does for a person.
  const seekSheets = (press) => '(async () => { const root = document.querySelector("app-root"); ' + press + '; await root.updateComplete; for (const el of document.querySelectorAll("app-sheet, app-about, app-settings")) await el.updateComplete; const scrims = [...document.querySelectorAll(".sheet-scrim")]; const motions = document.getAnimations().filter((m) => m.playState !== "finished" && m.effect && m.effect.target && scrims.some((s) => s.contains(m.effect.target))); for (const m of motions) m.pause(); const end = Math.max(0, ...motions.map((m) => m.effect.getComputedTiming().endTime)); const read = (t) => { const a = document.querySelector(".sheet[data-view=about]"); const s = document.querySelector(".sheet[data-view=settings]"); const ar = a && a.getBoundingClientRect(); const sr = s && s.getBoundingClientRect(); return { t: Math.round(t), about: ar ? Math.round(ar.top) : null, aboutH: ar ? Math.round(ar.height) : null, settings: sr ? Math.round(sr.top) : null, settingsW: sr ? Math.round(sr.width) : null }; }; const frames = []; for (let i = 0; i <= 24; i += 1) { const t = end * i / 24; for (const m of motions) m.currentTime = t; frames.push(read(t)); } for (const m of motions) m.play(); return frames; })()';
  const riseFrames = await js(seekSheets("document.querySelector('app-settings .sheet-section:not([hidden]) [data-action=about]').click()"));
  await waitFor("Boolean(document.querySelector('.sheet[data-view=about]')) && !document.getAnimations().some((m) => m.playState === 'running' && m.effect && m.effect.target && m.effect.target.closest && m.effect.target.closest('.sheet-scrim'))", 5000);
  const riseSeen = riseFrames.filter((f) => f.about !== null);
  const aboutRest = riseSeen[riseSeen.length - 1];
  const vh = await js('window.innerHeight');
  const settingsDown = riseFrames[riseFrames.length - 1].settings;
  // About rises: first drawn at least half its height below its rest, only ever moving up. Settings goes down: it
  // ends below the screen, it only ever moves down, and it never changes width.
  report.aboutRises = Boolean(aboutRest) && riseSeen.length > 3 && riseSeen[0].about - aboutRest.about >= aboutRest.aboutH / 2 && riseSeen.every((f, i) => i === 0 || f.about <= riseSeen[i - 1].about + 1);
  const settingsOut = riseFrames.filter((f) => f.settings !== null);
  report.settingsSlidesDown = settingsDown >= vh - 2 && settingsOut.every((f, i) => i === 0 || f.settings >= settingsOut[i - 1].settings - 1) && new Set(settingsOut.map((f) => f.settingsW)).size === 1;
  if (!report.aboutRises || !report.settingsSlidesDown) console.error('about rises: ' + JSON.stringify({ settingsRest, settingsDown, vh, frames: riseFrames.slice(0, 50) }));
  const backFrames = await js(seekSheets("document.querySelector('app-about .sheet-back').click()"));
  await waitFor("!document.querySelector('.sheet[data-view=about]')", 5000);
  const settingsBack = await js("Math.round(document.querySelector('.sheet[data-view=settings]').getBoundingClientRect().top)");
  const lastAbout = backFrames.reduce((at, f, i) => (f.about !== null ? i : at), -1);
  const back = backFrames.filter((f) => f.settings !== null);
  // One motion: Settings is already on its way up while About is still drawn, it only ever moves up, it arrives where
  // it rested before, and nothing moves once About has gone.
  const upEarly = backFrames.slice(0, lastAbout + 1).some((f) => f.settings !== null && f.settings < settingsDown - 20);
  const onlyUp = back.every((f, i) => i === 0 || f.settings <= back[i - 1].settings + 1);
  const stillAfter = backFrames.slice(lastAbout + 1).every((f) => f.settings === null || Math.abs(f.settings - settingsRest) <= 1);
  report.aboutBackSmooth = lastAbout >= 0 && upEarly && onlyUp && stillAfter && Math.abs(settingsBack - settingsRest) <= 1 && new Set(back.map((f) => f.settingsW)).size === 1;
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motionWas }] });
  if (!report.aboutBackSmooth) console.error('about back: ' + JSON.stringify({ settingsRest, settingsDown, settingsBack, lastAbout, upEarly, onlyUp, stillAfter, frames: backFrames.slice(0, 60) }));
  await waitFor("!document.querySelector('app-about')", 5000);
  await pause(300);

  // About: a page of its own on every platform (issue 171), opened from Settings' last row, every value from the half
  // that owns it, and checked at the same narrow width. Its structure is read the same way at a phone's width and at the
  // desktop's, and the two must match: one component, one page, whatever the window.
  const aboutStructure = "(() => { const a = document.querySelector('app-about'); const i = a && a.querySelector('.about-icon'); return a ? JSON.stringify({ title: (a.querySelector('.sheet-title') || {}).textContent || '', back: (a.querySelector('.sheet-back') || { getAttribute: () => '' }).getAttribute('aria-label') || '', parts: [...a.querySelectorAll('.sheet-body > [data-section]')].map((s) => s.dataset.section), icon: Boolean(i && i.complete && i.naturalWidth > 0 && i.getBoundingClientRect().width > 0 && i.getBoundingClientRect().top < a.querySelector('[data-action=check-updates]').getBoundingClientRect().top), check: Boolean(a.querySelector('button[data-action=check-updates]')), rows: [...a.querySelectorAll('.about-row')].map((r) => r.dataset.key) }) : null; })()";
  const aboutRow = await js("(() => { const s = document.querySelector('app-settings'); const panel = s && s.querySelector('.sheet-section:not([hidden])'); const row = panel && panel.lastElementChild; const tabs = [...s.querySelectorAll('.settings-tab')].map((t) => t.dataset.tab); return Boolean(row && row.classList.contains('settings-about-row') && row.querySelector('button[data-action=about]') && tabs.length > 0 && !tabs.includes('about') && !document.querySelector('app-settings app-about')); })()");
  await js("document.querySelector('app-settings .sheet-section:not([hidden]) [data-action=about]').click()");
  await waitFor(aboutShown);
  await pause(1000);
  report.sheetHitAreaAbout = await sheetHit('app-about');
  const narrowAbout = await sideways();
  report.sheetWidthAbout = narrowAbout.doc <= narrowAbout.inner && narrowAbout.body <= narrowAbout.inner;
  // The phone: the same page at a phone's width, light and dark.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  await pause(300);
  const phoneAbout = await js(aboutStructure);
  nativeTheme.themeSource = 'light';
  await pause(300);
  await shot('06c-about-phone.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('06d-about-phone-dark.png');
  nativeTheme.themeSource = 'light';
  // The notice is seen (issue 253): it floats above the sheet, its dismiss control is the topmost thing at its centre,
  // and the sheet under it did not move when the notice appeared, so a notice never pushes the page down.
  await js("window.__sheetTop = document.querySelector('.sheet[data-view=about]') && document.querySelector('.sheet[data-view=about]').getBoundingClientRect().top");
  const noticeSeen = "(() => { const n = document.querySelector('.app-notice'); const d = n && n.querySelector('.close-button'); if (!d || !(n.textContent || '').includes('does not update itself')) return false; const r = d.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const sheet = document.querySelector('.sheet[data-view=about]'); return Boolean(top && top.closest('.close-button') && sheet && document.querySelector('app-about') && Math.abs(sheet.getBoundingClientRect().top - window.__sheetTop) < 1); })()";
  await js("document.querySelector('app-about [data-action=check-updates]').click()");
  const phoneNoticeRead = await awaitNotice({ js, waitFor }, noticeSeen, 10000);
  report.aboutPhoneNotice = phoneNoticeRead.seen;
  await waitFor("!document.querySelector('app-about [data-action=check-updates]').dataset.press", 5000).catch(() => {});
  await pause(300);
  await shot('06g-about-phone-notice.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('06h-about-phone-notice-dark.png');
  nativeTheme.themeSource = 'light';
  await dismissNotice({ js });
  await waitFor("!document.querySelector('.app-notice')", 5000);
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  await pause(300);
  const desktopAbout = await js(aboutStructure);
  report.aboutSameEverywhere = Boolean(desktopAbout) && desktopAbout === phoneAbout;
  const aboutPage = desktopAbout ? JSON.parse(desktopAbout) : {};
  report.aboutPage = aboutRow && aboutPage.title === 'About' && aboutPage.back === 'Back to settings' && aboutPage.parts.join('|') === 'identity|updates|build' && aboutPage.icon && aboutPage.check;
  await pause(200);
  await shot('06-about.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('06b-about-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);
  // Check for updates runs the tray's own check, and its answer is the app notice; a run with no updater says why.
  // The width differs from the phone check above, so the sheet's resting place is read again here: noticeSeen holds the
  // sheet to where it was just before the notice appeared.
  await js("window.__sheetTop = document.querySelector('.sheet[data-view=about]') && document.querySelector('.sheet[data-view=about]').getBoundingClientRect().top");
  await js("document.querySelector('app-about [data-action=check-updates]').click()");
  const checkNoticeRead = await awaitNotice({ js, waitFor }, noticeSeen, 10000);
  report.aboutCheckNotice = checkNoticeRead.seen;
  await waitFor("!document.querySelector('app-about [data-action=check-updates]').dataset.press", 5000).catch(() => {});
  await pause(300);
  await shot('06e-about-check-notice.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('06f-about-check-notice-dark.png');
  nativeTheme.themeSource = 'light';
  await dismissNotice({ js });
  await waitFor("!document.querySelector('.app-notice')", 5000);
  // A second press after the notice was dismissed is a new question, so its answer shows again.
  await js("document.querySelector('app-about [data-action=check-updates]').click()");
  const againNoticeRead = await awaitNotice({ js, waitFor }, "(document.querySelector('.app-notice')?.textContent || '').includes('does not update itself')", 10000);
  report.aboutCheckAgain = againNoticeRead.seen;
  // What each About notice wait measured, so a notice that did not appear fails the about check with what was there.
  report.aboutNotices = { phone: phoneNoticeRead, check: checkNoticeRead, again: againNoticeRead };
  await dismissNotice({ js });
  await waitFor("!document.querySelector('.app-notice')", 5000);
  // The client's own build and the server's, in chela's order, each value copyable, the links, and the one action that
  // copies the lot.
  const aboutOrder = ['product', 'version', 'channel', 'build', 'commit', 'builtAt', 'serverVersion', 'serverCommit', 'serverChannel', 'serverBuild', 'serverBuiltAt', 'platform', 'arch', 'electron', 'chromium', 'node', 'installSource', 'packaged', 'updateChannel', 'serverPlatform', 'engine.kind', 'engine.version', 'apiVersion'];
  const aboutSeen = await js("(() => ({ keys: [...document.querySelectorAll('app-about .about-row')].map((r) => r.dataset.key), copyable: [...document.querySelectorAll('app-about .about-row')].every((r) => Boolean(r.querySelector('button.about-value'))), links: [...document.querySelectorAll('app-about .about-link')].map((a) => a.dataset.link), electron: (document.querySelector('app-about .about-row[data-key=electron] .about-value-text') || {}).textContent || '', copyAll: Boolean(document.querySelector('app-about .about-copy')), unknown: [...document.querySelectorAll('app-about .about-row .about-value-text')].some((e) => e.textContent === 'Unknown') }))()");
  // Back from About returns to Settings, the page it was pushed over.
  // The same slide on the desktop (2026-10-13): Settings waits below the screen while About is up, and the back
  // press slides it straight up as About goes down, keeping its width, at rest once About has gone.
  const deskMotionWas = await js("matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference'");
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await js("(() => { for (const a of document.getAnimations()) a.finish(); return true; })()");
  await pause(300);
  const deskVh = await js('window.innerHeight');
  const deskUnder = await js("Math.round(document.querySelector('.sheet[data-view=settings]').getBoundingClientRect().top)");
  const deskFrames = await js(seekSheets("document.querySelector('app-about .sheet-back').click()"));
  await waitFor("!document.querySelector('.sheet[data-view=about]')", 5000);
  // Once About has gone nothing moves: Settings reads the same on a later frame as it did when About left.
  const deskAfter = await js("Math.round(document.querySelector('.sheet[data-view=settings]').getBoundingClientRect().top)");
  const deskStill = await js("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(Math.round(document.querySelector('.sheet[data-view=settings]').getBoundingClientRect().top)))))");
  const deskLast = deskFrames.reduce((at, f, i) => (f.about !== null ? i : at), -1);
  const deskBack = deskFrames.filter((f) => f.settings !== null);
  const deskRest = deskBack.length ? deskBack[deskBack.length - 1].settings : null;
  report.aboutBackDesktop = deskUnder >= deskVh - 2 && deskLast >= 0 && deskFrames.slice(0, deskLast + 1).some((f) => f.settings !== null && f.settings < deskUnder - 20) && deskBack.every((f, i) => i === 0 || f.settings <= deskBack[i - 1].settings + 1) && deskFrames.slice(deskLast + 1).every((f) => f.settings === null || Math.abs(f.settings - deskRest) <= 1) && Math.abs(deskStill - deskAfter) <= 1 && new Set(deskBack.map((f) => f.settingsW)).size === 1;
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: deskMotionWas }] });
  if (!report.aboutBackDesktop) console.error('about back desktop: ' + JSON.stringify({ deskVh, deskUnder, deskLast, deskAfter, deskStill, frames: deskFrames.slice(0, 60) }));
  report.aboutBack = await waitFor("Boolean(document.querySelector('app-settings [data-close=sheet]')) && !document.querySelector('app-about') && document.querySelectorAll('.sheet').length === 1 && document.querySelector('.sheet').getAttribute('aria-label') === 'Settings'", 10000).then(() => true, () => false);
  // Back from About lands on the About tab it was opened from, not on the first tab.
  // Back from About returns to the tab the row was on (issue 244), here the last tab.
  report.aboutBackTab = await js(tabSel('device') + "?.getAttribute('aria-selected') === 'true'");
  report.about = report.aboutBackTab && report.aboutPage && report.aboutSameEverywhere && report.aboutPhoneNotice && report.aboutCheckNotice && report.aboutCheckAgain && report.aboutBack && aboutSeen.keys.every((k) => aboutOrder.includes(k)) && aboutSeen.keys.join('|') === aboutOrder.filter((k) => aboutSeen.keys.includes(k)).join('|') && !aboutSeen.unknown && aboutSeen.copyable && aboutSeen.links.join('|') === 'source|licence|report' && aboutSeen.electron === process.versions.electron && aboutSeen.copyAll;
  if (!report.about) console.error('about: ' + JSON.stringify({ page: report.aboutPage, same: report.aboutSameEverywhere, phoneNotice: report.aboutPhoneNotice, phone: phoneAbout, desktop: desktopAbout, notice: report.aboutCheckNotice, again: report.aboutCheckAgain, notices: report.aboutNotices, back: report.aboutBack, ...aboutSeen }));
  await smokeStep('sheet drag');
  // A drag on the sheet's header, made with the real pointer (issue 338): a short, slow one springs the card back into
  // place and leaves it open; one past a quarter of the card's height lets it go.
  const headDrag = async (fraction) => {
    const at = await js("(() => { const g = document.querySelector('app-settings .sheet-heading').getBoundingClientRect(); const c = document.querySelector('.sheet').getBoundingClientRect(); return { x: Math.round(g.left + g.width / 2), y: Math.round(g.top + g.height / 2), h: c.height }; })()");
    const dy = Math.round(at.h * fraction);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 8; i += 1) { await pause(40); await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y + Math.round((dy * i) / 8), button: 'left', buttons: 1 }); }
    await pause(40);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y + dy, button: 'left', buttons: 0, clickCount: 1 });
    return dy;
  };
  const shortDrag = await headDrag(0.08);
  await pause(700);
  report.sheetDragSprings = await js("Boolean(document.querySelector('app-settings')) && !document.querySelector('.sheet').style.getPropertyValue('--sheet-drag') && !document.querySelector('.sheet').hasAttribute('data-dragging')");
  const longDrag = await headDrag(0.6);
  report.sheetDragCloses = await waitFor("!document.querySelector('app-settings')", 5000).then(() => true, () => false);
  if (!report.sheetDragSprings || !report.sheetDragCloses) console.error('sheet drag: ' + JSON.stringify({ shortDrag, longDrag, springs: report.sheetDragSprings, closes: report.sheetDragCloses }));
  await js("document.querySelector('.sidebar-head .gear-button').click()");
  await waitFor("Boolean(document.querySelector('app-settings [data-close=sheet]')) && !document.querySelector('.sheet').getAnimations().some((a) => a.playState === 'running')", 10000);
  report.sheet = report.sheetHitArea && report.sheetInsideKeeps && report.sheetDragKeeps && report.sheetBackdropReturns && report.sheetEscapeReturns && report.sheetHitAreaAbout && report.sheetWidthSettings && report.sheetWidthAbout && report.sheetDragSprings && report.sheetDragCloses;
  if (!report.sheet) console.error('sheet: ' + JSON.stringify({ hit: report.sheetHitArea, inside: report.sheetInsideKeeps, drag: report.sheetDragKeeps, backdrop: report.sheetBackdropReturns, escape: report.sheetEscapeReturns, hitAbout: report.sheetHitAreaAbout, wSettings: report.sheetWidthSettings, wAbout: report.sheetWidthAbout, dragSprings: report.sheetDragSprings, dragCloses: report.sheetDragCloses }));
  await js("document.querySelector('app-settings [data-close=sheet]').click()");
  await waitFor("Boolean(document.querySelector('.sidebar .chat-row'))");

  await smokeStep('phone');
  // The phone: one pane at a time. The conversation is the pane; the list is a drawer that slides in over it from the
  // left, the sibling's slide menu mirrored, with a scrim behind it and a back control returning. Checked at three
  // phone widths so a hidden right edge fails rather than ships, and the composer's field is checked for iOS's
  // focus-zoom floor: under the floor a tap zooms the whole page and the send control goes off the right of the screen.
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  let phoneFits = true;
  for (const width of [320, 375, 414]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 812, deviceScaleFactor: 1, mobile: false });
    await pause(250);
    const m = await js("({ inner: window.innerWidth, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth })");
    if (m.inner !== width || m.doc > width || m.body > width) phoneFits = false;
  }
  report.phoneFits = phoneFits;
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  report.phoneComposer = await js("parseFloat(getComputedStyle(document.querySelector('app-composer textarea')).fontSize) >= 16");
  // The send control is the shared icon set's stroked glyph, not a text arrow (issue 216): --size-send-icon draws it as
  // the button's own fraction, and the circle is the composer row's own control size, the same compact tool size as the
  // attach and emoji controls beside the field, with no border or ring of its own, the fill and the glyph's colour from
  // the role tokens, and no text character standing in for the arrow. The same properties are read at desktop and at
  // phone width, in light and dark, so a shrunken glyph, a returning border or a text arrow fails at any of them, and a
  // button that outgrows the tools it sits beside fails too.
  const sendArrow = "(() => { const b = document.querySelector('app-composer button.send'); if (!b) return { ok: false, why: 'no send button' }; const bs = getComputedStyle(b); const box = b.getBoundingClientRect(); const tool = document.querySelector('app-composer .composer-tools button.tool'); const tbox = tool ? tool.getBoundingClientRect() : null; const glyph = [...b.querySelectorAll('.icon')].find((i) => i.dataset.icon === 'arrow-up'); const gs = glyph ? getComputedStyle(glyph) : null; const gbox = glyph ? glyph.getBoundingClientRect() : null; const size = Math.min(box.width, box.height); const drawn = gbox ? Math.min(gbox.width, gbox.height) : 0; const host = b.parentElement || document.body; const probe = document.createElement('span'); probe.style.position = 'absolute'; probe.style.visibility = 'hidden'; probe.style.display = 'block'; probe.style.flex = 'none'; probe.style.width = 'var(--size-send-icon)'; probe.style.background = 'var(--role-button)'; probe.style.color = 'var(--role-button-fg)'; host.appendChild(probe); const ps = getComputedStyle(probe); const token = parseFloat(ps.width); const wantFill = ps.backgroundColor; const wantGlyph = ps.color; probe.remove(); const masked = gs ? ((gs.maskImage || gs.webkitMaskImage || 'none') !== 'none') : false; const noText = b.textContent.trim() === ''; const borderZero = ['Top', 'Right', 'Bottom', 'Left'].every((side) => parseFloat(bs['border' + side + 'Width']) === 0); const flat = bs.backgroundImage === 'none'; const ringless = bs.boxShadow === 'none'; const sizeMatchesTool = Boolean(tbox) && Math.abs(box.width - tbox.width) < 1 && Math.abs(box.height - tbox.height) < 1; const ok = Math.abs(token - size * 0.62) < 1 && token >= 10 && drawn >= 8 && drawn <= size && sizeMatchesTool && borderZero && flat && ringless && bs.backgroundColor === wantFill && Boolean(gs) && gs.backgroundColor === wantGlyph && masked && noText && b.children.length === 1; return { ok, token, drawn, size, w: box.width, h: box.height, toolW: tbox && tbox.width, toolH: tbox && tbox.height, border: bs.borderTopWidth, flat, ringless, fill: bs.backgroundColor, wantFill, glyph: gs && gs.backgroundColor, wantGlyph, masked, noText, children: b.children.length }; })()";
  const sendReads = [];
  for (const scheme of ['light', 'dark']) {
    nativeTheme.themeSource = scheme;
    await pause(300);
    await cdp('Emulation.clearDeviceMetricsOverride', {});
    await pause(200);
    sendReads.push({ at: 'desktop-' + scheme, ...(await js(sendArrow)) });
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 812, deviceScaleFactor: 1, mobile: false });
    await waitFor('window.innerWidth === 390', 5000);
    await pause(200);
    sendReads.push({ at: '390-' + scheme, ...(await js(sendArrow)) });
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  nativeTheme.themeSource = 'light';
  await pause(200);
  report.phoneSend = sendReads.length === 4 && sendReads.every((r) => r.ok);
  if (!report.phoneSend) console.error('phoneSend: ' + JSON.stringify(sendReads));
  // The send button's own states (issue 216): rest, hover and pressed each read the theme's colour and the three
  // differ, so the circle answers the pointer rather than sitting flat. The pseudo classes are forced on the real
  // control through the debugger, the way the design capture forces them, so no click is needed and the composer is
  // left as it was found.
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  await pause(200);
  await cdp('DOM.enable');
  await cdp('CSS.enable');
  const forceSend = async (classes) => {
    const { root } = await cdp('DOM.getDocument', {});
    const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector: 'app-composer button.send' });
    if (nodeId) await cdp('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: classes });
    return Boolean(nodeId);
  };
  const sendFill = () => js("(() => { const b = document.querySelector('app-composer button.send'); return b ? getComputedStyle(b).backgroundColor : null; })()");
  const sendStates = {};
  for (const scheme of ['light', 'dark']) {
    nativeTheme.themeSource = scheme;
    await waitFor('document.documentElement.dataset.scheme === ' + JSON.stringify(scheme), 10000);
    await forceSend([]);
    await pause(150);
    const rest = await sendFill();
    await forceSend(['hover']);
    await pause(150);
    const hover = await sendFill();
    await forceSend(['active']);
    await pause(150);
    const press = await sendFill();
    await forceSend([]);
    await pause(100);
    sendStates[scheme] = { rest, hover, press };
  }
  await cdp('CSS.disable');
  nativeTheme.themeSource = 'light';
  report.sendStates = ['light', 'dark'].every((s) => { const v = sendStates[s]; return Boolean(v.rest) && v.rest !== v.hover && v.hover !== v.press && v.rest !== v.press; });
  if (!report.sendStates) console.error('send states: ' + JSON.stringify(sendStates));
  // The drawer check sets up the state it measures (issue 380). The drawer shows on the conversations surface with the
  // list open, and the page draws the conversation instead while a sheet is up or still leaving, so the check closes a
  // sheet still up, waits out a departure and opens the list itself rather than assuming what the steps before it left.
  // A departure ends on its animation or at its deadline; a page that draws no frames and has its timers held back can
  // run past both, so after a bounded wait the check ends it the way its deadline would. Whatever it found shut is named
  // with the step that shut it, from the drawer trace, together with the page's visibility and the sheet's own events.
  await smokeStep('phone drawer');
  const drawerState = "(() => { const root = document.querySelector('app-root'); return { open: Boolean(root.listOpen), view: root.view, sheetLeaving: Boolean(root.sheetLeaving), aboutLeaving: Boolean(root.aboutLeaving), vis: document.visibilityState, trace: root.__drawerTrace || [], sheet: (window.__smokeTrace || []).slice(-8) }; })()";
  const drawerShutBy = (s) => ({
    list: listClosedBy(s.trace, s.open),
    view: s.view === 'messages' ? null : surfaceLeftBy(s.trace, 'view', s.view),
    sheetLeaving: s.sheetLeaving ? surfaceLeftBy(s.trace, 'sheetLeaving', true) : null,
    aboutLeaving: s.aboutLeaving ? surfaceLeftBy(s.trace, 'aboutLeaving', true) : null,
  });
  const describeDrawer = (s) => sanitizeText(JSON.stringify({ open: s.open, view: s.view, sheetLeaving: s.sheetLeaving, aboutLeaving: s.aboutLeaving, vis: s.vis, shutBy: drawerShutBy(s), recent: s.trace.slice(-8).map((x) => x.step + ': ' + x.prop + ' ' + x.to), sheet: s.sheet }));
  const drawerReady = (s) => s.open && s.view === 'messages' && !s.sheetLeaving && !s.aboutLeaving;
  const drawerFound = await js(drawerState);
  if (!drawerReady(drawerFound)) console.log('phone drawer: found shut, set up by the check: ' + describeDrawer(drawerFound));
  if (drawerFound.view !== 'messages' && !drawerFound.sheetLeaving && !drawerFound.aboutLeaving) await js("(() => { document.querySelector('app-root').closeView(); return true; })()");
  const surfaceUp = "(() => { const r = document.querySelector('app-root'); return r.view === 'messages' && !r.sheetLeaving && !r.aboutLeaving; })()";
  if (!(await waitFor(surfaceUp, 10000).then(() => true, () => false))) {
    console.log('phone drawer: a sheet departure ran past 10s, ended as its deadline would: ' + describeDrawer(await js(drawerState)));
    await js("(() => { const r = document.querySelector('app-root'); if (r.aboutLeaving) r.finishAboutLeave(); if (r.sheetLeaving) r.finishSheetLeave(); return true; })()");
    await waitFor(surfaceUp, 5000).catch(() => {});
  }
  await js("(() => { document.querySelector('app-root').listOpen = true; return true; })()");
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  // The open drawer is read until it has settled, as the closed one is below. One read straight after the resize failed
  // on the macOS arm64 runner while the screenshot taken next shows the drawer open, and the single boolean could not
  // say which part it was, so each part is reported when the drawer never settles open.
  const drawerParts = () => js("(() => { const r = document.querySelector('.shell .sidebar').getBoundingClientRect(); return { back: getComputedStyle(document.querySelector('app-conversation .conv-back')).display, width: r.width, inner: window.innerWidth, scrim: getComputedStyle(document.querySelector('.scrim')).visibility, pane: document.querySelector('.shell').dataset.pane }; })()");
  const drawerOpen = (d) => d.back !== 'none' && d.width > 0 && d.width < d.inner && d.scrim === 'visible';
  let drawer = await drawerParts();
  for (const t0 = Date.now(); !drawerOpen(drawer) && Date.now() - t0 < 3000; drawer = await drawerParts()) await pause(100);
  report.phoneDrawer = drawerOpen(drawer);
  if (!report.phoneDrawer) {
    // Set up just above, so a drawer shut here was shut since: the report names what shut it and the step it ran in.
    console.error('phone drawer: ' + JSON.stringify(drawer) + ' ' + describeDrawer(await js(drawerState)));
  }
  // The conversation list scrolls to the screen's bottom edge (2026-10-12): with a home-indicator inset, the
  // list's scroller reaches the bottom of the drawer, and scrolled to its end the last row still clears the inset.
  await js("(() => { document.documentElement.style.setProperty('--shell-inset-bottom', '34px'); return true; })()");
  await pause(300);
  const listEdge = await js("(() => { const side = document.querySelector('.sidebar'); const list = document.querySelector('app-chat-list'); const was = list.scrollTop; list.scrollTop = list.scrollHeight; const rows = list.querySelectorAll('.chat-row'); const last = rows[rows.length - 1]; const s = side.getBoundingClientRect(); const l = list.getBoundingClientRect(); const out = { listBottom: Math.round(l.bottom), sideBottom: Math.round(s.bottom), lastBottom: last ? Math.round(last.getBoundingClientRect().bottom) : null }; list.scrollTop = was; return out; })()");
  report.listToEdge = listEdge.lastBottom !== null && Math.abs(listEdge.listBottom - listEdge.sideBottom) <= 2 && listEdge.lastBottom <= listEdge.sideBottom - 34;
  if (!report.listToEdge) console.error('list to edge: ' + JSON.stringify(listEdge));
  await js("(() => { document.documentElement.style.removeProperty('--shell-inset-bottom'); return true; })()");
  await pause(200);
  await shot('07-phone-list.png');
  // A tap still selects a chat and closes the drawer, unchanged by the gesture.
  await js("document.querySelector('.sidebar .chat-row').click()");
  await waitFor("document.querySelector('.shell')?.dataset.pane === 'conversation'");
  await pause(400); // the drawer slides on a 160ms transition; measure the settled position, not a frame of it.
  report.phone = await js("(() => { const r = document.querySelector('.shell .sidebar').getBoundingClientRect(); const scrim = document.querySelector('.scrim'); return r.right <= 0 && (!scrim || getComputedStyle(scrim).visibility === 'hidden'); })()");
  await shot('08-phone-conversation.png');
  // Issue 168: the way back to the chats list is the chats icon from the shared set, named for where it goes, and no
  // back arrow.
  report.chatsBack = await js("(() => { const b = document.querySelector('app-conversation .conv-back'); const i = b && b.querySelector('.icon'); if (!i) return false; const r = i.getBoundingClientRect(); return getComputedStyle(b).display !== 'none' && b.getAttribute('aria-label') === 'Back to chats' && i.dataset.icon === 'messages-square' && r.width > 0 && r.height > 0 && b.textContent.trim() === '' && !b.querySelector('[data-icon=arrow-left]'); })()");
  if (!report.chatsBack) console.error('chats back: ' + JSON.stringify(await js("document.querySelector('app-conversation .conv-back')?.outerHTML || null")));
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('08b-phone-conversation-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(300);

  // A message's menu at phone width (issue 169): a finger held on someone else's message opens it with the time, Reply
  // in thread and React, then Reply in thread fades every message outside the thread. Light and dark of each.
  const phoneRow = '.bubble-row[data-id="FAKE-0013"]';
  const touchAt = (type) => js(`(() => { const b = document.querySelector(${JSON.stringify(phoneRow + ' .bubble')}); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { bubbles: true, cancelable: true, pointerId: 9, pointerType: 'touch', isPrimary: true, button: 0, buttons: ${type === 'pointerdown' ? 1 : 0}, clientX: r.left + 8, clientY: r.top + 8 })); return true; })()`);
  const phoneBoth = async (name) => {
    await pause(300);
    await shot(name + '-light.png');
    nativeTheme.themeSource = 'dark';
    await pause(400);
    await shot(name + '-dark.png');
    nativeTheme.themeSource = 'light';
    await pause(250);
  };
  await touchAt('pointerdown');
  await pause(700);
  await touchAt('pointerup');
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(phoneRow + ' .message-menu')}))`, 10000);
  const phoneMenu = await js(`(() => { const m = document.querySelector(${JSON.stringify(phoneRow + ' .message-menu')}); const r = m.getBoundingClientRect(); return { labels: [...m.querySelectorAll('.message-action')].map((x) => x.getAttribute('aria-label')), time: (m.querySelector('.message-time')?.textContent || '').trim(), inView: r.left >= 0 && r.right <= window.innerWidth }; })()`);
  await phoneBoth('08b-phone-message-menu');
  await js(`document.querySelector(${JSON.stringify(phoneRow + ' .message-action[aria-label="Reply in thread"]')}).click()`);
  await waitFor("Boolean(document.querySelector('.conv-body')?.dataset.thread) && Boolean(document.querySelector('.thread-view .bubble-row'))", 10000);
  await pause(400);
  const phoneThread = await js("(() => { const list = document.querySelector('.messages'); return { ids: [...document.querySelectorAll('.thread-view .bubble-row')].map((r) => r.dataset.id), blurred: getComputedStyle(list).filter.includes('blur'), placeholder: document.querySelector('app-composer textarea')?.placeholder || '', close: Boolean(document.querySelector('.thread-view .thread-list > .thread-card-head .close-button')) && !document.querySelector('.conv-head .close-button'), back: Boolean(document.querySelector('.conv-head .conv-back')) }; })()");
  await phoneBoth('08c-phone-thread-focus');
  await js("document.querySelector('.thread-view .close-button').click()");
  await waitFor("!document.querySelector('.thread-view')", 5000);
  report.phoneMessageMenu = phoneMenu.labels.join('|') === 'Reply in thread|React' && Boolean(phoneMenu.time) && phoneMenu.inView && phoneThread.ids[0] === 'FAKE-0013' && phoneThread.ids.length === 2 && phoneThread.blurred && phoneThread.placeholder === 'Reply' && phoneThread.close && phoneThread.back;
  console.log('phone message menu: ' + JSON.stringify({ phoneMenu, phoneThread }));

  // The gesture: the drawer follows the finger from the left edge, settles by where the finger left it, and takes no
  // drag that began in the middle of the conversation. A drag is a pointerdown on the shell, then moves and an up on
  // the window, which is where the component listens while a drag is live.
  const pane = () => js("document.querySelector('.shell').dataset.pane");
  const sidebarX = () => js("new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.shell .sidebar')).transform).m41");
  const down = (x) => js(`(() => { document.querySelector('.shell').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: ${x}, clientY: 400, button: 0, buttons: 1 })); return true; })()`);
  const windowPointer = (type, x, buttons) => js(`(() => { window.dispatchEvent(new PointerEvent('${type}', { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: ${x}, clientY: 400, button: 0, buttons: ${buttons} })); return true; })()`);

  // A drag that starts in the conversation's middle is not the drawer: the pane stays on the conversation.
  await down(200);
  await windowPointer('pointermove', 280, 1);
  await windowPointer('pointerup', 280, 0);
  await pause(300);
  report.phoneEdgeOnly = (await pane()) === 'conversation';

  // A short edge drag settles back: it never reaches half the drawer's width, so it returns to the conversation.
  await down(4);
  await windowPointer('pointermove', 44, 1);
  await windowPointer('pointerup', 44, 0);
  await pause(300);
  report.phoneSettle = (await pane()) === 'conversation';

  // A longer edge drag carries the drawer with it. The panel's RENDERED offset is read at several points DURING the
  // drag and must match the finger's own travel one to one within a couple of pixels at each: reading only where the
  // drag ended would pass a panel that jumped there (issue 288). The panel is drawn as (progress - 1) * width, where
  // progress is (x - startX) / width and startX is the edge, so the expected offset for a finger at x is x - 4 - width.
  // Motion is asked for explicitly, the way the press states above do: a runner whose platform has animations switched
  // off (the Windows and macOS ones) otherwise reports reduced motion, and the settle under it is rightly a straight cut.
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await down(4);
  const drawerWidth = await js("document.querySelector('.shell .sidebar').getBoundingClientRect().width");
  const expectedX = (x) => (x - 4) - drawerWidth;
  const moveTo = async (x, gap) => { await pause(gap); await windowPointer('pointermove', x, 1); await pause(20); return sidebarX(); };
  const mid1 = await moveTo(124, 0);
  const mid2 = await moveTo(164, 20);
  const mid3 = await moveTo(204, 20);
  report.phoneTracks = [[mid1, 124], [mid2, 164], [mid3, 204]].every(([m, x]) => Math.abs(m - expectedX(x)) <= 2);
  if (!report.phoneTracks) console.error('phone tracks: ' + JSON.stringify({ drawerWidth, mid1, mid2, mid3, expected: [expectedX(124), expectedX(164), expectedX(204)] }));
  // Past the threshold it settles open, and the settle runs on a transition rather than jumping: the panel is between
  // where the finger left it and its end a moment later.
  await windowPointer('pointerup', 204, 0);
  await pause(30);
  const settleMs = await js("parseFloat(getComputedStyle(document.querySelector('.shell .sidebar')).transitionDuration) * 1000");
  const settleMid = await sidebarX();
  report.phoneSettleSmooth = settleMs > 0 && settleMid > mid3 - 1 && settleMid <= 1;
  if (!report.phoneSettleSmooth) console.error('phone settle smooth: ' + JSON.stringify({ settleMs, settleMid, mid3 }));
  await pause(400);
  report.phoneEdgeDrag = (await pane()) === 'list' && Math.abs(await sidebarX()) < 1;

  // A quick flick opens the drawer even below half: a fast finger is the finger's own movement, not where it stopped
  // (issue 288). The travel reaches a third of the panel, so the speed decides; a slow drag to the same place would
  // settle closed.
  await js("(() => { document.querySelector('app-root').listOpen = false; return true; })()");
  await waitFor("document.querySelector('.shell')?.dataset.pane === 'conversation'", 5000);
  await pause(300);
  await down(4);
  await windowPointer('pointermove', 100, 1);
  await pause(20);
  await windowPointer('pointermove', 160, 1);
  await pause(16);
  await windowPointer('pointerup', 160, 0);
  await pause(400);
  report.phoneFling = (await pane()) === 'list';
  if (!report.phoneFling) console.error('phone fling: ' + JSON.stringify({ pane: await pane() }));

  // Reduced motion: the finger still moves the panel, but the settle runs no animation. Emulated here so the path is
  // checked rather than assumed.
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await pause(150);
  await down(200);
  await windowPointer('pointermove', 170, 1);
  const reducedMid = await sidebarX();
  await windowPointer('pointerup', 170, 0);
  await pause(300);
  const reduced = await js("parseFloat(getComputedStyle(document.querySelector('.shell .sidebar')).transitionDuration) === 0");
  report.phoneReduced = reduced && reducedMid > -drawerWidth && reducedMid < 0 && (await pane()) === 'list';
  await cdp('Emulation.setEmulatedMedia', { media: '', features: [] });
  await pause(150);
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  await pause(200);

  // Every popover and modal panel closes on a press outside it and on Escape, through the kit's one behaviour (issue
  // 170), at desktop width with a mouse and at phone width with a finger. Each panel is opened, captured, and pressed
  // outside over a real control (a chat row, the gear, the conversation's back control), with the press sent as real
  // input so the browser delivers its own click; the panel must close, the control must receive nothing (the press,
  // its click or its context menu), and the page's state (open chat, pane, edit selection) must not move. A second
  // pass in dark opens each again and closes it with a real Escape key.
  const DISMISS_ROW = '.bubble-row[data-id="FAKE-0013"]';
  const dq = (s) => JSON.stringify(s);
  const dismissPanels = [
    { name: 'filter', pane: 'list', open: "document.querySelector('.sidebar-head .filter-button').click()", panel: '.filter-menu' },
    { name: 'sort', pane: 'list', open: "document.querySelector('.sidebar-head .sort-button').click()", panel: '.sort-menu' },
    { name: 'emoji', pane: 'conversation', open: "document.querySelector('app-composer button.tool[aria-label=\"Emoji\"]').click()", panel: 'app-composer .emoji-picker' },
    { name: 'message-menu', pane: 'conversation', open: '(() => { const b = document.querySelector(' + dq(DISMISS_ROW + ' .bubble') + '); b.scrollIntoView({ block: "center" }); b.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })); return true; })()', panel: DISMISS_ROW + ' .message-menu' },
    { name: 'thread', pane: 'conversation', open: '(async () => { const b = document.querySelector(' + dq(DISMISS_ROW + ' .bubble') + '); b.scrollIntoView({ block: "center" }); b.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })); const sel = ' + dq(DISMISS_ROW + ' .message-action[aria-label="Reply in thread"]') + '; for (let i = 0; i < 50 && !document.querySelector(sel); i += 1) await new Promise((r) => setTimeout(r, 50)); document.querySelector(sel).click(); return true; })()', panel: '.thread-view .thread-list' },
    { name: 'group', pane: 'list', edit: true, open: "document.querySelector('.list-tools .edit-group').click()", panel: 'app-compose .compose' },
    { name: 'confirm', pane: 'list', edit: true, open: "document.querySelector('.list-tools .edit-delete').click()", panel: '.confirm-modal:not(.compose)' },
    // On a phone Settings is a page that fills the screen (issue 167), so there is no outside to press: its way back is
    // the strip at its top, pressed there with a finger, which must close it and reach nothing underneath.
    { name: 'sheet', pane: 'list', phonePage: true, open: "document.querySelector('.sidebar-head .gear-button').click()", panel: '.sheet' },
  ];
  const dismissState = "(() => { const r = document.querySelector('app-root'); return { chat: r.openChatId, list: r.listOpen, editing: r.editing, checked: (r.checked || []).length }; })()";
  // Each panel starts from the same page: no edit mode, no sheet up, and on the phone the pane that holds its trigger.
  const dismissSetup = async (p, phone) => {
    await js("(() => { const r = document.querySelector('app-root'); if (r.editing) r.exitEdit(); if (r.sheetShowing) r.closeView(); return true; })()");
    await waitFor("!document.querySelector('.sheet')", 5000);
    if (phone) await js('(() => { document.querySelector("app-root").listOpen = ' + (p.pane === 'list') + '; return true; })()');
    await pause(phone ? 450 : 100);
    if (p.edit) {
      await js("document.querySelector('.list-tools .edit-toggle').click()");
      await waitFor("Boolean(document.querySelector('.chat-row .chat-check'))", 5000);
      await js("document.querySelector('.chat-row .chat-check').click()");
      await waitFor("(document.querySelector('app-root').checked || []).length === 1", 5000);
    }
  };
  // The control under the press: the first candidate with a point on screen and outside the panel (its centre, or near
  // either end, which is where a phone's sheet leaves its backdrop showing), where the point lands on the control itself
  // or on the modal backdrop drawn over it. Probes on it count anything that reaches it.
  const dismissTarget = (panel) => js('(() => {'
    + ' const panel = document.querySelector(' + dq(panel) + ');'
    // The contact's avatar is the control a press outside an open thread lands on when no other candidate shows.
    + ' const cands = [".chat-row:not(.selected)", ".sidebar-head .gear-button", "app-conversation .conv-back", "app-conversation .conv-head .avatar"];'
    + ' for (const sel of cands) {'
    + '   for (const el of document.querySelectorAll(sel)) {'
    + '     const b = el.getBoundingClientRect();'
    + '     if (b.width < 4 || b.height < 4) continue;'
    + '     const y = b.top + b.height / 2;'
    + '     const x = [b.left + b.width / 2, b.left + 4, b.right - 4].find((px) => { if (px < 0 || y < 0 || px > innerWidth || y > innerHeight) return false; const hit = document.elementFromPoint(px, y); return Boolean(hit) && !(panel && panel.contains(hit)) && (el.contains(hit) || Boolean(hit.closest(".sheet-scrim"))); });'
    + '     if (x === undefined) continue;'
    + '     const at = document.elementFromPoint(x, y);'
    + '     window.dismissHits = 0;'
    + '     if (!el.dataset.dismissProbe) { el.dataset.dismissProbe = "1"; for (const t of ["pointerdown", "pointerup", "click", "contextmenu"]) el.addEventListener(t, () => { window.dismissHits += 1; }); }'
    + '     return { sel, x, y, over: String(at.className || at.tagName) };'
    + '   }'
    + ' }'
    // A sheet that fills the phone leaves only its margin of backdrop: press there, over whatever the backdrop covers.
    + ' for (const x of [4, 10, innerWidth - 10, innerWidth - 4]) {'
    + '   for (let y = 60; y < innerHeight - 40; y += 40) {'
    + '     const hit = document.elementFromPoint(x, y);'
    + '     if (!hit || !hit.closest(".sheet-scrim") || (panel && panel.contains(hit))) continue;'
    + '     const under = document.elementsFromPoint(x, y).find((e) => !e.closest(".sheet-scrim") && e !== document.documentElement && e !== document.body);'
    + '     if (!under) continue;'
    + '     const el = under.closest("button, .chat-row, textarea, .bubble-row") || under;'
    + '     window.dismissHits = 0;'
    + '     if (!el.dataset.dismissProbe) { el.dataset.dismissProbe = "1"; for (const t of ["pointerdown", "pointerup", "click", "contextmenu"]) el.addEventListener(t, () => { window.dismissHits += 1; }); }'
    + '     return { sel: "backdrop margin", x, y, over: String(hit.className || hit.tagName), under: String(el.className || el.tagName) };'
    + '   }'
    + ' }'
    + ' return null;'
    + ' })()');
  const dismissPress = async (x, y, phone) => {
    if (phone) {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await pause(40);
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    }
  };
  const panelGone = async (panel) => { try { await waitFor('!document.querySelector(' + dq(panel) + ')', 3000); return true; } catch { return false; } };
  const dismissChecks = {};
  const dismissPass = async (width, phone) => {
    for (const p of dismissPanels) {
      const key = width + ':' + p.name;
      await dismissSetup(p, phone);
      await js(p.open);
      let opened = true;
      try { await waitFor('Boolean(document.querySelector(' + dq(p.panel) + '))', 5000); } catch { opened = false; }
      await pause(300);
      await shot('20-dismiss-' + width + '-' + p.name + '-light.png');
      const target = !opened ? null : phone && p.phonePage
        ? await js("(() => { const b = document.querySelector('.sheet [data-close=sheet]'); if (!b) return null; const r = b.getBoundingClientRect(); window.dismissHits = 0; return { sel: 'X', x: r.left + r.width / 2, y: r.top + r.height / 2, over: 'close-button' }; })()")
        : await dismissTarget(p.panel);
      const before = await js(dismissState);
      if (target) await dismissPress(target.x, target.y, phone);
      const closed = Boolean(target) && await panelGone(p.panel);
      await pause(150);
      const hits = await js('window.dismissHits');
      const after = await js(dismissState);
      const held = before.chat === after.chat && before.list === after.list && before.editing === after.editing && before.checked === after.checked;
      dismissChecks[key] = { opened, closed, hits, held, target };
      if (!(opened && closed && hits === 0 && held)) console.error('dismiss failed: ' + key + ' ' + JSON.stringify({ before, after, target, hits }));
    }
    nativeTheme.themeSource = 'dark';
    await pause(300);
    for (const p of dismissPanels) {
      const key = width + ':' + p.name;
      await dismissSetup(p, phone);
      await js(p.open);
      try { await waitFor('Boolean(document.querySelector(' + dq(p.panel) + '))', 5000); } catch { /* the Escape check below reports it */ }
      await pause(250);
      await shot('20-dismiss-' + width + '-' + p.name + '-dark.png');
      await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      dismissChecks[key].escape = await panelGone(p.panel);
      if (!dismissChecks[key].escape) console.error('dismiss failed: Escape left ' + key + ' open');
    }
    nativeTheme.themeSource = 'light';
    await js("(() => { const r = document.querySelector('app-root'); if (r.editing) r.exitEdit(); return true; })()");
    await pause(300);
  };
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  await dismissPass('desktop', false);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await waitFor('window.innerWidth === 375', 5000);
  await dismissPass('phone', true);
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await js("(() => { document.querySelector('app-root').listOpen = false; return true; })()");
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  await pause(300);
  report.dismiss = Object.keys(dismissChecks).length === dismissPanels.length * 2 && Object.values(dismissChecks).every((c) => c.opened && c.closed && c.hits === 0 && c.held && c.escape);
  console.log('dismiss: ' + JSON.stringify(dismissChecks));

  // Placeholder text is dimmed from its token (issue 185): every visible field's hint resolves to the placeholder token
  // in the scheme in force, and never to the colour the field draws your own text in, in light and dark, at desktop
  // width and at phone width with the list and with the conversation in front.
  const readPlaceholders = () => js("(() => { const probe = document.createElement('i'); probe.style.color = 'var(--color-placeholder)'; document.body.append(probe); const want = getComputedStyle(probe).color; probe.remove(); return [...document.querySelectorAll('input[placeholder], textarea[placeholder]')].filter((f) => f.placeholder && f.getClientRects().length > 0).map((f) => ({ field: f.getAttribute('aria-label') || f.tagName, hint: getComputedStyle(f, '::placeholder').color, text: getComputedStyle(f).color, want })); })()");
  const placeholderChecks = {};
  const placeholderPass = async (width, phone) => {
    for (const scheme of ['light', 'dark']) {
      nativeTheme.themeSource = scheme;
      await waitFor('document.documentElement.dataset.scheme === ' + JSON.stringify(scheme), 5000);
      const fields = [];
      for (const list of phone ? [true, false] : [null]) {
        if (list !== null) await js('(() => { document.querySelector("app-root").listOpen = ' + list + '; return true; })()');
        await pause(phone ? 450 : 150);
        fields.push(...await readPlaceholders());
        await shot('21-placeholder-' + width + (list === null ? '' : list ? '-list' : '-conversation') + '-' + scheme + '.png');
      }
      const names = new Set(fields.map((f) => f.field));
      const ok = names.has('Search conversations') && names.has('Message') && fields.every((f) => f.hint === f.want && f.hint !== f.text);
      placeholderChecks[width + ':' + scheme] = { ok, fields };
      if (!ok) console.error('placeholder failed: ' + width + ' ' + scheme + ' ' + JSON.stringify(fields));
    }
  };
  await placeholderPass('desktop', false);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 375', 5000);
  await placeholderPass('phone', true);
  await js("(() => { document.querySelector('app-root').listOpen = false; return true; })()");
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  nativeTheme.themeSource = 'light';
  await pause(300);
  report.placeholder = Object.keys(placeholderChecks).length === 4 && Object.values(placeholderChecks).every((c) => c.ok);
  console.log('placeholder: ' + JSON.stringify(placeholderChecks));

  // Every close (X) control closes on a click anywhere on its drawn circle (issue 213): the image viewer's, the thread
  // card's, a notice's, and a notice's while the viewer is up (the notices then take their band over the backdrop), at
  // three window sizes down to the smallest, maximised, and at phone width. A press on a frameless window that lands in a drag region moves the window and
  // never reaches the page, whatever is drawn over that spot, so a synthetic click alone cannot see the fault. Each
  // probe point (the centre, and near each edge at 85% of the radius, eight ways) is held to four things: the control
  // is the topmost element there (nothing covers it); the point is outside every drag region as Chromium builds them
  // (each element whose app-region is drag or no-drag adds or removes its box in tree order, so the last one containing
  // the point decides, and the drawing order plays no part); the point is not over a drag strip at all, even one a
  // no-drag box cancels, so the control never depends on the window picking up a region that changed under it; and a
  // real click at the centre and at the four edges closes the surface.
  const closeSurfaces = ['viewer', 'thread', 'notice', 'noticeOverViewer'];
  const CLOSE_NOTICE = 'smoke-close-213';
  const closeSel = {
    viewer: 'app-image-viewer .close-button',
    thread: '.thread-view .thread-list .close-button',
    notice: '.app-notice[data-id="' + CLOSE_NOTICE + '"] .close-button',
  };
  closeSel.noticeOverViewer = closeSel.notice;
  const closedExpr = {
    viewer: "!document.querySelector('app-image-viewer')",
    thread: "!document.querySelector('.thread-view')",
    notice: "!document.querySelector('.app-notice[data-id=\"" + CLOSE_NOTICE + "\"]')",
  };
  closedExpr.noticeOverViewer = closedExpr.notice + " && Boolean(document.querySelector('app-image-viewer'))";
  const settled = "document.getAnimations().every((a) => a.playState !== 'running')";
  const viewerSrc = await js("(document.querySelector('img.attachment-image') || {}).src || null");
  let closeRevision = 0;
  const putCloseNotice = () => js('(() => { const root = document.querySelector("app-root"); root.appNotices = [...root.appNotices.filter((n) => n.id !== ' + q(CLOSE_NOTICE) + '), { id: ' + q(CLOSE_NOTICE) + ', revision: ' + (++closeRevision) + ', tone: "info", message: "A notice to close", percent: null, read: false }]; return true; })()');
  const openViewerAt = () => js('(() => { document.querySelector("app-root").viewing = { src: ' + q(viewerSrc) + ', alt: "smoke-close" }; return true; })()');
  const openSurface = async (name) => {
    if (name === 'viewer' || name === 'noticeOverViewer') {
      await openViewerAt();
      await waitFor("Boolean(document.querySelector('app-image-viewer'))", 5000);
    }
    if (name === 'thread') {
      await js("(() => { const c = document.querySelector('app-conversation'); const m = c.messages.find((x) => !x.fromMe); c.openThread(m); return true; })()");
      await waitFor("Boolean(document.querySelector('.thread-view'))", 5000);
    }
    if (name === 'notice' || name === 'noticeOverViewer') {
      await putCloseNotice();
      await waitFor("Boolean(document.querySelector('.app-notice[data-id=\"" + CLOSE_NOTICE + "\"]'))", 5000);
    }
    await waitFor(settled, 5000);
    await pause(60);
  };
  // Whatever a failed press left open is closed by hand, so the next probe starts from the plain conversation.
  const resetSurfaces = () => js('(() => { const root = document.querySelector("app-root"); root.viewing = null; root.appNotices = root.appNotices.filter((n) => n.id !== ' + q(CLOSE_NOTICE) + '); const c = document.querySelector("app-conversation"); if (c) c.closeThread(); return true; })()');
  const closeGeometry = (sel) => js('(() => {'
    + ' const b = document.querySelector(' + q(sel) + ');'
    + ' if (!b) return null;'
    + ' const r = b.getBoundingClientRect();'
    + ' const regions = [];'
    + ' for (const el of document.querySelectorAll("*")) {'
    + '   const s = getComputedStyle(el);'
    + '   const mode = (s.getPropertyValue("-webkit-app-region") || s.getPropertyValue("app-region") || "").trim();'
    + '   if ((mode !== "drag" && mode !== "no-drag") || s.visibility !== "visible") continue;'
    + '   const q = el.getBoundingClientRect();'
    + '   if (q.width && q.height) regions.push({ drag: mode === "drag", q, name: String(el.getAttribute("class") || el.tagName).split(" ")[0] });'
    + ' }'
    + ' const cx = r.left + r.width / 2; const cy = r.top + r.height / 2; const rad = Math.min(r.width, r.height) / 2 * 0.85; const d = Math.SQRT1_2;'
    + ' const dirs = { centre: [0, 0], top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0], topRight: [d, -d], bottomRight: [d, d], bottomLeft: [-d, d], topLeft: [-d, -d] };'
    + ' const points = {};'
    + ' for (const [k, [dx, dy]] of Object.entries(dirs)) {'
    + '   const x = Math.round(cx + dx * rad); const y = Math.round(cy + dy * rad);'
    + '   const top = document.elementFromPoint(x, y);'
    + '   let region = null; let strip = null;'
    + '   for (const g of regions) if (x >= g.q.left && x < g.q.right && y >= g.q.top && y < g.q.bottom) { region = g; if (g.drag) strip = g.name; }'
    + '   points[k] = { x, y, hit: Boolean(top) && b.contains(top), over: top && !b.contains(top) ? String(top.getAttribute("class") || top.tagName) : null, drag: Boolean(region && region.drag), region: region ? region.name : null, strip };'
    + ' }'
    + ' return { size: [Math.round(r.width), Math.round(r.height)], round: getComputedStyle(b).borderTopLeftRadius, points };'
    + '})()');
  const closeControlChecks = {};
  const closePass = async (label) => {
    for (const name of closeSurfaces) {
      await resetSurfaces();
      await openSurface(name);
      const geo = await closeGeometry(closeSel[name]);
      if (label === '1100x720' && (name === 'thread' || name === 'viewer')) {
        await shot('22-close-' + name + '-light.png');
        nativeTheme.themeSource = 'dark';
        await waitFor("document.documentElement.dataset.scheme === 'dark'", 5000);
        await pause(300);
        await shot('22b-close-' + name + '-dark.png');
        nativeTheme.themeSource = 'light';
        await waitFor("document.documentElement.dataset.scheme === 'light'", 5000);
        await pause(200);
      }
      const clicks = {};
      for (const k of ['centre', 'top', 'right', 'bottom', 'left']) {
        if (k !== 'centre') { await resetSurfaces(); await openSurface(name); }
        const g = await closeGeometry(closeSel[name]);
        if (!g) { clicks[k] = false; continue; }
        const { x, y } = g.points[k];
        wc.sendInputEvent({ type: 'mouseMove', x, y });
        wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        await pause(40);
        wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        try { await waitFor(closedExpr[name], 1500); clicks[k] = true; } catch { clicks[k] = false; }
      }
      await resetSurfaces();
      const points = geo ? geo.points : {};
      // On macOS the notice stack starts at the window's top edge, inside the header's drag strip by design (#358): its
      // card and its X are no-drag regions over the strip, so there a point may sit on the strip as long as the region
      // it lands in is no-drag and the press closes it, which the clicks below prove. Every other surface, and the
      // notice elsewhere, stays off the strip entirely.
      const overStrip = name === 'notice' && process.platform === 'darwin';
      const ok = Boolean(geo) && Object.values(points).every((p) => p.hit && !p.drag && (overStrip || !p.strip)) && Object.values(clicks).every(Boolean);
      closeControlChecks[label + ':' + name] = ok;
      if (!ok) console.error('close control failed: ' + label + ' ' + name + ' ' + JSON.stringify({ geo, clicks }));
    }
  };
  const closeSize0 = w.getSize();
  wc.focus();
  for (const [width, height] of [[1100, 720], [880, 600], [720, 480]]) {
    w.setSize(width, height);
    await waitFor('window.innerWidth === ' + width, 5000).catch(() => {});
    await pause(300);
    await closePass(width + 'x' + height);
  }
  w.maximize();
  await pause(800);
  await closePass('maximized');
  w.unmaximize();
  await pause(300);
  w.setSize(closeSize0[0], closeSize0[1]);
  await pause(300);
  // And at phone width, where a notice takes its band at the top of the window.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 560, height: 760, deviceScaleFactor: 1, mobile: false });
  await waitFor('window.innerWidth === 560', 5000);
  await js("(() => { document.querySelector('app-root').listOpen = false; return true; })()");
  await pause(400);
  await closePass('560x760');
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  await pause(300);
  report.closeControls = Object.keys(closeControlChecks).length === closeSurfaces.length * 5 && Boolean(viewerSrc) && Object.values(closeControlChecks).every(Boolean);
  console.log('close controls: ' + JSON.stringify(closeControlChecks));

  // Issue 253: the text size is committed on RELEASE, so nothing behind the sheet re-lays-out mid-drag, and EVERY stop
  // the schema offers has to hold the design. Walk every stop at desktop width and at 390, in light and dark, in the
  // default theme and the imported one, capturing each and probing the conversation for the ways a large size breaks
  // it: anything running past the window, a control whose target is under 36px, a header that has grown taller, and a
  // scroll area with content behind it. The findings are RECORDED per stop, never hidden by a smaller ceiling: 300 is
  // under test and the ceiling is the operator's to choose.
  await js("(() => { const r = document.querySelector('app-root'); if (r.sheetShowing) r.closeView(); if (r.listOpen && r.openChatId) r.listOpen = false; return true; })()");
  await waitFor("!document.querySelector('.sheet')", 8000).catch(() => {});
  await pause(300);
  const textStops = settingsFields().find((f) => f.key === 'appearance.textScale').options.map(Number);
  const setScale = async (percent) => {
    await js("document.querySelector('app-root').setSetting({ key: 'appearance.textScale', value: " + percent + " })");
    await waitFor("Number(document.querySelector('app-root').settings['appearance.textScale']) === " + percent, 8000);
    await pause(300);
  };
  const importedTheme = { name: 'Smoke text', source: 'tweakcn', color: { light: { accent: '#8a3b12', bg: '#fff7ed' }, dark: { accent: '#e0a070', bg: '#1c0f05' } } };
  const setTheme = async (value) => {
    await js("document.querySelector('app-root').setSetting({ key: 'appearance.theme', value: " + JSON.stringify(value) + " })");
    await pause(350);
  };
  const textProbe = "(() => { const vw = innerWidth; const doc = document.documentElement; const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; }; const over = []; const small = []; const cut = []; for (const el of document.querySelectorAll('.app-body *')) { if (!seen(el)) continue; const r = el.getBoundingClientRect(); if (r.right > vw + 1 || r.left < -1) { const c = String(el.className || el.tagName).slice(0, 50); if (!over.includes(c)) over.push(c); } } for (const el of document.querySelectorAll('.app-body button, .app-body select, .app-body a[href]')) { if (!seen(el)) continue; const r = el.getBoundingClientRect(); if (r.width < 36 || r.height < 36) { const c = ((el.getAttribute('aria-label') || String(el.className || el.tagName)).slice(0, 40)) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height); if (!small.includes(c)) small.push(c); } } for (const el of document.querySelectorAll('.app-body *')) { if (el.clientHeight > 0 && el.scrollHeight - el.clientHeight > 2 && getComputedStyle(el).overflowY !== 'visible') { const c = String(el.className || el.tagName).slice(0, 40); if (!cut.includes(c)) cut.push(c); } } const head = document.querySelector('.conv-head, .sidebar-head'); return JSON.stringify({ overflowX: doc.scrollWidth - vw, over: over.slice(0, 8), small: small.slice(0, 8), scrollAreas: cut.slice(0, 8), headH: head ? Math.round(head.getBoundingClientRect().height) : 0 }); })()";
  report.textStops = {};
  for (const percent of textStops) {
    await setScale(percent);
    const row = {};
    for (const theme of ['default', 'imported']) {
      await setTheme(theme === 'imported' ? importedTheme : null);
      for (const scheme of ['light', 'dark']) {
        nativeTheme.themeSource = scheme;
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await pause(320);
        row[theme + '-' + scheme + '-desktop'] = JSON.parse(await js(textProbe));
        await shot('text-' + percent + '-' + theme + '-desktop-' + scheme + '.png');
        await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
        await waitFor('window.innerWidth === 390', 5000);
        await pause(320);
        row[theme + '-' + scheme + '-phone'] = JSON.parse(await js(textProbe));
        await shot('text-' + percent + '-' + theme + '-phone-' + scheme + '.png');
      }
    }
    report.textStops[percent] = row;
  }
  // Put the app back where the rest of the smoke found it: the default theme, 100%, light.
  await setTheme(null);
  await setScale(100);
  nativeTheme.themeSource = 'light';
  await cdp('Emulation.clearDeviceMetricsOverride', {});
  await pause(300);
  report.textSizeFindings = textStops.map((p) => p + ':' + (Object.values(report.textStops[p]).some((v) => v.overflowX > 1) ? 'overflow' : 'ok') + (Object.values(report.textStops[p]).some((v) => v.over.length) ? '+past' : '') + (Object.values(report.textStops[p]).some((v) => v.small.length) ? '+small' : '')).join('|');
  console.log('text size findings: ' + report.textSizeFindings);

  // Sign out lives on the settings page now.
  await js("document.querySelector('.sidebar-head .gear-button').click()");
  await waitFor("Boolean(document.querySelector('app-settings [data-action=\"signout\"]'))");
  // The host's own motion preference decides which arrival the form runs, and hosts differ: Windows Server, which the
  // windows-latest runner is, has client-area animation off, so Chromium reports prefers-reduced-motion: reduce there
  // and the form takes the plain fade. Both paths are pinned by emulation rather than inherited, so the spring is
  // checked on every platform and the reduced path is checked too. The host's own value is reported for the record.
  report.hostReducedMotion = await js("matchMedia('(prefers-reduced-motion: reduce)').matches");
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await pause(150);
  await js("document.querySelector('app-settings [data-action=\"signout\"]').click()");
  await waitFor("Boolean(document.querySelector('app-onboarding form'))");
  // The form arrives on the sibling app's spring (motion.spring and motion.spring-ease, issue 59), so the capture waits
  // the spring out and the check reads the animation the form actually runs.
  const readArrival = "(() => { const s = getComputedStyle(document.querySelector('app-onboarding .onboarding')); const r = getComputedStyle(document.documentElement); return { name: s.animationName, duration: s.animationDuration, ease: s.animationTimingFunction, spring: r.getPropertyValue('--motion-spring').trim(), normal: r.getPropertyValue('--motion-normal').trim() }; })()";
  const arrival = await js(readArrival);
  await pause(800);
  await shot('09-onboarding.png');
  nativeTheme.themeSource = 'dark';
  await pause(300);
  await shot('09b-onboarding-dark.png');
  nativeTheme.themeSource = 'light';
  await pause(200);
  // Under reduced motion the same form takes the plain fade for motion.normal, never the spring.
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await pause(150);
  const reducedArrival = await js(readArrival);
  await cdp('Emulation.setEmulatedMedia', { media: '', features: [] });
  const springOk = arrival.name === 'onboarding-in' && arrival.ease.startsWith('linear(') && Math.round(parseFloat(arrival.duration) * 1000) === parseFloat(arrival.spring);
  const reducedOk = reducedArrival.name === 'surface-scrim-in' && !reducedArrival.ease.startsWith('linear(') && Math.round(parseFloat(reducedArrival.duration) * 1000) === parseFloat(reducedArrival.normal);
  report.onboarding = springOk && reducedOk;
  if (!report.onboarding) console.error('onboarding arrival: ' + JSON.stringify({ arrival, reducedArrival, host: report.hostReducedMotion }));
  report.captures = captured.length;
  report.carets = carets.length >= 6 && carets.every((c) => c.ok);
  if (!report.carets) console.error('carets: ' + JSON.stringify(carets));
  writeFileSync(path.join(SMOKE, 'report.json'), JSON.stringify(report, null, 1));
  console.log('SMOKE ' + JSON.stringify(report));
  app.exit(0);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    title: naming.product,
    // The platform's own chrome: macOS keeps its traffic lights (the bar leaves them room), Windows and Linux draw no
    // platform frame at all, because core draws the bar and its controls there. See window-chrome.js.
    ...windowOptions(process.platform),
    icon: path.join(here, '../build/icon.png'),
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.on('page-title-updated', (e) => e.preventDefault());
  lockZoom(win.webContents);
  // The bar's restore glyph follows the window wherever the change came from, a control or the platform's double-click.
  // The system's text size, told to the page as an event whenever it changes (issue 369).
  const stopTextScale = watchTextScale({
    onChange: (percent) => { if (!win.isDestroyed()) win.webContents.send('bridge:event:display.textScale', { percent }); },
    onFocus: (fn) => { win.on('focus', fn); return () => win.removeListener('focus', fn); },
  });
  win.on('closed', stopTextScale);
  win.on('maximize', () => { if (!win.isDestroyed()) win.webContents.send('bridge:event:window.state', { maximized: true }); });
  win.on('unmaximize', () => { if (!win.isDestroyed()) win.webContents.send('bridge:event:window.state', { maximized: false }); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    handlers['open.external']({ url });
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://bundle/')) e.preventDefault(); });
  // Closing hides the window to the tray and the app keeps running; only a quit closes it (tray.js).
  win.on('close', (e) => lifecycle.onClose(e));
  win.on('closed', () => { win = null; });
  win.webContents.on('did-finish-load', () => {
    if (lastUpdateState && win && !win.isDestroyed()) win.webContents.send('bridge:event:update.state', lastUpdateState);
    lifecycle.loaded();
  });
  if (SMOKE) {
    win.webContents.on('console-message', (e) => { if (e.level === 'error') console.error('page: ' + e.message); });
    // The sheet's event history, kept from every load so a failure can say whether a departure started (smoke-failure.js).
    win.webContents.on('did-finish-load', () => { win.webContents.executeJavaScript(smokeTraceInstaller(), true).catch(() => {}); });
    const smokeRun = process.env.SMOKE_PROBE ? runRegionProbe(win, { out: SMOKE }) : process.env.SMOKE_DESIGN ? runDesign(win, { nativeTheme, out: SMOKE, core: CORE, serverUrl: process.env.SMOKE_SERVER_URL, token: process.env.SMOKE_TOKEN, themeText: readFileSync(process.env.SMOKE_THEME_FIXTURE, 'utf8'), app }) : runSmoke(win);
    smokeRun.then((result) => { if (process.env.SMOKE_PROBE) app.exit(result ? 0 : 1); }).catch(async (e) => {
      console.error('smoke failed: ' + (e && e.message));
      // Retain what the renderer held when the step failed, bounded and sanitized, so a stuck surface is
      // read from evidence rather than guessed. It runs only on the failure path and never rethrows.
      await retainSmokeFailure({
        evaluate: (code) => win.webContents.executeJavaScript(code, true),
        capture: () => captureRenderer(win.webContents),
        write: (name, data) => writeFileSync(path.join(SMOKE, name), data),
        error: e,
        shell: () => ({ visible: win.isVisible(), minimized: win.isMinimized(), focused: win.isFocused(), throttled: win.webContents.getBackgroundThrottling() }),
        secrets: [process.env.SMOKE_TOKEN, process.env.SMOKE_SERVER_URL].filter(Boolean),
      }).catch(() => {});
      app.exit(1);
    });
  }
  win.loadURL('app://bundle/app/index.html');
  return win;
}

// The tray icon and its menu. On Windows and Linux a click on the icon raises the window; macOS opens the menu on a
// click, as its menu bar does for every item there.
function createTray() {
  const icon = trayIcon(process.platform);
  const image = nativeImage.createFromPath(path.join(here, 'assets', 'tray', icon.file));
  if (icon.template) image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip(naming.product);
  trayMenu = Menu.buildFromTemplate(trayTemplate({ appName: naming.product, commands: lifecycle.commands() }));
  tray.setContextMenu(trayMenu);
  if (process.platform !== 'darwin') tray.on('click', () => lifecycle.show());
}

app.whenReady().then(() => {
  // No application menu on Windows and Linux: the window draws its own bar, and no File, Edit, View or Window bar appears.
  // macOS keeps the minimal one its menu bar needs for Cmd+Q, Settings and copy and paste; its Quit is the tray's Quit.
  const appMenu = appMenuTemplate({ platform: process.platform, appName: naming.product, commands: lifecycle.commands() });
  Menu.setApplicationMenu(appMenu ? Menu.buildFromTemplate(appMenu) : null);
  protocol.handle('app', serve);
  if (SMOKE && process.env.SMOKE_SERVER_URL) {
    secure.set('server.url', process.env.SMOKE_SERVER_URL);
    secure.set('server.token', process.env.SMOKE_TOKEN || '');
  }
  createWindow();
  createTray();
  if (app.isPackaged && !SMOKE) {
    updateControl = startUpdates({
      updater: updaterPackage.autoUpdater,
      version,
      // The platform facts and the download preference decide what this build may do; the page supplies the setting.
      platform: process.platform,
      packaged: app.isPackaged,
      appImage: Boolean(process.env.APPIMAGE),
      // The page owns the notice and the banner, so updates use the same bridge path the new message notices use.
      onState: reportUpdate,
      logError: (message) => console.error(message),
      // An update's restart is a quit, so the window that hides on close lets it through.
      onQuit: () => lifecycle.markQuitting(),
    });
    app.once('before-quit', () => updateControl.stop());
  }
  // The Dock icon, and a second launch, raise the window the tray holds.
  app.on('activate', () => lifecycle.show());
  app.on('second-instance', (_e, argv) => { const l = linkFrom(argv); if (l) handOverLink(l); lifecycle.show(); });
  // This app answers the platform's messaging links (issue 333). A development run registers nothing, so a checkout
  // never takes the links from the installed app.
  if (app.isPackaged && !SMOKE) for (const s of LINK_SCHEMES) app.setAsDefaultProtocolClient(s);
});

// A quit the platform asks for (the Dock's Quit, a log out, an update's restart) lets the window close; the tray's Quit
// marks it the same way before it asks.
app.on('before-quit', () => lifecycle.markQuitting());
// The copies Open in wrote this run go with it (issue 374): another app may still hold one open, which the system
// allows, and none is left behind in the temporary directory.
app.on('will-quit', () => { try { fileOpener.cleanup(); } catch { /* a copy another app holds is the system's to clear */ } });
app.on('open-url', (e, url) => { e.preventDefault(); handOverLink(url); if (app.isReady()) lifecycle.show(); });

// Closing the window never reaches here, because it hides; the window is only destroyed while quitting. The handler is
// kept so Electron's default, quitting once every window has closed, can never be the way the app ends.
app.on('window-all-closed', () => { if (SMOKE) app.quit(); });
