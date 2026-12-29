// The server's own state, in one SQLite file: tokens (hashed, never stored in the clear), send idempotency records
// (keys and outcomes, no text), the attachment ids it has handed out, the settings every device shares, and each phone's
// push registration.
// Messages stay in the Mac's Messages history.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { allowEntry } from './scopes.js';

export const SCOPES = ['device', 'tooling', 'admin', 'agent'];
// The scopes whose token carries an allowlist of conversations (issue 552), as core/spec/api.json names them.
export const LISTED_SCOPES = ['agent'];

/** Every entry read into its stored form, or an error naming the first that is not a chat id, a phone number or an email. */
function readEntries(entries) {
  const out = [];
  for (const raw of entries) {
    const entry = allowEntry(raw);
    if (entry === null) throw new Error(JSON.stringify(String(raw)) + ' is not a chat id, a phone number in international form (+15555550100) or an email address');
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

// The format of the data folder this server understands, kept in state.db's user_version. A server that changes the
// format raises this number; one handed data newer than it understands refuses to open it rather than reading it
// wrong, which is what keeps a rollback from running an older server over a newer folder. Raising it means the
// updater's rollback restores the backup it took before the switch (server/src/updater.js).
export const DATA_FORMAT = 1;
export const DATA_NEWER = 'data_newer';

/** The data format a state.db carries, read without opening it as a store: 0 for a folder with none yet. */
export function dataFormatOf(file) {
  if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('pragma user_version').get().user_version;
  } finally {
    db.close();
  }
}

/**
 * Revoke one token straight in a state.db, whatever its format. The updater's health check mints a token before a
 * switch and revokes it after, by which time the folder may carry a format the code doing the revoking cannot open as
 * a store. The tokens table is the same in every format so far; a format that changes it must change this too.
 */
export function revokeTokenIn(file, id, at = new Date().toISOString()) {
  const db = new DatabaseSync(file);
  try {
    db.exec('pragma busy_timeout = 3000;');
    return db.prepare('update tokens set revoked_at = ? where id = ? and revoked_at is null').run(at, String(id)).changes > 0;
  } finally {
    db.close();
  }
}
const SCHEMA = `
create table if not exists tokens (id text primary key, name text not null, scope text not null, hash text not null unique, created_at text not null, last_used_at text, revoked_at text);
create table if not exists sends (client_key text primary key, chat_id text not null, status text not null, message_id text, at text not null);
create table if not exists attachments (id text primary key, path text not null, mime text not null, name text not null, seen_at text not null);
create table if not exists settings (key text primary key, value text not null, updated_at text not null);
create table if not exists push_devices (token_id text primary key, platform text not null, push_token text not null, ticket text not null, seal_key text not null, created_at text not null);
create table if not exists played (id text primary key, at text not null);
create table if not exists emoji_favourites (person text not null, char text not null, uses integer not null, last_used integer not null, primary key (person, char));
create table if not exists emoji_ops (person text not null, op text not null, at text not null, primary key (person, op));
create table if not exists token_allow (token_id text not null, entry text not null, position integer not null, primary key (token_id, entry));
`;
const hash = (t) => createHash('sha256').update(t).digest('hex');

export function openStore(file, { now = () => new Date().toISOString() } = {}) {
  const db = new DatabaseSync(file);
  const format = db.prepare('pragma user_version').get().user_version;
  if (format > DATA_FORMAT) {
    db.close();
    throw Object.assign(new Error('the data folder is in format ' + format + ', newer than the ' + DATA_FORMAT + ' this server understands: run a newer server, or restore the backup taken before the update'), { code: DATA_NEWER, format, understands: DATA_FORMAT });
  }
  db.exec('pragma journal_mode = wal; pragma busy_timeout = 3000;');
  db.exec(SCHEMA);
  if (format < DATA_FORMAT) db.exec('pragma user_version = ' + DATA_FORMAT);
  const q = (sql) => db.prepare(sql);
  const touched = new Map();
  const tokenAllow = (id) => q('select entry from token_allow where token_id = ? order by position, entry').all(String(id)).map((r) => r.entry);
  const withAllow = (row) => ({ id: row.id, name: row.name, scope: row.scope, ...(LISTED_SCOPES.includes(row.scope) ? { allow: tokenAllow(row.id) } : {}) });
  const getToken = (id) => {
    const row = q('select id, name, scope from tokens where id = ? and revoked_at is null').get(String(id));
    return row ? withAllow(row) : null;
  };
  return {
    // An agent token carries the conversations it may reach (issue 552), set here when it is made and changed only by
    // allowToken and disallowToken. The list is its own table, so an older server opening this folder ignores it and
    // refuses the agent scope it does not know, and the tokens table stays as every format has it.
    createToken(scope, name, { allow } = {}) {
      if (!SCOPES.includes(scope)) throw new Error('scope must be one of ' + SCOPES.join(', '));
      const listed = LISTED_SCOPES.includes(scope);
      if (!listed && allow !== undefined) throw new Error('only an agent token carries an allowlist');
      const entries = listed ? readEntries(allow || []) : [];
      if (listed && !entries.length) throw new Error('an ' + scope + ' token needs at least one --allow: a chat id, a phone number or an email address');
      const token = 'tok_' + randomBytes(32).toString('base64url');
      const id = randomBytes(4).toString('hex');
      db.exec('begin immediate');
      try {
        q('insert into tokens (id, name, scope, hash, created_at) values (?, ?, ?, ?, ?)').run(id, String(name || scope), scope, hash(token), now());
        entries.forEach((e, i) => q('insert into token_allow (token_id, entry, position) values (?, ?, ?)').run(id, e, i));
        db.exec('commit');
      } catch (e) {
        db.exec('rollback');
        throw e;
      }
      return { id, token, scope, ...(listed ? { allow: entries } : {}) };
    },
    findToken(token) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
      const row = q('select id, name, scope from tokens where hash = ? and revoked_at is null').get(hash(token));
      if (!row) return null;
      const t = Date.now();
      if (t - (touched.get(row.id) || 0) > 60000) {
        touched.set(row.id, t);
        q('update tokens set last_used_at = ? where id = ?').run(now(), row.id);
      }
      // The list is read with the token on every request, so a change to it takes effect at once.
      return withAllow(row);
    },
    /** An active token by its id, with its allowlist when its scope carries one; null for one revoked or unknown. */
    getToken,
    tokenAllow,
    listTokens() {
      return q('select id, name, scope, created_at, last_used_at, revoked_at from tokens order by created_at').all()
        .map((t) => (LISTED_SCOPES.includes(t.scope) ? { ...t, allow: tokenAllow(t.id) } : t));
    },
    /** Add entries to an active agent token's list; returns the list, or null when there is no such token. */
    allowToken(id, entries) {
      const t = getToken(id);
      if (!t || !t.allow) return null;
      const add = readEntries(entries);
      let next = q('select coalesce(max(position), -1) as n from token_allow where token_id = ?').get(t.id).n;
      for (const e of add) q('insert into token_allow (token_id, entry, position) values (?, ?, ?) on conflict(token_id, entry) do nothing').run(t.id, e, ++next);
      return tokenAllow(t.id);
    },
    /** Take entries off an active agent token's list; returns the list, or null when there is no such token. */
    disallowToken(id, entries) {
      const t = getToken(id);
      if (!t || !t.allow) return null;
      for (const e of readEntries(entries)) q('delete from token_allow where token_id = ? and entry = ?').run(t.id, e);
      return tokenAllow(t.id);
    },
    revokeToken(id) {
      return q('update tokens set revoked_at = ? where id = ? and revoked_at is null').run(now(), String(id)).changes > 0;
    },
    getSend(key) {
      return q('select client_key, chat_id, status, message_id from sends where client_key = ?').get(key) || null;
    },
    putSend(key, chatId, status, messageId = null) {
      q('insert into sends (client_key, chat_id, status, message_id, at) values (?, ?, ?, ?, ?) on conflict(client_key) do update set status = excluded.status, message_id = excluded.message_id, at = excluded.at').run(key, chatId, status, messageId, now());
    },
    putAttachment(id, p, mime, name) {
      q('insert into attachments (id, path, mime, name, seen_at) values (?, ?, ?, ?, ?) on conflict(id) do update set path = excluded.path, mime = excluded.mime, name = excluded.name, seen_at = excluded.seen_at').run(id, p, mime, name, now());
    },
    getAttachment(id) {
      return q('select id, path, mime, name from attachments where id = ?').get(id) || null;
    },
    // The recordings a client of ours has played (issue 440), by attachment id, so every other client reads them played.
    markPlayed(id) {
      q('insert into played (id, at) values (?, ?) on conflict(id) do nothing').run(String(id), now());
    },
    isPlayed(id) {
      return Boolean(q('select 1 from played where id = ?').get(String(id)));
    },
    getAllSettings() {
      const out = {};
      for (const row of q('select key, value from settings').all()) out[row.key] = JSON.parse(row.value);
      return out;
    },
    putSettings(values) {
      const stmt = q('insert into settings (key, value, updated_at) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at');
      for (const [k, v] of Object.entries(values)) stmt.run(k, JSON.stringify(v), now());
    },
    // One push registration per signed-in device (issue 347). A device whose token is revoked is never listed, so its
    // phone stops getting notifications the moment it is signed out. Adding this table leaves the data format as it
    // was: an older server opens the folder and ignores it.
    putPushDevice({ tokenId, platform, pushToken, ticket, sealKey }) {
      q('insert into push_devices (token_id, platform, push_token, ticket, seal_key, created_at) values (?, ?, ?, ?, ?, ?) on conflict(token_id) do update set platform = excluded.platform, push_token = excluded.push_token, ticket = excluded.ticket, seal_key = excluded.seal_key, created_at = excluded.created_at').run(String(tokenId), platform, pushToken, ticket, sealKey, now());
    },
    deletePushDevice(tokenId) {
      return q('delete from push_devices where token_id = ?').run(String(tokenId)).changes > 0;
    },
    listPushDevices() {
      return q('select p.token_id as tokenId, p.platform, p.push_token as pushToken, p.ticket, p.seal_key as sealKey from push_devices p join tokens t on t.id = p.token_id where t.revoked_at is null').all();
    },
    // Emoji favourites, keyed to the person so the same list answers every device (issue 494). Each character keeps
    // its own use count and a sequence for its last use, so an add on one device never rewrites another device's
    // characters, and the order is decided here rather than by whichever device wrote last.
    getEmojiFavourites(person, limit = 200) {
      return q('select char, uses, last_used as lastUsed from emoji_favourites where person = ? order by uses desc, last_used desc, char asc limit ?').all(String(person), limit);
    },
    // Applies one operation: add characters (each moving to the front) or remove characters. An operation id already
    // applied for this person is a retry, so it returns the same list instead of counting twice.
    applyEmojiFavourites(person, { op, add = [], remove = [], limit = 200 }) {
      const p = String(person);
      const seen = q('insert into emoji_ops (person, op, at) values (?, ?, ?) on conflict(person, op) do nothing').run(p, String(op), now());
      if (seen.changes === 0) return this.getEmojiFavourites(p, limit);
      let last = q('select coalesce(max(last_used), 0) as n from emoji_favourites where person = ?').get(p).n;
      const up = q('insert into emoji_favourites (person, char, uses, last_used) values (?, ?, 1, ?) on conflict(person, char) do update set uses = uses + 1, last_used = excluded.last_used');
      const gone = q('delete from emoji_favourites where person = ? and char = ?');
      db.exec('begin immediate');
      try {
        for (const char of add) up.run(p, char, ++last);
        for (const char of remove) gone.run(p, char);
        // The row is one line of at most 200 emoji, so the least used and oldest beyond that leave rather than growing
        // the store for ever.
        q('delete from emoji_favourites where person = ? and char not in (select char from emoji_favourites where person = ? order by uses desc, last_used desc, char asc limit ?)').run(p, p, limit);
        // Keep a bounded history of applied operations: enough for a retry of anything a client still holds, never
        // a second table that grows for ever.
        q('delete from emoji_ops where person = ? and rowid not in (select rowid from emoji_ops where person = ? order by rowid desc limit 512)').run(p, p);
        db.exec('commit');
      } catch (e) {
        db.exec('rollback');
        throw e;
      }
      return this.getEmojiFavourites(p, limit);
    },
    close() {
      db.close();
    },
  };
}
