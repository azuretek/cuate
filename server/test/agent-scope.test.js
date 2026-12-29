// The agent scope (issue 552): a token for an assistant gateway that reads and sends only in the conversations
// on its own allowlist, set when it is made, and reaches only the routes the spec marks for an allowlist. Everything
// else is refused, the way a tooling token is refused a send.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { apiSpec } from '../src/paths.js';
import { allowEntry, routeAllows } from '../src/scopes.js';
import { boot, openSocket, waitFor } from './helpers.js';

// The routes an agent may reach, written out so a route that gains or loses an allowlist mark fails here first.
const AGENT_ROUTES = ['info', 'mcp', 'chats', 'changes', 'messages', 'send', 'react', 'edit', 'read', 'typing'];
// The fixture's conversations: chat 1 is one to one with +15555550100, chat 2 is a group that includes +15555550177,
// and chat 3 is one to one with +15555550142.
const ONE = '+15555550100';
const IN_GROUP = '+15555550177';

let s;
let agent;
let agentId;
let groupMessage;
before(async () => {
  s = await boot();
  const made = s.store.createToken('agent', 'test gateway', { allow: [ONE, '2'] });
  agent = made.token;
  agentId = made.id;
  const page = await (await s.get('/api/v1/chats/2/messages', s.tokens.admin)).json();
  groupMessage = page.messages.find((m) => !m.event).id;
});
after(async () => { await s.close(); });

const at = (route, { chatId = '1', messageId = 'FAKE-0013' } = {}) => route.path
  .replace(':chatId', chatId).replace(':messageId', messageId).replace(':attachmentId', 'att-synthetic-0001').replace(':fontId', 'font-synthetic').replace(':address', encodeURIComponent('+15555550199'));
const BODIES = {
  send: { text: 'Synthetic agent send', clientKey: 'agent-route-key-01' },
  react: { emoji: '\u2764' },
  edit: { text: 'Synthetic agent edit' },
  typing: { typing: true },
  mcp: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
};
const request = (route, token, opts) => fetch(s.base + at(route, opts), {
  method: route.method,
  headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  ...(route.method === 'GET' || route.method === 'DELETE' ? {} : { body: JSON.stringify(BODIES[route.id] || {}) }),
});

test('the spec marks exactly the routes an agent may reach, and the agent scope is confined to its allowlist', () => {
  assert.ok(apiSpec.scopes.agent, 'the agent scope is declared');
  assert.deepEqual(apiSpec.allowlist.scopes, ['agent']);
  assert.deepEqual(apiSpec.routes.filter((r) => r.allowlist).map((r) => r.id).sort(), AGENT_ROUTES.slice().sort());
  for (const r of apiSpec.routes.filter((x) => x.allowlist)) assert.ok(['chat', 'filter', 'none'].includes(r.allowlist), r.id + ' has an unknown allowlist mark');
  for (const id of ['messages', 'send', 'react', 'edit', 'read', 'typing']) assert.equal(apiSpec.routes.find((r) => r.id === id).allowlist, 'chat', id);
  for (const id of ['chats', 'changes']) assert.equal(apiSpec.routes.find((r) => r.id === id).allowlist, 'filter', id);
  assert.equal(apiSpec.websocket.allowlist, undefined, 'the event stream carries every conversation, so it has no allowlist mark');
});

test('every route answers an agent token by the spec: the marked routes are reached, every other route is refused', async () => {
  for (const route of apiSpec.routes) {
    if (route.scope === 'none') continue;
    const r = await request(route, agent);
    const reached = AGENT_ROUTES.includes(route.id);
    if (reached) assert.ok(r.status !== 401 && r.status !== 403, route.id + ' should be reached, answered ' + r.status);
    else assert.equal(r.status, 403, route.id + ' must be refused to an agent token');
    if (!reached) assert.equal((await r.json()).error.code, 'forbidden', route.id);
    assert.equal(routeAllows(apiSpec, { scope: 'agent', allow: [] }, route), reached, route.id + ' in the shared scope check');
  }
});

test('an agent token reaches a chat on its list by id or by its one handle, and no other chat', async () => {
  const messages = apiSpec.routes.find((r) => r.id === 'messages');
  assert.equal((await request(messages, agent, { chatId: '1' })).status, 200, 'the one-to-one chat of a handle on the list');
  assert.equal((await request(messages, agent, { chatId: '2' })).status, 200, 'a group named by its id');
  for (const id of ['send', 'react', 'edit', 'read', 'typing', 'messages']) {
    const route = apiSpec.routes.find((r) => r.id === id);
    const r = await request(route, agent, { chatId: '3' });
    assert.equal(r.status, 403, id + ' in a chat whose handle is not on the list');
    assert.equal((await r.json()).error.code, 'forbidden');
  }
  assert.equal((await request(messages, agent, { chatId: '999' })).status, 403, 'a chat id no list names');
});

