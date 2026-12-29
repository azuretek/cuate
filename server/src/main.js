#!/usr/bin/env node
// The server's command line. Everything is headless: a config file in the data folder, these commands, and logs as
// JSON lines on stdout and stderr for the LaunchAgent to collect. Each command is one module in ./commands, loaded
// and dispatched by name, so a new command is a new file rather than another branch in this one.
import path from 'node:path';

// node:sqlite still announces itself as experimental; that one warning is noise here, anything else is printed.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(w.name + ': ' + w.message + '\n');
});

const { defaultDataDir, messagesAttachmentsRoot, messagesDatabasePath } = await import('./paths.js');
const { openStore } = await import('./store.js');
const { loadCommands } = await import('./commands/index.js');

// Everything after a bare -- is the command token create hands a new token to, so it is never parsed here.
const rawArgs = process.argv.slice(2);
const cut = rawArgs.indexOf('--');
const handoff = cut >= 0 ? rawArgs.slice(cut + 1) : null;
const argv = cut >= 0 ? rawArgs.slice(0, cut) : rawArgs;
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) { pos.push(a); continue; }
  const name = a.slice(2);
  const value = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  // A flag given twice keeps both values, in order (token create --allow A --allow B); every other flag is given once.
  flags[name] = name in flags ? [].concat(flags[name], value) : value;
}
const dataDir = path.resolve(String(flags.data || defaultDataDir()));
const [cmd = 'help', sub] = pos;
const HELP = `usage: node server/src/main.js <command> [--data DIR]
  init [--engine imsg|fake] [--port N] [--bin PATH] [--db PATH]   create the data folder and its config
  token create --scope device|tooling|admin --name NAME            print a new token, once
  token create --scope agent --name NAME --allow ENTRY [--allow ..] an agent token, held to the conversations it allows
  token allow|disallow ID ENTRY...                                 add to or take from an agent token's allowlist
  token create ... -- COMMAND [ARG...]                             hand it to COMMAND on stdin instead; revoked if COMMAND fails
  token list                                                       list tokens (never the tokens themselves)
  token revoke ID                                                  revoke a token
  sending on|off                                                   switch sending (it starts off); restarts the service
  hooks list                                                       list the hook endpoints (never their secrets or keys)
  hooks add ID URL [--events a,b|*] [--plaintext]                  add an endpoint; prints its secret and key, once
  hooks add ID URL ... --allowlist-of TOKEN_ID                     an endpoint that hears only that agent token's chats
  hooks remove|enable|disable ID                                   remove, switch on or switch off an endpoint
  hooks rotate ID [--retire]                                       new secret and key, the old kept until --retire
  hooks test ID [--event TYPE]                                     send one test delivery to that endpoint; fails if refused
  doctor                                                           check the engine and the Mac
  run                                                              start the server
  check [--url URL]                                                with a token on stdin: does a server answer and read
  service install [--tailscale] [--node PATH]                      run it at login and after a crash (macOS)
  service install --release [--version V] [--install-root DIR]     the same, from a verified release under the install root
  service status|restart|update|remove                             look after that service
  service update --release                                         an installed server: check releases now and report
  service update --pause|--resume                                  stop or restart installs (a paused server still checks)
  update finish                                                    the installed server runs this itself after a switch
data folder: ${dataDir}`;

const die = (msg) => {
  process.stderr.write(msg + '\n');
  process.exit(1);
};
const store = () => openStore(path.join(dataDir, 'state.db'));

