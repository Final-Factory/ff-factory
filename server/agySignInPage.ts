// The page an Antigravity CLI sign-in link opens (w8013; ben, 2026-12-09: "please make sure there's a way to do that
// easily, and ideally agentically, so I don't have to use the UI"). The person's orchestrator starts the sign-in
// (portal_action POST /api/vault-agy/start) and hands them this page's address; the person opens it, signs in to Google,
// and pastes back the code Google's page shows (or that page's whole address). The page holds no secret: it reads the
// sign-in through the owner-only GET /api/vault-agy/<id> with the person's own portal cookie, and posts the code to
// /api/vault-agy/<id>/code, so the code goes from their browser to the portal only, never through a chat, a ledger or a log.
import { randomBytes } from 'node:crypto';

export const AGY_PAGE_PATH = /^\/agy-sign-in\/([0-9a-f]{12})$/;

export function agySignInPage(): { nonce: string; html: string } {
  const nonce = randomBytes(16).toString('base64');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Antigravity CLI</title>
<style nonce="${nonce}">
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0a0e13; color: #e6edf3; font: 15px/1.5 system-ui, sans-serif; }
  main { width: min(460px, 92vw); display: grid; gap: 14px; padding: 28px; border: 1px solid #263040; border-radius: 12px; background: #0d1218; }
  h1 { margin: 0; font-size: 20px; }
  p { margin: 0; }
  .muted { color: #9aa7b4; }
  a.btn, button { display: block; text-align: center; padding: 10px; border: 0; border-radius: 8px; background: #ff9f1c; color: #0a0e13; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
  button:disabled { opacity: 0.6; cursor: default; }
  input { padding: 10px 12px; border: 1px solid #263040; border-radius: 8px; background: #0a0e13; color: inherit; font: inherit; }
  form { display: grid; gap: 8px; }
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
</main>
<script nonce="${nonce}">
  const id = location.pathname.split('/').pop();
  const $ = (x) => document.getElementById(x);
  const show = (signIn, health) => {
    const st = signIn && signIn.state;
    $('steps').hidden = st !== 'link';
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
    } else if (st === 'failed') $('status').textContent = 'This sign-in ended: ' + (signIn.error || 'failed') + '. Ask for a new link.';
    else $('status').textContent = 'No sign-in waits under this link. Ask for a new one.';
  };
  const load = async () => {
    try {
      const r = await fetch('/api/vault-agy/' + id);
      if (r.status === 401) { $('status').innerHTML = ''; const a = document.createElement('a'); a.href = '/'; a.textContent = 'Log in to the portal'; $('status').append(a, ' in this browser first, then open this link again.'); return; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { $('status').textContent = j.error || ('Refused (' + r.status + ').'); return; }
      show(j.signIn, j.health);
      if (j.signIn && (j.signIn.state === 'starting' || j.signIn.state === 'finishing')) setTimeout(load, 1500);
    } catch { $('status').textContent = 'The portal did not answer. Reload to try again.'; }
  };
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
    $('go').disabled = false;
  });
  load();
</script>
</body>
</html>
`;
  return { nonce, html };
}
