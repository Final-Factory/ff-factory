// w8913 S2c (docs/multi-project.md §4.5, §4.9): a cell's notices and its "waiting on you" counts reach the hub, which
// checks everything a cell says and sends a notice only to people with a grant to that project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Auth } from './auth.ts';
import { cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { BADGE_MAX_AGE_MS, checkBadgeAnswer, checkNoticesAnswer, NOTICE_MAX_AGE_MS, NOTICES_PER_ANSWER, NoticeLog, relayedNotice } from './cellNotices.ts';
import { ALERT_AFTER_MS, CellDownAlert, describeDown, type CellDownDeps } from './cellDownAlert.ts';
import { CellProxy } from './cellProxy.ts';
import type { Notice } from './notify.ts';
import type { Projects } from './projects.ts';
import type { UnitWatchdogUnit } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

const notice = (title: string, extra: Partial<Notice> = {}): Notice => ({ kind: 'turnEnd', title, body: 'b', url: '#/s/x', tag: `t-${title}`, ...extra });

test('a cell\'s notice log: a hub that just started gets no backlog; then what came after; a restarted cell from its start', () => {
  const log = new NoticeLog();
  log.add(notice('old'));
  const first = log.answer({});
  assert.deepEqual(first.notices, [], 'a hub that names no boot hears nothing of what came before');
  assert.equal(first.seq, 1);
  log.add(notice('new'), ['ben']);
  const next = log.answer({ boot: first.boot, after: first.seq });
  assert.deepEqual(next.notices.map((n) => [n.notice.title, n.users]), [['new', ['ben']]]);
  assert.equal(next.seq, 2);
  assert.deepEqual(log.answer({ boot: first.boot, after: next.seq }).notices, []);
  // Another boot: this cell restarted since the hub last asked, so its whole log is new to the hub.
  assert.deepEqual(log.answer({ boot: 'another-run', after: 99 }).notices.map((n) => n.notice.title), ['old', 'new']);
});

test('a cell answers at most NOTICES_PER_ANSWER at a time and keeps at most its limit', () => {
  const log = new NoticeLog({ max: 120 });
  const { boot } = log.answer({});
  for (let i = 1; i <= 130; i++) log.add(notice(`n${i}`));
  const a = log.answer({ boot, after: 0 });
  assert.equal(a.notices.length, NOTICES_PER_ANSWER);
  assert.equal(a.notices[0].notice.title, 'n11', 'the oldest ten went');
  assert.equal(a.seq, a.notices.at(-1)!.seq);
  const b = log.answer({ boot, after: a.seq });
  assert.equal(b.notices[0].notice.title, 'n61');
});

test('the hub checks a cell\'s answers: junk is refused or cleaned, never passed on', () => {
  assert.equal(typeof checkNoticesAnswer(null), 'string');
  assert.equal(typeof checkNoticesAnswer({ boot: 'a b', seq: 1, notices: [] }), 'string');
  assert.equal(typeof checkNoticesAnswer({ boot: 'a', seq: -1, notices: [] }), 'string');
  assert.equal(typeof checkNoticesAnswer({ boot: 'a', seq: 1, notices: Array(NOTICES_PER_ANSWER + 1).fill({}) }), 'string');
  const a = checkNoticesAnswer({
    boot: 'b-1',
    seq: 9,
    notices: [
      { seq: 1, at: 5, notice: { kind: 'turnEnd', title: 'ok\u0007 title', body: 'x'.repeat(900), url: 'https://evil.example/', tag: 'a<b>' }, users: ['ben', '../etc', 7] },
      { seq: 2, at: 5, notice: { kind: 'rootkit', title: 'bad kind', body: '', url: '#/', tag: 't' } },
      { seq: 3, at: 5, notice: { kind: 'error', title: '', body: '', url: '#/', tag: 't' } },
      { seq: 4, at: 5, notice: { kind: 'error', title: 'users not a list', body: '', url: '#/', tag: 't' }, users: 'ben' },
      { seq: 5, at: 5, notice: { kind: 'permission', title: 'fine', body: 'b', url: '#/s/abc?x=1', tag: 'perm-1' } },
    ],
  });
  assert.ok(typeof a !== 'string');
  assert.deepEqual(
    a.notices.map((n) => [n.seq, n.notice.title, n.notice.url, n.notice.tag, n.notice.body.length, n.users]),
    [
      [1, 'ok  title', '#/', 'ab', 300, ['ben']],
      [5, 'fine', '#/s/abc?x=1', 'perm-1', 1, undefined],
    ],
  );
  assert.equal(typeof checkBadgeAnswer({ counts: [] }), 'string');
  assert.deepEqual(checkBadgeAnswer({ counts: { Ben: 3, scott: -1, 'a b': 2, loth: 5000, cassidy: 1.5 } }), { ben: 3, loth: 999 });
});

test('a relayed notice names its project, opens its page and keeps a tag of its own', () => {
  const r = relayedNotice('wingman', 'Wingman', notice('w1 finished'));
  assert.equal(r.title, 'Wingman: w1 finished');
  assert.equal(r.path, '/p/wingman/');
  assert.equal(r.tag, 'wingman:t-w1 finished');
  assert.equal(r.url, '#/s/x');
});

test("a cell's /internal/notices and /internal/badge answer from its log and its counts", async () => {
  const log = new NoticeLog();
  log.add(notice('one'));
  const sent: { status: number; body: unknown }[] = [];
  const deps: CellInternalDeps = {
    project: 'wingman',
    writePeople: () => ({ removed: [], changed: false }),
    closeUser: () => undefined,
    applySettings: () => undefined,
    readJson: async () => ({ boot: log.boot, after: 0 }),
    send: (_res, status, body) => void sent.push({ status, body }),
    notices: (b) => log.answer(b),
    badge: () => ({ ben: 2 }),
  };
  const req = (method: string) => ({ method }) as unknown as http.IncomingMessage;
  const res = {} as http.ServerResponse;
  await cellInternal(deps, req('POST'), res, '/internal/notices');
  await cellInternal(deps, req('POST'), res, '/internal/badge');
  assert.equal(sent[0].status, 200);
  assert.deepEqual((sent[0].body as { notices: { notice: Notice }[] }).notices.map((n) => n.notice.title), ['one']);
  assert.deepEqual(sent[1], { status: 200, body: { counts: { ben: 2 } } });
});

test('the hub collects a cell\'s notices and counts, relays only fresh ones, and drops a silent cell\'s counts', { timeout: 30_000 }, async (t) => {
  const secrets = tmpDir('w8913-s2c-');
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'wingman'), `${randomBytes(32).toString('hex')}\n`);
  let clock = 1_000_000;
  const log = new NoticeLog({ now: () => clock });
  let down = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (down) {
        res.writeHead(503).end('{}');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const answer = req.url === '/internal/notices' ? log.answer(body) : { counts: { ben: 4, scott: 1 } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const cell = { id: 'wingman', protocol: 'http:' as const, host: '127.0.0.1', port: (server.address() as { port: number }).port, remote: false };
  const relayed: { id: string; n: Notice; users?: string[] }[] = [];
  const lines: string[] = [];
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects: { cells: () => [cell], list: () => [{ id: 'wingman', name: 'Wingman' }] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: (l) => void lines.push(l),
    now: () => clock,
    relay: (id, n, users) => void relayed.push({ id, n, ...(users ? { users } : {}) }),
  });

  log.add(notice('before the hub started'));
  await proxy.pollNotices();
  assert.equal(relayed.length, 0, 'a hub that just started sends no backlog');

  log.add(notice('for ben'), ['ben']);
  await proxy.pollNotices();
  assert.equal(relayed.length, 1);
  assert.equal(relayed[0].id, 'wingman');
  assert.equal(relayed[0].n.title, 'Wingman: for ben');
  assert.equal(relayed[0].n.path, '/p/wingman/');
  assert.deepEqual(relayed[0].users, ['ben']);
  await proxy.pollNotices();
  assert.equal(relayed.length, 1, 'nothing twice');

  // A notice the hub sees only after NOTICE_MAX_AGE_MS (the hub was down) is not sent.
  log.add(notice('stale'));
  clock += NOTICE_MAX_AGE_MS + 1;
  await proxy.pollNotices();
  assert.equal(relayed.length, 1);

  assert.equal(proxy.badgeOf('wingman', 'Ben'), undefined, 'no count before the cell said one');
  assert.equal(proxy.answering('wingman'), undefined, 'w11540: not asked yet');
  await proxy.pollBadges();
  assert.equal(proxy.answering('wingman'), true);
  assert.equal(proxy.badgeOf('wingman', 'Ben'), 4);
  assert.equal(proxy.badgeOf('wingman', 'cassidy'), 0);
  clock += BADGE_MAX_AGE_MS + 1;
  assert.equal(proxy.badgeOf('wingman', 'ben'), undefined, 'an old count is not shown');

  await proxy.pollBadges();
  down = true;
  await proxy.pollBadges();
  await proxy.pollBadges();
  assert.equal(proxy.badgeOf('wingman', 'ben'), undefined, "a cell that stopped answering shows no count");
  assert.equal(proxy.downOf('wingman'), true, 'w8984: a cell behind a 503 is down');
  clock += BADGE_MAX_AGE_MS + 1;
  assert.equal(proxy.downOf('wingman'), false, 'an old miss says nothing');
  assert.equal(proxy.answering('wingman'), false, 'w11540: still not answering');
  assert.equal(lines.filter((l) => /badge failed/.test(l)).length, 1, 'a cell that is down is logged once');
  down = false;
  await proxy.pollBadges();
  assert.ok(lines.some((l) => /answers again/.test(l)));
  assert.equal(proxy.downOf('wingman'), false, 'a cell that answers again is not down');
  assert.equal(proxy.answering('wingman'), true);
});

