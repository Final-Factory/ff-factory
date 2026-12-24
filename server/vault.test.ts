import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NIGHTLY_SENTRY, PoolHeldError, UNATTRIBUTED_DEFAULTS, Vault, tokenPersonForWork, unattributedKind, unattributedPerson, eligible, type KeySource, envNameProblem, fingerprintOf, keySource, newKeyText, takeOpenedKey, readKey, valueProblem, vaultStatusLine, type VaultEntryMeta, type VaultContext } from './vault.ts';
import { SECRET_ENV, addSecretValues, machineRunEnv, redactSecrets, registerSecretValues } from './secrets.ts';
import { GH_LOGIN_HELPER, GITHUB_HELPER, ghLoginCredentialEnv, githubCredentialEnv } from './launch.ts';
import { buildAccounts, tokenKey } from './usage.ts';
import { checkAccountConfig, loadConfig } from './config.ts';
import { enrolledMachines, issueMachineToken, revokeMachineToken } from './machineTokens.ts';
import type { PlanUsage } from '../shared/types.ts';

/** The token vault (docs/vault.md, w512). Fake secrets are built at run time so no scanner mistakes them for real ones. */

const claudeTok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
const ghTok = (c: string) => ['ghp', '_', c.repeat(36)].join('');
const A = claudeTok('a');
const B = claudeTok('b');
const C = claudeTok('c');
const GH = ghTok('g');
const DISCORD = ['dsc', 'secretvalue', '1234'].join('-');

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-vault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  const keyFile = path.join(dir, 'etc', 'vault.key');
  fs.mkdirSync(path.dirname(keyFile));
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const values: string[][] = [];
  const make = (key: () => KeySource = () => ({ file: keyFile })) => new Vault({ file: path.join(data, 'vault.json'), key, onValues: (v) => values.push(v) });
  return { dir, data, keyFile, make, values };
}

test('vault: a value is sealed on disk and never listed; only its fingerprint and last four show', (t) => {
  const { data, keyFile, make, values } = setup(t);
  const v = make();
  const e = v.add({ name: 'ben-max', kind: 'claude', value: A, owner: 'ben', share: 'owner' });
  assert.equal(e.fingerprint, fingerprintOf(A));
  assert.equal(`token:${e.fingerprint}`, tokenKey(A), 'the fingerprint is the usage meters key');
  assert.equal(e.last4, A.slice(-4));
  assert.deepEqual(e.roles, ['workers', 'standing']);
  assert.deepEqual(e.machines, ['*']);
  const disk = fs.readFileSync(path.join(data, 'vault.json'), 'utf8');
  assert.ok(!disk.includes(A.slice(13, 40)), 'no plaintext on disk');
  assert.ok(!JSON.stringify(v.list()).includes(A.slice(13, 40)), 'no value in the listing');
  assert.deepEqual(values.at(-1)?.slice(0, -1), [A], 'redaction learned the value');
  assert.equal(values.at(-1)?.at(-1), fs.readFileSync(keyFile, 'utf8').trim(), "and the vault key itself (w1688: a secret of the portal's)");
  // A second reader (fffctl next to the portal) sees the same entries.
  assert.deepEqual(make().list().map((x) => x.name), ['ben-max']);
  assert.equal(v.status().key, 'loaded');
});

test('vault: what each kind accepts; names and env variables are checked; duplicates refused', (t) => {
  const { make } = setup(t);
  const v = make();
  assert.match(valueProblem('claude', 'sk-ant-api03-nope') ?? '', /not a Claude OAuth token/);
  assert.match(valueProblem('github', 'not-a-token') ?? '', /not a GitHub token/);
  assert.match(valueProblem('env', 'short') ?? '', /8 to 4096/);
  assert.match(valueProblem('env', 'two words here') ?? '', /whitespace/);
  assert.equal(valueProblem('github', GH), undefined);
  assert.equal(envNameProblem('FFDISCORD_APP_TOKEN'), undefined);
  assert.match(envNameProblem('PATH') ?? '', /ends in _TOKEN/);
  assert.match(envNameProblem('GIT_ASKPASS_TOKEN') ?? '', /GIT_ variables/);
  assert.match(envNameProblem('CLAUDE_CODE_OAUTH_TOKEN') ?? '', /kind claude/);
  assert.throws(() => v.add({ name: 'Bad Name', kind: 'claude', value: A, owner: 'ben', share: 'anyone' }), /a name is/);
  assert.throws(() => v.add({ name: 'x', kind: 'claude', value: A }), /needs --owner/);
  assert.throws(() => v.add({ name: 'x', kind: 'env', value: DISCORD, share: 'anyone' }), /variable name/);
  assert.throws(() => v.add({ name: 'x', kind: 'claude', value: A, owner: 'ben', share: 'anyone', roles: ['orchestrator' as never] }), /roles are/);
  assert.throws(() => v.add({ name: 'x', kind: 'claude', value: A, owner: 'ben', share: 'anyone', machines: ['M 3'] }), /machines are/);
  v.add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  assert.throws(() => v.add({ name: 'a', kind: 'claude', value: B, owner: 'ben', share: 'anyone' }), /exists; rotate/);
  assert.throws(() => v.add({ name: 'a2', kind: 'claude', value: A, owner: 'ben', share: 'anyone' }), /already in the vault as a/);
  // No error message ever quotes a value.
  try {
    v.add({ name: 'z', kind: 'github', value: A, share: 'anyone' });
  } catch (e) {
    assert.ok(!(e as Error).message.includes(A.slice(13, 30)));
  }
});

test('vault: rotate, grant and remove; a rotated value is the one handed out', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  const r = v.rotate('a', B);
  assert.equal(r.fingerprint, fingerprintOf(B));
  assert.ok(r.rotatedAt);
  const run = { machineId: 'm3', role: 'workers' as const, userId: 'ben' };
  assert.equal(v.forRun(run, { claude: true }).claude?.token, B);
  const g = v.update('a', { machines: ['M5'], roles: ['standing'] });
  assert.deepEqual(g.machines, ['m5']);
  assert.equal(v.forRun(run, { claude: true }).claude, undefined, 'no longer granted to m3 workers');
  assert.equal(v.forRun({ machineId: 'm5', role: 'standing', userId: 'ben' }, { claude: true }).claude?.token, B);
  v.update('a', { disabled: true });
  assert.equal(v.forRun({ machineId: 'm5', role: 'standing', userId: 'ben' }, { claude: true }).claude, undefined, 'disabled');
  v.add({ name: 'shared-gh', kind: 'github', value: GH, share: 'anyone' });
  assert.throws(() => v.update('shared-gh', { share: 'owner' }), /needs an owner/);
  v.remove('shared-gh');
  v.remove('a');
  assert.deepEqual(v.list(), []);
  assert.throws(() => v.remove('a'), /no vault entry named a/);
});

