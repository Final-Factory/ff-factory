import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PoolHeldError, SUBSCRIPTION_KINDS, Vault, newKeyText, parseAgyPin, poolPeopleFrom, setVaultContext, withPool, type VaultContext } from './vault.ts';
import { agySessionEnv, coordinatorAgyEnv } from './secrets.ts';
import { setAppConfig } from './appConfig.ts';
import { poolLimits } from './tokenPool.ts';
import type { Config } from './config.ts';

/**
 * w9028 (lothsahn: "let's store both within the same vault and not have separate vaults ... change the storage so all
 * subscriptions are stored in the same way"; "We can leave all orchestrators on Ben's neon for now"): Claude tokens and
 * Antigravity CLI sign-ins are entries of one vault.json, one shape, one key, listed in their owner's pool; the live config
 * (orchestrator.agySignIn "agy-ben") reads on unchanged, and the pin takes claudeAccounts' "vault:" and "pool:" forms.
 * Fake secrets are built at run time so no scanner mistakes them for real ones.
 */

const claudeTok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
const bundle = (c: string) => JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/antigravity-oauth-token': Buffer.from(`{"refresh":"${c.repeat(20)}"}`).toString('base64') } });
const GH = ['ghp', '_', 'g'.repeat(36)].join('');

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-subs-'));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const file = path.join(dir, 'vault.json');
  const make = () => new Vault({ file, key: () => ({ file: keyFile }) });
  t.after(() => {
    setVaultContext(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file, make };
}

/** The live portal's subscriptions as the orchestrator read them on 2026-12-12 (GET /api/vault): Ben's two Claude tokens, lothsahn's, and agy-ben shared with anyone. */
function seedLive(v: Vault) {
  v.add({ name: 'vault-ben-1', kind: 'claude', value: claudeTok('a'), owner: 'ben', share: 'owner' });
  v.add({ name: 'agy-ben', kind: 'antigravity', value: bundle('n'), owner: 'ben', share: 'anyone' });
  v.add({ name: 'vault-ben-3', kind: 'claude', value: claudeTok('b'), owner: 'ben', share: 'owner' });
  v.add({ name: 'vault-lothsahn-1', kind: 'claude', value: claudeTok('c'), owner: 'lothsahn', share: 'owner' });
  v.add({ name: 'vault-ben-github', kind: 'github', value: GH, owner: 'ben', share: 'owner' });
}

test('w9028: Claude tokens and Antigravity sign-ins are entries of the one vault file, in one shape, sealed alike', (t) => {
  const { file, make } = setup(t);
  seedLive(make());
  const raw = fs.readFileSync(file, 'utf8');
  // nothing in the clear: neither the Claude token nor the sign-in's files
  assert.ok(!raw.includes(claudeTok('a')) && !raw.includes('n'.repeat(20)) && !raw.includes(Buffer.from(`{"refresh":"${'n'.repeat(20)}"}`).toString('base64')));
  const entries = (JSON.parse(raw) as { entries: Record<string, unknown>[] }).entries;
  const claude = entries.find((e) => e.name === 'vault-ben-1')!;
  const agy = entries.find((e) => e.name === 'agy-ben')!;
  // the same fields, the same seal, the same key: no second store and no parallel shape
  assert.deepEqual(Object.keys(agy).sort(), Object.keys(claude).sort());
  assert.deepEqual(Object.keys(agy.sealed as object).sort(), ['ct', 'iv', 'tag']);
  assert.equal(agy.keyId, claude.keyId);
  // no other file in the data folder holds either (the vault key sits beside it here, as /etc/fff/vault.key does live)
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => !/^vault\.(json|key)$/.test(f) && !f.startsWith('.')), []);
  assert.deepEqual([...SUBSCRIPTION_KINDS], ['claude', 'antigravity']);
});

test("w9028: a person's pool lists their Claude tokens and their Antigravity sign-ins together; others are left out", (t) => {
  const { make } = setup(t);
  const v = make();
  seedLive(v);
  v.add({ name: 'agy-nobody', kind: 'antigravity', value: bundle('x'), share: 'anyone' });
  v.add({ name: 'agy-old', kind: 'antigravity', value: bundle('o'), owner: 'lothsahn', share: 'owner' });
  v.update('agy-old', { disabled: true });
  const subs = v.subscriptions();
  assert.deepEqual([...subs.keys()].sort(), ['ben', 'lothsahn']);
  // Claude first, then Antigravity, each oldest first; the GitHub token is no subscription
  assert.deepEqual(subs.get('ben')!.map((e) => `${e.kind}:${e.name}`), ['claude:vault-ben-1', 'claude:vault-ben-3', 'antigravity:agy-ben']);
  // a disabled sign-in and one with no owner are in no pool
  assert.deepEqual(subs.get('lothsahn')!.map((e) => e.name), ['vault-lothsahn-1']);
  // metadata only: no value travels with it
  assert.ok(!JSON.stringify([...subs.values()]).includes(claudeTok('a')));
  assert.ok(!JSON.stringify([...subs.values()]).includes('"files"'));
});