function engineSetup(config) {
  if (config.engine.kind === 'fake') {
    const root = path.join(dataDir, 'fake-attachments');
    return import('./engine/fake.js').then(({ createFakeImsg }) => {
      const world = createFakeImsg({ attachmentsRoot: root, liveText: process.env.FAKE_LIVE || config.engine.live || null, liveEdit: process.env.FAKE_LIVE_EDIT || null, tapbackEmoji: Number.parseInt(process.env.FAKE_TAPBACK_EMOJI || '0', 10) || 0 });
      return { makeTransport: () => world.transport(), attachmentsRoot: root, edits: world.edits, changes: world.changes, backgrounds: world.backgrounds, richText: world.richText, voices: world.voices, renames: world.renames, members: world.members, sendEffects: world.sendEffects, services: world.services, destinations: world.destinations, historyCursors: world.historyCursors };
    });
  }
  // Which messages were edited is read from the Messages store the engine reads, read-only (issue 391), and so is
  // which rows are a conversation's background changing, whose picture the engine names (issue 417), which words carry
  // text effects (issue 433), which messages are voice messages and whether each was played (issue 440), and which
  // were unsent or read by the other person, so a client can ask what changed since it last looked (issue 441), and which
  // rows are a group being renamed, with the name it was given (issue 439), and the effect a message was sent with
  // (issue 442), and which rows are a person added to a group, removed from it or leaving it, with whom each was
  // about (issue 456), and the history cursor of a row the engine handed over without one (issue 537).
  return Promise.all([import('./engine/child.js'), import('./engine/edits.js'), import('./engine/backgrounds.js'), import('./engine/rich-text.js'), import('./engine/voices.js'), import('./engine/changes.js'), import('./engine/renames.js'), import('./engine/send-effects.js'), import('./engine/members.js'), import('./engine/services.js'), import('./engine/destinations.js'), import('./engine/history-cursors.js')]).then(([{ childTransport }, { createEditReader }, { createBackgroundReader }, { createRichTextReader }, { createVoiceReader }, { createChangeReader }, { createRenameReader }, { createSendEffectReader }, { createMemberReader }, { createServiceReader }, { createDestinationReader }, { createHistoryCursorReader }]) => ({
    makeTransport: (log) => childTransport({ bin: config.engine.bin, args: ['rpc', ...(config.engine.db ? ['--db', config.engine.db] : [])], log }),
    attachmentsRoot: config.attachmentsRoot || messagesAttachmentsRoot(),
    edits: createEditReader({ dbPath: messagesDatabasePath(config) }),
    changes: createChangeReader({ dbPath: messagesDatabasePath(config) }),
    backgrounds: createBackgroundReader({ dbPath: messagesDatabasePath(config), bin: config.engine.bin, engineDb: config.engine.db || null }),
    voices: createVoiceReader({ dbPath: messagesDatabasePath(config) }),
    richText: createRichTextReader({ dbPath: messagesDatabasePath(config) }),
    renames: createRenameReader({ dbPath: messagesDatabasePath(config) }),
    sendEffects: createSendEffectReader({ dbPath: messagesDatabasePath(config) }),
    members: createMemberReader({ dbPath: messagesDatabasePath(config) }),
    services: createServiceReader({ dbPath: messagesDatabasePath(config) }),
    destinations: createDestinationReader({ dbPath: messagesDatabasePath(config) }),
    historyCursors: createHistoryCursorReader({ dbPath: messagesDatabasePath(config) }),
  }));
}

const quiet = { emit: () => {} };

async function doctorReport(config) {
  const { makeTransport, attachmentsRoot } = await engineSetup(config);
  const { runDoctor } = await import('./doctor.js');
  const s = store();
  try {
    return await runDoctor({ config, store: s, makeTransport: () => makeTransport(quiet), dataDir, attachmentsRoot });
  } finally {
    s.close();
  }
}

if (handoff && !(cmd === 'token' && sub === 'create')) die('-- hands a new token to a command, so it goes only with token create');

const commands = await loadCommands();

if (cmd === 'help' || flags.help) {
  console.log(HELP);
} else {
  const command = commands.get(cmd);
  if (!command) die(HELP);
  try {
    const code = await command.run({ dataDir, flags, pos, sub, handoff, die, store, engineSetup, doctorReport, quiet });
    if (code !== undefined) process.exitCode = code;
  } catch (e) {
    die(e && e.message ? e.message : String(e));
  }
}