test('vault: the key lives outside data/, readable by its owner only; a missing or wrong key hands nothing out', (t) => {
  const { dir, data, keyFile, make } = setup(t);
  assert.match(keySource({ dataDir: data, vault: { keyFile: path.join(data, 'k') } }).why ?? '', /inside the data folder/);
  assert.equal(keySource({ dataDir: data, vault: { keyFile } }).file, keyFile);
  assert.match(keySource({ dataDir: data }).why ?? '', /no vault key/);
  // The systemd credential wins over config.
  const creds = path.join(dir, 'creds');
  fs.mkdirSync(creds);
  fs.writeFileSync(path.join(creds, 'fff-vault-key'), newKeyText());
  assert.equal(keySource({ dataDir: data, vault: { keyFile } }, { CREDENTIALS_DIRECTORY: creds }).file, path.join(creds, 'fff-vault-key'));
  if (process.platform !== 'win32') {
    fs.chmodSync(keyFile, 0o644);
    assert.throws(() => readKey(keyFile), /readable by other users/);
    fs.chmodSync(keyFile, 0o600);
  }
  fs.writeFileSync(path.join(dir, 'short.key'), 'c2hvcnQ=\n', { mode: 0o600 });
  assert.throws(() => readKey(path.join(dir, 'short.key')), /not 32 bytes/);

  const v = make();
  v.add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  v.add({ name: 'gh', kind: 'github', value: GH, share: 'anyone' });
  const none = make(() => ({ why: 'no vault key: test' }));
  assert.equal(none.status().key, 'missing');
  assert.deepEqual(none.list().map((e) => e.name), ['a', 'gh'], 'listing needs no key');
  const r = none.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true, github: true });
  assert.equal(r.claude, undefined);
  assert.deepEqual(r.env, {});
  assert.match(r.problems[0], /cannot open a, gh: no vault key/);
  assert.throws(() => none.add({ name: 'b', kind: 'claude', value: B, owner: 'ben', share: 'anyone' }), /cannot seal/);
  const other = path.join(dir, 'other.key');
  fs.writeFileSync(other, newKeyText(), { mode: 0o600 });
  fs.chmodSync(other, 0o600);
  const wrong = make(() => ({ file: other }));
  assert.equal(wrong.status().key, 'wrong');
  assert.equal(wrong.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true }).claude, undefined);
});

// systemd's credential file for a service that is not root: 0400, root-owned, the service user in a POSIX ACL; stat shows the ACL's
// mask in the group bits (0440). A hand-made file of that mode elsewhere is group-readable for real and stays refused (w736).
test('vault: systemd credential file (0440 by the ACL mask) opens, in the credentials folder only', { skip: process.platform === 'win32' }, (t) => {
  const { dir, data, keyFile, make } = setup(t);
  const creds = path.join(dir, 'creds');
  fs.mkdirSync(creds, { mode: 0o700 });
  fs.chmodSync(creds, 0o700);
  const cred = path.join(creds, 'fff-vault-key');
  fs.copyFileSync(keyFile, cred);
  fs.chmodSync(cred, 0o440);
  const me = process.getuid?.() ?? 0;
  // The path the portal takes: keySource marks the credential, the Vault passes that on.
  const src = keySource({ dataDir: data }, { CREDENTIALS_DIRECTORY: creds });
  assert.equal(src.file, cred);
  assert.equal(src.credentialsDir, creds);
  assert.equal(readKey(cred, { credentialsDir: creds }).length, 32);
  const v = make(() => src);
  assert.equal(v.status().key, 'loaded', v.status().why ?? '');
  v.add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'owner' });
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true }).claude?.token, A);

  // The same mode anywhere else is refused: through config vault.keyFile, and as a bare path.
  const loose = path.join(dir, 'etc', 'loose.key');
  fs.copyFileSync(keyFile, loose);
  fs.chmodSync(loose, 0o440);
  assert.match(make(() => keySource({ dataDir: data, vault: { keyFile: loose } }, {})).status().why ?? '', /readable by other users \(mode 440\)/);
  assert.throws(() => readKey(loose), /readable by other users/);
  assert.throws(() => readKey(cred), /readable by other users/, 'without the credentials folder named it is the strict rule');
  // A key file that merely sits in some other folder named as the credentials folder is not the credential.
  assert.throws(() => readKey(loose, { credentialsDir: creds }), /not directly in the credentials folder/);

  // Inside the credentials folder: other users, a write bit, a stranger as owner, an open folder, a link out are refused.
  for (const [mode, why] of [[0o444, /other users can access it/], [0o404, /other users can access it/], [0o460, /writable by a group or others/]] as const) {
    fs.chmodSync(cred, mode);
    assert.throws(() => readKey(cred, { credentialsDir: creds }), why, mode.toString(8));
  }
  fs.chmodSync(cred, 0o440);
  assert.throws(() => readKey(cred, { credentialsDir: creds, owners: [me + 1] }), /owned by uid/);
  fs.chmodSync(creds, 0o755);
  assert.throws(() => readKey(cred, { credentialsDir: creds }), /its folder is open to other users/);
  fs.chmodSync(creds, 0o750);
  assert.equal(readKey(cred, { credentialsDir: creds }).length, 32, 'group bits on the folder are the ACL mask too');
  fs.chmodSync(creds, 0o700);
  const out = path.join(creds, 'link');
  fs.symlinkSync(loose, out);
  assert.throws(() => readKey(out, { credentialsDir: creds }), /not directly in the credentials folder/);
  // A wrong key in the credential is still reported as the wrong key, and its content is never in a message.
  fs.chmodSync(cred, 0o600);
  fs.writeFileSync(cred, 'c2hvcnQ=');
  fs.chmodSync(cred, 0o440);
  assert.throws(() => readKey(cred, { credentialsDir: creds }), (e: Error) => /not 32 bytes/.test(e.message) && !e.message.includes('c2hvcnQ'));
});

test('vault: forRun gives the granted secrets as environment, and a Claude token only when asked', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  v.add({ name: 'gh', kind: 'github', value: GH, share: 'anyone', roles: ['workers'] });
  v.add({ name: 'max', kind: 'env', env: 'FFDISCORD_APP_TOKEN', value: DISCORD, share: 'anyone', machines: ['lothdesktop'] });
  const m3 = v.forRun({ machineId: 'm3', role: 'workers' }, { claude: false, github: true });
  assert.deepEqual(m3.env, { GH_TOKEN: GH });
  assert.equal(m3.github?.name, 'gh');
  // GitHub entries only where machines.githubFromVault is on (w868), and none GitHub refused.
  assert.deepEqual(v.forRun({ machineId: 'm3', role: 'workers' }, { claude: false }).env, {});
  assert.deepEqual(v.forRun({ machineId: 'm3', role: 'workers' }, { claude: false, github: true, githubUsable: () => false }).env, {});
  assert.equal(m3.claude, undefined);
  const loth = v.forRun({ machineId: 'lothdesktop', role: 'workers', userId: 'ben' }, { claude: true, github: true });
  assert.deepEqual(loth.env, { GH_TOKEN: GH, FFDISCORD_APP_TOKEN: DISCORD });
  assert.equal(loth.claude?.token, A);
  assert.deepEqual(v.forRun({ machineId: 'm3', role: 'standing' }, { claude: false, github: true }).env, {}, 'gh is for workers only');
  assert.deepEqual(v.claudeTokens().map((x) => x.label), [`a …${A.slice(-4)}`]);
});

const usage = (session: number, weekly: number): PlanUsage => ({ available: true, asOf: '', models: [], session: { label: 's', percent: session }, weekly: { label: 'w', percent: weekly } });
const meta = (name: string, over: Partial<VaultEntryMeta> = {}): VaultEntryMeta => ({ id: name, name, kind: 'claude', share: 'anyone', roles: ['workers', 'standing'], machines: ['*'], fingerprint: name, last4: 'xxxx', createdAt: '', updatedAt: '', ...over });


