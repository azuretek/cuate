// The MCP surface is the spec read again: every route is a tool, and the token's scopes decide both the route
// and the tool because a tool call runs through the route.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boot } from './helpers.js';
import { apiSpec, serverVersion } from '../src/paths.js';
import { toolCatalogue } from '../src/mcp.js';

const calls = (token, body) => s.post('/api/v1/mcp', token, body);
const call = (token, name, args) => calls(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
let s;
before(async () => { s = await boot(); });
after(async () => { await s.close(); });

test('every route has exactly one tool, and every tool names a route', () => {
  const tools = toolCatalogue(apiSpec);
  assert.deepEqual(tools.map((t) => t.route).sort(), apiSpec.routes.map((r) => r.id).sort());
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length, 'tool names are unique');
});

test('a tool carries the same scope as its route', () => {
  for (const tool of toolCatalogue(apiSpec)) {
    const route = apiSpec.routes.find((r) => r.id === tool.route);
    assert.equal(tool.scope, route.scope, tool.name);
  }
});

test('a tool carries the spec shapes of its route request and response', () => {
  for (const tool of toolCatalogue(apiSpec)) {
    const route = apiSpec.routes.find((r) => r.id === tool.route);
    for (const name of [...route.path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1])) assert.ok(tool.inputSchema.properties[name], tool.name + ' is missing path parameter ' + name);
    for (const name of route.query || []) assert.ok(tool.inputSchema.properties[name], tool.name + ' is missing query ' + name);
    if (route.body) assert.deepEqual(tool.inputSchema.properties.body, { $ref: '#/$defs/' + route.body });
    assert.ok(tool.inputSchema.$defs[Object.keys(apiSpec.models)[0]], tool.name + ' carries the model shapes');
    if (route.returns === 'binary') assert.equal(tool.outputSchema.format, 'binary');
    else if (apiSpec.models[route.returns]) assert.deepEqual(tool.outputSchema, { $ref: '#/$defs/' + route.returns, $defs: tool.inputSchema.$defs });
  }
});

test('the endpoint answers initialize and lists every tool', async () => {
  const hello = await (await calls(s.tokens.admin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
  assert.equal(hello.result.serverInfo.version, serverVersion);
  const list = await (await calls(s.tokens.admin, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), apiSpec.routes.map((r) => r.id).sort());
});

test('a tool call runs through its route, and the route scope decides both', async () => {
  const info = await (await call(s.tokens.tooling, 'info', {})).json();
  assert.ok(!info.result.isError);
  assert.equal(JSON.parse(info.result.content[0].text).apiVersion, apiSpec.version);
  const refused = await (await call(s.tokens.device, 'mac-restart', { body: { what: 'messages' } })).json();
  assert.equal(refused.result.isError, true);
  assert.equal(JSON.parse(refused.result.content[0].text).error.code, 'forbidden');
  const unknown = await (await call(s.tokens.admin, 'not-a-route', {})).json();
  assert.equal(unknown.error.code, -32602);
  assert.equal((await calls(s.tokens.device, { jsonrpc: '2.0', id: 3, method: 'nope' })).status, 200);
});

test('the MCP endpoint needs a token', async () => {
  const r = await s.post('/api/v1/mcp', null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(r.status, 401);
});

test('the OpenAPI document is served unauthenticated and matches the committed copy', async () => {
  const r = await s.get('/openapi.json');
  assert.equal(r.status, 200);
  const doc = await r.json();
  assert.deepEqual(doc, JSON.parse(readFileSync(new URL('../../core/spec/openapi.json', import.meta.url), 'utf8')));
  for (const route of apiSpec.routes) {
    const at = route.path.replace(/:([A-Za-z]+)/g, '{$1}');
    assert.equal(doc.paths[at][route.method.toLowerCase()].operationId, route.id);
  }
});

test('a tool carries the same allowlist mark as its route (issue 552)', () => {
  for (const tool of toolCatalogue(apiSpec)) {
    const route = apiSpec.routes.find((r) => r.id === tool.route);
    assert.equal(tool.allowlist, route.allowlist || null, tool.name);
  }
});

test('an agent token calls only the tools its routes allow, and only for the chats on its list (issue 552)', async () => {
  const { token } = s.store.createToken('agent', 'mcp gateway', { allow: ['+15555550100'] });
  const text = async (name, args) => {
    const r = (await (await call(token, name, args)).json()).result;
    return { isError: r.isError, body: JSON.parse(r.content[0].text) };
  };
  const listed = await (await calls(token, { jsonrpc: '2.0', id: 9, method: 'tools/list' })).json();
  assert.deepEqual(listed.result.tools.map((t) => t.name).sort(), apiSpec.routes.map((r) => r.id).sort(), 'the catalogue stays discoverable');
  const history = await text('messages', { chatId: '1' });
  assert.equal(history.isError, false, 'history in the chat on the list');
  assert.ok(history.body.messages.every((m) => m.chatId === '1'));
  for (const [name, args] of [['messages', { chatId: '3' }], ['messages', { chatId: '2' }], ['typing', { chatId: '3', body: { typing: true } }], ['read', { chatId: '3' }], ['send', { chatId: '3', body: { text: 'Synthetic', clientKey: 'mcp-agent-key-01' } }]]) {
    const out = await text(name, args);
    assert.equal(out.isError, true, name + ' ' + args.chatId);
    assert.equal(out.body.error.code, 'forbidden', name + ' ' + args.chatId);
  }
  for (const name of ['search', 'export', 'settings', 'settings-write', 'diagnostics', 'mac-restart', 'upload', 'chat-create', 'attachment', 'push-register']) {
    const route = apiSpec.routes.find((r) => r.id === name);
    const out = await text(name, { ...(route.body ? { body: {} } : {}), ...(route.path.includes(':attachmentId') ? { attachmentId: 'att-synthetic-0001' } : {}) });
    assert.equal(out.body.error.code, 'forbidden', name);
  }
  const chats = await text('chats', {});
  assert.deepEqual(chats.body.chats.map((c) => String(c.id)), ['1'], 'the chat list tool is filtered as the route is');
});
