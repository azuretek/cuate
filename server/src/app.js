// The HTTP and WebSocket API declared in core/spec/api.json. Loopback only; every route but health needs a token
// in the Authorization header whose scope covers it. The routes themselves live one per module in ./routes, mounted
// here by the id they declare in the spec.
import http from 'node:http';
import { existsSync, watch } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { apiSpec, naming, serverVersion, serverChannel, serverBuild, serverCommit, serverBuiltAt } from './paths.js';
import { createSender } from './send.js';
import { conversationPlatform } from '../../core/app/rules/platform.js';
import { eventPreview } from '../../core/app/rules/chats.js';
import { createAttachments } from './attachments.js';
import { createUploads } from './uploads.js';
import { createThemeFonts } from './theme-fonts.js';
import { createLinkMedia } from './link-media.js';
import { createSearch } from './search.js';
import { createSettings } from './settings.js';
import { createEmojiFavourites } from './emoji.js';
import { loadRoutes } from './routes/index.js';
import { routeAllows, confined, chatOnList, eventChat, isChatEntry } from './scopes.js';
import { createExporter } from './export.js';
import { createWebhooks } from './webhooks.js';
import { createTyping } from './typing.js';
import { createPush } from './push.js';
import { configPath, loadConfig, saveConfig } from './config.js';

const TOKEN_PARAMS = ['token', 'access_token', 'auth'];
// How long a new event stream has to send its sign-in frame, and the close code when it does not: not 4401, which tells
// the client its token was refused and signs it out, but a code it reconnects on.
const AUTH_TIMEOUT_MS = 5000;
const AUTH_TIMEOUT_CLOSE = 4408;
const badRequest = (code, message, status = 400) => Object.assign(new Error(message), { status, code });
const compile = (routes) => routes.map((r) => {
  const keys = [];
  const re = new RegExp('^' + r.path.replace(/:([A-Za-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  return { ...r, re, keys };
});

async function mapLimit(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

function readJson(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(badRequest('too_large', 'The request body is too large.', 413)); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
        resolve(v);
      } catch {
        reject(badRequest('bad_json', 'The body must be a JSON object.'));
      }
    });
    req.on('error', reject);
  });
}

// The failsafe interval for the database watch, in milliseconds: the mechanism is the watch itself (2026-10-14).
const FAILSAFE_SYNC_MS = 5 * 60 * 1000;

