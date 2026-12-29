// One owner for what a token may do, read from core/spec/api.json, so the HTTP routes and the MCP tools allow
// exactly the same calls rather than each deciding for itself.
export function allows(apiSpec, principal, scope) {
  if (scope === 'any') return Boolean(principal);
  if (scope === 'none') return true;
  return Boolean(principal) && (apiSpec.scopes[principal.scope] || []).includes(scope);
}

/** Whether a token's scope is confined to the allowlist it carries (issue 552). */
export const confined = (apiSpec, principal) => Boolean(principal) && ((apiSpec.allowlist && apiSpec.allowlist.scopes) || []).includes(principal.scope);

/**
 * Whether a token may reach a route (or the event stream): its scope covers the route's, and a token confined to an
 * allowlist reaches only a route the spec marks with how it is confined. A caller that passes no route refuses a
 * confined token, so a check that forgot the route fails closed.
 */
export function routeAllows(apiSpec, principal, route) {
  if (!route || !allows(apiSpec, principal, route.scope)) return false;
  return !confined(apiSpec, principal) || typeof route.allowlist === 'string';
}

const CHAT_ID = /^\d{1,12}$/;
const EMAIL = /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/;

/**
 * A handle as the allowlist compares it: an email address in lower case, a phone number as + and its digits. Two
 * spellings of one number (spaces, dashes, brackets) are the same handle.
 */
export function normalHandle(raw) {
  const s = String(raw ?? '').trim();
  if (s.includes('@')) return s.toLowerCase();
  if (/^\+?[\d\s().-]+$/.test(s)) return (s.startsWith('+') ? '+' : '') + s.replace(/\D/g, '');
  return s;
}

/**
 * One allowlist entry in its stored form, or null when it is not one: a chat id (digits, or chat:<digits>), a phone
 * number in international form (+ and 3 to 15 digits), or an email address. Nothing else, so no entry can mean "all".
 */
export function allowEntry(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const chat = /^chat:(\d{1,12})$/i.exec(s);
  if (chat) return chat[1];
  if (CHAT_ID.test(s)) return s;
  if (EMAIL.test(s)) return s.toLowerCase();
  if (/^\+[\d\s().-]+$/.test(s)) {
    const n = normalHandle(s);
    return /^\+\d{3,15}$/.test(n) ? n : null;
  }
  return null;
}

/** Whether an entry names a chat by id, rather than a handle. */
export const isChatEntry = (entry) => CHAT_ID.test(entry);

/**
 * Whether a conversation is on an allowlist: by its id, which covers a group too, or, for a one-to-one conversation
 * only, by its one participant's handle. A handle never opens a group, which holds people the list does not name.
 */
export function chatOnList(allow, chat) {
  if (!chat) return false;
  if (allow.includes(String(chat.id))) return true;
  const people = Array.isArray(chat.participants) ? chat.participants : [];
  return !chat.isGroup && people.length === 1 && allow.includes(normalHandle(people[0]));
}

/** The conversation an event names, at the path the spec records for it, or null when it names none. */
export function eventChat(apiSpec, name, data) {
  const at = apiSpec.allowlist && apiSpec.allowlist.events[name];
  if (!at) return null;
  const v = at.split('.').reduce((o, k) => (o == null ? o : o[k]), data);
  return v == null ? null : String(v);
}
