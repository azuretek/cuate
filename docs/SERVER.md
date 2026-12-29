# Running the server on a Mac

## What it needs

- macOS 14 or newer, signed in to Messages.
- Node 22.13 or newer, and pnpm to install the server's one dependency.
- The [`imsg`](https://github.com/openclaw/imsg) engine, from its install guide. The server runs it as `imsg rpc`.
- Permission for the program that starts the server to read the Messages database (**Full Disk Access**, wherever macOS enforces it), and **Automation for Messages** to send. macOS asks the first time; `doctor` says which is missing.

## Messages and its bridge

Typing, read receipts, reactions, threaded replies and edits go through the bridge `imsg` injects into Messages, which needs System Integrity Protection off. The server owns it: whenever it opens Messages (Messages had quit, or the Server screen asked) it does so with `imsg launch`, and every minute the watchdog reads the engine's status and relaunches Messages with `imsg launch --force` when the bridge has stopped answering, at most three times an hour together with any other relaunch. While the bridge is down, requests that need it are refused at once instead of waiting their full timeout, because the engine answers one request at a time and they would otherwise hold every send behind them. `mac.messages.bridge: false` turns this off, and `mac.messages.managedBy` hands Messages to another program entirely.

Only one program can inject its helper into Messages. A second one, such as BlueBubbles with its Private API on, launches Messages with its own helper in `DYLD_INSERT_LIBRARIES`, and whenever Messages is killed it launches it again with that helper within seconds, so the bridge never loads and a forced relaunch only crashes Messages. Turn that program's injection off (in BlueBubbles, the Private API) or name it in `mac.messages.managedBy`. Before every bridge relaunch the watchdog reads what the running Messages was started with (`ps eww` on its pid) and the program that launched it. When a helper other than imsg's is injected it does not relaunch: it logs `mac.refused` with `what: bridge` and the reason `Messages runs <helper> injected by <program>; turn off that program's Messages injection`, once each time that changes, and counts it as a report. `doctor` names the same helper and program as a warning. A bridge that does not answer is a warning in `doctor` too, never a failure, so it cannot refuse `service install`: sends go without it.

## Set it up

From a checkout of this repository:

```sh
pnpm install --frozen-lockfile --prod --filter server
node server/src/main.js init                          # engine imsg, port 7447, sending off
node server/src/main.js doctor
node server/src/main.js service install --tailscale   # runs it now, at every login and after a crash
node server/src/main.js token create --scope device --name "my laptop"
```

Switch sending on only once reading works from a device: `node server/src/main.js sending on`.

The data folder defaults to `~/Library/Application Support/<name>-server`; pass `--data DIR` to any command to use another. It holds `config.json`, the token and send records (`state.db`), a secret for attachment ids, an `uploads` folder holding a file a device sends until it has gone out (swept after a day), and a `diagnostics` folder for crash records.

## Installed releases and safe updates

From a checkout, run `node server/src/main.js service install --release --data DIR` (optionally `--version V --install-root ROOT`). This is an explicit service change, not something a client release performs. It keeps the existing data folder and runs `ROOT/current/server/src/main.js`. Code lives in `ROOT/versions/V`; code and data must not contain one another, including through symlinks. Node and the Messages engine remain host dependencies. The installed path is macOS only, like the service: `current` is a link replaced by an atomic rename, which Windows refuses, so a server started from an install layout anywhere else stops with an error and is run from a checkout under that host's own service manager instead.

Auto-update follows dev prereleases only. It checks two minutes after startup and every four hours, backs off failed checks, and installs at most one release per check. Downloads have byte and time bounds. The tarball must match GitHub's recorded SHA-256 and its digest file; the shared artifact verifier checks every file and the Node range before unpacking.

The server drains sends and exports, holds new work, backs up its state, records a pending switch and atomically repoints `current`. A separate process restarts it and requires the expected version and commit plus an authenticated chat list within 90 seconds. During probation only health and chat-list requests run. Success keeps two previous versions and three backups. Failure stops the candidate, returns to the previous version and restores the pre-switch backup only if the data format changed. Messages themselves stay in Messages history, outside this state backup.

Pause with `node server/src/main.js service update --pause --install-root ROOT`, resume with `--resume`, or turn off **Update the server automatically** in Settings. A paused server still checks. A pause arriving during download or drain is checked again before switching; a switch already committed finishes its health check or rollback. `service update --release` requests a check now. Without `--release`, a development checkout keeps its git fast-forward update path.

Each install root has its own LaunchAgent. The root under the home folder uses the server id from `core/spec/naming.json`, as a checkout does; any other `--install-root` adds a short hash of its path to the label and to the log name, so a second install on the same Mac, such as a rehearsal on a scratch data folder, can never boot out, restart or rewrite the usual service. Pass the same `--install-root` to `service status`, `service restart` and `service remove` to reach it. `sending`, `mac` and `hooks` changes find the LaunchAgent that runs their data folder by themselves, whichever install it belongs to.

To rehearse a rollback against a real release, arm a drill with `node server/src/main.js service update --drill-rollback --install-root ROOT`. The next switch restarts into the new version as usual and waits for it to answer its health check, then fails it on purpose, so the real rollback runs: `current` goes back, the previous version must pass its own health check, and the drilled version is marked bad and not tried again. That finish disarms the drill whatever happens; `--drill-rollback off` disarms it by hand. `service status` names an armed drill.

### Recovery

Read `ROOT/update-state.json`, `ROOT/update.log` and `service status`. An interrupted pending switch is recovered before startup opens the data, returning `current` to the recorded previous version. A live finisher holds a cross-process lock; process death releases it. A running candidate whose finisher disappeared requests recovery at its next check. Failed recovery keeps probation and the backup rather than accepting writes.

If automatic recovery cannot restore the previous version, keep the service stopped and preserve the data and install folders. Run `node ROOT/versions/FROM/server/src/main.js update recover --install-root ROOT --data DIR`, using the pending transaction's `from` version. Do not delete the pending record or restore a snapshot over newer accepted sends. Inspect the named error before retrying; missing backups or changed send records require manual reconciliation. Verify `service status` and an authenticated `check` before returning to service. No other messaging service is changed by these commands.

## Tokens

- `token create --scope device` for each phone or computer: it reads and sends.
- `token create --scope tooling` for scripts: it reads and cannot send.
- `token create --scope admin` for everything else.
- `token create --scope agent --name NAME --allow ENTRY [--allow ENTRY ...]` for an assistant gateway: it reads and sends only in the conversations on its allowlist (below).
- A token is printed once and stored hashed. `token list` shows ids, scopes and names, never tokens. `token revoke ID` stops one at once.
- `token create ... -- COMMAND [ARG...]` hands the new token to COMMAND on its standard input instead of printing it, so it can go straight into a password manager. `{id}`, `{scope}` and `{name}` in the arguments are filled in with the token's. If COMMAND fails, the token is revoked at once.

### Agent tokens

An agent token is the least a gateway that answers messages needs: the conversations it has been set up for, and nothing else. Its allowlist is set when it is made and changed by hand:

```sh
node server/src/main.js token create --scope agent --name gateway --allow +15555550100 --allow chat:42
node server/src/main.js token allow ID jordan@example.com      # add entries
node server/src/main.js token disallow ID chat:42              # take entries off
node server/src/main.js token list                             # each agent token's list, never the token
```

- An entry is a chat id as the API names it (`42`, or `chat:42`), a phone number in international form (`+15555550100`; spaces and dashes are ignored), or an email address. `--allow` may be given more than once or hold several entries separated by commas. An agent token with no entry is refused, and so is `--allow` on any other scope.
- A chat id covers that conversation, a group included. A handle covers the one-to-one conversations with that person only: it never opens a group the person is in, because the group holds people the list does not name. To let a gateway into a group, allow the group's chat id.
- A running server reads the list with the token on every request, so `allow` and `disallow` take effect at once, with no restart and no new token. `token revoke` still stops it entirely.

What it reaches is decided per route in `core/spec/api.json`, by the route's `allowlist` mark, and the MCP tools follow the routes:

- **The conversation must be on the list** (`chat`): its history (`GET /api/v1/chats/:chatId/messages`), sending, reactions, edits, marking read and typing. A reaction or a threaded reply must also name a message among that conversation's latest 200, so a conversation on the list cannot be used to reach a message in another one.
- **Only the conversations on the list are answered** (`filter`): the chat list, and `GET /api/v1/changes`, the catch-up listing a gateway reads after it was down. A `chats` filter naming a conversation off the list gets nothing from it.
- **No conversation is touched** (`none`): `info`, and the MCP endpoint, whose tool calls run through the routes above and are confined the same way.
- **Everything else is refused** with 403 `forbidden`: settings, emoji favourites, themes, push, attachments and link media, uploads (so a file send too), new conversations and group changes, search, export, diagnostics, the Mac routes, and the event stream, which carries every conversation. A gateway hears its events through a hook bound to its list instead (see Hooks).

For a gateway that keeps its token in a password manager, hand it over rather than printing it:

```sh
node server/src/main.js token create --scope agent --name gateway --allow +15555550100 -- <your secret store's write command>
```

## Keep it running

`service install` checks with `doctor` first and installs nothing if a check fails. It then writes a LaunchAgent to `~/Library/LaunchAgents`, named for the server id in `core/spec/naming.json`, loads it, and waits until the new server says it is ready and answers. The LaunchAgent runs the `node` it finds on `PATH`, without resolving links, so a Node upgrade keeps working; pass `--node PATH` to choose another. A Node inside a versioned Homebrew folder (`<prefix>/Cellar/node/<version>/bin/node`, which `brew cleanup` deletes after an upgrade) is never written: install names the link Homebrew keeps pointing at the current version, `<prefix>/bin/node` or else `<prefix>/opt/<formula>/bin/node`, when it resolves to the same file, and refuses when none does. `--node` naming a versioned folder is kept, with a warning.

An existing LaunchAgent that names a versioned folder, or a Node that is gone, is moved by running the same `service install` again (with `--release --data DIR` for the installed path): it rewrites the LaunchAgent with the stable path and reloads it. Until then `service status` warns about a versioned folder and fails a Node that no longer exists, and the installed server's updater refuses to switch versions while the LaunchAgent's Node is gone, because launchd could start neither the new version nor the old one.

- `service status`: the LaunchAgent and the Node it runs, whether the server answers, the sending switch it started with, its log file, and the tailnet entry.
- `service restart`: restart it and wait until the new run answers.
- `service update`: fast-forward this checkout to its upstream branch, install the dependency, and restart. A checkout with uncommitted changes, or with commits its upstream lacks, is left as it is.
- `service remove`: unload it, delete the LaunchAgent and withdraw the tailnet entry it published. The data folder and the code are kept.
- `sending on` and `sending off` restart a service that runs from that data folder, and read the switch back from the restarted server.
- `hooks` changes are sent to a service that runs from that data folder with SIGHUP rather than a restart (see Hooks below).

The server's output goes to one log file in `~/Library/Logs`, which `service status` names. launchd holds that file open for as long as the server runs, so rotate it by copying it and truncating it in place, never by renaming it: a renamed file keeps receiving the log.

## Send the logs to a collector

The server can ship its own log lines to a syslog collector, so a deployment keeps them beside every other service's. Put the collector's address and port in `config.json` under `log.syslog` and restart the server:

```json
{ "log": { "syslog": { "host": "log.internal", "port": 514 } } }
```

It sends one JSON line per syslog message (RFC 5424) over TCP, framed with the octet count (RFC 6587), to an off the shelf rsyslog; the address and port are configuration, never hard coded. When a send fails, the line is kept in `log-spill.jsonl` in the data folder and `log.spilled` is written to the server's own log. Leave `log.syslog` out, or `null`, to keep the lines local only.

## Hooks

The server can send every event it publishes, the same ones a connected app hears, to any number of receivers. An event is a message (`message.new`, `message.edited`, `reaction`) or an action the server takes or sees (`chat.read`, `settings.changed`, `mac.state`, `server.state`); a sent message arrives as `message.new` with `isFromMe`. A message carries `destination` where Messages recorded one: the owner's own phone number or Apple ID it was sent from or received at, read from the store's row, so a receiver can tell the owner's conversation with themselves from any other (#554). It is absent where the store names none. Reading, listing, searching and exporting are not events. The list is `events` in `core/spec/api.json`, so an event added there can be hooked with no other change, and the OpenAPI document gives each one's data under `webhooks`.

```sh
node server/src/main.js hooks add tool https://tool.example/in --events message.new,chat.read
node server/src/main.js hooks add everything https://tool.example/all --events '*'
node server/src/main.js hooks list
node server/src/main.js hooks disable tool        # and enable, remove
node server/src/main.js hooks rotate tool         # a new secret and key; the old ones stay until --retire
node server/src/main.js hooks rotate tool --retire
node server/src/main.js hooks test tool          # one test delivery, now; --event message.new shapes it like one
```

A hook can be bound to an agent token's allowlist, so a gateway hears only its own conversations:

```sh
node server/src/main.js hooks add gateway https://gateway.example/cuate --events message.new,message.edited,reaction,typing --allowlist-of ID
```

A bound hook delivers an event only when the conversation it names is on that token's list at the moment it is published, by the same rule the routes use (a chat id, or a handle's one-to-one conversation). Each event names its conversation at the path `allowlist.events` in `core/spec/api.json` records (`message.new`, `message.edited`, `reaction`, `chat.read`, `chat.changed`, `typing`); an event that names none (`settings.changed`, `server.state`, `mac.state`, `server.update`, `attachment.played`, `emoji.changed`) is never delivered to a bound hook, and once the token is revoked its hook delivers nothing. `--allowlist-of` takes the token's id from `token list`, and must name an active agent token. Hooks stay the operator's: an agent token cannot add, change or list them.

