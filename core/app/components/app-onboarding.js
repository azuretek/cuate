import { reactElement } from '../../kit/react.js';
import { press, emit } from '../../kit/press.js';

// The first screen, drawn by React (issue 556). Connect shows the probe working on its own button and drops a second
// press while it runs (core/kit/press.js), and the form's answer is raised on the element as connect, as before.
function AppOnboarding({ host, problem = '' }) {
  const submit = (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return emit(host, 'connect', { url: String(f.get('url') || ''), token: String(f.get('token') || '').trim() });
  };
  return (
    <div className="onboarding-wrap">
      <form className="onboarding" onSubmit={press((e) => submit(e), { on: (e) => e.currentTarget.querySelector('button[type=submit]') })}>
        <h1 className="title">Connect to your Mac</h1>
        <p className="muted">Enter your server's address and a device token. On the Mac, <code>token create --scope device</code> prints one.</p>
        <label className="field"><span>Server address</span><input name="url" required autoComplete="off" spellCheck="false" placeholder="https://your-mac.example.com" /></label>
        <label className="field"><span>Device token</span><input name="token" type="password" required autoComplete="off" spellCheck="false" /></label>
        {problem ? <p className="problem" role="alert">{problem}</p> : null}
        <button className="button primary" type="submit">Connect</button>
      </form>
    </div>
  );
}

customElements.define('app-onboarding', reactElement(AppOnboarding, { properties: ['problem'] }));
