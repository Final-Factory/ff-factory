// The account pool setting's one list of choices, who changed a setting last, and that a tool never undoes a newer choice
// the person made on their Settings page (w11462, docs/vault.md section 4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_TOOL } from '../shared/ask.ts';
import { replyText } from '../shared/replies.ts';
import { OWN_FIRST, PORTAL_POOL, poolChoice, poolChoices, poolText, poolValue, poolWords } from '../shared/poolChoices.ts';
import { mergeHubPrefs } from './accountBroker.ts';
import { byTool, changeText, onPage, prefGuard, withoutPerson } from './prefSource.ts';
import { BEN, OWNERS, page, setup, sleep } from './orchestratorsTestKit.ts';
import { poolPreferenceOf, setVaultContext, vaultContext } from './vault.ts';

const HOUR = 3_600_000;

/** Ben's orchestrator, with its chat's messages, and a record of every log line. */
function benChat(t: Parameters<typeof setup>[0]) {
  const env = setup(t, { people: OWNERS });
  env.agents.hasPool = () => true;
  const ben = env.o.personalFor(BEN);
  ben.lastFrom = 'human';
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.join(' '));
  t.after(() => void (console.log = log));
  const typed = async (text: string) => {
    await sleep(5);
    return env.store.append(ben.info.id, { kind: 'user', text, from: 'human', requestedBy: BEN });
  };
  const ask = async (label: string) => {
    await sleep(5);
    const input = { about: 'Models.', question: 'Use Opus on your own plan until Sunday?', options: [{ label, description: '' }, { label: 'No', description: '' }] };
    return env.store.append(ben.info.id, { kind: 'tool_use', toolUseId: 'tu-ask', name: `mcp__sandboxes__${ASK_TOOL}`, input });
  };
  const click = (label: string, seq: number) => typed(replyText(label, { seq, from: 'the orchestrator', at: new Date().toISOString(), excerpt: 'Use Opus?' }));
  const tool = (name: string, args: Record<string, unknown>) => env.call(ben.info, name, args);
  return { ...env, ben, logs, typed, ask, click, tool };
}

