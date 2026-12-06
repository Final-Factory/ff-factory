import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageTracker, tokenKey } from './usage.ts';
import { toolsOf } from './toolManifest.ts';
import { BEN, CARA, WITH_CARA, setup } from './orchestratorsTestKit.ts';

/**
 * clear_token_mark (w8737): an owner's orchestrator lists the token-out marks (w1745) and clears one by its label, or all,
 * through the usage tracker's own clearOuts, as server/index.ts wires it; a later refusal marks the token again.
 */
test("w8737: clear_token_mark lists the marks, clears one by label and all, only for an owner's orchestrator; a later refusal marks again", async (t) => {
  const env = setup(t, { people: WITH_CARA });
  const { agents, call, o } = env;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-tool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const T1 = `sk-ant-oat01-${'x'.repeat(60)}EAAA`;
  const T2 = `sk-ant-oat01-${'y'.repeat(60)}nQAA`;
  const logs: string[] = [];
  const reply = { rate_limits_available: true, rate_limits: { five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3_600_000).toISOString() }, seven_day: { utilization: 13, resets_at: new Date(Date.now() + 3 * 86_400_000).toISOString() } } };
  const usage = new UsageTracker({ dataDir: dir } as never, () => undefined, { log: (l) => logs.push(l), fetchToken: async () => reply });
  usage.personTokens = () => [{ token: T1, label: 'vault-lothsahn-1 …EAAA' }, { token: T2, label: 'vault-ben-1 …nQAA' }];
  await usage.refresh();
  let polls = 0;
  agents.tokenMarks = {
    list: () => usage.outsList(),
    clear: (which, by) => {
      const cleared = usage.clearOuts(which, by);
      if (cleared.length) polls++;
      return cleared;
    },
  };
  const refuse = (token: string, label: string) => usage.markOut(tokenKey(token), { field: 'weekly', until: Date.now() + 6 * 86_400_000, at: Date.now() - 1, why: 'Claude refused it (rate limit seven_day: rejected)' }, label);
  const ben = o.personalFor(BEN).info;
  assert.ok(toolsOf('personal').includes('clear_token_mark'), 'in the manifest, with the machines group');

  assert.equal((await call(ben, 'clear_token_mark', {})).text, 'No token is marked out now.');
  refuse(T1, 'vault-lothsahn-1 …EAAA');
  refuse(T2, 'vault-ben-1 …nQAA');
  const listed = (await call(ben, 'clear_token_mark', {})).text;
  assert.match(listed, /^Token-out marks now \(w1745\):\n- vault-lothsahn-1 …EAAA: its weekly window counts as used up until 20.*\n- vault-ben-1 …nQAA: /);
  assert.ok(usage.outOf(tokenKey(T1)) && usage.outOf(tokenKey(T2)), 'listing clears nothing');

  // A member's orchestrator is refused
  const no = await call(o.personalFor(CARA).info, 'clear_token_mark', { account: 'all' });
  assert.match(no.text, /only an owner's own orchestrator clears a token-out mark/);
  assert.ok(usage.outOf(tokenKey(T1)) && usage.outOf(tokenKey(T2)));

  // One by its label (or vault name): the other stays
  assert.match((await call(ben, 'clear_token_mark', { account: 'vault-nobody-9' })).text, /no token-out mark matches "vault-nobody-9"/);
  const one = (await call(ben, 'clear_token_mark', { account: 'vault-lothsahn-1 …EAAA' })).text;
  assert.match(one, /^Cleared 1 token-out mark \(w8737\):\n- vault-lothsahn-1 …EAAA: /);
  assert.equal(usage.outOf(tokenKey(T1)), undefined);
  assert.equal(usage.usageOf(tokenKey(T1))?.weekly?.percent, 13, 'it counts by its reading again');
  assert.ok(usage.outOf(tokenKey(T2)), 'the other token stays out');
  assert.equal(polls, 1, 'a clear starts a poll');
  assert.ok(logs.some((l) => /vault-lothsahn-1 …EAAA is no longer out \(w8737\): Ben's orchestrator \(clear_token_mark\) cleared its mark/.test(l)), logs.join('\n'));

  // A later limit error marks it again; "all" clears both
  refuse(T1, 'vault-lothsahn-1 …EAAA');
  assert.equal(usage.usageOf(tokenKey(T1))?.weekly?.percent, 100, 'a refusal after the clear marks it again');
  assert.match((await call(ben, 'clear_token_mark', { account: 'all' })).text, /^Cleared 2 token-out marks \(w8737\):/);
  assert.deepEqual(usage.outsList(), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')).outs, undefined, 'usage.json holds no mark');
  assert.ok(!logs.join('\n').includes(T1) && !logs.join('\n').includes(T2), 'never a token');
});
