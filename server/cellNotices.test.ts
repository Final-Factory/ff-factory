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
import { CellProxy } from './cellProxy.ts';
import type { Notice } from './notify.ts';
import type { Projects } from './projects.ts';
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
