import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SCOPES, LISTED_SCOPES } from '../store.js';

// --allow may be given more than once, and each may hold several entries separated by commas.
const entriesOf = (v) => (v === undefined ? undefined : [].concat(v).flatMap((x) => (x === true ? [''] : String(x).split(','))).map((x) => x.trim()));
const USAGE = 'usage: token create|list|revoke, token allow ID ENTRY..., token disallow ID ENTRY...';

export default {
  name: 'token',
  async run({ pos, sub, flags, handoff, die, store }) {
    const s = store();
    const fail = (msg) => { s.close(); die(msg); };
    const listed = (allow) => 'allowed: ' + (allow.length ? allow.join(', ') : 'nothing, so it reaches no conversation');
    if (sub === 'create') {
      const scope = String(flags.scope || 'device');
      if (!SCOPES.includes(scope)) fail('scope must be one of ' + SCOPES.join(', '));
      const name = String(flags.name || scope);
      if (handoff && !handoff.length) fail('-- needs a command after it');
      let made;
      try {
        made = s.createToken(scope, name, flags.allow === undefined ? {} : { allow: entriesOf(flags.allow) });
      } catch (e) {
        fail(e.message);
      }
      const { id, token } = made;
      const allowed = made.allow ? '; ' + listed(made.allow) : '';
      if (handoff) {
        const { fillHandoff } = await import('../service.js');
        // The token goes to the command's stdin, never into an argument, a log or this output.
        const r = spawnSync(handoff[0], fillHandoff(handoff.slice(1), { id, scope, name }), { input: token + '\n', stdio: ['pipe', 'inherit', 'inherit'] });
        if (r.error || r.status !== 0) {
          const revoked = s.revokeToken(id);
          fail('the command ' + path.basename(handoff[0]) + ' failed (' + (r.error ? r.error.message : 'exit ' + r.status) + '), so token ' + id + (revoked ? ' was revoked' : ' was NOT revoked: run token revoke ' + id));
        }
        console.log('token ' + id + ' (' + scope + ') for ' + name + allowed + ' was handed to ' + path.basename(handoff[0]) + ' and not printed');
      } else {
        console.log('token ' + id + ' (' + scope + ') for ' + name + allowed + '. It is shown once; store it now:');
        console.log(token);
      }
    } else if (sub === 'list') {
      for (const t of s.listTokens()) console.log([t.id, t.scope, t.revoked_at ? 'revoked' : 'active', t.name, 'created ' + t.created_at, t.last_used_at ? 'last used ' + t.last_used_at : 'never used', ...(t.allow ? ['allow ' + (t.allow.join(',') || 'nothing')] : [])].join('  '));
    } else if (sub === 'revoke') {
      console.log(s.revokeToken(pos[2]) ? 'revoked ' + pos[2] : 'no active token ' + pos[2]);
    } else if (sub === 'allow' || sub === 'disallow') {
      // Change an agent token's allowlist (issue 552). A running server reads the list with the token on every request,
      // so the change takes effect at once, with no restart and no new token.
      const id = pos[2];
      const entries = pos.slice(3);
      if (!id || !entries.length) fail('usage: token ' + sub + ' ID ENTRY... (a chat id, a phone number in international form, or an email address)');
      let allow;
      try {
        allow = sub === 'allow' ? s.allowToken(id, entries) : s.disallowToken(id, entries);
      } catch (e) {
        fail(e.message);
      }
      if (allow === null) fail('no active agent token ' + id + ': token list names them, and only an ' + LISTED_SCOPES.join(' or ') + ' token carries an allowlist');
      console.log('token ' + id + ' ' + listed(allow));
    } else {
      fail(USAGE);
    }
    s.close();
  },
};
