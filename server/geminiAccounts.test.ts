import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault, newKeyText, valueProblem, vaultStatusLine, eligible, VAULT_KINDS, type KeySource } from './vault.ts';
import { GEMINI_PROBE_EVERY_MS, GEMINI_PROBE_MODEL, GeminiAccounts, errorOf, quotaOf, type GeminiFetch } from './geminiAccounts.ts';

/** Gemini credentials in the vault (w8013, docs/vault.md section 15). Fake keys are built at run time so no scanner flags them. */

const geminiKey = (c: string) => ['AI', 'za', c.repeat(35)].join('');
const claudeTok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
const K1 = geminiKey('k');
const K2 = geminiKey('m');
const CL = claudeTok('a');

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-gemini-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const v = new Vault({ file: path.join(dir, 'vault.json'), key: (): KeySource => ({ file: keyFile }) });
  return { dir, v };
}

/** A fake Gemini API: records every call (without asserting on values here) and answers per path. */
function fakeApi(answer: (url: string, body: unknown) => { status: number; json: unknown; tier?: string }) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetch: GeminiFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
    const a = answer(url, init.body ? JSON.parse(init.body) : undefined);
    return { status: a.status, headers: { get: (n: string) => (n === 'x-gemini-service-tier' ? (a.tier ?? null) : null) }, text: async () => JSON.stringify(a.json) };
  };
  return { fetch, calls };
}

const okApi = () =>
  fakeApi((url) =>
    url.includes(':generateContent')
      ? { status: 200, json: { candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 41, candidatesTokenCount: 2, thoughtsTokenCount: 28, serviceTier: 'standard' }, modelVersion: 'gemini-4-neon' } }
      : { status: 200, json: { models: [{ name: 'models/gemini-4-neon' }, { name: 'models/gemini-4-carbon' }, { name: 'models/gemini-3.8-flash' }] } },
  );

test('gemini: the vault takes an AI Studio key as kind gemini, and refuses anything else', () => {
  assert.ok(VAULT_KINDS.includes('gemini'));
  assert.equal(valueProblem('gemini', K1), undefined);
  assert.match(valueProblem('gemini', CL) ?? '', /not a Gemini API key/);
  assert.match(valueProblem('gemini', geminiKey('k').slice(0, 30)) ?? '', /not a Gemini API key/);
  assert.match(valueProblem('claude', K1) ?? '', /not a Claude OAuth token/);
});

test('gemini: an entry keeps its Google account email; the value is never listed', (t) => {
  const { v } = setup(t);
  const e = v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', email: 'ben@example.com', share: 'owner' });
  assert.equal(e.kind, 'gemini');
  assert.equal(e.email, 'ben@example.com');
  assert.equal(e.last4, K1.slice(-4));
  assert.ok(!JSON.stringify(v.list()).includes(K1));
  assert.deepEqual(v.geminiKeys().map((x) => [x.entry.name, x.token === K1]), [['gemini-ben', true]]);
  // An email is still refused on a GitHub or env entry.
  assert.throws(() => v.add({ name: 'gh', kind: 'env', env: 'X_TOKEN', value: 'abcdefgh123', email: 'a@b.co', share: 'anyone' }), /only for a Claude token or a Gemini credential/);
});

test('gemini: no run of any role is given a Gemini key, and the Claude pick is unchanged', (t) => {
  const { v } = setup(t);
  v.add({ name: 'claude-ben', kind: 'claude', value: CL, owner: 'ben', share: 'anyone' });
  const roles = ['workers', 'standing', 'releases', 'ops', 'orchestrator'] as const;
  const before = roles.map((role) => v.forRun({ machineId: 'm5', role, userId: 'ben' }, { claude: true }));
  v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', share: 'anyone', roles: ['workers', 'standing', 'releases'], machines: ['*'] });
  const g = v.list().find((e) => e.kind === 'gemini')!;
  roles.forEach((role, i) => {
    const run = { machineId: 'm5', role, userId: 'ben' };
    assert.equal(eligible(g, run), false, role);
    const got = v.forRun(run, { claude: true });
    assert.ok(!JSON.stringify(got).includes(K1), role);
    assert.equal(got.claude?.token, before[i].claude?.token, role);
    assert.equal(got.poolSize, before[i].poolSize, role);
    assert.deepEqual(got.env, before[i].env, role);
  });
  assert.equal(before[0].claude?.token, CL);
});

test('gemini: the status line counts Gemini entries with the others', (t) => {
  const { v } = setup(t);
  v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', share: 'owner' });
  assert.match(vaultStatusLine(v, []) ?? '', /1 entry \(1 gemini\)/);
});