test('w11462: 15:43 the page, 15:44 a click on a card, 15:45 set_pool: the choice made on the page survives', async (t) => {
  const { agents, store, tool, typed, ask, click, logs } = benChat(t);
  const card = await ask('Yes, use Opus on my plan until Sunday');
  await sleep(5);
  agents.setPool('ben', OWN_FIRST, page('Ben'));
  await click('Yes, use Opus on my plan until Sunday', card.seq);
  // As it was called that day: "self", which the page never offered.
  const self = await tool('set_pool', { pool: 'self', words: 'Yes, use Opus on my plan until Sunday' });
  assert.equal(self.isError, true);
  assert.match(self.text, /"Portal pool \(shared accounts\)" \(pool\) or "Use my own accounts first" \(own-first\)/);
  // By its value: the click is no typed message, and its card was asked before the page change.
  const pool = await tool('set_pool', { pool: 'pool', words: 'Yes, use Opus on my plan until Sunday' });
  assert.equal(pool.isError, true);
  assert.match(pool.text, /nothing changed: ben's account pool is "Use my own accounts first" \(own-first\), set by Ben on the Settings page at .* UTC \(before that: "Portal pool \(shared accounts\)" \(pool\)\)/);
  // The same through the page's own route.
  agents.portalAct = async () => assert.fail('nothing runs');
  const act = await tool('portal_action', { method: 'POST', path: '/api/settings', body: { pool: 'pool' }, words: 'Yes, use Opus on my plan until Sunday' });
  assert.match(act.text, /nothing changed: ben's account pool/);
  assert.deepEqual(store.settings.pool, { ben: OWN_FIRST });
  // A typed message after the change passes, quoted; unquoted it does not.
  await typed('Put me back on the portal pool please.');
  assert.equal((await tool('set_pool', { pool: 'pool' })).isError, true);
  const back = await tool('set_pool', { pool: 'pool', words: 'Put me back on the portal pool' });
  assert.equal(back.isError, false, back.text);
  assert.match(back.text, /^ben's account pool is now "Portal pool \(shared accounts\)" \(pool\), in all projects: .* It was "Use my own accounts first" \(own-first\), set by Ben on the Settings page at /);
  assert.deepEqual(store.settings.pool, {});
  assert.ok(logs.some((l) => l.includes(`ben's account pool is now "Portal pool (shared accounts)" (pool) (was "Use my own accounts first" (own-first)), set by Ben's orchestrator (set_pool)`)), logs.join('\n'));
});

test('w11462: a click on a card asked after the page change does not count for its first day; words typed before it never do', async (t) => {
  const { agents, store, tool, typed, ask, click } = benChat(t);
  await typed('Use the portal pool for my work.');
  await sleep(5);
  agents.setPool('ben', OWN_FIRST, page('Ben'));
  assert.equal((await tool('set_pool', { pool: 'pool', words: 'Use the portal pool for my work.' })).isError, true, 'typed before the change');
  const card = await ask('Portal pool');
  await click('Portal pool', card.seq);
  assert.equal((await tool('set_pool', { pool: 'pool' })).isError, true, 'the click, within a day');
  // Two days on, a card asked after the change is enough.
  const c = store.settings.prefChanges!['pool:ben'];
  store.putSettings({ prefChanges: { 'pool:ben': { ...c, at: new Date(Date.now() - 48 * HOUR).toISOString() } } });
  assert.equal((await tool('set_pool', { pool: 'pool' })).isError, false);
});

test('w11462: every choice the page offers goes through set_pool under the same label, and reads back as set', async (t) => {
  const { agents, tool, typed, store } = benChat(t);
  const before = vaultContext();
  const entry = (name: string, kind: string) => ({ name, kind, owner: 'ben', share: 'owner', last4: 'abcd', disabled: false });
  setVaultContext({ vault: { list: () => [entry('ben-max', 'claude'), entry('agy-ben', 'antigravity')] } } as never);
  t.after(() => setVaultContext(before));
  const choices = agents.poolChoicesFor('ben');
  assert.deepEqual(choices.map((c) => c.label), ['Portal pool (shared accounts)', 'Use my own accounts first', 'Lothsahn’s pool', 'Cara’s pool', 'Pin: ben-max (Claude)', 'Pin: agy-ben (Google)']);
  await typed('Try each of my pool choices in turn.');
  for (const c of [...choices.slice(1), choices[0]]) {
    const r = await tool('set_pool', { pool: c.value, words: 'Try each of my pool choices' });
    assert.ok(r.text.startsWith(`ben's account pool is now ${poolText(c)}, in all projects: ${c.meaning}.`), r.text);
    assert.deepEqual(agents.poolChoiceOf('ben'), c);
    const read = await tool('account_settings', {});
    assert.ok(read.text.includes(`ben's account pool: ${poolText(c)}, ${c.meaning}; set by Ben's orchestrator (set_pool) at `), read.text);
    for (const x of choices) assert.ok(read.text.includes(`- ${poolText(x)}: `));
    // What the page sends sets the same.
    agents.setPool('ben', c.value, page('Ben'));
    assert.deepEqual(agents.poolChoiceOf('ben'), c);
    store.putSettings({ prefChanges: {} });
    if (c !== choices[0]) store.putSettings({ prefChanges: { 'pool:ben': { ...byTool(BEN, 'set_pool'), at: new Date().toISOString(), was: '' } } });
  }
});

test('w11462: setting what is set changes nothing and keeps who set it; the page picking it again makes it newer', async (t) => {
  const { agents, store, tool } = benChat(t);
  agents.setPool('ben', OWN_FIRST, page('Ben'));
  const kept = store.settings.prefChanges!['pool:ben'];
  const r = await tool('set_pool', { pool: 'own-first' });
  assert.equal(r.isError, false);
  assert.match(r.text, /^Nothing changed: ben's account pool is already "Use my own accounts first"/);
  assert.deepEqual(store.settings.prefChanges!['pool:ben'], kept);
  await sleep(5);
  agents.setPool('ben', OWN_FIRST, page('Ben'));
  assert.ok(store.settings.prefChanges!['pool:ben'].at > kept.at);
});

test('w11462: model lists and the heartbeat: the page change stands, the log and the answer name the old value and the route', async (t) => {
  const { agents, store, tool, typed, logs } = benChat(t);
  agents.setModelList('ben', 'worker', { primary: ['opus'], fallback: [] }, page('Ben'));
  assert.ok(logs.some((l) => /ben's worker list is now primary opus \(was Auto \(primary .*\)\), set by Ben on the Settings page$/.test(l)), logs.join('\n'));
  const lists = store.settings.modelLists;
  const sonnet = { primary: ['sonnet'], fallback: [] };
  // Several lists in one call: one the person set themselves stops the call before any is written.
  for (const args of [{ workers: sonnet }, { chat: sonnet, workers: sonnet }, { model: 'sonnet' }, { gemini_model: 'neon' }]) {
    const r = await tool('set_default_model', args);
    assert.match(r.text, /nothing changed: ben's worker model list is primary opus, set by Ben on the Settings page/, JSON.stringify(args));
    assert.deepEqual(store.settings.modelLists, lists);
  }
  // A list they did not set, beside theirs named as it is, goes through.
  const chat = await tool('set_default_model', { chat: sonnet, workers: { primary: ['opus'], fallback: [] } });
  assert.equal(chat.isError, false, chat.text);
  assert.equal(store.settings.prefChanges!['worker:ben'].via, 'page');
  await typed('Put my workers on Sonnet now.');
  const ok = await tool('set_default_model', { workers: sonnet, words: 'Put my workers on Sonnet now.' });
  assert.match(ok.text, /Before: worker primary opus, set by Ben on the Settings page at /);
  assert.ok(logs.some((l) => l.includes("ben's worker list is now primary sonnet (was primary opus), set by Ben's orchestrator (set_default_model)")), logs.join('\n'));

  agents.setHeartbeat('ben', 30, onPage(BEN));
  assert.ok(logs.some((l) => l === "heartbeat: ben's is now every 30 min (was off), set by Ben on the Settings page"), logs.join('\n'));
  const off = await tool('set_heartbeat', { off: true });
  assert.match(off.text, /nothing changed: ben's heartbeat is every 30 min, set by Ben on the Settings page/);
  assert.deepEqual(store.settings.heartbeat, { ben: 30 });
  await typed('Turn the heartbeat off.');
  assert.match((await tool('set_heartbeat', { off: true, words: 'Turn the heartbeat off.' })).text, /^Heartbeat off\. It was every 30 min, set by Ben/);
});

test("w11462: another person's own choice, and a value nobody recorded, stand too", async (t) => {
  const { agents, store, tool, typed } = benChat(t);
  agents.setPool('lothsahn', OWN_FIRST, page('Lothsahn'));
  await typed('Set Lothsahn to the portal pool.');
  const words = 'Set Lothsahn to the portal pool.';
  assert.match((await tool('set_pool', { pool: 'pool', person: 'lothsahn', words })).text, /nothing changed: .*it is their own choice/);
  // Stored before the field: only typed words pass, and nothing stored is touched until then.
  store.putSettings({ pool: { ben: OWN_FIRST }, prefChanges: undefined });
  assert.match((await tool('set_pool', { pool: 'pool' })).text, /who set it and when was not recorded/);
  assert.deepEqual(store.settings.pool, { ben: OWN_FIRST });
  await typed('Portal pool for me again.');
  assert.equal((await tool('set_pool', { pool: 'pool', words: 'Portal pool for me again.' })).isError, false);
});

test('w11462: what is stored means what it did: no key, "self", "pool" and the own login are the portal pool', () => {
  for (const v of [undefined, null, '', 'self', 'SELF', 'pool', 'ben', 'Ben']) {
    assert.equal(poolValue(v, 'ben'), PORTAL_POOL);
    assert.deepEqual(poolPreferenceOf(v == null ? {} : { ben: v }, 'ben'), { mode: 'pool' });
  }
  for (const [v, mode] of [['Own-First', 'own-first'], ['vault:ben-max', 'pin'], ['lothsahn', 'owner']]) {
    assert.notEqual(poolValue(v, 'ben'), PORTAL_POOL);
    assert.equal(poolPreferenceOf({ ben: v }, 'ben').mode, mode);
  }
  // A choice kept but no longer offered is still shown.
  assert.deepEqual(poolChoices('ben', { now: 'vault:gone' }).map((c) => c.value), ['pool', 'vault:gone']);
  assert.equal(poolChoice('zed').label, 'zed’s pool');
});

test('w11462: own-first and a pin are never named as a person', () => {
  assert.equal(poolWords(OWN_FIRST, 'ben'), "ben's own accounts first");
  assert.equal(poolWords('ben', 'ben'), 'the portal pool for ben');
  assert.equal(poolWords('ben', 'ben', true), 'the portal pool');
  assert.equal(poolWords('vault:ben-max', 'ben'), "the account ben's setting pins, ben-max");
  assert.equal(poolWords('lothsahn', 'ben'), "lothsahn's Claude pool");
});

test('w11462: a value from the hub is recorded as the hub’s and stands like a page change; a deleted login leaves no record', () => {
  const at = '2026-12-24T15:43:42.000Z';
  const { patch } = mergeHubPrefs({}, { version: 1, pool: { ben: OWN_FIRST }, modelLists: {} }, at);
  const c = patch.prefChanges!['pool:ben'];
  assert.deepEqual(c, { at, by: 'ben', name: 'ben', via: 'hub', was: 'pool' });
  assert.match(changeText(c), /^set by the hub/);
  const o = { change: c, chosen: true, acts: { at: '2026-12-24T15:44:42.000Z', typed: false }, quoted: undefined, ownPerson: true, now: Date.parse(at) + 2 * 60_000 };
  assert.ok(prefGuard(o));
  assert.equal(prefGuard({ ...o, change: { ...c, via: 'set_pool' } }), undefined, "a tool's own change is no page choice");
  assert.deepEqual(Object.keys(withoutPerson({ 'pool:ben': c, 'worker:Lothsahn': c, dispatcher: c }, 'BEN')), ['worker:Lothsahn', 'dispatcher']);
});