test('eligible: role, machine and share', () => {
  const run = { machineId: 'm5', role: 'standing' as const, userId: 'Ben' };
  const gh = (over: Partial<VaultEntryMeta> = {}) => meta('a', { kind: 'github', ...over });
  assert.equal(eligible(gh(), run), true);
  assert.equal(eligible(gh({ roles: ['workers'] }), run), false);
  assert.equal(eligible(gh({ machines: ['m3'] }), run), false);
  assert.equal(eligible(gh({ machines: ['m3', 'M5'] }), run), true);
  // w10804: Claude tokens with share: 'anyone' are eligible in the unified portal pool; share: 'owner' stays private to its owner.
  assert.equal(eligible(meta('a'), run), true, 'a Claude token with share: anyone serves any run in the portal pool');
  assert.equal(eligible(meta('a', { owner: 'ben', share: 'owner' }), run), true);
  assert.equal(eligible(meta('a', { owner: 'loth', share: 'anyone' }), run), true, 'shared Claude token is eligible for other users (w10804)');
  assert.equal(eligible(meta('a', { owner: 'loth', share: 'owner' }), run), false, "another person's owner-only token is not eligible");
  assert.equal(eligible(meta('a', { owner: 'loth', share: 'anyone' }), { ...run, ownPoolOnly: true }), false, 'strict ownPoolOnly excludes shared tokens of others');
  assert.equal(eligible(meta('a', { owner: 'ben', roles: ['workers'] }), run), false, 'the standing role is not granted');
  // The ops worker takes the workers' grants on no machine; a person's orchestrator takes no grant at all.
  assert.equal(eligible(meta('a', { owner: 'ben', roles: ['workers'], machines: ['m3'] }), { ...run, role: 'ops' }), true);
  assert.equal(eligible(meta('a', { owner: 'ben', roles: [], machines: [] }), { ...run, role: 'orchestrator' }), true);
  assert.equal(eligible(meta('a', { owner: 'loth', share: 'owner', roles: [], machines: [] }), { ...run, role: 'orchestrator' }), false);
  assert.equal(eligible(gh({ share: 'owner', owner: 'ben' }), run), true, 'user ids compare without case');
  assert.equal(eligible(gh({ share: 'owner', owner: 'loth' }), run), false);
  assert.equal(eligible(gh({ share: 'owner', owner: 'loth' }), { ...run, userId: undefined }), false);
  assert.equal(eligible(gh({ disabled: true }), run), false);
});

test('machineRunEnv (w1078): a vault token alone with the daemon credentials dropped; GitHub where the machine takes it; no eligible token and the run does not start', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'shared', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  v.add({ name: 'gh', kind: 'github', value: GH, share: 'anyone' });
  const problems: string[] = [];
  const ctx: VaultContext = { vault: v, payer: () => 'ben', onProblem: (l) => problems.push(l) };
  const cfg = { machines: {} };
  const m = { id: 'm3' };

  // No context: nothing to run on, and no other account to fall back to.
  assert.throws(() => machineRunEnv(cfg, m, { role: 'workers' }, undefined), (e: unknown) => e instanceof PoolHeldError && /token vault is not loaded/.test(e.message));
  // GitHub off (machines.githubFromVault): the Claude token alone, and the machine keeps its own gh login.
  const off = machineRunEnv(cfg, m, { role: 'workers' }, ctx);
  assert.equal(off.env.CLAUDE_CODE_OAUTH_TOKEN, A);
  assert.equal(off.env.GH_TOKEN, undefined);
  assert.equal(off.github, undefined);
  assert.equal(off.login, true, "the daemon's own credentials are dropped too");
  assert.match(off.account, /^vault token shared …/);
  // GitHub on for m3 (w868): the granted GitHub token as well.
  const on = { machines: { githubFromVault: { m3: true } } };
  const r = machineRunEnv(on, m, { role: 'workers', sessionId: 's1' }, ctx);
  assert.equal(r.env.CLAUDE_CODE_OAUTH_TOKEN, A);
  assert.equal(r.env.GH_TOKEN, GH);
  assert.equal(r.github, `gh …${GH.slice(-4)}`);
  assert.equal(machineRunEnv(on, { id: 'm5' }, { role: 'workers' }, ctx).env.GH_TOKEN, undefined, 'a machine nobody named keeps its own');
  // A person's own token wins for their work.
  v.add({ name: 'loth-claude', kind: 'claude', value: B, owner: 'loth', share: 'owner' });
  const lr = machineRunEnv(on, m, { role: 'workers', requestedBy: { userId: 'loth', displayName: 'Lothsahn' } }, ctx);
  assert.equal(lr.env.CLAUDE_CODE_OAUTH_TOKEN, B);
  assert.equal(lr.env.GH_TOKEN, GH);
  // Nothing eligible: the run does not start, and the reason is reported.
  v.update('shared', { machines: ['m5'] });
  assert.throws(() => machineRunEnv(on, m, { role: 'workers' }, ctx), (e: unknown) => e instanceof PoolHeldError && /ben has no Claude token in the vault, so a workers run on m3 cannot start/.test(e.message));
  assert.match(problems.at(-1) ?? '', /ben has no Claude token in the vault/);
  assert.ok(!problems.join('\n').includes(A.slice(13, 30)), 'problems never hold a value');
});

test('config: machines.githubFromVault is true, false or per machine; a retired machines.claudeFromVault is not checked (w1078)', () => {
  checkAccountConfig({ machines: { githubFromVault: { m3: true, '*': false } } });
  assert.throws(() => checkAccountConfig({ machines: { githubFromVault: 'yes' as never } }), /machines\.githubFromVault is true, false/);
  assert.throws(() => checkAccountConfig({ machines: { githubFromVault: { m3: 'on' as never } } }), /githubFromVault\.m3 is true or false/);
  checkAccountConfig({ machines: { claudeFromVault: 'yes' } } as never);
});

test('redaction: GitHub tokens by pattern, and every vault value by value', () => {
  assert.equal(redactSecrets(`push with ${GH} now`), `push with ghp_[redacted …${GH.slice(-4)}] now`);
  const pat = ['github', '_pat_', 'X'.repeat(40)].join('');
  assert.equal(redactSecrets(pat), `github_pat_[redacted …XXXX]`);
  registerSecretValues([DISCORD, 'short']);
  try {
    assert.equal(redactSecrets(`env: ${DISCORD}.`), `env: [redacted vault secret …${DISCORD.slice(-4)}].`);
    assert.equal(redactSecrets('short stays'), 'short stays', 'values under 8 characters are not learned');
  } finally {
    registerSecretValues([]);
  }
  assert.equal(redactSecrets(`env: ${DISCORD}.`), `env: ${DISCORD}.`);
});

test('githubCredentialEnv: a helper for github.com that reads GH_TOKEN, after the config entries already there', () => {
  assert.deepEqual(githubCredentialEnv({ GIT_CONFIG_COUNT: '3' }), {
    GIT_CONFIG_KEY_3: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_3: '',
    GIT_CONFIG_KEY_4: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_4: GITHUB_HELPER,
    GIT_CONFIG_COUNT: '5',
  });
  assert.equal(githubCredentialEnv({}).GIT_CONFIG_COUNT, '2');
  assert.ok(!GITHUB_HELPER.includes('ghp_'), 'the helper holds no token, only the variable name');
});

test('githubCredentialEnv: git really asks the helper and gets GH_TOKEN', { skip: spawnSync('git', ['--version']).status !== 0 }, () => {
  const env = { ...process.env, GH_TOKEN: GH, GIT_TERMINAL_PROMPT: '0', ...githubCredentialEnv({}) };
  const r = spawnSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=github.com\n\n', env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /username=x-access-token/);
  assert.ok(r.stdout.includes(`password=${GH}`));
});

test('machine credentials: issued once as a hash, revoked by id', (t) => {
  const { data } = setup(t);
  const tok = issueMachineToken(data, 'm3');
  assert.match(tok, /^ffm_m3_[A-Za-z0-9_-]{43}$/);
  assert.ok(!fs.readFileSync(path.join(data, 'machine-tokens.json'), 'utf8').includes(tok.slice(7)), 'only the hash is kept');
  assert.deepEqual(enrolledMachines(data), ['m3']);
  assert.equal(revokeMachineToken(data, 'm3'), true);
  assert.equal(revokeMachineToken(data, 'm3'), false);
  assert.deepEqual(enrolledMachines(data), []);
  assert.throws(() => issueMachineToken(data, 'M 3'), /lower-case/);
});

test('vaultStatusLine: counts and the key, never a value', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  v.add({ name: 'gh', kind: 'github', value: GH, share: 'anyone' });
  const line = vaultStatusLine(v, ['m3']) ?? '';
  assert.match(line, /2 entries \(1 claude, 1 github\); key loaded; every Claude process runs on its tokens \(w1078\): this portal's and the machines' \(m3\)/);
  assert.ok(!line.includes(A.slice(13, 30)) && !line.includes(GH.slice(4, 20)));
});

