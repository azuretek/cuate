// Pure: the mapping from the imsg engine's JSON (docs/json.md in openclaw/imsg) to the model core/spec/api.json
// declares. The server imports it; its fake engine speaks the same JSON, so tests exercise this path end to end.
import { isPayloadName, firstUrl, linkSite, payloadMedia } from './payload.js';
import { isPlayableLink } from './link-media.js';
import { stylesFromRuns } from './text-styles.js';
import { sendEffectOf } from './send-effects.js';

const TAPBACKS = new Set(['love', 'like', 'dislike', 'laugh', 'emphasis', 'question']);

// A message that belongs to no chat. The engine reports it with chat id 0, and a Messages database keys its chats from
// ROWID 1, so no chat list ever names 0 (issue 48). A consumer that must place every message in a conversation leaves
// such a message out rather than carry one whose chat it cannot name.
export const NO_CHAT_ID = '0';

// The chat a row names, with a row that names none (0, null or absent) reported as NO_CHAT_ID, so the adapter and every
// consumer agree on the one value that means no chat.
const chatOf = (m) => (m.chat_id ? String(m.chat_id) : NO_CHAT_ID);

const iso = (s) => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const stripTarget = (g) => String(g).replace(/^(?:p:\d+\/|bp:)/, '');

// A machine identifier is not a name (issues 80 and 388). Messages keys a group by `chat<digits>` on older chats and by a
// long hex string or a GUID on newer ones, and an unnamed group reaches us with that key where its name would be. Any of
// those shapes, or the chat's own identifier or GUID tail, reads as no name, so the people in the group show instead.
const MACHINE_NAME = /^(?:chat[0-9]+|[0-9a-f]{24,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const guidTail = (g) => String(g || '').split(';').pop();

export function isMachineName(name, chat = {}) {
  const n = String(name || '').trim();
  if (!n) return false;
  if (MACHINE_NAME.test(n)) return true;
  const own = [chat.identifier, guidTail(chat.guid)].map((v) => String(v || '').trim()).filter(Boolean);
  return own.includes(n);
}

// A group's name is only the one someone gave it: with no display name the server sends none, rather than the engine's
// fallback, which is the group's identifier. A one to one chat still falls back to its address, which is a real name.
function chatName(c) {
  const name = c.is_group
    ? String(c.display_name || c.contact_name || '').trim()
    : String(c.display_name || c.contact_name || c.name || c.identifier || '').trim();
  return c.is_group && isMachineName(name, c) ? '' : name;
}

export function mapChat(c) {
  return {
    id: String(c.id),
    name: chatName(c),
    isGroup: Boolean(c.is_group),
    service: c.service ? String(c.service) : 'iMessage',
    participants: Array.isArray(c.participants) ? c.participants.map(String) : [],
    // The people the chat is with, resolved from the system Contacts store by the server (issue 393); the engine
    // itself knows only the handles, so a chat leaves the mapping with its addresses and no names.
    members: [],
    unread: Number.isFinite(c.unread_count) ? c.unread_count : 0,
    lastMessageAt: c.last_message_at ? iso(c.last_message_at) : null,
    lastMessage: null,
  };
}

// One attachment as the raw engine gives it, plus whether it is the message's own payload. A payload's raw name is
// kept only long enough to decide that, never as the name the model carries.
function attachmentView(a, attachmentId) {
  const name = String(a.transfer_name || a.filename || 'attachment');
  return {
    id: attachmentId(a),
    name,
    mime: String(a.mime_type || 'application/octet-stream'),
    bytes: Number.isFinite(a.total_bytes) ? a.total_bytes : 0,
    sticker: Boolean(a.is_sticker),
    missing: Boolean(a.missing) || !a.original_path,
    payload: isPayloadName(name),
    // A Live Photo: a picture whose motion the server found beside it (server/src/engine/live-photo.js).
    live: Boolean(a.live_photo) && /^image\//i.test(String(a.mime_type || '')),
  };
}

// One attachment in the model. The caller names a payload that is media we show (a Photo, a Video), so a raw payload
// filename can never reach the screen.
function modelAttachment(v, name) {
  return { id: v.id, name: name === undefined ? v.name : name, mime: v.mime, bytes: v.bytes, sticker: v.sticker, missing: v.missing, ...(v.live ? { live: true } : {}) };
}

// The title a payload carried, when one did, else null.
const payloadTitle = (m) => (typeof m.payload_title === 'string' && m.payload_title.trim() ? m.payload_title.trim() : null);

function mapInlineReaction(r) {
  const type = r.reaction_type || r.type;
  if (!type) return null;
  const fromMe = Boolean(r.is_from_me ?? r.from_me);
  return { type: TAPBACKS.has(type) ? type : 'emoji', emoji: r.reaction_emoji || r.emoji || null, fromMe, sender: fromMe ? null : r.sender || null };
}

// iMessage writes U+FFFC where an inline object sits, meaning an emoji sent as an image or a sticker, which arrives
// as an attachment of its own. The character has no glyph, so printing it drew a box in the message and in the list
// preview (issue #80). It is a placeholder, never content.
const INLINE_OBJECT = /\uFFFC/g;

export function stripInlineObjects(text) {
  return typeof text === 'string' ? text.replace(INLINE_OBJECT, '') : '';
}

// The attachments and link a message carries, split so a payload is never a file. A real attachment keeps its name; a
// payload becomes the link card (the site, the URL, the title and the still it carried), or media shown under an honest
// name, or a quiet count when it is neither. A link is built only when the message actually carried a payload and names
// a URL, so ordinary text that happens to hold a link is left exactly as it was. A payload that carries a video is
// never dropped (issue 243): it rides the link card as its playable media (a video we hold) and the card plays it in
// the app's own viewer, and play marks a link on a site the server can resolve to a video the client plays the same
// way (issue 243), never fetching the site on render.
function payloadParts(m, { attachmentId }) {
  const views = (Array.isArray(m.attachments) ? m.attachments : []).map((a) => attachmentView(a, attachmentId));
  const files = views.filter((v) => !v.payload).map((v) => modelAttachment(v));
  const payloads = views.filter((v) => v.payload);
  if (!payloads.length) return { attachments: files, link: null, payloads: 0 };
  const url = firstUrl(stripInlineObjects(m.text)) || firstUrl(m.payload_url);
  const image = payloads.find((v) => !v.missing && /^image\//i.test(v.mime)) || null;
  const video = payloads.find((v) => !v.missing && /^video\//i.test(v.mime)) || null;
  const link = url ? { url, site: linkSite(url), title: payloadTitle(m), image: image ? modelAttachment(image, 'Link preview') : null, video: video ? modelAttachment(video, 'Video') : null, play: isPlayableLink(url) } : null;
  const carried = link ? [] : payloads.filter((v) => !v.missing && payloadMedia(v.mime));
  return {
    attachments: [...files, ...carried.map((v) => modelAttachment(v, /^video\//i.test(v.mime) ? 'Video' : 'Photo'))],
    link,
    payloads: link ? 0 : payloads.length - carried.length,
  };
}

// A group's photo changing arrives as a row of its own (issue 341): no text and one attachment Messages names
// GroupPhotoImage, carrying no type. It is an event in the conversation and the group's new picture, never a file in a
// bubble. The picture's type is the server's to read from its bytes, so the model says only that it is a picture.
export const GROUP_PHOTO_NAME = 'GroupPhotoImage';
// How far back a group's history is read for its photo, once; the fake engine knows that page by its size.
export const PHOTO_SCAN_ROWS = 400;
export function isGroupPhotoRow(m) {
  const list = Array.isArray(m && m.attachments) ? m.attachments : [];
  return !stripInlineObjects(m && m.text).trim() && list.length === 1 && String(list[0].transfer_name || '') === GROUP_PHOTO_NAME;
}

// A conversation's background changing arrives as a row of its own too (issue 417): no text and no attachment, which
// the engine's read cannot tell from an empty message. Messages records it as item type 3 with group action 4 for a
// background set and 6 for one cleared, and the adapter reads that from the store and marks the raw row with
// background_action before it is mapped (server/src/engine/backgrounds.js). It is an event in the conversation and
// the conversation's backdrop, never a picture in the timeline.
export const BACKGROUND_ACTIONS = Object.freeze({ 4: 'set', 6: 'clear' });
const BACKGROUND_ACTION_NAMES = new Set(Object.values(BACKGROUND_ACTIONS));
export function isBackgroundRow(m) {
  return Boolean(m) && BACKGROUND_ACTION_NAMES.has(m.background_action);
}
// Whether a raw row could be an event only the store names (a background change, a rename, a person joining or leaving
// a group): one with no words and nothing attached, so only those are asked of the store.
export function mayBeStoreEventRow(m) {
  return Boolean(m && m.guid) && !m.is_reaction && !stripInlineObjects(m.text).trim() && !(Array.isArray(m.attachments) && m.attachments.length);
}

// A group being named, or its name being removed, arrives as a row of its own too (issue 439): no text and no
// attachment, which the engine's read cannot tell from an empty message. Messages records it as item type 2 with the new
// name in group_title (empty when the name was removed), and the adapter reads that from the store and marks the raw
// row with both before it is mapped (server/src/engine/renames.js). It is an event in the conversation and the group's
// new title, never a message.
export const RENAME_ITEM_TYPE = 2;
export function isRenameRow(m) {
  return Boolean(m) && m.item_type === RENAME_ITEM_TYPE && typeof m.group_title === 'string';
}

// A person added to a group, removed from it, or leaving it arrives as a row of its own too (issue 456): no text and no
// attachment, which the engine's read cannot tell from an empty message. Messages records an added or removed person as
// item type 1, group action 0 for added and 1 for removed, with the person in other_handle (a row of the store's handle
// table), and someone leaving as item type 3, group action 0, the one who left being the row's sender. The adapter reads
// which rows those are from the store and marks the raw row with member_action, and member_handle for the person added
// or removed, before it is mapped (server/src/engine/members.js). It is an event in the conversation, never a message.
export const MEMBER_ACTIONS = Object.freeze({ '1:0': 'add', '1:1': 'remove', '3:0': 'leave' });
const MEMBER_ACTION_NAMES = new Set(Object.values(MEMBER_ACTIONS));
export function memberAction(itemType, groupAction) {
  return MEMBER_ACTIONS[Number(itemType) + ':' + Number(groupAction)] || null;
}
export function isMemberRow(m) {
  return Boolean(m) && MEMBER_ACTION_NAMES.has(m.member_action);
}

// The backdrop a chat draws, from what `imsg chat-background status` reports for it (issue 417): the picture Messages
// rendered for the chat in its transcript background cache, or null when there is none to draw. A background cleared
// draws nothing, and so does one Messages holds back for communication safety. The picture sits inside a property
// list there, so the model says only that it is a picture and the server reads it out.
export const BACKGROUND_NAME = 'Background';
export function mapBackground(status, { attachmentId }) {
  const s = status && typeof status === 'object' ? status : null;
  if (!s || s.ok === false || !s.background_set) return null;
  if (s.latest_event && s.latest_event.action === 'clear') return null;
  if (Number(s.communication_safety_state) > 0) return null;
  const file = typeof s.watch_background_path === 'string' ? s.watch_background_path : '';
  if (!file || s.watch_background_exists === false) return null;
  const id = attachmentId({ original_path: file, mime_type: '', transfer_name: BACKGROUND_NAME });
  return { id, name: BACKGROUND_NAME, mime: 'image/*', bytes: Number.isFinite(s.file_size) ? s.file_size : 0, sticker: false, missing: false };
}

export function mapMessage(m, { attachmentId }) {
  const fromMe = Boolean(m.is_from_me);
  const base = {
    id: m.guid ? String(m.guid) : 'row:' + m.id,
    chatId: chatOf(m),
    ...(typeof m.history_cursor === 'string' ? { historyCursor: m.history_cursor } : {}),
    fromMe,
    sender: fromMe ? null : m.sender || null,
    senderName: fromMe ? null : m.sender_name || null,
    text: stripInlineObjects(m.text),
    sentAt: iso(m.created_at) || '1970-01-01T00:00:00.000Z',
    // A message is in a thread only when imsg reports its thread originator. Its reply_to_guid is no such mark: Messages
    // fills it on ordinary rows with the message before it, so reading it marked every consecutive message as a reply
    // to the one above (issue 195).
    replyTo: m.thread_originator_guid ? String(m.thread_originator_guid) : null,
    read: fromMe || typeof m.is_read !== 'boolean' ? null : m.is_read,
  };
  if (isGroupPhotoRow(m)) {
    const v = attachmentView(m.attachments[0], attachmentId);
    const photo = v.missing ? null : { ...modelAttachment(v, 'Group photo'), mime: /^image\//i.test(v.mime) ? v.mime : 'image/*' };
    return { ...base, attachments: [], link: null, payloads: 0, reactions: [], event: { kind: 'groupPhoto', photo } };
  }
  if (isBackgroundRow(m)) {
    return { ...base, attachments: [], link: null, payloads: 0, reactions: [], event: { kind: 'background', action: m.background_action } };
  }
  if (isRenameRow(m)) {
    return { ...base, attachments: [], link: null, payloads: 0, reactions: [], event: { kind: 'rename', name: m.group_title.trim() } };
  }
  if (isMemberRow(m)) {
    // The person a change was about: the one added or removed. Someone leaving is the row's own sender, named as
    // every sender is, so the event carries no one else. The name is the server's to read from Contacts.
    const handle = m.member_action !== 'leave' && m.member_handle ? String(m.member_handle) : '';
    return { ...base, attachments: [], link: null, payloads: 0, reactions: [], event: { kind: 'member', action: m.member_action, ...(handle ? { person: { handle, name: null } } : {}) } };
  }
  // The text effects laid over the words (issue 433), which the server reads from the store and marks on the row as
  // text_runs; a message with none carries no styles.
  const styles = stylesFromRuns(m.text, m.text_runs);
  // The bubble or screen effect the message was sent with (issue 442), which the server reads from the store and marks
  // on the row as expressive_send_style_id; a message sent with none, or with one this app cannot play, carries none.
  const sendEffect = sendEffectOf(m.expressive_send_style_id);
  const parts = payloadParts(m, { attachmentId });
  return {
    ...base,
    ...parts,
    attachments: m.is_audio_message ? parts.attachments.map((a) => markVoice(a, m)) : parts.attachments,
    reactions: (Array.isArray(m.reactions) ? m.reactions : []).map(mapInlineReaction).filter(Boolean),
    ...(styles.length ? { styles } : {}),
    ...(sendEffect ? { sendEffect } : {}),
    // The service this message travelled on, as the store recorded it on the row (issue 520); none where unknown.
    ...(typeof m.service === 'string' && m.service ? { service: m.service } : {}),
    // The owner's own handle the message was sent from or received at, as the store recorded it (issue 554); none where
    // unknown.
    ...(typeof m.destination === 'string' && m.destination ? { destination: m.destination } : {}),
  };
}

// A voice message's recording (issue 440): the store marks the row a voice message and whether it was played on any of
// the person's devices, and its one recording carries both. Anything else attached to the row is left as it is.
const isRecording = (a) => /^audio\//i.test(String(a.mime || '')) || /\.(caf|amr)$/i.test(String(a.name || ''));
function markVoice(a, m) {
  return isRecording(a) ? { ...a, voice: true, played: Boolean(m.is_played) } : a;
}

// A standalone tapback row from the live stream, applied to the message it targets.
export function mapReaction(m) {
  if (!m.is_reaction || !m.reacted_to_guid) return null;
  const fromMe = Boolean(m.is_from_me);
  return {
    chatId: chatOf(m),
    targetId: stripTarget(m.reacted_to_guid),
    type: TAPBACKS.has(m.reaction_type) ? m.reaction_type : 'emoji',
    emoji: m.reaction_emoji || null,
    add: m.is_reaction_add !== false,
    fromMe,
    sender: fromMe ? null : m.sender || null,
  };
}