export async function startServer({ config, store, engine, log, dataDir, attachmentsRoot, contacts = null, dbPath = null, readSyncMs = FAILSAFE_SYNC_MS, host = '127.0.0.1', port = config.port, epoch = randomUUID(), platform = process.platform, mac = null, restarts = null, diagnostics = null, webhookOptions = {}, themeFetch = globalThis.fetch, linkFetch = globalThis.fetch, pushFetch = globalThis.fetch, updateOutcome = () => null, updatePending = () => false, authTimeoutMs = AUTH_TIMEOUT_MS }) {
  const routes = compile(apiSpec.routes);
  // A page served from another origin (the desktop app, a phone's web view) is let through for every method a route
  // answers, read from the routes themselves: a list kept by hand left DELETE out, so the browser's preflight refused
  // removing a person from a group, and a phone unregistering its push, before either reached a route (issue 456).
  const allowMethods = [...new Set([...routes.map((r) => r.method), 'OPTIONS'])].join(', ');
  const previews = new Map();
  const paging = apiSpec.paging;
  const LIST_TTL_MS = 5 * 60 * 1000;
  // The failsafe interval for the database watch, in milliseconds.
  const READ_SYNC_MS = readSyncMs;
  const events = [];
  const clients = new Set();
  let seq = 0;
  // An endpoint that keeps failing is switched off in the config file too, with why, so doctor and hooks list show
  // it and a restart does not switch it back on.
  const disableHook = (id, { reason, at, lastError }) => {
    for (const e of (config.webhooks && config.webhooks.endpoints) || []) if (e.id === id) Object.assign(e, { active: false, disabledAt: at, disabledReason: reason, lastError });
    if (!dataDir || !existsSync(configPath(dataDir))) return;
    const saved = loadConfig(dataDir);
    const e = saved.webhooks.endpoints.find((x) => x.id === id);
    if (!e) return;
    Object.assign(e, { active: false, disabledAt: at, disabledReason: reason, lastError });
    saveConfig(dataDir, saved);
  };
  // The hooks hear exactly what a WebSocket client hears, from this one publish, so there is no second list of
  // events to drift from the first.
  const hookLog = log.child('webhook');
  // A hook bound to an agent token's allowlist (issue 552) hears only the events of the conversations on that list,
  // decided by admitHook below when each event is queued.
  const webhooks = createWebhooks({ endpoints: (config.webhooks && config.webhooks.endpoints) || [], log: hookLog, onDisable: disableHook, admit: (...a) => admitHook(...a), ...webhookOptions });

  // except is a token id whose own sockets are left out of this frame, which is how a device's typing reaches the
  // account's OTHER signed-in devices and never bounces back to the device that sent it (issue 230). The hook log
  // still hears every event a socket hears.
  const publish = (name, data, except = null) => {
    seq += 1;
    const ev = { seq, name, data };
    events.push(ev);
    if (events.length > 1000) events.shift();
    const frame = JSON.stringify({ type: 'event', ...ev });
    for (const c of clients) if (c.authed && c.ws.readyState === 1 && (!except || c.id !== except)) c.ws.send(frame);
    webhooks.enqueue(name, data);
  };
  // Our typing reaches the other person through the engine unless the switch is off (issue 319).
  const typing = createTyping({ publish, log: log.child('typing'), outbound: config.typing && config.typing.outgoing === false ? null : (chatId, on) => engine.typing?.(chatId, on) });
  // A phone with the app open shows its own notice, so only phones with no open connection get a push (issue 347).
  const push = createPush({ store, config, log: log.child('push'), fetchImpl: pushFetch, isConnected: (id) => [...clients].some((c) => c.authed && c.id === id && c.ws.readyState === 1), settings: () => store.getAllSettings() });
  // Every message surface (history, replies, notices and pushes) uses the same Apple name authority.
  // A person a group event is about (issue 456) is named by the same authority, or by their address.
  const nameMessage = async (message) => {
    if (!contacts || !message) return message;
    const about = message.event && message.event.person && message.event.person.handle ? message.event.person : null;
    const [sender, person] = await Promise.all([
      message.fromMe ? null : contacts.forHandles([message.sender]).catch(() => null),
      about ? contacts.forHandles([about.handle]).catch(() => null) : null,
    ]);
    const named = message.fromMe ? message : { ...message, senderName: sender?.name || null };
    return about ? { ...named, event: { ...named.event, person: { ...about, name: person?.name || null } } } : named;
  };
  const sourceMessages = engine.messages.bind(engine);
  // Decorate only messages on the shared engine; copying the engine snapshots its other methods and bypasses
  // later instrumentation and adapters on the original instance.
  engine.messages = async (...args) => {
    const page = await sourceMessages(...args);
    return { ...page, messages: await Promise.all(page.messages.map(nameMessage)) };
  };
  // What changed since a client last looked carries the same names, so a client that keeps its messages draws a group's
  // event with the person's contact name too (issue 456).
  if (typeof engine.changes === 'function') {
    const sourceChanges = engine.changes.bind(engine);
    engine.changes = async (...args) => {
      const page = await sourceChanges(...args);
      return Array.isArray(page && page.messages) ? { ...page, messages: await Promise.all(page.messages.map(nameMessage)) } : page;
    };
  }
  engine.on(async (name, data) => {
    if (data?.message) data = { ...data, message: await nameMessage(data.message) };
    if (name === 'message.new') { noteMessage(data.message); push.notify(data.message).catch(() => {}); }
    // An edit made anywhere changes the held preview when it is the message the preview shows (issue 391), so a list
    // read after the event agrees with it.
    if (name === 'message.edited') noteEdit(data.message);
    // The engine only reports inbound typing when the switch is on and a bridge is already running; with it off this
    // never fires, so no contact indicator is invented (issue 230).
    if (name === 'typing.incoming') {
      if (config.typing && config.typing.incoming) typing.incoming(data);
      else log.child('typing').emit('typing.incoming', { chat: String(data.chatId), typing: Boolean(data.typing), resolved: true, published: false });
      return;
    }
    publish(name, data);
  });
  engine.onState((s) => {
    publish('server.state', { engine: s.ready ? 'ready' : 'down', sending: config.sending.enabled });
    if (s.ready) warm();
  });

  const json = (res, status, body) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' });
    res.end(s);
  };
  const fail = (res, status, code, message, route = 'none', err = null) => {
    if (status >= 500) log.emit('http.error', { route, status, code, error: err ? String(err.message || err) : null });
    json(res, status, { error: { code, message } });
  };
  const bearer = (h) => {
    const m = /^Bearer\s+(\S+)$/i.exec(String(h || ''));
    return m ? m[1] : null;
  };
  const allows = (principal, route) => routeAllows(apiSpec, principal, route);
  const intParam = (url, name, lo, hi, dflt) => {
    const v = url.searchParams.get(name);
    if (v === null) return dflt;
    if (!/^\d+$/.test(v)) throw badRequest('bad_' + name, name + ' must be a whole number');
    return Math.min(hi, Math.max(lo, Number(v)));
  };
  const chatIdOk = (id) => /^\d{1,12}$/.test(id);
  const preview = (m) => ({ text: m.text, fromMe: m.fromMe, sentAt: m.sentAt, attachments: m.attachments.length, link: m.link || null, payloads: m.payloads || 0, ...(m.event ? { event: eventPreview(m.event), senderName: m.senderName || m.sender || null } : {}), ...(m.edited ? { edited: true } : {}), ...(m.sendEffect ? { sendEffect: m.sendEffect } : {}) });
  // The chat list is held in memory: a live message moves its chat to the top, a message in a chat the list does not
  // hold reads it again, and a list older than LIST_TTL_MS is served while a fresh one is read behind it.
  let held = null;
  let listing = null;
  // A conversation read on another device (the phone, Messages on the Mac) lowers its unread count in the engine and
  // nowhere else (issue 323): each fresh list is compared with the one it replaces, and a count that fell is told to
  // every client as chat.read, the same event a read in this app sends. A count that rose is a new message, which the
  // message stream already carries.
  // The system Contacts store names and pictures a chat's people (issue 393): every conversation carries its members
  // with the name and picture the store has for each, a one-to-one chat also takes its own name and picture from its
  // one member, and a chat the store does not know keeps the handle and no picture, exactly as the engine reported it.
  const storedPicture = async (record) => {
    const pic = await contacts.photo(record).catch(() => null);
    if (!pic) return null;
    store.putAttachment(pic.id, pic.file, pic.mime, pic.name);
    return { id: pic.id, name: pic.name, mime: pic.mime, bytes: pic.bytes };
  };
  const applyContacts = async (chats) => {
    const out = [];
    for (const chat of chats) {
      const handles = Array.isArray(chat.participants) ? chat.participants : [];
      // With no Contacts store (a server that is not on the Mac, or one whose store was not allowed) a chat still
      // carries its people, each as its own address with no name and no picture.
      if (!contacts) { out.push({ ...chat, members: handles.map((handle) => ({ handle, name: handle, photo: null })) }); continue; }
      const members = await Promise.all(handles.map(async (handle) => {
        const found = await contacts.forHandles([handle]).catch(() => null);
        if (!found) return { handle, name: handle, photo: null };
        return { handle, name: found.name || handle, photo: await storedPicture(found.record) };
      }));
      const photo = chat.isGroup ? (chat.photo || null) : (members[0]?.photo || null);
      const name = chat.isGroup ? chat.name : (members[0]?.name || handles[0] || chat.identifier || chat.id);
      out.push({ ...chat, name, photo, members });
    }
    return out;
  };
  // A chat told as changed carries the preview the list draws, so the line a change drew stays its preview (issue 456).
  const withPreview = (c) => ({ ...c, lastMessage: previews.get(String(c.id)) || null });
  const readChats = (limit) => {
    if (!listing) {
      listing = engine.chats({ limit, photos: true })
        .then(applyContacts)
        .then((chats) => {
          const before = held ? new Map(held.chats.map((c) => [String(c.id), c])) : null;
          held = { chats, limit, at: Date.now() };
          if (before) {
            for (const c of chats) {
              const was = before.get(String(c.id));
              if (was === undefined) continue;
              const unread = Number(c.unread) || 0;
              if (unread < (Number(was.unread) || 0)) publish('chat.read', { chatId: String(c.id), unread });
              // A contact renamed or repictured reaches every client as the chat changing (issue 393).
              // So does a conversation's background changing (issue 417).
              if (was.name !== c.name || (was.photo && was.photo.id) !== (c.photo && c.photo.id) || (was.background && was.background.id) !== (c.background && c.background.id) || JSON.stringify(was.members) !== JSON.stringify(c.members)) publish('chat.changed', withPreview(c));
            }
          }
        })
        .finally(() => { listing = null; });
    }
    return listing;
  };
  const chatList = async (limit) => {
    while (!held || held.limit < limit) await readChats(Math.max(limit, held ? held.limit : 0));
    if (Date.now() - held.at > LIST_TTL_MS) readChats(held.limit).catch(() => {});
    return held.chats.slice(0, limit);
  };
  const noteMessage = (m) => {
    const id = String(m.chatId);
    const current = previews.get(id);
    if (!current || !(current.sentAt > m.sentAt)) previews.set(id, preview(m));
    if (!held) return;
    const at = held.chats.findIndex((c) => String(c.id) === id);
    if (at < 0) {
      readChats(held.limit).catch(() => {});
      return;
    }
    // A group photo that changed live is the group's picture from now on (issue 341).
    if (m.event && m.event.kind === 'groupPhoto') held.chats[at] = { ...held.chats[at], photo: m.event.photo };
    // A background that changed live is read from the engine and told to every client as the chat changing (issue 417).
    if (m.event && m.event.kind === 'background') refreshBackground(id, m.event.action);
    // A group renamed live, here or on another phone, takes its name at once and every client is told (issue 439).
    const renamed = Boolean(m.event && m.event.kind === 'rename' && held.chats[at].isGroup && held.chats[at].name !== m.event.name);
    if (renamed) held.chats[at] = { ...held.chats[at], name: String(m.event.name || '') };
    // A person added, removed or leaving, here or on another phone, changes the group's people: the list is read again
    // and every client is told the chat changed, with the line as its preview (issue 456).
    if (m.event && m.event.kind === 'member') chatChanged((c) => String(c.id) === id).catch(() => {});
    const chat = held.chats[at];
    if (renamed) publish('chat.changed', { ...chat, lastMessage: previews.get(id) || null });
    if (chat.lastMessageAt && chat.lastMessageAt > m.sentAt) return;
    // An arriving message from someone else raises the held count by the same rule every client raises its own
    // (applyMessageToChats in core/app/rules/chats.js), so a read on another device before the next read of the list is
    // seen as the count falling and told as chat.read. Without this the list never saw the rise, so it never saw the fall,
    // and the message stayed unread in the app (2026-10-14).
    const unread = !m.fromMe ? (Number(chat.unread) || 0) + 1 : chat.unread;
    held.chats.splice(at, 1);
    held.chats.unshift({ ...chat, unread, lastMessageAt: m.sentAt });
  };
  // The chat's backdrop as the engine reports it now, held with the list and told to every client when it differs.
  // A background just set may reach the stream a moment before Messages has rendered its picture, so a set that reads
  // as no picture is asked again, a few times and then left to the next list read.
  const BACKGROUND_RETRY_MS = [1000, 3000, 8000];
  const refreshBackground = async (id, action = 'set', attempt = 0) => {
    if (typeof engine.background !== 'function') return;
    const background = await engine.background(id).catch(() => null);
    if (!background && action === 'set' && attempt < BACKGROUND_RETRY_MS.length) {
      const t = setTimeout(() => { refreshBackground(id, action, attempt + 1).catch(() => {}); }, BACKGROUND_RETRY_MS[attempt]);
      if (t.unref) t.unref();
      return;
    }
    const at = held ? held.chats.findIndex((c) => String(c.id) === id) : -1;
    if (at < 0) return;
    const chat = held.chats[at];
    if ((chat.background && chat.background.id) === (background && background.id) && 'background' in chat) return;
    held.chats[at] = { ...chat, background };
    publish('chat.changed', withPreview(held.chats[at]));
  };
  const noteEdit = (m) => {
    const id = String(m.chatId);
    const current = previews.get(id);
    if (current && current.sentAt === m.sentAt && Boolean(current.fromMe) === Boolean(m.fromMe)) previews.set(id, preview(m));
  };
  // After a conversation is created or a group changes, the list is read fresh (a read already in flight may predate the
  // change, so it is let finish and the list read again) and the changed chat is told to every client (issue 326).
  const freshChats = async () => {
    if (listing) await listing.catch(() => {});
    await readChats(held ? held.limit : paging.chats.default);
    return held.chats;
  };
  const chatChanged = async (match) => {
    const chat = (await freshChats()).find(match) || null;
    if (chat) publish('chat.changed', withPreview(chat));
    return chat;
  };
  // A conversation read on one device clears here too: the held list drops its count and every client is told,
  // so the number a client shows is the server's, never its own idea.
  const markRead = (chatId) => {
    const id = String(chatId);
    if (held) {
      const at = held.chats.findIndex((c) => String(c.id) === id);
      if (at >= 0) held.chats[at] = { ...held.chats[at], unread: 0 };
    }
    publish('chat.read', { chatId: id, unread: 0 });
  };
  // One history read per chat at a time. A live message that lands during the read is newer, so it is kept.
  const loading = new Map();
  const loadPreview = (id) => {
    const key = String(id);
    if (previews.has(key)) return Promise.resolve();
    if (!loading.has(key)) {
      const read = engine.messages(id, { limit: 1 })
        .then(({ messages }) => {
          if (messages.length && !previews.has(key)) previews.set(key, preview(messages[messages.length - 1]));
        })
        .catch(() => { /* the chat still lists, without a preview */ })
        .finally(() => loading.delete(key));
      loading.set(key, read);
    }
    return loading.get(key);
  };
  // The list and its previews are read before the first client asks, and again whenever the engine comes back.
  const warm = async () => {
    try {
      const list = await chatList(paging.chats.default);
      await mapLimit(list.slice(0, config.previews), 4, (c) => loadPreview(c.id));
    } catch {
      // The first chat list reads them instead.
    }
  };

  // The conversation's own platform, read from the service the engine reports for its chat (issue 184); the sender
  // chooses the form each platform carries from it. The held chat list answers (and is read if it is not held yet); a
  // chat it does not know reads as unknown, and the sender refuses in place rather than guess.
  const platformOfChat = async (chatId) => {
    let chat = null;
    try {
      chat = (await chatList(paging.chats.default)).find((c) => String(c.id) === String(chatId)) || null;
    } catch {
      // The list could not be read, so the platform is unknown and the sender refuses rather than guess.
    }
    return conversationPlatform(chat);
  };
  const send = createSender({ engine, store, config, log, platformOfChat });

  // An agent token reaches only the conversations on its allowlist (issue 552). A chat id on the list covers that
  // conversation, a group too; a handle covers a one-to-one conversation with that person and never a group. The list
  // comes with the token on every request, so a change to it takes effect at once.
  const chatAllowed = async (allow, chatId, { fresh = false } = {}) => {
    const id = String(chatId);
    if (allow.includes(id)) return true;
    if (allow.every(isChatEntry)) return false;
    const find = (chats) => chats.find((c) => String(c.id) === id) || null;
    let chat = find(await chatList(paging.chats.max));
    // A hook hears a message in a conversation the held list may not have read yet, so it reads the list again once.
    if (!chat && fresh) chat = find(await freshChats());
    return chatOnList(allow, chat);
  };
  // The conversations a confined token may list, or null for a token that is not confined.
  const allowedChats = async (principal) => {
    if (!confined(apiSpec, principal)) return null;
    const allow = principal.allow || [];
    const ids = new Set(allow.filter(isChatEntry));
    if (!allow.every(isChatEntry)) for (const c of await chatList(paging.chats.max)) if (chatOnList(allow, c)) ids.add(String(c.id));
    return ids;
  };
  const refusedChat = (route) => {
    log.emit('auth.refused', { route, reason: 'allowlist' });
    return Object.assign(new Error('This token cannot reach that conversation.'), { status: 403, code: 'forbidden' });
  };
  // The route's own conversation, checked before its handler runs, by the HTTP surface and the MCP tools alike.
  const confine = async (principal, route, params) => {
    if (!confined(apiSpec, principal) || route.allowlist !== 'chat') return;
    if (!(await chatAllowed(principal.allow || [], params.chatId))) throw refusedChat(route.id);
  };
  // A reaction or a threaded reply from a confined token names a message in that same conversation, among its latest
  // page, so a conversation on the list cannot be used to reach a message in another one.
  const messageInChat = async (principal, chatId, messageId, route) => {
    if (!confined(apiSpec, principal)) return;
    const page = await engine.messages(chatId, { limit: paging.messages.max });
    if (!page.messages.some((m) => m.id === messageId)) throw refusedChat(route);
  };
  // Whether a hook bound to a token's allowlist hears this event: the token is active and confined, and the event names
  // a conversation on its list. An event that names no conversation is never delivered to such a hook.
  const admitHook = async (tokenId, name, data) => {
    const t = store.getToken(tokenId);
    if (!t || !confined(apiSpec, t)) return false;
    const chatId = eventChat(apiSpec, name, data);
    return chatId !== null && chatAllowed(t.allow, chatId, { fresh: true });
  };

  const exporter = createExporter({ engine, dataDir, log: log.child('export') });
  const ctx = {
    json, fail, badRequest, readJson, engine, store, config, naming, apiSpec, serverVersion, serverChannel, serverBuild, serverCommit, serverBuiltAt, epoch, platform, diagnostics,
    send, react: send.react, edit: send.edit, allowedChats, messageInChat, paging, typing, mapLimit, intParam, chatIdOk, preview, chatList, loadPreview, previews, markRead, publish, warm, chatChanged,
    attachments: createAttachments({ attachmentsRoot, dataDir, platform }),
    uploads: createUploads({ dataDir, store, limits: apiSpec.uploads }),
    search: createSearch({ engine, paging }),
    settings: createSettings({ store }),
    emoji: createEmojiFavourites({ store }),
    exporter,
    webhooks,
    push,
    mac,
    restarts,
    // How a theme URL is fetched; injected so a test can stand in for the network.
    themeFetch,
    // A theme's fonts, fetched at import and served to the clients (issue 132).
    themeFonts: dataDir ? createThemeFonts({ dataDir, fetchImpl: themeFetch }) : null,
    // A shared video link's media, resolved and cached on the server so a client never reaches the third party
    // (issue 243). The fetch is injected, so a test stands in for the site.
    linkMedia: createLinkMedia({ dataDir, fetchImpl: linkFetch }),
    // The installed server's last update outcome, which info reports so a client that reconnects after a rollback
    // still hears about it. Null for a checkout.
    updateOutcome,
    // The system Contacts store on the Mac (issue 393), for a one-to-one chat's name and picture and for status.
    contacts,
  };
  const handlers = await loadRoutes(apiSpec.routes);
  for (const r of apiSpec.routes) if (!handlers.has(r.id)) throw new Error('no handler for route ' + r.id);

  // A tool call runs through the route it names rather than a second copy of the handler, so the spec, the scope
  // check and the response are the server's own. The request and the response are captured instead of put on a
  // socket, which is what lets the MCP endpoint carry a tool call straight into an existing route.
  const fakeReq = (body) => {
    const listeners = { data: [], end: [] };
    const chunks = body === null || body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = { on(ev, fn) { (listeners[ev] || (listeners[ev] = [])).push(fn); return req; }, destroy() {} };
    queueMicrotask(() => {
      for (const fn of listeners.data) fn(Buffer.concat(chunks));
      for (const fn of listeners.end) fn();
    });
    return req;
  };
  const captureRes = () => ({
    statusCode: 200, headersSent: false, headers: {}, body: null,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    writeHead(status, headers) { this.statusCode = status; this.headersSent = true; for (const [k, v] of Object.entries(headers || {})) this.headers[String(k).toLowerCase()] = v; },
    write() { return true; },
    end(chunk) { if (chunk !== undefined) this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)); },
    destroy() {},
    on() { return this; },
  });
  const dispatch = async (id, { params = {}, query = {}, body = null, principal = null } = {}) => {
    if (updatePending() && !['health', 'chats'].includes(id)) throw Object.assign(new Error('The server is validating an update.'), { status: 503, code: 'updating' });
    const spec = apiSpec.routes.find((r) => r.id === id);
    if (!spec) throw Object.assign(new Error('No such route.'), { status: 404, code: 'not_found' });
    if (!allows(principal, spec)) throw Object.assign(new Error('This token cannot do that.'), { status: 403, code: 'forbidden' });
    const path = spec.path.replace(/:([A-Za-z]+)/g, (_, key) => {
      if (params[key] === undefined) throw Object.assign(new Error(key + ' is required'), { status: 400, code: 'bad_' + key });
      return encodeURIComponent(params[key]);
    });
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) search.set(k, String(v));
    const url = new URL(path + (search.toString() ? '?' + search.toString() : ''), 'http://127.0.0.1');
    const res = captureRes();
    try {
      await confine(principal, spec, params);
      await handlers.get(id)({ ...ctx, req: fakeReq(body), res, url, params, principal });
    } catch (e) {
      if (!e.status) throw e;
      res.statusCode = e.status;
      res.body = Buffer.from(JSON.stringify({ error: { code: e.code, message: e.message } }));
    }
    const text = res.body ? res.body.toString('utf8') : '';
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.statusCode, body: parsed, binary: String(res.headers['content-type'] || '').startsWith('image/') };
  };
  ctx.dispatch = dispatch;

  async function handle(req, res) {
    const t0 = performance.now();
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, traceparent');
    res.setHeader('access-control-allow-methods', allowMethods);
    res.setHeader('access-control-max-age', '600');
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-private-network', 'true');
      res.writeHead(204);
      res.end();
      return;
    }
    let route = null;
    const params = {};
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (m) {
        route = r;
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        break;
      }
    }
    if (!route) return fail(res, 404, 'not_found', 'No such route.');
    // During probation only the health probes run. No send, settings change, upload or export can be accepted
    // and then erased by a rollback. Read the durable gate on each request, before any asynchronous work.
    if (updatePending() && !['health', 'chats'].includes(route.id)) return fail(res, 503, 'updating', 'The server is validating an update.');
    if (TOKEN_PARAMS.some((k) => url.searchParams.has(k))) {
      log.emit('auth.refused', { route: route.id, reason: 'token_in_url' });
      return fail(res, 400, 'token_in_url', 'Send the token in the Authorization header, never in the URL.');
    }
    let principal = null;
    if (route.scope !== 'none') {
      const tok = bearer(req.headers.authorization);
      principal = tok ? store.findToken(tok) : null;
      if (!principal) {
        log.emit('auth.refused', { route: route.id, reason: tok ? 'unknown_token' : 'no_token' });
        return fail(res, 401, 'unauthorized', 'A valid token is required.');
      }
      if (!allows(principal, route)) {
        log.emit('auth.refused', { route: route.id, reason: 'scope' });
        return fail(res, 403, 'forbidden', 'This token cannot do that.');
      }
    }
    try {
      await confine(principal, route, params);
      await handlers.get(route.id)({ ...ctx, req, res, url, params, principal });
    } catch (e) {
      if (res.headersSent) { res.destroy(); return undefined; }
      if (e.status) return fail(res, e.status, e.code, e.message, route.id);
      if (e.code === -32002 || e.code === 'engine_down' || e.code === 'engine_exit') return fail(res, 503, 'engine_unavailable', 'The server cannot read Messages right now. Run doctor on the Mac.', route.id, e);
      if (e.code === 'timeout') return fail(res, 504, 'engine_timeout', 'Messages took too long to answer.', route.id, e);
      if (typeof e.code === 'number') return fail(res, 502, 'engine_error', 'Messages could not answer that.', route.id, e);
      return fail(res, 500, 'internal', 'Something went wrong on the server.', route.id, e);
    }
    log.emit('http.request', { route: route.id, status: res.statusCode, ms: Math.round(performance.now() - t0) });
    return undefined;
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { fail(res, 500, 'internal', 'Something went wrong on the server.', 'none', e); } catch { res.destroy(); }
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== apiSpec.websocket.path) { socket.destroy(); return; }
    if (TOKEN_PARAMS.some((k) => url.searchParams.has(k))) {
      log.emit('ws.refused', { reason: 'token_in_url' });
      socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws));
  });

  function onSocket(ws) {
    const c = { ws, authed: false, alive: true, id: null };
    clients.add(c);
    // A first frame that is late has not been refused: the stream closes with the code the client retries on, so a
    // page busy drawing its first screen on a slow machine connects again rather than signing its device out. Only a
    // token the server refuses closes with 4401.
    const timer = setTimeout(() => {
      if (!c.authed) {
        log.emit('ws.refused', { reason: 'auth_timeout' });
        ws.close(AUTH_TIMEOUT_CLOSE, 'auth timeout');
      }
    }, authTimeoutMs);
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', (buf) => {
      if (c.authed) return;
      let f = null;
      try { f = JSON.parse(String(buf)); } catch { /* refused below */ }
      const p = f && f.type === 'auth' ? store.findToken(f.token) : null;
      clearTimeout(timer);
      if (!p || !allows(p, apiSpec.websocket)) {
        log.emit('ws.refused', { reason: p ? 'scope' : 'unknown_token' });
        ws.close(4401, 'unauthorized');
        return;
      }
      c.authed = true;
      c.id = p.id;
      const r = f.resume;
      const oldest = events.length ? events[0].seq : seq + 1;
      const resumed = Boolean(r && r.epoch === epoch && Number.isInteger(r.seq) && r.seq >= oldest - 1 && r.seq <= seq);
      ws.send(JSON.stringify({ type: 'hello', epoch, seq, apiVersion: apiSpec.version, resumed }));
      if (resumed) for (const ev of events) if (ev.seq > r.seq) ws.send(JSON.stringify({ type: 'event', ...ev }));
    });
    ws.on('close', () => {
      clearTimeout(timer);
      clients.delete(c);
      // The last socket of a device that was typing ends its typing for every conversation, so a dropped connection
      // never leaves an indicator up (issue 230).
      if (c.id && ![...clients].some((x) => x.id === c.id)) typing.stopFrom(c.id);
    });
    ws.on('error', (e) => log.emit('ws.error', { error: e.message }));
  }

  // A change to the engine's own database (a read on another device, a chat renamed or its photo changed, a message that
  // arrived while the bridge was between events) is an EVENT, and the list is read again the moment it settles, so a
  // change made anywhere reaches every client in about DB_SETTLE_MS rather than at the next poll (2026-10-14). The
  // database is SQLite in WAL mode, so the change lands in chat.db-wal as often as in chat.db: the directory is watched
  // and both names are taken. The interval below is only a failsafe for a watcher that could not start or an event the
  // filesystem coalesced away, never the mechanism.
  const refresh = () => { if (held && [...clients].some((c) => c.authed)) readChats(held.limit).catch(() => {}); };
  // An edit made on another device is a change to the same database (issue 391): the engine reads which rows changed
  // and tells each as message.edited.
  const scanEdits = () => { if (engine.scanEdits) engine.scanEdits().catch(() => {}); };
  const DB_SETTLE_MS = 120;
  let dbWatch = null;
  let dbTimer = null;
  let closeWatch = () => {};
  if (typeof dbPath !== 'string' || dbPath === '') log.emit('db.watch', { ok: false, reason: 'not configured' });
  else {
    try {
      const dir = path.dirname(dbPath);
      const base = path.basename(dbPath);
      dbWatch = watch(dir, { persistent: false });
      // A write to a file already there arrives as a change; one that creates it (the -wal on a fresh database) arrives as
      // a rename. Both are the database changing, so both are taken.
      const changed = (_event, name) => {
        const file = String(name || '');
        if (file && file !== base && file !== base + '-wal' && file !== base + '-shm') return;
        log.emit('db.changed', { kind: file === base ? 'db' : file === base + '-wal' ? 'wal' : 'other' });
        clearTimeout(dbTimer);
        dbTimer = setTimeout(() => { refresh(); scanEdits(); }, DB_SETTLE_MS);
        dbTimer.unref?.();
      };
      dbWatch.on('change', changed);
      dbWatch.on('rename', changed);
      dbWatch.on('error', (e) => log.emit('db.watch', { ok: false, reason: 'watch failed: ' + (e && e.code ? e.code : 'unknown') }));
      log.emit('db.watch', { ok: true, reason: 'watching' });
    } catch (e) {
      log.emit('db.watch', { ok: false, reason: 'watch failed: ' + (e && e.code ? e.code : 'unknown') });
    }
  }
  closeWatch = () => { dbTimer && clearTimeout(dbTimer); dbWatch?.close(); dbWatch = null; };
  const readSync = setInterval(() => { refresh(); scanEdits(); }, READ_SYNC_MS);
  readSync.unref();

  // A contact renamed or repictured on the Mac is the same event as a chat changing (issue 393): the list is read
  // again and every client is told, so the new name or picture is drawn at once rather than at the next poll.
  const stopContactsWatch = contacts && contacts.watchStore ? contacts.watchStore(() => refresh()) : () => {};

  const beat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      try { c.ws.ping(); } catch { /* closed */ }
    }
  }, 25000);
  beat.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  log.emit('server.ready', { port: addr.port, host: addr.address });
  const warmed = engine.info().ready ? warm() : Promise.resolve();

  return {
    port: addr.port,
    warmed,
    address: addr.address,
    epoch,
    publish,
    webhooks,
    /**
     * The updater's gate before a switch: hold() stops new sends and exports, busy() says what is still running, and
     * release() lets them through again when the switch does not happen.
     */
    quiesce: {
      hold() { send.hold(); exporter.hold(); },
      release() { send.release(); exporter.release(); },
      busy: () => ({ sends: send.inFlight(), exporting: exporter.running() }),
    },
    /** Read the hook endpoints again from a new config, as the run command does on SIGHUP. */
    reloadHooks(next) {
      config.webhooks = next.webhooks;
      webhooks.setEndpoints(next.webhooks.endpoints);
      hookLog.emit('webhook.reloaded', { endpoints: next.webhooks.endpoints.length, active: next.webhooks.endpoints.filter((e) => e.active !== false).length });
    },
    async close() {
      webhooks.close();
      typing.stopAll();
      clearInterval(beat);
      clearInterval(readSync);
      stopContactsWatch();
      closeWatch();
      for (const c of clients) {
        try { c.ws.close(1012, 'restarting'); } catch { /* gone */ }
        setTimeout(() => c.ws.terminate(), 1000).unref();
      }
      wss.close();
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
