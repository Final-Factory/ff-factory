import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALERT_AFTER_MS, CellDownAlert, describeDown, type CellDownDeps } from './cellDownAlert.ts';
import type { UnitWatchdogUnit } from '../shared/types.ts';

const T0 = Date.parse('2026-12-24T22:10:05.000Z');
const FF = { id: 'final-factory', name: 'Final Factory' };
const row = (o: Partial<UnitWatchdogUnit> = {}): UnitWatchdogUnit => ({ unit: 'fff-cell@final-factory.service', active: 'failed', enabled: 'enabled', state: 'backoff', attempts: 2, nextTryAt: '2026-12-24T22:20:00Z', ...o });

function rig() {
  const s = { now: T0, up: new Map<string, boolean>(), unit: undefined as UnitWatchdogUnit | undefined, file: undefined as unknown };
  const reports: [string, string][] = [];
  const deps: CellDownDeps = {
    now: () => s.now,
    answering: (id) => s.up.get(id),
    unit: () => s.unit,
    load: () => s.file,
    save: (v) => void (s.file = JSON.parse(JSON.stringify(v))),
    report: (title, body) => void reports.push([title, body]),
  };
  return { s, reports, start: () => new CellDownAlert(deps) };
}

test('a cell down for a few minutes is told once with its name and cause, and once when it is back', () => {
  const { s, reports, start } = rig();
  const a = start();
  a.tick([FF]);
  assert.equal(s.file, undefined, 'a cell not asked yet is not down');
  s.up.set(FF.id, false);
  a.tick([FF]);
  s.now += ALERT_AFTER_MS - 1;
  a.tick([FF]);
  assert.equal(reports.length, 0, 'a short restart says nothing');
  s.unit = row({ why: 'it ran out of memory: the system stopped it at its cap of 1536 MB' });
  s.now += 1;
  a.tick([FF]);
  a.tick([FF]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'Project "Final Factory" is down');
  assert.match(reports[0][1], /not answered since 2026-12-24 22:10 UTC\. Cause: "it ran out of memory: .* 1536 MB"\. The server starts it again by itself, next at 2026-12-24 22:20 UTC \(2 tried so far\)\./);
  s.up.set(FF.id, true);
  s.now += 7 * 60_000;
  a.tick([FF]);
  a.tick([FF]);
  assert.deepEqual(reports.slice(1), [['Project "Final Factory" is running again', 'Its portal answers again after 10 min.']]);
});

test('a short outage is never told, not even its end', () => {
  const { s, reports, start } = rig();
  const a = start();
  s.up.set(FF.id, false);
  a.tick([FF]);
  s.now += 60_000;
  s.up.set(FF.id, true);
  a.tick([FF]);
  assert.deepEqual(reports, []);
  assert.deepEqual(s.file, {});
});

test('a hub that restarts neither repeats a told outage nor forgets one it was timing', () => {
  const { s, reports, start } = rig();
  s.up.set(FF.id, false);
  start().tick([FF]);
  s.now += ALERT_AFTER_MS;
  start().tick([FF]);
  assert.equal(reports.length, 1, 'timed across the restart');
  s.up.clear();
  const c = start();
  c.tick([FF]);
  s.up.set(FF.id, false);
  c.tick([FF]);
  assert.equal(reports.length, 1);
  s.up.set(FF.id, true);
  c.tick([FF]);
  assert.equal(reports.length, 2);
});

test('an archived project is dropped, each cell is timed alone, and an odd file is empty', () => {
  const { s, reports, start } = rig();
  const legal = { id: 'legal', name: 'Legal' };
  s.file = { 'final-factory': { since: 'never', told: true }, legal: 5 };
  const a = start();
  s.up.set(FF.id, false);
  s.up.set('legal', false);
  a.tick([FF, legal]);
  a.tick([legal]);
  s.now += ALERT_AFTER_MS;
  a.tick([legal]);
  assert.deepEqual(reports.map((r) => r[0]), ['Project "Legal" is down']);
  for (const bad of [null, [], 'x']) {
    s.file = bad;
    assert.doesNotThrow(() => start().tick([]));
  }
});

test('what is said of each case', () => {
  const since = new Date(T0).toISOString();
  assert.match(describeDown({ ...FF, machine: 'beast' }, since, undefined), /on beast has not answered .* its own supervisor starts a stopped portal again/);
  assert.match(describeDown(FF, since, undefined), /The cause is not known yet\.$/);
  assert.match(describeDown(FF, since, row({ state: 'gave-up' })), /It is not started by itself: a person must look/);
  assert.match(describeDown(FF, since, row({ state: 'held' })), /stopped on purpose/);
});