test('vaultCli: add from a file, list, grant, machine credentials; no value on stdout', (t) => {
  const { dir, data, keyFile } = setup(t);
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' } }));
  const env = { ...process.env, FFSB_CONFIG: cfgFile, FFF_VAULT_KEY_FILE: keyFile };
  const cli = (...a: string[]) => spawnSync(process.execPath, ['server/vaultCli.ts', ...a], { env, encoding: 'utf8' });
  const tf = path.join(dir, 'token');
  fs.writeFileSync(tf, `${A}\n`);
  const add = cli('add', '--name', 'ben-max', '--kind', 'claude', '--owner', 'ben', '--file', tf);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /added: ben-max/);
  assert.equal(cli('add', '--name', 'x', '--kind', 'claude', '--owner', 'ben', A).status, 2, 'never from the command line');
  const ls = cli('list');
  assert.match(ls.stdout, /key: loaded/);
  assert.match(ls.stdout, new RegExp(`ben-max .*…${A.slice(-4)}  ${fingerprintOf(A)}  owner ben; workers,standing on \\*`));
  assert.equal(cli('grant', 'ben-max', '--machines', 'm3,m5', '--roles', 'workers').status, 0);
  assert.match(cli('list').stdout, /workers on m3,m5/);
  const out = path.join(dir, 'm3.cred');
  const issued = cli('machine-credential', 'issue', 'm3', '--out', out);
  assert.equal(issued.status, 0, issued.stderr);
  assert.match(fs.readFileSync(out, 'utf8'), /^ffm_m3_/);
  assert.match(cli('machine-credential', 'list').stdout, /m3/);
  assert.equal(cli('machine-credential', 'revoke', 'm3').status, 0);
  for (const r of [add, ls, issued]) assert.ok(!r.stdout.includes(A.slice(13, 40)) && !r.stdout.includes(fs.readFileSync(out, 'utf8').trim().slice(7)));
});

test('the usage meters show each vault Claude token as its own account, named plainly and with no description', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'ben-max', kind: 'claude', value: A, owner: 'ben', machines: ['m3'] });
  const [tok] = v.claudeTokens();
  assert.equal(tok.label, `ben-max …${A.slice(-4)}`, 'no "vault:" in front: the name is not cut off');
  const key = `token:${tok.fingerprint}`;
  const entries = new Map([[key, { kind: 'token' as const, label: tok.label, usage: usage(30, 40), direct: true }]]);
  const accounts = buildAccounts(entries, { hostName: 'vm', machines: [{ id: 'm3', usesToken: false }], vault: [{ key, label: tok.label }], sessions: [{ id: 's1', source: key, live: true }] });
  const a = accounts.find((x) => x.id === key);
  assert.ok(a, 'listed');
  assert.equal(a.label, `ben-max …${A.slice(-4)}`);
  assert.deepEqual(a.where, [], 'the grant is not repeated on the account');
  assert.deepEqual(a.sessionIds, ['s1']);
  assert.equal(a.usage?.weekly?.percent, 40);
});

test('addSecretValues: a daemon learns the secret values of a launch spec without forgetting the vault ones', () => {
  try {
    registerSecretValues([DISCORD]);
    const spec = { GH_TOKEN: GH, FFDISCORD_APP_TOKEN: 'x'.repeat(12), FF_SESSION_ID: 'session-123456' };
    addSecretValues(Object.entries(spec).filter(([k]) => SECRET_ENV.test(k)).map(([, v]) => v));
    assert.equal(redactSecrets(`${DISCORD} ${'x'.repeat(12)} session-123456`), `[redacted vault secret …${DISCORD.slice(-4)}] [redacted vault secret] session-123456`);
  } finally {
    registerSecretValues([]);
  }
});

test('vault: after a new key, the entries sealed with the old one are named, and rotating each makes it usable again', (t) => {
  const { dir, make } = setup(t);
  make().add({ name: 'a', kind: 'claude', value: A, owner: 'ben', share: 'anyone' });
  make().add({ name: 'gh', kind: 'github', value: GH, share: 'anyone' });
  const other = path.join(dir, 'new.key');
  fs.writeFileSync(other, newKeyText(), { mode: 0o600 });
  fs.chmodSync(other, 0o600);
  const v = make(() => ({ file: other }));
  assert.equal(v.status().key, 'wrong');
  const r = v.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true, github: true });
  assert.equal(r.claude, undefined);
  assert.deepEqual(r.env, {});
  assert.match(r.problems.join('\n'), /gh does not open with this key \(rotate it\)/);
  v.rotate('a', B);
  const half = v.status();
  assert.equal(half.key, 'loaded');
  assert.match(half.why ?? '', /sealed with another key, rotate: gh/);
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true }).claude?.token, B);
  v.add({ name: 'c', kind: 'claude', value: C, owner: 'ben', share: 'anyone' });
  v.remove('gh');
  assert.equal(v.status().why, undefined, 'every entry opens again');
});

test('vault: one value per variable, the run person own entry first, then by name; a name that looks like an id opens nothing else', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'shared-gh', kind: 'github', value: ghTok('s'), share: 'anyone' });
  v.add({ name: 'ben-gh', kind: 'github', value: ghTok('b'), owner: 'ben', share: 'owner' });
  v.add({ name: 'a-gh', kind: 'github', value: ghTok('a'), share: 'anyone' });
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: false, github: true }).env.GH_TOKEN, ghTok('b'), "ben's own");
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'loth' }, { claude: false, github: true }).env.GH_TOKEN, ghTok('a'), 'then by name');
  // An entry named like another's id: grants are looked up by id, never by that name.
  const owned = v.add({ name: 'x', kind: 'claude', value: A, owner: 'loth', share: 'owner' });
  v.add({ name: owned.id, kind: 'claude', value: B, owner: 'ben', share: 'anyone', machines: ['m9'] });
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'loth' }, { claude: true }).claude?.token, A);
  assert.equal(v.forRun({ machineId: 'm9', role: 'workers', userId: 'ben' }, { claude: true }).claude?.token, B);
});

test("whose tokens: nobody's work by where it came from (lothsahn's defaults), an operator's own, configurable", () => {
  const src = (kind: string) => ({ kind, untrusted: true }) as never;
  assert.deepEqual(UNATTRIBUTED_DEFAULTS, { intake: 'lothsahn', ffbox: 'lothsahn', nightly: 'lothsahn' });
  assert.equal(unattributedKind({ unattributed: true, source: src('discord-bug') }), 'intake');
  assert.equal(unattributedKind({ unattributed: true, source: src('release') }), 'intake');
  assert.equal(unattributedKind({ unattributed: true, source: src('ffbox-request') }), 'ffbox');
  assert.equal(unattributedKind({ unattributed: true, source: src('nightly') }), 'intake', 'w1031: a lab regression is the intake\'s: lothsahn\'s');
  assert.equal(unattributedKind({ unattributed: true, source: src('nightly-run') }), 'nightly');
  assert.equal(unattributedKind({ unattributed: true, source: src('nightly-review') }), 'nightly');
  assert.equal(unattributedKind({ delegation: { id: 'd', agentId: NIGHTLY_SENTRY, agentName: 'Nightly sentry', auto: true } }), 'nightly', "the sentry's delegations");
  assert.equal(unattributedKind({ source: src('ffbox-request') }), undefined, 'an FFBox request naming an operator is theirs');
  assert.equal(unattributedKind({}), undefined, "a person's own request");
  assert.equal(tokenPersonForWork({}, { unattributed: true, source: src('ffbox-diagnosis') }), 'lothsahn');
  assert.equal(tokenPersonForWork({ vault: { unattributed: { ffbox: 'ben' } } }, { unattributed: true, source: src('ffbox-diagnosis') }), 'ben');
  assert.equal(tokenPersonForWork({}, undefined), undefined);
  assert.equal(unattributedPerson({}, 'nightly'), 'lothsahn', 'w1031: "Yes, move the nightly jobs to me"');
});

