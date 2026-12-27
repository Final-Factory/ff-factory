// w11633 (lothsahn: "We should only use GitHub from the vault"): the token the portal hands each daemon for its own git and gh,
// and what a call with no vault token does while machines.githubVaultOnly is off (log only) and on (refused).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.ts';
import { GithubTokens } from './githubTokens.ts';
import { setupOnMachine } from './orchestratorsTestKit.ts';
import { portalGitAccess } from './portalGit.ts';
import type { RunOptions, RunResult } from './proc.ts';
import { Vault, newKeyText } from './vault.ts';
import { GITHUB_LOG_ONLY, GITHUB_REFUSED, NO_VAULT_GITHUB, NO_VAULT_GITHUB_TOKEN } from '../shared/ghLogin.ts';

type T = { after: (fn: () => void) => void };
const pat = (c: string) => ['github', '_pat_', c.repeat(40)].join(''); // put together at run time, so no scanner takes it for a real one
const LOTH = pat('l');
const BEN = pat('b');
const GITHUB = 'https://github.com/Final-Factory/ff-factory.git';

function made(t: T, cfg: object, entries: Record<string, string>, answers: (token?: string) => [number, string, string] = () => [0, '{}', '']) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11633-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  for (const [owner, value] of Object.entries(entries)) vault.add({ name: `vault-${owner}-github`, kind: 'github', value, owner, share: 'owner' });
  const log: string[] = [];
  const calls: (string | undefined)[] = [];
  const run = async (_c: string, _a: string[], o: RunOptions = {}): Promise<RunResult> => {
    calls.push(o.env?.GH_TOKEN);
    const [code, stdout, stderr] = answers(o.env?.GH_TOKEN);
    return { code, stdout, stderr };
  };
  return { log, calls, tokens: new GithubTokens({ vault: () => vault, cfg: cfg as Config, run, payer: () => 'ben', probePortalLogin: false, log: (l) => log.push(l) }) };
}

test('w11633: a daemon gets the unattributed person\'s token, else the payer\'s, else a plain reason', (t) => {
  const machines = { githubFromVault: true };
  assert.equal(made(t, { machines }, { lothsahn: LOTH, ben: BEN }).tokens.daemonToken('m3').token, LOTH, 'lothsahn by default');
  assert.equal(made(t, { machines, vault: { unattributed: { intake: 'ben' } } }, { lothsahn: LOTH, ben: BEN }).tokens.daemonToken('m3').token, BEN);
  const payer = made(t, { machines }, { ben: BEN }).tokens.daemonToken('m3');
  assert.equal(payer.token, BEN);
  assert.match(payer.label!, /^vault-ben-github …bbbb$/);
  assert.match(made(t, { machines }, {}).tokens.daemonToken('m3').missing!, /no usable GitHub token for lothsahn or ben/);
  assert.match(made(t, { machines: { githubFromVault: { m3: false, '*': true } } }, { ben: BEN }).tokens.daemonToken('m3').missing!, /githubFromVault is off/);
});

for (const only of [false, true]) {
  test(`w11633: the portal's gh and git with no vault token ${only ? 'are refused' : 'use its own login, and the log lists each use once'}`, async (t) => {
    const env = { ...process.env };
    delete env.GH_TOKEN;
    const m = made(t, { machines: { githubFromVault: true, githubVaultOnly: only } }, {});
    const r1 = await m.tokens.runner('ben', 'the merge watch')('gh', ['pr', 'view', '1'], { env });
    await m.tokens.runner('ben', 'the merge watch')('gh', ['pr', 'view', '2'], { env });
    const git = portalGitAccess(GITHUB, {}, m.tokens);
    const guard = m.tokens.ownGhEnv('the guard');
    if (only) {
      assert.deepEqual([r1.code, r1.stderr, m.calls.length], [1, NO_VAULT_GITHUB, 0]);
      assert.equal(git.missing, NO_VAULT_GITHUB);
      assert.deepEqual(guard, { GH_TOKEN: NO_VAULT_GITHUB_TOKEN });
    } else {
      assert.deepEqual([r1.code, m.calls], [0, [undefined, undefined]]);
      assert.deepEqual(git, { env: {} });
      assert.deepEqual(guard, {});
    }
    const marked = m.log.filter((l) => l.endsWith(only ? GITHUB_REFUSED : GITHUB_LOG_ONLY));
    assert.equal(marked.length, 3, m.log.join('\n'));
    assert.match(marked[0]!, /the merge watch/);
  });

  test(`w11633: a call GitHub refused the vault token for is ${only ? 'answered with that refusal' : 'made again on the portal\'s login, and logged'}`, async (t) => {
    const m = made(t, { machines: { githubFromVault: true, githubVaultOnly: only } }, { ben: BEN }, (token) => (token === BEN ? [1, '', 'HTTP 401: Bad credentials'] : [0, '{}', '']));
    const env = { ...process.env };
    delete env.GH_TOKEN;
    const r = await m.tokens.runner('ben', 'the merge watch')('gh', ['pr', 'view', '1'], { env });
    assert.equal(r.code, only ? 1 : 0);
    assert.deepEqual(m.calls, only ? [BEN] : [BEN, undefined]);
    assert.ok(m.log.some((l) => /GitHub refused vault-ben-github/.test(l) && l.endsWith(only ? GITHUB_REFUSED : GITHUB_LOG_ONLY)), m.log.join('\n'));
    assert.ok(!m.log.join().includes(BEN), 'never the value');
  });
}

test('w11633: the main portal\'s git uses the vault token once githubFromVault is on for it', (t) => {
  assert.equal(portalGitAccess(GITHUB, {}, made(t, { machines: { githubFromVault: true } }, { ben: BEN }).tokens).env.GH_TOKEN, BEN);
  assert.deepEqual(portalGitAccess(GITHUB, {}, made(t, { machines: {} }, { ben: BEN }).tokens), { env: {} });
});

test('w11633: a daemon is sent its token at its hello and again only when the answer changes', async (t) => {
  const { machines } = await setupOnMachine(t);
  const sent: { id: string; m: Record<string, unknown> }[] = [];
  const x = machines as unknown as { post(id: string, m: Record<string, unknown>, q?: boolean): unknown };
  const post = x.post.bind(machines);
  x.post = (id, m, q) => (m.type === 'own_github' ? void sent.push({ id, m }) : post(id, m, q));
  let answer: ReturnType<NonNullable<typeof machines.ownGithubFor>> = { token: 't1', label: 'vault-ben-github …bbbb' };
  machines.ownGithubFor = () => answer;
  machines.pushOwnGithub();
  machines.pushOwnGithub();
  assert.deepEqual(sent, [{ id: 'pc', m: { type: 'own_github', token: 't1', label: 'vault-ben-github …bbbb' } }], 'the test daemon offered ownGithub; nothing changed the second time');
  answer = { missing: 'the vault has none', vaultOnly: true };
  machines.pushOwnGithub();
  assert.deepEqual(sent.at(-1)!.m, { type: 'own_github', missing: 'the vault has none', vaultOnly: true });
  machines.pushOwnGithub('pc', true);
  assert.equal(sent.length, 3, 'a new hello is always answered');
});