// The notice that a project's portal is down (w11540, cellDownAlert.ts).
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

test('w11540: a cell that answers in between but keeps being stopped is told as down, and as back once it holds', () => {
  const { s, reports, start } = rig();
  const a = start();
  s.up.set(FF.id, true);
  s.unit = row({ active: 'active', attempts: 0, nextTryAt: undefined, downSince: '2026-12-24T22:06:05Z', why: 'it does not stay up: stopped and started again 3 times in the last 15 minutes; it ran out of memory' });
  a.tick([FF]);
  s.up.set(FF.id, false);
  a.tick([FF]);
  s.up.set(FF.id, true);
  a.tick([FF]);
  assert.equal(reports.length, 1);
  assert.match(reports[0][1], /has not stayed up since 2026-12-24 22:06 UTC\. Cause: "it does not stay up: .*"\. The server starts it again by itself each time\.$/);
  s.unit = row({ active: 'active', state: 'ok', attempts: 0 });
  a.tick([FF]);
  assert.equal(reports[1][0], 'Project "Final Factory" is running again');
});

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
  assert.match(reports[0][1], /not answered since 2026-12-24 22:10 UTC\. Cause: "it ran out of memory: .* 1536 MB"\. The server starts it again by itself, next at 2026-12-24 22:20 UTC \(2 tries so far\)\./);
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