test('w9028: a vault.json written before w9028 reads on unchanged: nothing to migrate, nothing rewritten, every subscription opens', (t) => {
  const { file, make } = setup(t);
  seedLive(make());
  const before = fs.readFileSync(file);
  const mtime = fs.statSync(file).mtimeMs;
  // a new portal process (the deploy) opens the same file with the same key
  const v = make();
  assert.equal(v.status().key, 'loaded');
  assert.deepEqual(v.list().map((e) => e.name).sort(), ['agy-ben', 'vault-ben-1', 'vault-ben-3', 'vault-ben-github', 'vault-lothsahn-1']);
  assert.equal(v.claudeTokens().length, 3);
  assert.equal(v.agyByName('agy-ben')!.token, bundle('n'));
  assert.equal(v.agyForPin('agy-ben')!.token, bundle('n'));
  assert.deepEqual(v.subscriptions().get('ben')!.map((e) => e.name), ['vault-ben-1', 'vault-ben-3', 'agy-ben']);
  // reading it changed no byte: an older portal (a rollback) reads the same file
  assert.ok(fs.readFileSync(file).equals(before));
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  // the sign-in keeps its share: other people's agy runs that fell back to it (agyFor) still get it
  assert.equal(v.agyFor('lothsahn')!.entry.name, 'agy-ben');
});

test('w9028: orchestrator.agySignIn reads "vault:<name>", "pool:<login>" and the bare name alike', (t) => {
  const { make } = setup(t);
  const v = make();
  seedLive(v);
  assert.deepEqual(parseAgyPin('agy-ben'), { name: 'agy-ben' });
  assert.deepEqual(parseAgyPin(' vault:agy-ben '), { name: 'agy-ben' });
  assert.deepEqual(parseAgyPin('pool:ben'), { pool: 'ben' });
  for (const bad of ['', 'vault:', 'pool:', 'pool:a b', 'vault:../x', 'Agy Ben']) assert.equal(parseAgyPin(bad), undefined, bad);
  for (const pin of ['agy-ben', 'vault:agy-ben', 'pool:ben', 'pool:Ben']) assert.equal(v.agyForPin(pin)?.entry.name, 'agy-ben', pin);
  // a pool is the person's own: lothsahn's pool holds no sign-in, and Ben's shared one is not borrowed by the pin
  assert.equal(v.agyForPin('pool:lothsahn'), undefined);
  assert.equal(v.agyForPin('vault:vault-ben-1'), undefined, 'a Claude entry is no Antigravity sign-in');
  assert.equal(v.agyForPin('agy-nobody'), undefined);
  // a second sign-in of Ben's: pool:ben keeps the oldest, the one coordinators ran on
  v.add({ name: 'agy-ben-2', kind: 'antigravity', value: bundle('m'), owner: 'ben', share: 'owner' });
  assert.equal(v.agyForPin('pool:ben')!.entry.name, 'agy-ben');
  assert.equal(v.agyForPin('vault:agy-ben-2')!.entry.name, 'agy-ben-2');
});

