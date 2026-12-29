import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config.js';
import { ROOT, naming, logSpec, serverVersion, serverCommit, messagesDatabasePath } from '../paths.js';
import { DATA_NEWER } from '../store.js';

// The fields of a Mac event that go on the wire. The log line keeps its own shape; this is the event's, so a
// client sees the same handful of things whatever the action was.
const EVENT_FIELDS = ['what', 'on', 'locked', 'reason'];
const macEvent = (name, fields) => {
  const out = { name };
  for (const k of EVENT_FIELDS) if (fields && fields[k] !== undefined) out[k] = fields[k];
  return out;
};

export default {
  name: 'run',
  async run({ dataDir, store, engineSetup }) {
    const { installRootOf, installLayout, readState, assertSeparateData, assertInstalledPlatform } = await import('../install.js');
    const installRoot = installRootOf(ROOT);
    const L = installRoot ? installLayout(installRoot) : null;
    if (L) assertInstalledPlatform();
    if (L) assertSeparateData(L, dataDir);
    const config = loadConfig(dataDir);
    const { createLogger } = await import('../../../core/kit/log.js');
    const { installCrashHandlers } = await import('../crash.js');
    const { createEngine } = await import('../engine/index.js');
    const { startServer } = await import('../app.js');
    const { makeAttachmentId } = await import('../ids.js');
    const { createLogSink } = await import('../syslog.js');
    const { createDiagnostics } = await import('../diagnostics.js');
    const { createMac } = await import('../mac.js');
    const { createContacts } = await import('../contacts.js');
    const { createRestarts } = await import('../watchdog.js');
    const { startMacCare } = await import('../mac-care.js');
    // The process's own sink is stdout and stderr, which launchd keeps on the Mac. When a collector is configured,
    // every approved line is also shipped to it as syslog, and a line the collector will not take is spilled and
    // reported through this same logger.
    let logger = null;
    const diagnostics = createDiagnostics();
    const sink = createLogSink({
      spec: logSpec,
      app: naming.slug + '-server',
      syslog: config.log.syslog,
      spillPath: path.join(dataDir, 'log-spill.jsonl'),
      log: { emit: (event, fields) => { if (logger) logger.emit(event, fields); } },
    });
    // Every line the logger approves is observed for the counters and the last error, then handed to the sink as
    // it was: the diagnostics has no sink of its own and cannot lose a line.
    const observed = (line) => { diagnostics.observe(line); sink(line); };
    logger = createLogger({ spec: logSpec, app: naming.slug + '-server', version: serverVersion, run: randomUUID().slice(0, 8), pid: process.pid, sink: observed, now: Date.now, level: process.env.LOG_LEVEL || config.log.level });
    installCrashHandlers({ log: logger, logger, dataDir });
    if (L) {
      const { recoverStartup } = await import('../updater.js');
      const recovered = await recoverStartup({ L, dataDir, running: serverVersion, log: logger.child('update') });
      if (recovered.restart) return 0;
    }
    // Every Mac action is one declared log event, and the run path sends each on as an event too, so the Server
    // screen sees a sleep hold, a lock, a relaunch and a restart as they happen. The sender exists once the
    // server does, so a Mac action taken before that would have no event to send.
    let publish = () => {};
    const macLog = {
      emit: (event, fields = {}) => {
        logger.emit(event, fields);
        if (String(event).startsWith('mac.')) publish('mac.state', macEvent(event, fields));
      },
      child: () => macLog,
    };
    // A data folder newer than this version understands is refused, said in the log, and left untouched: the updater's
    // rollback restores its pre-switch backup rather than letting an older server read it wrong.
    let s;
    try {
      s = store();
    } catch (e) {
      if (e.code === DATA_NEWER) logger.emit('update.refused', { version: serverVersion, reason: DATA_NEWER, error: e.message });
      throw e;
    }
    // The installed path: a server running from a version folder under an install root updates itself from releases.
    const secret = readFileSync(path.join(dataDir, 'secret'), 'utf8').trim();
    const { makeTransport, attachmentsRoot, edits, changes, backgrounds, richText, voices, renames, members, sendEffects, services, destinations, historyCursors } = await engineSetup(config);
    const engineLog = logger.child('engine');
    const engine = createEngine({ kind: config.engine.kind, makeTransport: () => makeTransport(engineLog), log: engineLog, attachmentId: makeAttachmentId({ secret, store: s }), typingIncoming: Boolean(config.typing && config.typing.incoming), edits, changes, backgrounds, richText, voices, renames, members, heard: { has: (id) => s.isPlayed(id) }, sendEffects, services, destinations, historyCursors });
    logger.emit('server.start', { port: config.port, engine: config.engine.kind, sending: config.sending.enabled });
    await engine.start();
    const mac = createMac({ log: macLog, settings: config.mac, platform: process.platform, engineNeedsScreen: Boolean(config.engine.needsScreen), bridgeBin: config.engine.kind === 'imsg' ? config.engine.bin : null });
    let restartServer = () => process.exit(0);
    const restarts = createRestarts({ engine, mac, log: macLog, exit: () => restartServer() });
    // The last update outcome is reported for a day, so a client that reconnects after a rollback still hears of it.
    const updateOutcome = () => {
      if (!L) return null;
      try {
        const o = readState(L).outcome;
        return o && Date.now() - Date.parse(o.at) < 24 * 60 * 60 * 1000 ? o : null;
      } catch {
        return null;
      }
    };
    // The database the engine reads is watched, so a change made anywhere (a read on the phone, a chat renamed) reaches
    // every client at once rather than at the next poll (2026-10-14). Only the engine that has a database.
    const dbPath = config.engine.kind === 'imsg' ? messagesDatabasePath(config) : null;
    // The system Contacts store names and pictures a one-to-one chat (issue 393); a Mac that has not allowed
    // Contacts simply reads as no contacts, so nothing here can stop the server.
    const contactOptions = config.engine.kind === 'fake' ? {
      run: async () => JSON.stringify({ authorized: true, status: 3, contacts: (await import('../engine/fixtures.js')).CONTACTS }),
      watchDir: null,
    } : {};
    const contacts = createContacts({ log: logger.child('contacts'), dataDir, ...contactOptions });
    const srv = await startServer({ config, store: s, engine, log: logger.child('http'), dataDir, attachmentsRoot, contacts, dbPath, mac, restarts, diagnostics, updateOutcome, updatePending: () => Boolean(L && readState(L).pending) });
    publish = srv.publish;
    let updater = null;
    if (L) {
      const { createUpdater, finisherHandoff } = await import('../updater.js');
      const { runsInstalled, serviceNodeProblem } = await import('../service.js');
      updater = createUpdater({
        L, dataDir, log: logger.child('update'), running: serverVersion, runningCommit: serverCommit, publish: srv.publish, quiesce: srv.quiesce,
        settings: () => s.getAllSettings(),
        handoff: runsInstalled(L) ? finisherHandoff({ L, dataDir }) : null,
        serviceNode: () => { const p = serviceNodeProblem(L); return p && p.level === 'fail' ? p.detail : null; },
      });
      updater.start();
      // service update --release asks for a check now.
      process.on('SIGUSR1', () => { updater.run(); });
    }
    // The Mac care starts with the server listening, so every one of its events has somewhere to go.
    const care = startMacCare({ mac, engine, log: macLog });
    await care.start();
    let stopping = false;
    const stop = async (reason) => {
      if (stopping) return;
      stopping = true;
      logger.emit('server.stop', { reason });
      if (updater) updater.stop();
      setTimeout(() => process.exit(0), 8000).unref();
      care.stop();
      sink.close();
      await srv.close();
      await engine.stop();
      s.close();
      process.exit(0);
    };
    // A restart of the whole server is the same clean stop, so the LaunchAgent starts it again.
    restartServer = () => { stop('restart requested'); };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
    // A hooks change is read on SIGHUP, so adding or removing an endpoint never drops the connected clients. A config
    // that no longer reads is reported and the endpoints the server already has are kept.
    process.on('SIGHUP', () => {
      try { srv.reloadHooks(loadConfig(dataDir)); } catch (e) { logger.emit('config.problem', { problem: String(e.message || e) }); }
    });
  },
};