test("the time told is the unit's own, not the hub's first look; giving up after real tries is told once more", () => {
  const { s, reports, start } = rig();
  // As on 2026-12-26: told with the deploy's time, by a watchdog that had never tried.
  s.file = { 'final-factory': { since: '2026-12-24T22:10:00.000Z', told: true } };
  s.unit = row({ state: 'gave-up', attempts: 0, downSince: '2026-12-24T17:52:00Z' });
  s.up.set(FF.id, false);
  const a = start();
  a.tick([FF]);
  assert.equal(reports.length, 0, 'no try was made: nothing new to tell');
  s.unit = row({ state: 'gave-up', attempts: 5, downSince: '2026-12-24T17:52:00Z' });
  a.tick([FF]);
  start().tick([FF]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'Project "Final Factory" is still down');
  assert.match(reports[0][1], /since 2026-12-24 17:52 UTC\. .*started it again 5 times/);
  s.unit = row({ downSince: 'odd' });
  a.tick([FF]);
  s.up.set(FF.id, true);
  a.tick([FF]);
  assert.deepEqual(reports.slice(1), [['Project "Final Factory" is running again', 'Its portal answers again after 4 h.']]);
});

test('what is said of each case', () => {
  const since = new Date(T0).toISOString();
  assert.match(describeDown({ ...FF, machine: 'beast' }, since, undefined), /on beast has not answered .* its own supervisor starts a stopped portal again/);
  assert.match(describeDown(FF, since, undefined), /The cause is not known yet\.$/);
  assert.match(describeDown(FF, since, row({ state: 'gave-up', attempts: 5 })), /started it again 5 times and it did not stay up, so it has stopped trying\. To have it started again, an owner says to their orchestrator: "Start the final-factory project's portal\." Or an owner opens the project's tab and clicks Start\. .* a person must look/);
  assert.match(describeDown(FF, since, row({ state: 'held' })), /stopped on purpose/);
});
