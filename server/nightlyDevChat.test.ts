import test from 'node:test';
import assert from 'node:assert/strict';
import { isCurrentNight, loadedRerunDraft, nightlyDevChatText, parseNightlyReport } from './nightlyRules.ts';
import { postArgs } from './ffboxPost.ts';
import { nightlyQuietHolder } from '../machine/benchQuiet.ts';

test('isCurrentNight allows today/yesterday and rejects old nights (w11425)', () => {
  const now = Date.parse('2026-12-26T10:00:00Z');
  assert.equal(isCurrentNight('2026-12-26', now), true);
  assert.equal(isCurrentNight('2026-12-25', now), true);
  assert.equal(isCurrentNight('2026-12-23', now), false);
  assert.equal(isCurrentNight('2026-12-01', now), false);
});

test('nightlyDevChatText extracts TL;DR, strips mentions, and passes postArgs (w11425)', () => {
  const parsed = parseNightlyReport({
    v: 1,
    date: '2026-12-26',
    lab: 'lothdesktop',
    sha: 'a'.repeat(40),
    status: 'passed',
    counts: { ran: 55, passed: 55, failed: 0, flaky: 0, env: 0 },
    markdown: '# Nightly\n\n**TL;DR:** @ben All green: 55 of 55 scenarios passed. Ping <@12345>.\n',
    results: [],
  });
  assert.ok('report' in parsed);
  const text = nightlyDevChatText(parsed.report);
  assert.match(text, /^Nightly e2e 2026-12-26 on master aaaaaaaaa \(lothdesktop\)\./);
  assert.doesNotMatch(text, /@\w|<[@#]/);
  const checked = postArgs({ channel: 'dev_chat', text, key: 'nightly:2026-12-26', by: 'nightly:lothdesktop' });
  assert.ok('args' in checked, 'error' in checked ? checked.error : '');
});

test('parseNightlyReport parses recordOnly and loadedReruns and builds quiet-rerun draft (w11425)', () => {
  const parsed = parseNightlyReport({
    v: 1,
    date: '2026-12-26',
    lab: 'lothdesktop',
    sha: 'b'.repeat(40),
    status: 'passed',
    recordOnly: true,
    counts: { ran: 50, passed: 49, failed: 0, flaky: 0, env: 0, loaded: 1 },
    loadedReruns: [
      {
        scenario: 'CLIP-W1232-waypoint-cornering',
        class: 'loaded',
        reason: 'invariant ups failed: 7.7 heartbeats/s (floor 12, target 20)',
      },
    ],
    results: [],
  });
  assert.ok('report' in parsed);
  assert.equal(parsed.report.recordOnly, true);
  assert.equal(parsed.report.counts?.loaded, 1);
  assert.equal(parsed.report.loadedReruns?.length, 1);
  const draft = loadedRerunDraft(parsed.report, parsed.report.loadedReruns!);
  assert.match(draft.title, /quiet rerun of 1 speed-floor scenario/);
  assert.equal(draft.triage.class, 'follow-up');
});

test('nightlyQuietHolder activates only while a granted nightly battery ticket is live (w11425)', () => {
  assert.equal(nightlyQuietHolder([]), undefined);
  assert.equal(
    nightlyQuietHolder([{ ticket: 't1', what: 'build_player win', pid: 100, granted: { at: 'now', ts: 1 } }]),
    undefined,
  );
  const h = nightlyQuietHolder(
    [{ ticket: 't2', what: 'nightly battery 2026-12-26', pid: 200, session: 's1', sandbox: 'slot2', granted: { at: 'now', ts: 1 } }],
    (pid) => pid === 200,
  );
  assert.ok(h);
  assert.equal(h.ticket, 't2');
  assert.equal(h.session, 's1');
  assert.equal(h.ownerPid, 200);
  assert.deepEqual(h.sandboxes, ['slot2']);
  // Dead pid or revoked ticket yields undefined
  assert.equal(
    nightlyQuietHolder(
      [{ ticket: 't2', what: 'nightly battery 2026-12-26', pid: 200, granted: { at: 'now', ts: 1 } }],
      () => false,
    ),
    undefined,
  );
});
