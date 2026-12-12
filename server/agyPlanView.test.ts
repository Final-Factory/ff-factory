import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyPlanView } from '../shared/agyPlanView.ts';
import type { AgyPlan } from '../shared/types.ts';

const base: AgyPlan = { name: 'agy-ben', owner: 'ben', checkedAt: Date.parse('2026-12-11T21:03:35Z'), ok: true, sessionIds: [], live: 0 };

test('w9018: an Antigravity sign-in on the usage sheet: each group\'s 5-hour and weekly meter, unknown where the check read none', () => {
  const v = agyPlanView({
    ...base,
    live: 2,
    sessionIds: ['a', 'b', 'c'],
    quota: [
      { group: 'Gemini Models', weekly: { label: 'Gemini Models weekly', percent: 17.4, resetsAt: '2026-12-17T05:36:48.000Z' } },
      { group: 'Claude and GPT models', weekly: { label: 'x', percent: 0 }, fiveHour: { label: 'y', percent: 0 } },
    ],
  });
  assert.equal(v.sub, "ben's · in use now: 2 agents");
  assert.deepEqual(v.groups, [
    { name: 'Gemini', meters: [{ label: '5h', value: 'unknown' }, { label: 'Weekly', pct: 17.4, value: '17%', resetsAt: '2026-12-17T05:36:48.000Z' }] },
    { name: 'Claude and GPT', meters: [{ label: '5h', pct: 0, value: '0%' }, { label: 'Weekly', pct: 0, value: '0%' }] },
  ]);
  assert.equal(v.unknown, undefined);
  assert.equal(v.checkedAt, base.checkedAt);
  // w9069: one line on the plan list, the fullest group's windows, and its type for the hover
  assert.equal(v.line, 'weekly 17%, session 0%');
  assert.equal(v.tone, 'blue');
  assert.equal(v.type, 'Antigravity (Gemini) sign-in');
});

test('w9069: the line is coloured as a Claude account is (yellow from 80%, red when full) and says plainly when there are no numbers', () => {
  const q = (w: number, h?: number) => agyPlanView({ ...base, quota: [{ group: 'Gemini Models', weekly: { label: 'w', percent: w }, ...(h === undefined ? {} : { fiveHour: { label: 'h', percent: h } }) }] });
  assert.equal(q(81).tone, 'yellow');
  assert.equal(q(10, 100).tone, 'red');
  assert.equal(q(10).line, 'weekly 10%, session ?');
  assert.equal(agyPlanView({ ...base, checkedAt: 0, ok: false }).line, 'not fetched yet');
  assert.equal(agyPlanView({ ...base, ok: false, error: 'x' }).line, 'usage unavailable');
});

test('w9018: no quota is said plainly: not checked yet, a failed check (with its error), or no quota in what agy printed', () => {
  assert.equal(agyPlanView({ ...base, checkedAt: 0, ok: false, owner: undefined }).unknown, 'usage unknown: not checked yet');
  assert.equal(agyPlanView({ ...base, owner: undefined, live: 1 }).sub, 'shared · in use now: 1 agent');
  const failed = agyPlanView({ ...base, ok: false, error: 'agy usage: Error: Please sign in' });
  assert.equal(failed.unknown, 'usage unknown: the check failed');
  assert.equal(failed.error, 'agy usage: Error: Please sign in');
  assert.equal(agyPlanView(base).unknown, 'usage unknown: agy usage printed no quota');
  assert.equal(agyPlanView(base).sub, "ben's · not in use");
});