test('config: vault.unattributed names a portal user per kind of work', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-vcfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const base = { dataDir: path.join(dir, 'data'), sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'b') }, unity: { editorPath: 'x' } };
  const before = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = file;
  t.after(() => (before === undefined ? delete process.env.FFSB_CONFIG : (process.env.FFSB_CONFIG = before)));
  fs.writeFileSync(file, JSON.stringify({ ...base, vault: { unattributed: { intake: 'lothsahn', nightly: 'ben' } } }));
  assert.deepEqual(loadConfig().vault?.unattributed, { intake: 'lothsahn', nightly: 'ben' });
  fs.writeFileSync(file, JSON.stringify({ ...base, vault: { unattributed: { players: 'x' } } }));
  assert.throws(() => loadConfig(), /vault\.unattributed\.players: no such kind of work/);
  fs.writeFileSync(file, JSON.stringify({ ...base, vault: { unattributed: { intake: 'not a user' } } }));
  assert.throws(() => loadConfig(), /vault\.unattributed\.intake is a portal user id/);
});

test("machineRunEnv per person: each person's own Claude and GitHub tokens, never another's; nobody's work on the configured person's", (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'host-ben-claude', kind: 'claude', value: A, owner: 'ben', share: 'owner' });
  v.add({ name: 'host-ben-github', kind: 'github', value: ghTok('b'), owner: 'ben', share: 'owner' });
  v.add({ name: 'host-lothsahn-claude', kind: 'claude', value: B, owner: 'lothsahn', share: 'owner' });
  v.add({ name: 'host-lothsahn-github', kind: 'github', value: ghTok('l'), owner: 'lothsahn', share: 'owner' });
  const ctx: VaultContext = { vault: v, payer: () => 'ben' };
  const cfg = { machines: { githubFromVault: true } };
  const m = { id: 'm3' };
  const loth = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const r1 = machineRunEnv(cfg, m, { role: 'workers', requestedBy: loth }, ctx);
  assert.deepEqual([r1.env.CLAUDE_CODE_OAUTH_TOKEN, r1.env.GH_TOKEN], [B, ghTok('l')], "lothsahn's request: his");
  const r2 = machineRunEnv(cfg, m, { role: 'workers', requestedBy: { userId: 'ben', displayName: 'Ben' } }, ctx);
  assert.deepEqual([r2.env.CLAUDE_CODE_OAUTH_TOKEN, r2.env.GH_TOKEN], [A, ghTok('b')], "Ben's request: his");
  const r3 = machineRunEnv(cfg, m, { role: 'workers' }, ctx);
  assert.deepEqual([r3.env.CLAUDE_CODE_OAUTH_TOKEN, r3.env.GH_TOKEN], [A, ghTok('b')], "no requester: the system payer's");
  const r4 = machineRunEnv(cfg, m, { role: 'workers', requestedBy: { userId: 'ben', displayName: 'Ben' }, tokenUser: 'lothsahn' }, ctx);
  assert.deepEqual([r4.env.CLAUDE_CODE_OAUTH_TOKEN, r4.env.GH_TOKEN], [B, ghTok('l')], "intake work billed to Ben runs on lothsahn's tokens");
  // Someone with no token of their own gets nobody else's: the run does not start (w1078: there is no machine account).
  assert.throws(() => machineRunEnv(cfg, m, { role: 'workers', requestedBy: { userId: 'mate', displayName: 'Mate' } }, ctx), (e: unknown) => e instanceof PoolHeldError && /mate has no Claude token in the vault/.test(e.message));
});

test('vault rename (w748): the same entry under a new name keeps its id, value, grants and pick; a taken or bad name is refused', (t) => {
  const { make } = setup(t);
  const v = make();
  const was = v.add({ name: 'host-ben-claude-1', kind: 'claude', value: A, owner: 'ben', share: 'owner', machines: ['m3'] });
  v.add({ name: 'vault-ben-2', kind: 'claude', value: B, owner: 'ben', share: 'owner' });
  assert.throws(() => v.rename('host-ben-claude-1', 'vault-ben-2'), /a vault entry named vault-ben-2 exists/);
  assert.throws(() => v.rename('host-ben-claude-1', 'Vault Ben'), /lower-case/);
  assert.throws(() => v.rename('nobody', 'vault-x'), /no vault entry named nobody/);
  const now = v.rename('host-ben-claude-1', 'vault-ben-1');
  assert.deepEqual([now.id, now.name, now.fingerprint, now.owner, now.machines, now.last4], [was.id, 'vault-ben-1', was.fingerprint, 'ben', ['m3'], A.slice(-4)]);
  assert.deepEqual(v.list().map((e) => e.name).sort(), ['vault-ben-1', 'vault-ben-2']);
  // the value still opens: a run on m3 gets it
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true }).claude?.token, A);
  // and it survives a reload from disk
  assert.deepEqual(make().list().map((e) => e.name).sort(), ['vault-ben-1', 'vault-ben-2']);
});

test('vaultCli put (w748): a vault-… name takes over the host-… entry holding the same token instead of adding it twice', (t) => {
  const { dir, data, keyFile } = setup(t);
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' } }));
  const env = { ...process.env, FFSB_CONFIG: cfgFile, FFF_VAULT_KEY_FILE: keyFile };
  const cli = (input: string | undefined, ...a: string[]) => spawnSync(process.execPath, ['server/vaultCli.ts', ...a], { env, encoding: 'utf8', input });
  const put = (name: string, value: string) => cli(`${value}\n`, 'put', '--name', name, '--kind', 'claude', '--owner', 'ben', '--share', 'owner', '--roles', 'workers,standing', '--machines', '*', '--stdin');
  assert.match(put('host-ben-claude-1', A).stdout, /^added: host-ben-claude-1/);
  const renamed = put('vault-ben-1', A);
  assert.equal(renamed.status, 0, renamed.stderr);
  assert.match(renamed.stdout, /^renamed: vault-ben-1 .*\(was host-ben-claude-1\)/);
  assert.deepEqual(cli(undefined, 'list', '--names').stdout.trim().split('\n'), ['vault-ben-1']);
  assert.match(put('vault-ben-1', A).stdout, /^unchanged: vault-ben-1/);
  // a different token under the new name is a new entry (the old one is the sync's to remove)
  assert.match(put('vault-ben-2', B).stdout, /^added: vault-ben-2/);
  // the old name never takes a vault-… entry's token, and a value is in the vault once
  assert.notEqual(put('host-ben-claude-9', A).status, 0);
  // the explicit command
  assert.match(cli(undefined, 'rename', 'vault-ben-2', 'vault-ben-3').stdout, /^renamed: vault-ben-3/);
  assert.notEqual(cli(undefined, 'rename', 'vault-ben-3', 'vault-ben-1').status, 0);
  const out = [renamed.stdout, renamed.stderr, cli(undefined, 'list').stdout].join('\n');
  assert.ok(!out.includes(A.slice(13, 40)) && !out.includes(B.slice(13, 40)), 'no token value on any output');
});