`add` prints the endpoint's secret and its encryption key once, for the receiver to keep in its own secret store; they are in `config.json` (mode 0600) and never in a log or in `hooks list`. An event name the spec does not hold is refused, and so is an `http` URL that is not loopback. Every change is read by a running service on SIGHUP, which `hooks` sends and confirms from the service's log, so no app is disconnected.

Each delivery is one POST:

- The body is `{ "id", "event", "sentAt", "jwe" }`. The id and the event name are in the clear so a receiver can route and drop a repeat before decrypting; the event's data, where every message, handle and chat id lives, is the `jwe`: a compact JWE with `alg: dir`, `enc: A256GCM` and the key's `kid`, which any JOSE library decrypts with the key. `--plaintext` sends `data` instead, and is allowed only for a loopback URL, for development.
- `x-webhook-signature: t=<unix seconds>,v1=<hex>` is the HMAC-SHA256 of `<t>.<the exact body>` under the secret (its text, as UTF-8). While a secret is rotating there is one `v1` for each, so a receiver can switch at its own pace. Refuse a delivery whose `t` is more than five minutes away, so an old one cannot be replayed.
- A delivery that is not accepted is retried after 1, 2, 4 and 8 seconds, except a 4xx other than 408 and 429, which resending cannot change. Then it is given up on and logged as `webhook.gaveup` with its id. There is no queue on disk: a receiver that missed events reads them back through the messages API, which is the record.
- After 20 deliveries in a row are given up on, or a day passes with none delivered while some were tried, the endpoint is switched off in `config.json` with the reason and the last error, `webhook.disabled` is logged, and `doctor` names it. `hooks enable` switches it back on.