test("w9028: every coordinator stays on Ben's Neon: the live pin, and its new forms, give the same sign-in", (t) => {
  const { make } = setup(t);
  const v = make();
  seedLive(v);
  const ctx: VaultContext = { vault: v, payer: () => 'ben', onProblem: () => {}, onGithubMissing: () => {}, limits: () => poolLimits(undefined), agyPath: () => '/opt/agy' };
  setVaultContext(ctx);
  for (const signIn of ['agy-ben', 'vault:agy-ben', 'pool:ben']) {
    const got = coordinatorAgyEnv({ model: 'gemini-4-neon', signIn, payer: 'lothsahn', home: '/tmp/h' }, ctx);
    assert.equal(got.env.FF_AGY_BUNDLE, bundle('n'), signIn);
    assert.equal(got.env.FF_AGY_MODEL, 'gemini-4-neon');
    assert.match(got.account, /^Antigravity sign-in agy-ben \(ben's Google account/);
    // the account line names the entry, never its value
    assert.ok(!got.account.includes('"files"'));
  }
  assert.throws(() => coordinatorAgyEnv({ model: 'gemini-4-neon', signIn: 'pool:lothsahn', home: '/tmp/h' }, ctx), /no usable Antigravity sign-in for pool:lothsahn/);
});

test('w9491: a sign-in the weekly cap holds is refused at every agy start, and only that one', (t) => {
  const { make } = setup(t);
  const v = make();
  seedLive(v);
  const why = "agy-ben: Gemini held for its owner's own use: at or over the portal's 80% cap (w9491)";
  const ctx: VaultContext = { vault: v, payer: () => 'ben', onProblem: () => {}, onGithubMissing: () => {}, limits: () => poolLimits(undefined), agyPath: () => '/opt/agy', agyHeld: (n) => (n === 'agy-ben' ? { why, until: '2026-12-20T00:00:00.000Z' } : undefined) };
  setVaultContext(ctx);
  // a coordinator: PoolHeldError, which its caller answers on Claude
  assert.throws(() => coordinatorAgyEnv({ model: 'gemini-4-neon', signIn: 'agy-ben', home: '/tmp/h' }, ctx), (e: unknown) => e instanceof PoolHeldError && /80% cap/.test((e as Error).message));
  // a worker or standing agent: waits until the weekly reset
  assert.throws(() => agySessionEnv('ben', 'w1 (test)', ctx, false), (e: unknown) => e instanceof PoolHeldError && (e as PoolHeldError).next === '2026-12-20T00:00:00.000Z');
  // with no hold the same start goes ahead
  const free: VaultContext = { ...ctx, agyHeld: () => undefined };
  assert.equal(coordinatorAgyEnv({ model: 'gemini-4-neon', signIn: 'agy-ben', home: '/tmp/h' }, free).env.FF_AGY_MODEL, 'gemini-4-neon');
});

test('w9028: set_app_config takes orchestrator.agySignIn in the pin forms and refuses anything else', (t) => {
  const { dir } = setup(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}');
  const cfg = { orchestrator: {} } as unknown as Config;
  for (const pin of ['agy-ben', 'vault:agy-ben', 'pool:ben']) {
    setAppConfig(file, cfg, 'orchestrator.agySignIn', pin);
    assert.equal(cfg.orchestrator.agySignIn, pin);
  }
  for (const bad of ['pool:', 'vault:', 'agy ben', 'pool:x/y']) assert.throws(() => setAppConfig(file, cfg, 'orchestrator.agySignIn', bad), /orchestrator\.agySignIn names a vault Antigravity sign-in/, bad);
});

test('w10803: Google-only (antigravity) owners appear in poolPeopleFrom and pass hasPool / withPool', (t) => {
  const { make } = setup(t);
  const v = make();
  v.add({ name: 'vault-ben-1', kind: 'claude', value: claudeTok('a'), owner: 'ben', share: 'owner' });
  v.add({ name: 'agy-google-only', kind: 'antigravity', value: bundle('g'), owner: 'googleonly', share: 'owner' });
  v.add({ name: 'agy-disabled', kind: 'antigravity', value: bundle('d'), owner: 'disableduser', share: 'owner' });
  v.update('agy-disabled', { disabled: true });
  v.add({ name: 'gh-only', kind: 'github', value: GH, owner: 'ghuser', share: 'owner' });

  const people = [
    { userId: 'ben', displayName: 'Ben' },
    { userId: 'googleonly', displayName: 'Google Only' },
    { userId: 'disableduser', displayName: 'Disabled User' },
    { userId: 'ghuser', displayName: 'GH User' },
    { userId: 'cassidy', displayName: 'Cassidy' },
  ];
  const listed = poolPeopleFrom(v.list(), people);
  assert.deepEqual(
    listed.map((p) => [p.userId, p.hasPool]),
    [
      ['ben', true],
      ['googleonly', true],
      ['disableduser', false],
      ['ghuser', false],
      ['cassidy', false],
    ],
  );

  assert.equal(v.hasClaudeFor('googleonly'), false);
  assert.equal(v.hasAgyFor('googleonly'), true);
  assert.equal(v.hasAgyFor('disableduser'), false);
  assert.equal(v.hasAgyFor('cassidy'), false);

  const hasPool = (u: string) => v.hasClaudeFor(u) || v.hasAgyFor(u);
  const ids = people.map((p) => p.userId);
  assert.deepEqual(withPool({}, 'cassidy', 'googleonly', ids, hasPool), { cassidy: 'googleonly' });
  assert.throws(() => withPool({}, 'cassidy', 'disableduser', ids, hasPool), /disableduser has no Claude or Google pool/);
  assert.throws(() => withPool({}, 'cassidy', 'ghuser', ids, hasPool), /ghuser has no Claude or Google pool/);
});