test('vaultCli export (w749): the manifest has no value; one value goes to a pipe for the FFBox host; a wrong key or an unknown name gives none', (t) => {
  const { dir, data, keyFile } = setup(t);
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' } }));
  const env = { ...process.env, FFSB_CONFIG: cfgFile, FFF_VAULT_KEY_FILE: keyFile, FFF_TEST_NOROOT: '1' };
  const cli = (input: string | undefined, ...a: string[]) => spawnSync(process.execPath, ['server/vaultCli.ts', ...a], { env, encoding: 'utf8', input });
  const add = (name: string, value: string, ...more: string[]) => cli(`${value}\n`, 'add', '--name', name, '--stdin', ...more);
  assert.equal(add('vault-ben-2', A, '--kind', 'claude', '--owner', 'ben').status, 0);
  assert.equal(add('max-discord', 'sekrit-discord-token-value', '--kind', 'env', '--env', 'FFDISCORD_APP_TOKEN', '--share', 'anyone', '--machines', 'lothdesktop', '--roles', 'workers').status, 0);
  // the manifest: one tab-separated line per entry, grants and fingerprint and last four characters, never the value
  const manifest = cli(undefined, 'export', '--manifest');
  assert.equal(manifest.status, 0, manifest.stderr);
  const lines = manifest.stdout.trim().split('\n').map((l) => l.split('\t'));
  assert.deepEqual(lines[0], ['vault-ben-2', 'claude', '-', 'ben', 'owner', 'workers,standing', '*', fingerprintOf(A), A.slice(-4), '0']);
  assert.deepEqual(lines[1], ['max-discord', 'env', 'FFDISCORD_APP_TOKEN', '-', 'anyone', 'workers', 'lothdesktop', fingerprintOf('sekrit-discord-token-value'), 'alue', '0']);
  assert.ok(!manifest.stdout.includes(A.slice(13, 40)) && !manifest.stdout.includes('sekrit-discord'), 'no value in the manifest');
  // one value, to a pipe (spawnSync's stdout is one), exactly once, with a newline
  const one = cli(undefined, 'export', 'vault-ben-2');
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.stdout, `${A}\n`);
  assert.equal(fingerprintOf(one.stdout.trim()), lines[0][7], 'the fingerprint the host checks the copy against');
  // an unknown name, no name, and root-only (the test env lifts it; without it a non-root caller is refused)
  const none = cli(undefined, 'export', 'vault-nobody-1');
  assert.notEqual(none.status, 0);
  assert.ok(none.stdout === '' && !none.stderr.includes(A.slice(13, 40)));
  assert.notEqual(cli(undefined, 'export').status, 0);
  if (process.getuid && process.getuid() !== 0) {
    const refused = spawnSync(process.execPath, ['server/vaultCli.ts', 'export', 'vault-ben-2'], { env: { ...env, FFF_TEST_NOROOT: '' }, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /root only/);
    assert.equal(refused.stdout, '');
  }
  // a vault sealed with another key opens nothing: the name is refused, no bytes of a value
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const wrong = cli(undefined, 'export', 'vault-ben-2');
  assert.notEqual(wrong.status, 0);
  assert.equal(wrong.stdout, '');
  assert.match(wrong.stderr, /cannot be opened with the vault key/);
});

