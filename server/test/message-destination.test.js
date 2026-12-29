// Each message carries the owner's own handle it was sent from or received at, from the store's own row (issue 554),
// so a gateway answering for the owner can tell the owner's conversation with themselves from any other. The engine does
// not pass message.destination_caller_id on, so the server reads it read-only, as it reads each row's service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createDestinationReader } from '../src/engine/destinations.js';
import { apiSpec } from '../src/paths.js';
import { boot, waitFor } from './helpers.js';

const OWNER = '+15555550111';
const OWNER_MAIL = 'owner@example.com';

test('the messages API, the catch-up listing and a live message carry the destination the store names', async (t) => {
  const s = await boot();
  t.after(() => s.close());
  const first = (await (await s.get('/api/v1/chats/1/messages', s.tokens.device)).json()).messages;
  assert.ok(first.length >= 2);
  assert.ok(first.every((m) => !('destination' in m)), 'a row the store names no destination for carries none');
  s.world.setDestination(first[0].id, OWNER);
  s.world.setDestination(first[1].id, OWNER_MAIL);
  const again = (await (await s.get('/api/v1/chats/1/messages', s.tokens.device)).json()).messages;
  assert.equal(again.find((m) => m.id === first[0].id).destination, OWNER);
  assert.equal(again.find((m) => m.id === first[1].id).destination, OWNER_MAIL);

  const head = await (await s.get('/api/v1/changes', s.tokens.device)).json();
  s.world.setDestination('*', OWNER);
  const { openSocket } = await import('./helpers.js');
  const { ws, frames } = await openSocket(s.base);
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: 'auth', token: s.tokens.device }));
  await waitFor(() => frames.some((f) => f.type === 'hello'));
  s.world.incoming(1, 'Synthetic destination live');
  await waitFor(() => frames.some((f) => f.type === 'event' && f.name === 'message.new' && f.data.message.text === 'Synthetic destination live'));
  assert.equal(frames.find((f) => f.name === 'message.new').data.message.destination, OWNER, 'the live event carries it');
  const caught = await (await s.get('/api/v1/changes?since=' + encodeURIComponent(head.cursor), s.tokens.device)).json();
  assert.equal(caught.messages.find((m) => m.text === 'Synthetic destination live').destination, OWNER, 'the catch-up listing carries it');
});

test('a hook delivery carries the destination in the message it delivers', async (t) => {
  const got = [];
  const server = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push(JSON.parse(b)); res.writeHead(204); res.end(); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/hook';
  const s = await boot({ webhooks: { endpoints: [{ id: 'd', url, secrets: ['synthetic-secret-0123456789abcdef'], encrypt: false, events: ['message.new'] }] } });
  t.after(async () => { await s.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  s.world.setDestination('*', OWNER);
  s.world.incoming(1, 'Synthetic destination hook');
  await waitFor(() => got.some((b) => b.data.message.text === 'Synthetic destination hook'));
  assert.equal(got.find((b) => b.data.message.text === 'Synthetic destination hook').data.message.destination, OWNER);
});

test('the store reader reads message.destination_caller_id read-only, and names nothing for a store without the column', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dest-db-'));
  try {
    const file = path.join(dir, 'chat.db');
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, destination_caller_id TEXT); INSERT INTO message (guid, destination_caller_id) VALUES ('g-a', '+15555550111'), ('g-b', 'owner@example.com'), ('g-c', NULL), ('g-d', '')");
    db.close();
    const reader = createDestinationReader({ dbPath: file });
    assert.deepEqual([...reader.among(['g-a', 'g-b', 'g-c', 'g-d', 'g-missing'])], [['g-a', OWNER], ['g-b', OWNER_MAIL]]);
    assert.throws(() => reader.connection().exec("UPDATE message SET destination_caller_id = 'x'"), 'the connection is read-only');
    reader.close();
    const old = path.join(dir, 'old.db');
    const o = new DatabaseSync(old);
    o.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT); INSERT INTO message (guid) VALUES ('g-a')");
    o.close();
    // Every reader is closed before the folder is removed: Windows refuses to delete a file an open handle holds.
    const oldReader = createDestinationReader({ dbPath: old });
    try { assert.equal(oldReader.among(['g-a']).size, 0); } finally { oldReader.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the spec and the OpenAPI document declare the destination as an optional string on a message', () => {
  assert.equal(apiSpec.models.Message.destination, 'string?');
  const doc = JSON.parse(readFileSync(new URL('../../core/spec/openapi.json', import.meta.url), 'utf8'));
  const schema = doc.components.schemas.Message;
  assert.ok(schema.properties.destination, 'the OpenAPI Message names destination');
  assert.ok(!(schema.required || []).includes('destination'), 'and it is optional');
});

test('the destination handle never reaches a log line', async (t) => {
  const s = await boot();
  t.after(() => s.close());
  s.world.setDestination('*', OWNER);
  await (await s.get('/api/v1/chats/1/messages', s.tokens.device)).json();
  s.world.incoming(1, 'Synthetic destination log');
  await waitFor(() => s.lines.length > 5);
  assert.ok(!JSON.stringify(s.lines).includes(OWNER), 'the owner handle reached the log');
});
