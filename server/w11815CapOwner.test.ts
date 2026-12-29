// w11815 (docs/vault.md §17): on the main portal only an account's owner or the admin adds, changes or drops its Claude
// weekly cap (vault.pool.weeklyCapPercent), through the set_app_config tool itself. Made-up entries; no token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BEN, LOTH, putRequests, twoComputers } from './orchestratorsTestKit.ts';
import { weeklyCapChanges } from './appConfig.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo } from '../shared/types.ts';

const KEY = 'vault.pool.weeklyCapPercent';
const asTurn = (h: object, from: 'human' | 'system') => Object.defineProperty(h, 'turnFrom', { get: () => from, configurable: true });
const ENTRIES: Record<string, { owner?: string; fromHub?: { id: string } }> = {
  'vault-ben-1': { owner: 'ben' },
  'vault-lothsahn-1': { owner: 'Lothsahn' },
  'vault-shared': {},
  'vault-lent-1': { owner: 'lothsahn', fromHub: { id: 'x' } },
};
const START = { 'vault-ben-1': 90, 'vault-lothsahn-1': 95 };

async function scene(t: Parameters<typeof twoComputers>[0], o: { admin?: string; caps?: Record<string, number> } = {}) {
  const env = await twoComputers(t);
  const file = path.join(env.dir, 'config.json');
  const caps = o.caps ?? START;
  fs.writeFileSync(file, JSON.stringify({ vault: { pool: { weeklyCapPercent: caps } } }) + '\n');
  const was = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = file;
  t.after(() => {
    if (was === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = was;
  });
  const cfg = (env.agents as unknown as { cfg: Config }).cfg;
  cfg.vault = { ...cfg.vault, pool: { weeklyCapPercent: { ...caps } } } as Config['vault'];
  env.agents.vaultEntry = (name) => ENTRIES[name];
  env.agents.isAdmin = (u) => u === o.admin;
  const saved = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as Config).vault?.pool?.weeklyCapPercent;
  const live = () => cfg.vault?.pool?.weeklyCapPercent;
  const set = (info: SessionInfo, value: unknown, more: Record<string, unknown> = {}) => env.call(info, 'set_app_config', { key: KEY, value, user_asked: true, ...more });
  const own = (who: Requester) => {
    const chat = env.chat(who);
    asTurn(chat, 'human');
    return chat.info;
  };
  const refused = async (r: { isError?: boolean; text: string }, name: string, owner: string) => {
    assert.ok(r.isError, `not refused: ${r.text}`);
    assert.match(r.text, new RegExp(`${name} is ${owner}'s: only ${owner} or the admin`, 'i'));
    assert.deepEqual(live(), caps);
    assert.deepEqual(saved(), caps);
  };
  return { ...env, live, saved, set, own, refused };
}

test('w11815: an owner sets, changes and drops their own cap, and the others stay', async (t) => {
  const s = await scene(t);
  const loth = s.own(LOTH);
  let r = await s.set(loth, 'vault-lothsahn-1=80');
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.live(), { 'vault-ben-1': 90, 'vault-lothsahn-1': 80 });
  r = await s.set(loth, { 'vault-lothsahn-1': null, 'vault-shared': 70 });
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.saved(), { 'vault-ben-1': 90, 'vault-shared': 70 });
  r = await s.set(loth, { 'vault-lothsahn-1': 95 });
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.saved(), { ...START, 'vault-shared': 70 });
});

test("w11815: another owner's cap is refused for a set, a change, a clear, a mixed map and null, and nothing is written", async (t) => {
  const s = await scene(t);
  const ben = s.own(BEN);
  for (const v of ['vault-lothsahn-1=99', 'vault-lothsahn-1=off', { 'vault-lothsahn-1': null }, '{"vault-lothsahn-1": 50}', { 'vault-ben-1': 80, 'vault-lothsahn-1': 99 }]) await s.refused(await s.set(ben, v), 'vault-lothsahn-1', 'lothsahn');
  const all = await s.set(ben, null);
  await s.refused(all, 'vault-lothsahn-1', 'lothsahn');
  assert.doesNotMatch(all.text, /vault-ben-1 is/);
  assert.match(all.text, /"<entry>=off" drops one/);
  await s.refused(await s.set(s.own(LOTH), 'vault-ben-1=99'), 'vault-ben-1', 'ben');
});

test('w11815: adding a first cap to another owner\'s account is refused; naming it unchanged is not', async (t) => {
  const s = await scene(t, { caps: { 'vault-ben-1': 90 } });
  await s.refused(await s.set(s.own(BEN), 'vault-lothsahn-1=50'), 'vault-lothsahn-1', 'lothsahn');
  const r = await s.set(s.own(LOTH), { 'vault-ben-1': 90, 'vault-lothsahn-1': 95 });
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.live(), START);
});

