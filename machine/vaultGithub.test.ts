// w11633: the daemon's own git and gh run on the portal's vault token; without one the computer's login answers and the log
// says so (log only), or the call is refused (machines.githubVaultOnly).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { GITHUB_LOG_ONLY, GITHUB_REFUSED, NO_VAULT_GITHUB, NO_VAULT_GITHUB_TOKEN } from '../shared/ghLogin.ts';
import { OwnGithub } from './vaultGithub.ts';

const made = (waitMs?: number) => {
  const lines: string[] = [];
  const own = new OwnGithub();
  own.start((l) => lines.push(l), waitMs);
  return { own, lines };
};
const FETCH = ['git', '-C', '/x', 'fetch', 'origin'];

/** What git's own credential machinery answers for github.com under `add`: the real helper, no network. */
const fill = (add: Record<string, string | undefined>) =>
  spawnSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', ...add } as NodeJS.ProcessEnv });

test('w11633: with a vault token, git and gh get it, and no line carries its value', () => {
  const { own, lines } = made();
  own.set({ token: 'ghp_FAKEvalue', label: 'vault-lothsahn-github …abcd' });
  assert.deepEqual(own.env('gh pr view'), { GH_TOKEN: 'ghp_FAKEvalue' });
  const add = own.gitEnv(FETCH, {})!;
  assert.equal(add.GH_TOKEN, 'ghp_FAKEvalue');
  assert.match(fill(add).stdout, /password=ghp_FAKEvalue/);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /vault-lothsahn-github …abcd from the vault/);
  assert.ok(!lines.join().includes('ghp_FAKEvalue'));
  assert.equal(own.gitEnv(FETCH, { GH_TOKEN: 'a run’s own' }), undefined, 'a token already given is kept');
});

test('w11633: log only: the computer\'s own login still answers, and each use is logged once', () => {
  const { own, lines } = made();
  own.set({ missing: 'the vault has no GitHub entry for lothsahn' });
  assert.deepEqual(own.env('gh pr view'), {});
  assert.deepEqual(own.env('gh pr view'), {});
  assert.equal(own.gitEnv(FETCH, {}), undefined);
  assert.equal(own.gitEnv(FETCH, {}), undefined);
  const would = lines.filter((l) => l.includes(GITHUB_LOG_ONLY));
  assert.equal(would.length, 2, lines.join('\n'));
  assert.match(would[0]!, /gh pr view/);
  assert.match(would[1]!, /git fetch/);
});

test('w11633: refused: gh gets no login, and git stops with a plain message', () => {
  const { own, lines } = made();
  own.set({ missing: 'none', vaultOnly: true });
  assert.deepEqual(own.env('gh pr view'), { GH_TOKEN: NO_VAULT_GITHUB_TOKEN });
  const r = fill(own.gitEnv(FETCH, {})!);
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(NO_VAULT_GITHUB), r.stderr);
  assert.ok(!/password=/.test(r.stdout));
  assert.equal(lines.filter((l) => l.includes(GITHUB_REFUSED)).length, 2, lines.join('\n'));
});

test('w11633: the first call waits for the portal\'s token, but not for ever; nothing set up adds nothing', async () => {
  const { own } = made(60_000);
  let ready = false;
  const p = own.ready().then(() => (ready = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(ready, false);
  own.set({ token: 'ghp_FAKEvalue2', label: 'x' });
  await p;
  // The portal unreachable: the wait ends by itself. Its timer keeps no process alive, so the test holds one that does.
  const hold = setTimeout(() => undefined, 5000);
  await made(5).own.ready();
  clearTimeout(hold);
  const idle = new OwnGithub();
  assert.deepEqual(idle.env('x'), {});
  assert.equal(idle.gitEnv(FETCH, {}), undefined);
});

test('w11633: a daemon git call that reaches a remote carries the token; a local one does not', () => {
  const script = `
    import { useVaultGithub, ownGithub } from './machine/vaultGithub.ts';
    import { gitFenceSync } from './server/safeGit.ts';
    useVaultGithub(() => {});
    ownGithub().set({ token: 'ghp_FAKEvalue3', label: 'x' });
    const env = (a) => gitFenceSync(a, { cwd: process.cwd() }).env?.GH_TOKEN ?? null;
    console.log(JSON.stringify([env(['fetch', 'origin']), env(['push', 'origin', 'HEAD']), env(['status'])]));`;
  const env = { ...process.env };
  delete env.GH_TOKEN;
  const out = execFileSync(process.execPath, ['--input-type=module-typescript', '-e', script], { cwd: new URL('..', import.meta.url), env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()!), ['ghp_FAKEvalue3', 'ghp_FAKEvalue3', null]);
});
