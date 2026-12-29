import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from '../src/config.js';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/main.js');
const run = (dir, ...args) => execFileSync(process.execPath, [cli, ...args, '--data', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('init without --port keeps the default port and leaves sending off', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'srv-cli-'));
  try {
    assert.match(run(dir, 'init', '--engine', 'fake'), new RegExp('port ' + DEFAULTS.port + ', sending off'));
    const cfg = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.port, DEFAULTS.port);
    assert.equal(cfg.sending.enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init, tokens, the send switch and doctor work from the command line', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'srv-cli-'));
  try {
    assert.match(run(dir, 'init', '--engine', 'fake', '--port', '0'), /initialised/);
    const cfg = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.engine.kind, 'fake');
    assert.equal(cfg.sending.enabled, false);
    const token = run(dir, 'token', 'create', '--scope', 'device', '--name', 'laptop').trim().split('\n').pop();
    assert.match(token, /^tok_[A-Za-z0-9_-]{40,}$/);
    const list = run(dir, 'token', 'list');
    assert.match(list, /device/);
    assert.ok(!list.includes(token), 'token list must never print a token');
    assert.match(run(dir, 'sending', 'on'), /sending is on/);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')).sending.enabled, true);
    const doc = run(dir, 'doctor');
    assert.match(doc, /^ok +engine fake/m);
    assert.ok(!/^fail/m.test(doc), doc);
    for (const f of ['state.db', 'state.db-wal']) {
      if (existsSync(path.join(dir, f))) assert.ok(!readFileSync(path.join(dir, f)).includes(Buffer.from(token)), 'tokens are stored hashed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// What a command that must refuse prints, and that it exited non-zero.
const refused = (dir, ...args) => {
  try {
    run(dir, ...args);
  } catch (e) {
    assert.notEqual(e.status, 0);
    return String(e.stderr) + String(e.stdout);
  }
  throw new Error(args.join(' ') + ' should have been refused');
};

test('an agent token is made with its allowlist, the list is changed with allow and disallow, and the token is printed only once (issue 552)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'srv-cli-'));
  try {
    run(dir, 'init', '--engine', 'fake', '--port', '0');
    const made = run(dir, 'token', 'create', '--scope', 'agent', '--name', 'gateway', '--allow', '+15555550100', '--allow', 'chat:2');
    const token = made.trim().split('\n').pop();
    assert.match(token, /^tok_[A-Za-z0-9_-]{40,}$/);
    const id = /^token ([0-9a-f]+) \(agent\)/m.exec(made)[1];
    assert.match(made, /allowed: \+15555550100, 2/);
    const list = run(dir, 'token', 'list');
    assert.match(list, new RegExp(id + '  agent  active  gateway  .*allow \\+15555550100,2'));
    const allowed = run(dir, 'token', 'allow', id, 'jordan@example.com', '3');
    assert.match(allowed, /allowed: \+15555550100, 2, jordan@example.com, 3/);
    const disallowed = run(dir, 'token', 'disallow', id, '2', '+1 555 555 0100');
    assert.match(disallowed, /allowed: jordan@example.com, 3/);
    assert.match(run(dir, 'token', 'list'), /allow jordan@example.com,3/);
    for (const out of [list, allowed, disallowed, run(dir, 'token', 'list')]) assert.ok(!out.includes(token), 'the token is printed once, at create, and never again');
    for (const f of ['state.db', 'state.db-wal']) {
      if (existsSync(path.join(dir, f))) assert.ok(!readFileSync(path.join(dir, f)).includes(Buffer.from(token)), 'the token is stored hashed');
    }
    assert.match(refused(dir, 'token', 'create', '--scope', 'agent', '--name', 'empty'), /at least one --allow/);
    assert.match(refused(dir, 'token', 'create', '--scope', 'device', '--name', 'laptop', '--allow', '1'), /only an agent/);
    assert.match(refused(dir, 'token', 'create', '--scope', 'agent', '--allow', 'everyone'), /everyone/);
    assert.match(refused(dir, 'token', 'allow', id), /usage: token allow ID ENTRY/);
    assert.match(refused(dir, 'token', 'allow', 'ffffffff', '1'), /no active agent token ffffffff/);
    const device = /^token ([0-9a-f]+)/m.exec(run(dir, 'token', 'create', '--scope', 'device', '--name', 'laptop'))[1];
    assert.match(refused(dir, 'token', 'allow', device, '1'), /no active agent token/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hook can be bound to an agent token allowlist, and only to an active agent token (issue 552)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'srv-cli-'));
  try {
    run(dir, 'init', '--engine', 'fake', '--port', '0');
    const id = /^token ([0-9a-f]+)/m.exec(run(dir, 'token', 'create', '--scope', 'agent', '--name', 'gateway', '--allow', '1'))[1];
    const device = /^token ([0-9a-f]+)/m.exec(run(dir, 'token', 'create', '--scope', 'device', '--name', 'laptop'))[1];
    assert.match(run(dir, 'hooks', 'add', 'gw', 'https://hooks.example.test/in', '--events', '*', '--allowlist-of', id), /^secret /m);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')).webhooks.endpoints[0].allowlistOf, id);
    assert.match(run(dir, 'hooks', 'list'), new RegExp('gw  active  .*allowlist of token ' + id));
    assert.match(refused(dir, 'hooks', 'add', 'dev', 'https://hooks.example.test/dev', '--allowlist-of', device), /not an active agent token/);
    assert.match(refused(dir, 'hooks', 'add', 'none', 'https://hooks.example.test/none', '--allowlist-of', 'ffffffff'), /not an active agent token/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