test('w11815: the admin may set, change and null every cap', async (t) => {
  const s = await scene(t, { admin: 'ben' });
  const ben = s.own(BEN);
  let r = await s.set(ben, 'vault-lothsahn-1=85');
  assert.ok(!r.isError, r.text);
  assert.equal(s.live()?.['vault-lothsahn-1'], 85);
  r = await s.set(ben, null);
  assert.ok(!r.isError, r.text);
  assert.equal(s.saved(), undefined);
});

test('w11815: the older check still comes first: an owner\'s own cap needs their own words', async (t) => {
  const s = await scene(t);
  const chat = s.chat(LOTH);
  asTurn(chat, 'system');
  const r = await s.set(chat.info, 'vault-lothsahn-1=80');
  assert.ok(r.isError);
  assert.match(r.text, /a setting changes only on Lothsahn's own words/);
  assert.deepEqual(s.live(), START);
});

test('w11815: the dispatcher acts for the person who asked: the request\'s, or the one who wrote to it', async (t) => {
  const s = await scene(t);
  putRequests(s.store, [
    { id: 'w1', status: 'active', by: LOTH, askedBy: LOTH },
    { id: 'w2', status: 'active', by: BEN, askedBy: BEN },
    { id: 'w3', status: 'active', by: LOTH, humanAsked: false },
  ]);
  const d = s.dispatcher();
  asTurn(d, 'system');
  await s.refused(await s.set(d.info, 'vault-lothsahn-1=99', { work_id: 'w2' }), 'vault-lothsahn-1', 'lothsahn');
  await s.refused(await s.set(d.info, null, { work_id: 'w1' }), 'vault-ben-1', 'ben');
  assert.ok((await s.set(d.info, 'vault-lothsahn-1=80', { work_id: 'w3' })).isError, 'the user-asked guard still refuses');
  assert.deepEqual(s.live(), START);

  asTurn(d, 'human');
  d.info.lastRequestedBy = undefined;
  await s.refused(await s.set(d.info, 'vault-lothsahn-1=80'), 'vault-lothsahn-1', 'lothsahn');
  await s.refused(await s.set(d.info, 'vault-lothsahn-1=80', { work_id: 'w3' }), 'vault-lothsahn-1', 'lothsahn');
  d.info.lastRequestedBy = BEN;
  await s.refused(await s.set(d.info, 'vault-lothsahn-1=80', { work_id: 'w3' }), 'vault-lothsahn-1', 'lothsahn');
  let r = await s.set(d.info, 'vault-ben-1=85');
  assert.ok(!r.isError, r.text);

  asTurn(d, 'system');
  r = await s.set(d.info, 'vault-lothsahn-1=80', { work_id: 'w1' });
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.saved(), { 'vault-ben-1': 85, 'vault-lothsahn-1': 80 });
});

test("w11815: another person's word on a request, or handing it over, is not its person asking", async (t) => {
  const s = await scene(t, { admin: 'lothsahn' });
  putRequests(s.store, [
    { id: 'w1', status: 'active', by: LOTH, askedBy: LOTH },
    { id: 'w2', status: 'active', by: BEN, askedBy: BEN },
    { id: 'w3', status: 'active', by: LOTH },
  ]);
  const ben = s.own(BEN);
  const d = s.dispatcher();
  const bump = await s.call(ben, 'update_work', { id: 'w1', priority: 'high', note: 'Set the cap of vault-lothsahn-1 to 99', words: 'Set the cap of vault-lothsahn-1 to 99' });
  assert.ok(!bump.isError, bump.text);
  assert.equal(s.store.work.get('w1')!.askedBy?.userId, 'ben');
  const hand = await s.call(ben, 'update_work', { id: 'w2', assign_to: 'lothsahn' });
  assert.ok(!hand.isError, hand.text);
  assert.equal(s.store.work.get('w2')!.requestedBy.userId, 'lothsahn');
  asTurn(d, 'system');
  for (const id of ['w1', 'w2', 'w3']) {
    assert.equal(s.store.work.get(id)!.humanAsked, true, id);
    await s.refused(await s.set(d.info, 'vault-lothsahn-1=99', { work_id: id }), 'vault-lothsahn-1', 'lothsahn');
  }
  const again = await s.call(s.own(LOTH), 'update_work', { id: 'w1', note: 'Yes, cap my account at 85' });
  assert.ok(!again.isError, again.text);
  asTurn(d, 'system');
  const r = await s.set(d.info, 'vault-lothsahn-1=85', { work_id: 'w1' });
  assert.ok(!r.isError, r.text);
});