test('vaultCli antigravity (w9697): put, rename agy-ben -> vault-ben-4, list (shows type gemini and share), export --manifest and export', (t) => {
  const { dir, data, keyFile } = setup(t);
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' }, orchestrator: { agySignIn: 'vault:vault-ben-4' } }));
  const env = { ...process.env, FFSB_CONFIG: cfgFile, FFF_VAULT_KEY_FILE: keyFile, FFF_TEST_NOROOT: '1' };
  const cli = (input: string | undefined, ...a: string[]) => spawnSync(process.execPath, ['server/vaultCli.ts', ...a], { env, encoding: 'utf8', input });
  const secret = 'refresh-secret-value-for-w9697-test';
  const bundle = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/antigravity-oauth-token': Buffer.from(JSON.stringify({ refresh_token: secret })).toString('base64') } });
  const put1 = cli(`${bundle}\n`, 'put', '--name', 'agy-ben', '--kind', 'antigravity', '--owner', 'ben', '--share', 'anyone', '--roles', 'workers,standing', '--machines', '*', '--stdin');
  assert.equal(put1.status, 0, put1.stderr);
  assert.match(put1.stdout, /^added: agy-ben/);
  const ren = cli(undefined, 'rename', 'agy-ben', 'vault-ben-4');
  assert.equal(ren.status, 0, ren.stderr);
  assert.match(ren.stdout, /^renamed: vault-ben-4/);
  const put2 = cli(`${bundle}\n`, 'put', '--name', 'vault-ben-4', '--kind', 'antigravity', '--owner', 'ben', '--share', 'anyone', '--roles', 'workers,standing', '--machines', '*', '--stdin');
  assert.equal(put2.status, 0, put2.stderr);
  assert.match(put2.stdout, /^unchanged: vault-ben-4/);
  const listed = cli(undefined, 'list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /vault-ben-4\s+…[0-9a-f]{4}\s+type gemini\s+shared with anyone\s+coordinators/);
  assert.ok(!listed.stdout.includes(secret) && !listed.stdout.includes('"files"'), 'no bundle content on list');
  const manifest = cli(undefined, 'export', '--manifest');
  assert.equal(manifest.status, 0, manifest.stderr);
  const fp = fingerprintOf(bundle);
  assert.deepEqual(manifest.stdout.trim().split('\t'), ['vault-ben-4', 'antigravity', '-', 'ben', 'anyone', 'workers,standing', '*', fp, fp.slice(-4), '0']);
  const exported = cli(undefined, 'export', 'vault-ben-4');
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(exported.stdout, `${bundle}\n`);
});

test('Vault.reveal (w749) has one caller: the root-only CLI export, never a route, a tool or the portal itself', () => {
  const reveals = (file: string) => /\.reveal\(/.test(fs.readFileSync(file, 'utf8'));
  const callers = fs
    .readdirSync('server')
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .filter((f) => reveals(path.join('server', f)));
  assert.deepEqual(callers, ['vaultCli.ts']);
  const web = fs.readdirSync('web/src', { recursive: true }).filter((f): f is string => typeof f === 'string' && /\.tsx?$/.test(f));
  assert.ok(web.length > 0 && !web.some((f) => reveals(path.join('web/src', f))), 'the web app never reveals');
});

test('vault email (w785): recorded with the token, absent when not given, set or cleared after the token was added; never for a non-Claude entry, never invented', (t) => {
  const { make } = setup(t);
  const v = make();
  // with an email at add time
  const a = v.add({ name: 'vault-ben-1', kind: 'claude', value: A, owner: 'ben', email: ' Ben@Example.com ' });
  assert.equal(a.email, 'Ben@Example.com', 'trimmed, kept as typed');
  // none given: no email at all (not an empty string, not a guess)
  const b = v.add({ name: 'vault-ben-2', kind: 'claude', value: B, owner: 'ben' });
  assert.equal('email' in b, false);
  assert.equal(v.claudeTokens().find((x) => x.label.startsWith('vault-ben-2'))?.email, undefined);
  // set after the token was added: no token re-entered, same id and fingerprint
  const set = v.update('vault-ben-2', { email: 'ben.two@example.com' });
  assert.deepEqual([set.id, set.fingerprint, set.email], [b.id, b.fingerprint, 'ben.two@example.com']);
  assert.equal(v.claudeTokens().find((x) => x.label.startsWith('vault-ben-2'))?.email, 'ben.two@example.com');
  // other changes keep it; a rotation keeps it (it is the same account)
  v.update('vault-ben-2', { machines: ['m3'] });
  assert.equal(v.list().find((e) => e.name === 'vault-ben-2')?.email, 'ben.two@example.com');
  // it survives a reload from disk, and the value still opens
  assert.equal(make().list().find((e) => e.name === 'vault-ben-1')?.email, 'Ben@Example.com');
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers', userId: 'ben' }, { claude: true }).claude?.token !== undefined, true);
  // clearing
  assert.equal('email' in v.update('vault-ben-2', { email: '' }), false);
  // not an address, too long, or not for this kind
  for (const bad of ['ben', 'ben@', '@example.com', 'a b@example.com', 'a@b', `${'x'.repeat(120)}@example.com`]) assert.throws(() => v.update('vault-ben-1', { email: bad }), /email is one address/, bad);
  v.add({ name: 'gh', kind: 'github', value: GH, share: 'anyone' });
  assert.throws(() => v.update('gh', { email: 'ben@example.com' }), /only for a Claude token/);
  assert.throws(() => v.add({ name: 'gh2', kind: 'github', value: `${GH}x`, share: 'anyone', email: 'ben@example.com' }), /only for a Claude token|github token/);
  // the token never shows in what lists the entries
  assert.ok(!JSON.stringify(v.list()).includes(A.slice(13, 40)));
});

test('vaultCli email (w785): add --email, grant --email after the fact, put never wipes it and sets it when given; list shows it, no token value', (t) => {
  const { dir, data, keyFile } = setup(t);
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' } }));
  const env = { ...process.env, FFSB_CONFIG: cfgFile, FFF_VAULT_KEY_FILE: keyFile };
  const cli = (input: string | undefined, ...a: string[]) => spawnSync(process.execPath, ['server/vaultCli.ts', ...a], { env, encoding: 'utf8', input });
  const put = (name: string, value: string, ...more: string[]) => cli(`${value}\n`, 'put', '--name', name, '--kind', 'claude', '--owner', 'ben', '--share', 'owner', '--roles', 'workers,standing', '--machines', '*', '--stdin', ...more);
  // added with an email
  const added = cli(`${A}\n`, 'add', '--name', 'vault-ben-1', '--kind', 'claude', '--owner', 'ben', '--email', 'ben@example.com', '--stdin');
  assert.equal(added.status, 0, added.stderr);
  assert.match(cli(undefined, 'list').stdout, /vault-ben-1 .*ben@example\.com/);
  // the host's sync (put, no --email) leaves it alone, also when the token is rotated
  assert.match(put('vault-ben-1', A).stdout, /^unchanged: vault-ben-1/);
  assert.match(cli(undefined, 'list').stdout, /ben@example\.com/);
  // added with none: nothing shown; set after the token was added, without re-entering it
  assert.equal(put('vault-ben-2', B).status, 0);
  assert.doesNotMatch(cli(undefined, 'list').stdout.split('\n').find((l) => l.startsWith('vault-ben-2')) ?? '', /@/);
  const set = cli(undefined, 'grant', 'vault-ben-2', '--email', 'two@example.com');
  assert.equal(set.status, 0, set.stderr);
  assert.match(cli(undefined, 'list').stdout, /vault-ben-2 .*two@example\.com/);
  // put with --email changes it too; a bad one is refused and changes nothing
  assert.match(put('vault-ben-2', B, '--email', 'new@example.com').stdout, /^regranted: vault-ben-2 .*new@example\.com/);
  assert.notEqual(cli(undefined, 'grant', 'vault-ben-2', '--email', 'nope').status, 0);
  assert.match(cli(undefined, 'list').stdout, /new@example\.com/);
  // cleared
  assert.equal(cli(undefined, 'grant', 'vault-ben-2', '--email', '').status, 0);
  assert.doesNotMatch(cli(undefined, 'list').stdout.split('\n').find((l) => l.startsWith('vault-ben-2')) ?? '', /@/);
  const all = [added.stdout, added.stderr, set.stdout, cli(undefined, 'list').stdout].join('\n');
  assert.ok(!all.includes(A.slice(13, 40)) && !all.includes(B.slice(13, 40)), 'no token value on any output');
});

test('w5430: ghLoginCredentialEnv clears github.com helpers and asks gh, after the entries already there', () => {
  assert.deepEqual(ghLoginCredentialEnv({ GIT_CONFIG_COUNT: '2' }), {
    GIT_CONFIG_KEY_2: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_2: '',
    GIT_CONFIG_KEY_3: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_3: GH_LOGIN_HELPER,
    GIT_CONFIG_COUNT: '4',
  });
  assert.equal(GH_LOGIN_HELPER, '!gh auth git-credential');
  assert.equal(ghLoginCredentialEnv({}).GIT_CONFIG_COUNT, '2');
});

test('vault: the Steam build account reaches no run, only releaseSecrets for the daemon (w5551)', (t) => {
  const { make } = setup(t);
  const v = make();
  const PW = 'steam-password-value-1234';
  v.add({ name: 'steam', kind: 'env', env: 'FFSTEAM_PASSWORD', value: PW, share: 'anyone', roles: ['workers'], machines: ['beast', 'lothdesktop'] });
  v.add({ name: 'max', kind: 'env', env: 'FFDISCORD_APP_TOKEN', value: DISCORD, share: 'anyone', machines: ['beast'] });
  for (const role of ['workers', 'standing', 'orchestrator', 'ops'] as const) {
    const env = v.forRun({ machineId: 'beast', role }, { claude: false, github: true }).env;
    assert.equal(env.FFSTEAM_PASSWORD, undefined, `${role} gets no Steam password`);
  }
  assert.equal(v.forRun({ machineId: 'beast', role: 'workers' }, { claude: false }).env.FFDISCORD_APP_TOKEN, DISCORD, 'other env entries still reach workers');
  assert.deepEqual(v.releaseSecrets('beast'), { env: { FFSTEAM_PASSWORD: PW }, problems: [] });
  assert.deepEqual(v.releaseSecrets('m3').env, {}, 'only on the machines it is granted to');
  v.add({ name: 'steam2', kind: 'env', env: 'FFSTEAM_GUARD_SECRET', value: 'guard-secret-5678', share: 'anyone', roles: ['releases'], machines: ['m3'] });
  assert.deepEqual(v.releaseSecrets('m3').env, { FFSTEAM_GUARD_SECRET: 'guard-secret-5678' });
  assert.equal(v.forRun({ machineId: 'm3', role: 'workers' }, { claude: false }).env.FFSTEAM_GUARD_SECRET, undefined);
});

test("w5506: the key systemd opened (OpenFile=) is read from its descriptor, closed, and its variables leave the environment", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-fd-'));
  const file = path.join(dir, 'vault.key');
  fs.writeFileSync(file, newKeyText(), { mode: 0o600 });
  const real = fs.openSync(file, 'r');
  const closed: number[] = [];
  // fd 4 (the second name) stands for the real descriptor.
  const fsx = {
    // Windows has no file modes (every file reads as 0o666): the key stands as systemd's 0600 file there (w5810).
    fstatSync: (fd: number) => {
      const s = fs.fstatSync(fd === 4 ? real : -1);
      if (process.platform === 'win32') s.mode = (s.mode & ~0o777) | 0o600;
      return s;
    },
    readFileSync: (fd: number, enc: 'utf8') => fs.readFileSync(fd === 4 ? real : -1, enc),
    closeSync: (fd: number) => closed.push(fd),
  } as unknown as Parameters<typeof takeOpenedKey>[1] extends infer O ? NonNullable<O extends { fsx?: infer F } ? F : never> : never;
  const env: NodeJS.ProcessEnv = { LISTEN_FDS: '2', LISTEN_PID: '77', LISTEN_FDNAMES: 'other:fff-vault-key', LISTEN_PIDFDID: '9', KEEP: '1' };
  const got = takeOpenedKey(env, { pid: 77, platform: 'linux', fsx });
  assert.equal(got?.key?.length, 32);
  assert.doesNotMatch(got?.file ?? '', /\//, 'names the descriptor, not a path');
  assert.deepEqual(closed, [4]);
  assert.deepEqual(env, { KEEP: '1' });
  // Another process's descriptors, or none named for the key: nothing read, the variables still gone.
  const other: NodeJS.ProcessEnv = { LISTEN_FDS: '1', LISTEN_PID: '78', LISTEN_FDNAMES: 'fff-vault-key' };
  assert.equal(takeOpenedKey(other, { pid: 77, platform: 'linux', fsx }), undefined);
  assert.deepEqual(other, {});
  assert.equal(takeOpenedKey({}, { pid: 77, platform: 'linux', fsx }), undefined);
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o644);
    assert.match(takeOpenedKey({ LISTEN_FDS: '2', LISTEN_PID: '77', LISTEN_FDNAMES: 'x:fff-vault-key' }, { pid: 77, platform: 'linux', fsx })?.why ?? '', /readable by other users/);
  }
  fs.closeSync(real);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w9741: vault remove records a tombstone cleared on re-add or rename; vaultCli export --deleted lists tombstones and put preserves disabled', (t) => {
  const { dir, data, keyFile, make } = setup(t);
  const v = make();
  const A = 'sk-ant-oat01-' + 'a'.repeat(50);
  const B = 'github_pat_' + 'b'.repeat(40);
  const metaA = v.add({ name: 'vault-ben-1', kind: 'claude', owner: 'ben', value: A });
  const metaB = v.add({ name: 'ff-factory-ben-github', kind: 'github', owner: 'ben', value: B, disabled: true });
  assert.equal(metaB.disabled, true, 'add supports disabled: true');
  assert.deepEqual(v.deleted(), {});

  // Removing records tombstones (metadata + fingerprint only, never the value).
  v.remove('ff-factory-ben-github');
  const del1 = v.deleted();
  assert.equal(del1['ff-factory-ben-github']?.fingerprint, metaB.fingerprint);
  assert.equal(del1['ff-factory-ben-github']?.kind, 'github');
  assert.equal(del1['ff-factory-ben-github']?.owner, 'ben');
  assert.ok(del1['ff-factory-ben-github']?.at);

  // Re-adding the same name clears its tombstone.
  v.add({ name: 'ff-factory-ben-github', kind: 'github', owner: 'ben', value: B });
  assert.deepEqual(v.deleted(), {});

  // Renaming into a tombstoned name also clears the tombstone.
  v.remove('ff-factory-ben-github');
  assert.ok(v.deleted()['ff-factory-ben-github']);
  v.rename('vault-ben-1', 'ff-factory-ben-github');
  assert.deepEqual(v.deleted(), {});
  v.rename('ff-factory-ben-github', 'vault-ben-1');

  // CLI: export --deleted lists tombstones; put preserves disabled without --enable and honours --disable / --enable.
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' } }));
  const env = { ...process.env, FFSB_CONFIG: cfgFile, FFF_VAULT_KEY_FILE: keyFile, FFF_TEST_NOROOT: '1' };
  const cli = (input: string | undefined, ...a: string[]) => spawnSync(process.execPath, ['server/vaultCli.ts', ...a], { env, encoding: 'utf8', input });

  // Disable vault-ben-1, then run put without --enable/--disable: must stay disabled!
  assert.equal(cli(undefined, 'grant', 'vault-ben-1', '--disable').status, 0);
  const putStay = cli(`${A}\n`, 'put', '--name', 'vault-ben-1', '--kind', 'claude', '--owner', 'ben', '--share', 'owner', '--roles', 'workers,standing', '--machines', '*', '--stdin');
  assert.equal(putStay.status, 0, putStay.stderr);
  assert.match(putStay.stdout, /^unchanged: vault-ben-1 .* \(DISABLED\)/);
  assert.equal(v.list().find((e) => e.name === 'vault-ben-1')?.disabled, true);

  // put --enable explicitly re-enables it; put --disable creates a new entry disabled.
  const putEn = cli(`${A}\n`, 'put', '--name', 'vault-ben-1', '--kind', 'claude', '--owner', 'ben', '--share', 'owner', '--roles', 'workers,standing', '--machines', '*', '--enable', '--stdin');
  assert.equal(putEn.status, 0, putEn.stderr);
  assert.match(putEn.stdout, /^regranted: vault-ben-1/);
  assert.equal(v.list().find((e) => e.name === 'vault-ben-1')?.disabled, undefined);

  const putNewDis = cli(`${B}\n`, 'put', '--name', 'ff-factory-ben-github', '--kind', 'github', '--owner', 'ben', '--share', 'owner', '--roles', 'workers,standing', '--machines', '*', '--disable', '--stdin');
  assert.equal(putNewDis.status, 0, putNewDis.stderr);
  assert.match(putNewDis.stdout, /^added: ff-factory-ben-github .* \(DISABLED\)/);
  assert.equal(v.list().find((e) => e.name === 'ff-factory-ben-github')?.disabled, true);

  // Remove ff-factory-ben-github and check export --deleted.
  assert.equal(cli(undefined, 'remove', 'ff-factory-ben-github').status, 0);
  const expDel = cli(undefined, 'export', '--deleted');
  assert.equal(expDel.status, 0, expDel.stderr);
  const cols = expDel.stdout.trim().split('\t');
  assert.equal(cols.length, 5);
  assert.equal(cols[0], 'ff-factory-ben-github');
  assert.equal(cols[1], 'github');
  assert.equal(cols[2], 'ben');
  assert.equal(cols[3], metaB.fingerprint);
  assert.ok(!expDel.stdout.includes(B.slice(11, 35)), 'export --deleted never leaks a value');
  assert.equal(metaA.fingerprint.length, 12);

  // Release lane proof (w9741): lothsahn-steam restored from people/lothsahn/extras/lothsahn-steam/ via `vault put`
  // keeps its env FFSTEAM_PASSWORD, owner lothsahn, share anyone, roles releases, and still resolves via releaseSecrets.
  const STEAM_PW = 'steam-release-pw-9741';
  const putSteam = cli(`${STEAM_PW}\n`, 'put', '--name', 'lothsahn-steam', '--kind', 'env', '--env', 'FFSTEAM_PASSWORD', '--owner', 'lothsahn', '--share', 'anyone', '--roles', 'releases', '--machines', 'beast,lothdesktop', '--stdin');
  assert.equal(putSteam.status, 0, putSteam.stderr);
  assert.deepEqual(v.releaseSecrets('beast'), { env: { FFSTEAM_PASSWORD: STEAM_PW }, problems: [] });
  assert.deepEqual(v.releaseSecrets('lothdesktop'), { env: { FFSTEAM_PASSWORD: STEAM_PW }, problems: [] });
  assert.deepEqual(v.releaseSecrets('m3').env, {}, 'only on granted release machines');
  assert.equal(v.forRun({ machineId: 'beast', role: 'workers', userId: 'lothsahn' }, { claude: false }).env.FFSTEAM_PASSWORD, undefined, 'kept out of worker runs');

  // Antigravity rename (w9741): vault-ben-2 -> vault-ben-gemini-1 repoints config.json orchestrator.agySignIn
  // (both via explicit `vault rename` and via `vault put` fingerprint-rename) while preserving id and fingerprint.
  const bundle = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/antigravity-oauth-token': Buffer.from('token-9741').toString('base64') } });
  const putAgy = cli(`${bundle}\n`, 'put', '--name', 'vault-ben-2', '--kind', 'antigravity', '--owner', 'ben', '--share', 'anyone', '--roles', 'workers,standing', '--machines', '*', '--stdin');
  assert.equal(putAgy.status, 0, putAgy.stderr);
  const beforeId = v.list().find((e) => e.name === 'vault-ben-2')?.id;
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' }, orchestrator: { agySignIn: 'vault-ben-2' } }));
  const putRename = cli(`${bundle}\n`, 'put', '--name', 'vault-ben-gemini-1', '--kind', 'antigravity', '--owner', 'ben', '--share', 'anyone', '--roles', 'workers,standing', '--machines', '*', '--stdin');
  assert.equal(putRename.status, 0, putRename.stderr);
  assert.match(putRename.stdout, /^renamed: vault-ben-gemini-1 .*\(was vault-ben-2\) \(orchestrator\.agySignIn -> vault-ben-gemini-1\)/);
  assert.equal(v.list().find((e) => e.name === 'vault-ben-gemini-1')?.id, beforeId, 'id preserved across rename');
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).orchestrator.agySignIn, 'vault-ben-gemini-1');
  // Explicit `vault rename` also repoints orchestrator.agySignIn (preserving "vault:" prefix when used).
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sb'), repo: { url: 'https://example.test/g.git', basePath: path.join(dir, 'base') }, unity: { editorPath: 'x' }, orchestrator: { agySignIn: 'vault:vault-ben-gemini-1' } }));
  const explicitRename = cli(undefined, 'rename', 'vault-ben-gemini-1', 'vault-ben-gemini-2');
  assert.equal(explicitRename.status, 0, explicitRename.stderr);
  assert.match(explicitRename.stdout, /\(orchestrator\.agySignIn -> vault:vault-ben-gemini-2\)/);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).orchestrator.agySignIn, 'vault:vault-ben-gemini-2');
});