test('a handle on the list never opens a group that person is in', async (t) => {
  const { token } = s.store.createToken('agent', 'group member only', { allow: [IN_GROUP] });
  const messages = apiSpec.routes.find((r) => r.id === 'messages');
  assert.equal((await request(messages, token, { chatId: '2' })).status, 403);
  const send = apiSpec.routes.find((r) => r.id === 'send');
  assert.equal((await request(send, token, { chatId: '2' })).status, 403);
  const list = await (await s.get('/api/v1/chats', token)).json();
  assert.deepEqual(list.chats, [], 'no one-to-one chat with that handle, and the group is not listed');
  t.after(() => {});
});

test('the chat list answers only the conversations on the list', async () => {
  const list = await (await s.get('/api/v1/chats', agent)).json();
  assert.deepEqual(list.chats.map((c) => String(c.id)).sort(), ['1', '2']);
  const all = await (await s.get('/api/v1/chats', s.tokens.device)).json();
  assert.ok(all.chats.some((c) => String(c.id) === '3'), 'a device token still lists every chat');
});

test('the catch-up listing answers only the conversations on the list, whatever chats it asks for', async () => {
  const head = await (await s.get('/api/v1/changes', agent)).json();
  s.world.incoming(1, 'Synthetic catch-up on the list');
  s.world.incoming(3, 'Synthetic catch-up off the list');
  const page = await (await s.get('/api/v1/changes?since=' + encodeURIComponent(head.cursor), agent)).json();
  assert.ok(page.messages.some((m) => m.chatId === '1'), 'a message on the list is caught up');
  for (const key of ['messages', 'reactions', 'unsent', 'reads']) assert.ok(page[key].every((x) => ['1', '2'].includes(String(x.chatId))), key + ' holds only chats on the list');
  const asked = await (await s.get('/api/v1/changes?chats=3&since=' + encodeURIComponent(head.cursor), agent)).json();
  assert.deepEqual(asked.messages, [], 'asking for a chat off the list gets nothing from it');
  const device = await (await s.get('/api/v1/changes?since=' + encodeURIComponent(head.cursor), s.tokens.device)).json();
  assert.ok(device.messages.some((m) => m.chatId === '3'), 'a device token still catches up every chat');
});

test('an agent reaction or reply names a message in that same conversation', async () => {
  const react = await s.post('/api/v1/chats/1/messages/' + groupMessage + '/reactions', agent, { emoji: '\u2764' });
  assert.equal(react.status, 403, 'a message from another chat, reached through a chat on the list');
  const reply = await s.post('/api/v1/chats/1/messages', agent, { text: 'Synthetic cross reply', clientKey: 'agent-cross-reply-1', replyTo: groupMessage });
  assert.equal(reply.status, 403);
  const own = await s.post('/api/v1/chats/1/messages/FAKE-0013/reactions', agent, { emoji: '\u2764' });
  assert.ok(own.ok, 'a message in the chat itself answered ' + own.status);
});

test('an agent token cannot open the event stream, which carries every conversation', async () => {
  const { ws } = await openSocket(s.base);
  const closed = new Promise((r) => { ws.onclose = (e) => r(e.code); });
  ws.send(JSON.stringify({ type: 'auth', token: agent }));
  assert.equal(await closed, 4401);
});

test('a change to the list takes effect on the next request, with no restart', async () => {
  const { id, token } = s.store.createToken('agent', 'changing list', { allow: ['3'] });
  const messages = apiSpec.routes.find((r) => r.id === 'messages');
  assert.equal((await request(messages, token, { chatId: '3' })).status, 200);
  assert.deepEqual(s.store.disallowToken(id, ['3']), []);
  assert.equal((await request(messages, token, { chatId: '3' })).status, 403);
  assert.deepEqual(s.store.allowToken(id, ['+15555550142']), ['+15555550142']);
  assert.equal((await request(messages, token, { chatId: '3' })).status, 200);
  s.store.revokeToken(id);
  assert.equal((await request(messages, token, { chatId: '3' })).status, 401);
});

test('an allowlist entry is a chat id, a phone number or an email address, and nothing else', () => {
  assert.equal(allowEntry('42'), '42');
  assert.equal(allowEntry('chat:42'), '42');
  assert.equal(allowEntry('+1 (555) 555-0100'), '+15555550100');
  assert.equal(allowEntry('Jordan@Example.com'), 'jordan@example.com');
  for (const bad of ['', 'everyone', '*', '+', 'a@b', '1234567890123', null, 'chat:x']) assert.equal(allowEntry(bad), null, String(bad));
  assert.throws(() => s.store.createToken('agent', 'no list'), /at least one/);
  assert.throws(() => s.store.createToken('device', 'listed device', { allow: ['1'] }), /only an agent/);
  assert.throws(() => s.store.createToken('agent', 'bad entry', { allow: ['everyone'] }), /everyone/);
  const listed = s.store.listTokens().find((t) => t.id === agentId);
  assert.deepEqual(listed.allow, [ONE, '2']);
});

test('the agent token and its handles never reach a log line', async () => {
  await waitFor(() => s.lines.some((l) => JSON.stringify(l).includes('auth.refused')));
  const all = JSON.stringify(s.lines);
  assert.ok(!all.includes(agent), 'the agent token reached the log');
  for (const handle of [ONE, IN_GROUP, '+15555550142']) assert.ok(!all.includes(handle), 'a handle on an allowlist reached the log');
});
