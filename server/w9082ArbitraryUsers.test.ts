// w9082: Support an arbitrary number of users per project (5+ for LightTree, arbitrary N for any project).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Auth } from './auth.ts';
import { checkCellPeople } from './cellIdentity.ts';
import { CELL_LOGINS_MAX, checkCellLogins } from './cellLogins.ts';
import { checkBadgeAnswer, checkNoticesAnswer } from './cellNotices.ts';
import { normalizeSetting } from './appConfig.ts';
import { ownersPair } from './orchestrators.ts';
import { Timers } from './timers.ts';
import { disambiguatePeople, formatNameList } from '../shared/labels.ts';
import { tmpDir } from './testTmp.ts';

test('w9082: auth and cell people sync handle 5+ and 150+ users on a project with no 2-user cap', async (t) => {
  const dir = tmpDir('w9082-auth-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('ben', 'pass-ben-1234', { displayName: 'Ben' }, { admin: true, projects: { 'final-factory': 'owner', 'light-tree': 'owner' } });
  const added = ['alice', 'cara', 'dee', 'eli', 'finn', 'grace'];
  for (let i = 0; i < added.length; i++) {
    const u = added[i];
    await auth.setUser(u, `pass-${u}-1234`, { displayName: u[0].toUpperCase() + u.slice(1) }, { projects: { 'light-tree': i < 2 ? 'owner' : 'member' } });
  }
  const ltPeople = auth
    .accounts()
    .filter((a) => !!auth.roleIn(a.userId, 'light-tree'))
    .map((a) => ({ userId: a.userId, displayName: a.displayName, role: auth.roleIn(a.userId, 'light-tree')! }));
  assert.equal(ltPeople.length, 7);
  const checked = checkCellPeople({ people: ltPeople });
  assert.ok(Array.isArray(checked) && checked.length === 7);

  // Cell writes all 7 people cleanly and tracks removals when one is revoked.
  const cellDir = path.join(dir, 'cell');
  fs.mkdirSync(cellDir, { recursive: true });
  const cellAuth = new Auth(cellDir, { trustProxy: false, project: 'light-tree', signedUser: () => undefined });
  const first = cellAuth.writeHubPeople(ltPeople);
  assert.equal(first.changed, true);
  assert.equal(cellAuth.userInfos().length, 7);

  const afterRemove = cellAuth.writeHubPeople(ltPeople.filter((p) => p.userId !== 'grace'));
  assert.deepEqual(afterRemove.removed, ['grace']);
  assert.equal(cellAuth.userInfos().length, 6);
  assert.equal(cellAuth.userInfo('grace'), undefined);

  // Scales past old 100-user bounds cleanly.
  const many = Array.from({ length: 150 }, (_, i) => ({ userId: `user${i}`, displayName: `User ${i}`, role: 'member' as const }));
  const checkedMany = checkCellPeople({ people: many });
  assert.ok(Array.isArray(checkedMany) && checkedMany.length === 150);
});

test('w9082: cell notices and badge counts do not truncate at 100 or 500 users', () => {
  const users150 = Array.from({ length: 150 }, (_, i) => `u${i}`);
  const noticeAns = checkNoticesAnswer({
    boot: 'b-1',
    seq: 1,
    notices: [{ seq: 1, at: 100, notice: { kind: 'turnEnd', title: 'hi', body: 'b', url: '#/', tag: 't1' }, users: users150 }],
  });
  assert.ok(typeof noticeAns !== 'string');
  assert.equal(noticeAns.notices[0].users?.length, 150);

  const badgeInput: Record<string, number> = {};
  for (let i = 0; i < 600; i++) badgeInput[`u${i}`] = i % 5;
  const badgeAns = checkBadgeAnswer({ counts: badgeInput });
  assert.ok(typeof badgeAns !== 'string');
  assert.equal(Object.keys(badgeAns).length, 600);

  // Legacy login import cap raised to 250.
  assert.equal(CELL_LOGINS_MAX, 250);
  const logins200 = Array.from({ length: 200 }, (_, i) => ({ username: `u${i}`, hash: 'scrypt:1:1:1:aa:bb', displayName: `U${i}`, role: 'member' }));
  const checkedLogins = checkCellLogins({ logins: logins200 });
  assert.ok(Array.isArray(checkedLogins) && checkedLogins.length === 200);
});

test('w9082: ownersPair generalizes to any two project owners, not only ben/lothsahn', () => {
  const owners = new Set(['ben', 'cara', 'dee']);
  const isOwner = (id: string) => owners.has(id.toLowerCase());
  assert.equal(ownersPair('cara', 'dee', isOwner), true);
  assert.equal(ownersPair('ben', 'cara', isOwner), true);
  assert.equal(ownersPair('cara', 'member1', isOwner), false);
  // Fallback without predicate keeps OPS_PEOPLE compatibility.
  assert.equal(ownersPair('ben', 'lothsahn'), true);
  assert.equal(ownersPair('cara', 'dee'), false);
});

test('w9082: appConfig supports orchestrator.idleReapMinutes and >20 intake.reviewers', () => {
  assert.equal(normalizeSetting('orchestrator.idleReapMinutes', 60), 60);
  assert.equal(normalizeSetting('orchestrator.idleReapMinutes', 0), 0);
  assert.equal(normalizeSetting('orchestrator.idleReapMinutes', 1440), 1440);
  assert.equal(normalizeSetting('orchestrator.idleReapMinutes', null), undefined);
  assert.throws(() => normalizeSetting('orchestrator.idleReapMinutes', -1));
  assert.throws(() => normalizeSetting('orchestrator.idleReapMinutes', 1441));
  assert.throws(() => normalizeSetting('orchestrator.idleReapMinutes', 12.5));

  const users25 = Array.from({ length: 25 }, (_, i) => `rev${i}`);
  const out = normalizeSetting('intake.reviewers', users25, undefined, users25);
  assert.deepEqual(out, users25);
});

test('w9082: Timers.cancelAll cancels all active timers of a removed user session only', (t) => {
  const dir = tmpDir('w9082-timers-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'timers.json');
  const timers = new Timers(
    {
      exists: () => true,
      busy: () => false,
      deliver: () => undefined,
    },
    file,
  );
  timers.create('orch-alice', { title: 't1', note: 'p1', schedule: { every_minutes: 30 } }, 'alice');
  timers.create('orch-alice', { title: 't2', note: 'p2', schedule: { every_minutes: 60 } }, 'alice');
  timers.create('orch-bob', { title: 't3', note: 'p3', schedule: { every_minutes: 30 } }, 'bob');

  const cancelled = timers.cancelAll('orch-alice');
  assert.equal(cancelled, 2);
  assert.equal(timers.list('orch-alice').filter((x) => !x.endedAt).length, 0);
  assert.equal(timers.list('orch-bob').filter((x) => !x.endedAt).length, 1);
});

test('w9082: formatNameList and disambiguatePeople handle arbitrary N and duplicate display names', () => {
  assert.equal(formatNameList([]), '');
  assert.equal(formatNameList(['Ben']), 'Ben');
  assert.equal(formatNameList(['Ben', 'Cara']), 'Ben and Cara');
  assert.equal(formatNameList(['Ben', 'Cara', 'Dee']), 'Ben, Cara, and Dee');
  assert.equal(formatNameList(['Ben', 'Cara', 'Dee', 'Eli'], 2), 'Ben, Cara, and 2 others');
  assert.equal(formatNameList(['Ben', 'Cara', 'Dee', 'Ben'], 2), 'Ben, Cara, and 1 other');

  const dis = disambiguatePeople([
    { userId: 'alex-1', displayName: 'Alex' },
    { userId: 'alex-2', displayName: 'Alex' },
    { userId: 'ben', displayName: 'Ben' },
    { userId: 'alex-1', displayName: 'Alex' },
  ]);
  assert.deepEqual(
    dis.map((p) => [p.userId, p.label]),
    [
      ['alex-1', 'Alex (alex-1)'],
      ['alex-2', 'Alex (alex-2)'],
      ['ben', 'Ben'],
    ],
  );
});