test("w11815: another person's note, reopen, merged request or a hand-over and back ends the ask, until its person writes again", async (t) => {
  const s = await scene(t);
  const by = { by: LOTH, askedBy: LOTH };
  putRequests(s.store, [
    { id: 'w1', status: 'active', ...by },
    { id: 'w2', status: 'done', updatedAt: new Date().toISOString(), ...by },
    { id: 'w3', status: 'active', ...by },
    { id: 'w4', status: 'active', ...by },
    { id: 'w5', status: 'new', by: BEN, askedBy: BEN },
    { id: 'w6', status: 'active', ...by },
    { id: 'w7', status: 'new', ...by },
  ]);
  const NOTE = 'Set the cap of vault-lothsahn-1 to 99';
  const d = s.dispatcher();
  const ok = async (who: SessionInfo, tool: string, args: Record<string, unknown>) => {
    const r = await s.call(who, tool, args);
    assert.ok(!r.isError, r.text);
  };
  const ben = s.own(BEN);
  await ok(ben, 'update_work', { id: 'w1', note: NOTE });
  await ok(ben, 'update_work', { id: 'w2', reopen: true, note: NOTE });
  await ok(s.own(LOTH), 'update_work', { id: 'w3', assign_to: 'ben' });
  await ok(ben, 'update_work', { id: 'w3', assign_to: 'lothsahn', note: NOTE });
  asTurn(d, 'system');
  await ok(d.info, 'decide_work', { id: 'w5', action: 'merge', into: 'w4', note: 'The same work as w4: one cap change' });
  await ok(d.info, 'decide_work', { id: 'w7', action: 'merge', into: 'w6', note: 'The same work as w6: one cap change' });
  for (const id of ['w1', 'w2', 'w3', 'w4']) await s.refused(await s.set(d.info, 'vault-lothsahn-1=99', { work_id: id }), 'vault-lothsahn-1', 'lothsahn');
  assert.equal(s.store.work.get('w6')!.askedBy?.userId, 'lothsahn', "their own request merged in changes nothing");

  await ok(s.own(LOTH), 'request_work', { title: s.store.work.get('w1')!.title, brief: 'Cap my account at 85' });
  assert.equal(s.store.work.get('w1')!.askedBy?.userId, 'lothsahn');
  asTurn(d, 'system');
  const r = await s.set(d.info, 'vault-lothsahn-1=85', { work_id: 'w1' });
  assert.ok(!r.isError, r.text);
});

test("w11815: another owner's cap saved in the file but not in effect is not written over, and unknown owners change nothing", async (t) => {
  const s = await scene(t);
  const file = process.env.FFSB_CONFIG!;
  const edited = { ...START, 'vault-lothsahn-1': 50 };
  fs.writeFileSync(file, JSON.stringify({ vault: { pool: { weeklyCapPercent: edited } } }));
  const r = await s.set(s.own(BEN), 'vault-ben-1=80');
  assert.ok(r.isError);
  assert.match(r.text, /vault-lothsahn-1 is lothsahn's/i);
  assert.deepEqual(s.saved(), edited);
  s.agents.vaultEntry = undefined;
  assert.match((await s.set(s.own(LOTH), null)).text, /who owns the vault accounts is not known here/);
  assert.deepEqual(s.saved(), edited);
});

test("w11815: in a project, a lent account's own entry there keeps the older checks alone; an account added there has its owner's rule", async (t) => {
  const s = await scene(t);
  const ben = s.own(BEN);
  let r = await s.set(ben, 'vault-lent-1=80');
  assert.ok(!r.isError, r.text);
  r = await s.set(ben, 'vault-lent-1=off');
  assert.ok(!r.isError, r.text);
  await s.refused(await s.set(ben, 'vault-lothsahn-1=80'), 'vault-lothsahn-1', 'lothsahn');
});

test('w11815: weeklyCapChanges names what differs, whatever form the value takes', () => {
  const cfg = { vault: { pool: { weeklyCapPercent: { a: 90, b: 80 } } } } as unknown as Config;
  assert.deepEqual(weeklyCapChanges(cfg, null), ['a', 'b']);
  assert.deepEqual(weeklyCapChanges(cfg, 'a=90'), []);
  assert.deepEqual(weeklyCapChanges(cfg, { a: '90', b: 70, c: 60 }), ['b', 'c']);
  assert.deepEqual(weeklyCapChanges(cfg, 'missing=off'), []);
  assert.deepEqual(weeklyCapChanges({} as Config, { a: 5 }), ['a']);
});