`hooks test ID` proves a receiver without waiting for a real event. It sends one delivery to that hook and no other, from the command's own process, through the same signing, encryption, retries and log events as a live one (the log lines print to the terminal). Its event is `hook.test`, which nothing else ever sends, and its data is `{ "hook": ID, "test": true }`, with no message in it. With `--event TYPE` the data is shaped like that event's, every field present with placeholder content, and the body names the shape in the clear beside the event, as `"shape": TYPE`, so a receiver can run the payload through the handler for the real one. It prints the status the receiver answered with and exits 0 when the receiver accepted the delivery; a refusal, after the retries a live delivery gets, a hook that is switched off, a missing hook and an unknown `--event` each print why and exit 1. A test delivery is not counted against the hook: it never switches a hook off.

A receiver in plain Node, verifying first and decrypting second:

```js
import { createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';

export function open(headers, body, { secret, keys }) {
  const fields = headers['x-webhook-signature'].split(',');
  const t = Number(fields.find((f) => f.startsWith('t=')).slice(2));
  if (Math.abs(Date.now() / 1000 - t) > 300) throw new Error('too old');
  const want = createHmac('sha256', secret).update(t + '.' + body).digest();
  const ok = fields.filter((f) => f.startsWith('v1=')).some((f) => {
    const got = Buffer.from(f.slice(3), 'hex');
    return got.length === want.length && timingSafeEqual(got, want);
  });
  if (!ok) throw new Error('bad signature');
  const { id, event, jwe } = JSON.parse(body);
  const [h, , iv, ct, tag] = jwe.split('.');
  const { kid } = JSON.parse(Buffer.from(h, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', Buffer.from(keys[kid], 'base64url'), Buffer.from(iv, 'base64url'));
  d.setAAD(Buffer.from(h, 'ascii'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  const data = JSON.parse(Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]));
  return { id, event, data };
}
```