test('gemini: a check lists the models, asks the probe model for one word, and keeps who answered; the key goes only in the header', async (t) => {
  const { v } = setup(t);
  v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', email: 'ben@example.com', share: 'owner' });
  const api = okApi();
  let now = Date.parse('2026-12-04T00:00:00Z');
  const ga = new GeminiAccounts({ vault: () => v, fetch: api.fetch, now: () => (now += 500) });
  assert.match(ga.statusLines()[0], /not checked yet; no run uses it yet/);
  await ga.tick();
  const [h] = ga.list();
  assert.equal(h.ok, true);
  assert.equal(h.model, GEMINI_PROBE_MODEL);
  assert.equal(h.answeredBy, 'gemini-4-neon');
  assert.equal(h.serviceTier, 'standard');
  assert.deepEqual(h.tokens, { prompt: 41, output: 2, thoughts: 28 });
  assert.equal(h.models, 3);
  assert.deepEqual(h.gemini4, ['gemini-4-carbon', 'gemini-4-neon']);
  assert.equal(api.calls.length, 2);
  for (const c of api.calls) {
    assert.equal(c.headers['x-goog-api-key'], K1);
    assert.ok(!c.url.includes(K1), 'never in the URL');
  }
  assert.match(api.calls[1].url, /models\/gemini-4-neon:generateContent$/);
  const body = JSON.parse(api.calls[1].body!);
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'low');
  const line = ga.statusLines()[0];
  assert.match(line, /gemini-ben …\w{4} \(ben, ben@example\.com\): gemini-4-neon answered/);
  assert.match(line, /service tier standard/);
  assert.match(line, /no plan, remaining quota or reset/);
  assert.match(line, /no run uses it yet/);
  assert.ok(!line.includes(K1));
  assert.ok(!JSON.stringify(ga.list()).includes(K1));
});

test('gemini: checked once a day; a rotated key is checked at once; a removed one drops out', async (t) => {
  const { v } = setup(t);
  v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', share: 'owner' });
  const api = okApi();
  let now = Date.parse('2026-12-04T00:00:00Z');
  const ga = new GeminiAccounts({ vault: () => v, fetch: api.fetch, now: () => now });
  await ga.tick();
  assert.equal(api.calls.length, 2);
  now += GEMINI_PROBE_EVERY_MS - 60_000;
  await ga.tick();
  assert.equal(api.calls.length, 2, 'not again within a day');
  v.rotate('gemini-ben', K2);
  await ga.tick();
  assert.equal(api.calls.length, 4, 'the rotated key at once');
  assert.equal(api.calls[3].headers['x-goog-api-key'], K2);
  await ga.tick(true);
  assert.equal(api.calls.length, 6, 'force checks now');
  v.remove('gemini-ben');
  await ga.tick();
  assert.deepEqual(ga.list(), []);
  assert.deepEqual(ga.statusLines(), []);
});

test('gemini: a 429 keeps the quota Google names; a refusal is a warning that never carries the key', async (t) => {
  const { v } = setup(t);
  v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', share: 'owner' });
  const quota = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel', quotaValue: '25' }] }] } };
  const api = fakeApi((url) => (url.includes(':generateContent') ? { status: 429, json: quota } : { status: 200, json: { models: [] } }));
  const ga = new GeminiAccounts({ vault: () => v, fetch: api.fetch });
  await ga.tick();
  const [h] = ga.list();
  assert.equal(h.ok, false);
  assert.match(h.error ?? '', /HTTP 429: RESOURCE_EXHAUSTED: Quota exceeded/);
  assert.deepEqual(h.quota, ['GenerateRequestsPerMinutePerProjectPerModel: 25']);
  assert.match(ga.statusLines()[0], /^WARNING: Gemini credential .* quota hit: GenerateRequestsPerMinutePerProjectPerModel: 25/);
  // Google echoes nothing of the key, but if a message ever held one it is masked.
  assert.ok(!errorOf(400, { error: { status: 'INVALID_ARGUMENT', message: `API key not valid: ${K1}` } }, '').includes(K1));
  assert.deepEqual(quotaOf({}), []);
});

test('gemini: a network failure or timeout is a failed check, not a throw', async (t) => {
  const { v } = setup(t);
  v.add({ name: 'gemini-ben', kind: 'gemini', value: K1, owner: 'ben', share: 'owner' });
  const ga = new GeminiAccounts({
    vault: () => v,
    fetch: async () => {
      throw new Error('fetch failed');
    },
  });
  await ga.tick();
  const [h] = ga.list();
  assert.equal(h.ok, false);
  assert.match(h.error ?? '', /no answer: fetch failed/);
});
