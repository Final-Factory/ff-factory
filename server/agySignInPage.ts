// The page an Antigravity CLI sign-in link opens (w8013; ben, 2026-12-09: "please make sure there's a way to do that
// easily, and ideally agentically, so I don't have to use the UI"). The person's orchestrator starts the sign-in
// (portal_action POST /api/vault-agy/start) and hands them this page's address; the person opens it, signs in to Google,
// and pastes back the code Google's page shows (or that page's whole address). The page holds no secret: it reads the
// sign-in through the owner-only GET /api/vault-agy/<id> with the person's own portal cookie, and posts the code to
// /api/vault-agy/<id>/code, so the code goes from their browser to the portal only, never through a chat, a ledger or a log.
//
// It is opened on a phone as often as on a desk, and by someone not logged in to the portal in that browser (w8938): the
// card fits the screen (border-box; it was 27 px wider than an iPhone 13), a link in it is not the browser's dark blue on
// this dark card, and a person who must log in first is brought back here by the login (`?next=`, shared/afterLogin.ts)
// instead of being told to open the link again.
import { randomBytes } from 'node:crypto';
import { AGY_PAGE_PATH } from '../shared/afterLogin.ts';

export { AGY_PAGE_PATH };

export function agySignInPage(): { nonce: string; html: string } {
  const nonce = randomBytes(16).toString('base64');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Antigravity CLI</title>
<style nonce="${nonce}">
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 12px; background: #0a0e13; color: #e6edf3; font: 15px/1.5 system-ui, sans-serif; }
  main { width: min(460px, 100%); display: grid; gap: 14px; padding: 28px 24px; border: 1px solid #263040; border-radius: 12px; background: #0d1218; overflow-wrap: anywhere; }
  a { color: #ffb54d; }
  h1 { margin: 0; font-size: 20px; }
  p { margin: 0; }
  .muted { color: #9aa7b4; }
  a.btn, button { display: block; text-align: center; padding: 10px; border: 0; border-radius: 8px; background: #ff9f1c; color: #0a0e13; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
  /* w8981: a button that cannot be pressed yet is grey with readable words (4.8:1), not a dimmed orange block. */
  button:disabled { background: #1c2531; color: #8391a2; box-shadow: inset 0 0 0 1px #2b3645; cursor: default; }
  input { min-width: 0; padding: 10px 12px; border: 1px solid #263040; border-radius: 8px; background: #0a0e13; color: inherit; font: inherit; }
  form { display: grid; gap: 8px; }
  /* w8981: step 1's button sits under its words with room (it touched them). Once a code is pasted, step 1 is done and its
     button goes tinted, so only Finish sign-in is solid orange. */
  #steps:not([hidden]) { display: grid; gap: 8px; }
  a.btn.done { background: rgba(255,159,28,.12); color: #e6edf3; box-shadow: inset 0 0 0 1px rgba(255,159,28,.4); font-weight: 500; }
  pre { margin: 0; white-space: pre-wrap; color: #9aa7b4; font: 13px/1.4 ui-monospace, monospace; }
  #msg { min-height: 1.5em; color: #ff7b72; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <h1>Sign in to Antigravity CLI</h1>
  <p id="status" class="muted">Loading…</p>
  <div id="steps" hidden>
    <p><b>1.</b> Sign in with your Google account (it opens in a new tab):</p>
    <a id="google" class="btn" target="_blank" rel="noopener noreferrer">Sign in with Google</a>
    <form id="f">
      <label for="code"><b>2.</b> Google then shows a code. Copy it (or that page's whole address) and paste it here:</label>
      <input id="code" autocomplete="off" spellcheck="false" required>
      <button id="go" type="submit">Finish sign-in</button>
    </form>
  </div>
  <pre id="result" hidden></pre>
  <p id="msg" role="alert"></p>
  <p id="back" hidden><a href="/">Open the portal</a></p>
</main>
<script nonce="${nonce}">
  const id = location.pathname.split('/').pop();
  const $ = (x) => document.getElementById(x);
  const show = (signIn, health) => {
    const st = signIn && signIn.state;
    $('steps').hidden = st !== 'link';
    $('back').hidden = st === 'link' || st === 'starting' || st === 'finishing';
    if (st === 'link') { $('google').href = signIn.url; $('status').textContent = 'For the vault entry ' + signIn.name + '. The link works for 15 minutes.'; }
    else if (st === 'starting' || st === 'finishing') $('status').textContent = 'Working…';
    else if (st === 'done') {
      $('status').textContent = 'Signed in: the portal holds ' + signIn.name + '. You can close this page.';
      if (health) {
        const lines = [];
        if (health.email) lines.push('Account: ' + health.email);
        if (health.model) lines.push('Model that answered: ' + health.model);
        for (const l of health.usage || []) lines.push(l);
        if (health.error) lines.push('Check: ' + health.error);
        $('result').textContent = lines.join('\\n'); $('result').hidden = !lines.length;
      }
    } else if (st === 'failed') $('status').textContent = 'This sign-in ended: ' + (signIn.error || 'failed') + '. Ask your orchestrator for a new link.';
    else $('status').textContent = 'No sign-in waits under this link any more: a newer one replaced it, or the portal restarted since. Ask your orchestrator for a new link.';
  };
  // Not logged in to the portal in this browser: the login brings the person back to this page (shared/afterLogin.ts).
  let signedOut = false;
  const load = async () => {
    try {
      const r = await fetch('/api/vault-agy/' + id);
      signedOut = r.status === 401;
      if (signedOut) { const a = document.createElement('a'); a.href = '/?next=' + encodeURIComponent(location.pathname); a.textContent = 'Log in to the portal'; $('status').replaceChildren(a, ' first. It brings you back to this page.'); return; }
      const j = await r.json().catch(() => ({}));
      // The page's own sentences for the two refusals a person meets, not the API's error text.
      if (r.status === 404) { show(null); return; }
      if (r.status === 403) { $('status').textContent = 'Only an owner can finish this sign-in, and this browser is logged in as someone who is not one.'; $('back').hidden = false; return; }
      if (!r.ok) { $('status').textContent = j.error || ('Refused (' + r.status + ').'); return; }
      show(j.signIn, j.health);
      if (j.signIn && (j.signIn.state === 'starting' || j.signIn.state === 'finishing')) setTimeout(load, 1500);
    } catch { $('status').textContent = 'The portal did not answer. Reload to try again.'; }
  };
  // w8981: Finish sign-in is pressable (and orange) only once a code is pasted: one lit button at a time on the page.
  const ready = () => { const has = !!$('code').value.trim(); $('go').disabled = !has; $('google').classList.toggle('done', has); };
  $('code').addEventListener('input', ready);
  ready();
  $('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('go').disabled = true; $('msg').textContent = ''; $('status').textContent = 'Finishing the sign-in (up to a minute)…';
    try {
      const r = await fetch('/api/vault-agy/' + id + '/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: $('code').value }) });
      const j = await r.json().catch(() => ({}));
      $('code').value = '';
      if (!r.ok) { $('msg').textContent = j.error || ('Refused (' + r.status + ').'); await load(); }
      else show(j.signIn, j.health);
    } catch { $('msg').textContent = 'The portal did not answer. Reload to see where it got to.'; }
    ready();
  });
  // Logged in to the portal in another tab meanwhile: carry on when this one shows again.
  const again = () => { if (signedOut && document.visibilityState === 'visible') load(); };
  document.addEventListener('visibilitychange', again);
  addEventListener('pageshow', (e) => { if (e.persisted) again(); });
  load();
</script>
</body>
</html>
`;
  return { nonce, html };
}