## Reaching it from your other devices

The server listens on 127.0.0.1 only, on purpose. `service install --tailscale` publishes it with `tailscale serve` on port 443 of the Mac's tailnet name, and connects nothing else: other served ports are left alone, and if port 443 already serves something else, nothing is changed. Connect the apps to `https://<the Mac's tailnet name>`.

Never publish the server to the internet, so never with `tailscale funnel`: it can read every conversation on the Mac and send as you.

## Check it from anywhere

```sh
<print a tooling token> | node server/src/main.js check --url https://<the Mac's tailnet name>
```

`check` reads the token on standard input, never from an argument or the URL, and says whether the server answers, which versions and engine it runs, and whether it lists chats. Without `--url` it checks the server on this Mac.

## Which version is running

A built server carries a stamp, `server/stamp.json`, with the version and the commit it was built from. `scripts/gen-server-stamp.mjs` writes it from `scripts/release/version.mjs`, the same derivation the desktop, iOS and Android builds take their version from, so a server and the clients built from one commit report one version. The health route (`/healthz`, no token), `check` and the server half of About all report the stamp. A checkout carries no stamp: it reports the version in `core/spec/version.json` and the commit it has checked out. A stamp whose version does not name its commit stops the server at start rather than being reported, and `pnpm run build` fails on a stamp left from an earlier commit, so delete it in a checkout or run `pnpm run server-stamp` again.

## When something is wrong

- `service status`, then `doctor`, which checks Node, the tokens, the engine and the database permission, sending, and the attachments folder, and says what to fix.
- Logs are JSON lines. `LOG_LEVEL=debug` adds request timings. They never hold message text, handles or tokens.
- After a crash, `diagnostics/crash-*.json` holds the scrubbed stack and the last log lines, and `report-*.json` is Node's diagnostic report. `kill -USR2 <pid>` writes a report without stopping the server.
