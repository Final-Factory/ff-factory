import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveRescueConfigError, moveRescueGate, moveRescueMode, pendingRescueText, rescueFoundWork, rescueText, type MoveRescueReport } from './moveRescue.ts';

test('w6998: with its gate shut, "on" is refused and read as "warn"', (t) => {
  assert.equal(moveRescueGate.onAllowed, true, 'the enforce PR opened it');
  moveRescueGate.onAllowed = false;
  t.after(() => (moveRescueGate.onAllowed = true));
  assert.equal(moveRescueMode({ default: 'on' }, 'beast'), 'warn');
  assert.equal(moveRescueMode({ machines: { lothdesktop: 'on' } }, 'lothdesktop'), 'warn');
  assert.match(moveRescueConfigError({ default: 'on' })!, /its own PR/);
  assert.match(moveRescueConfigError({ machines: { lothdesktop: 'on' } })!, /lothsahn's go/);
  assert.equal(moveRescueConfigError({ default: 'warn', machines: { m5: 'off' } }), undefined);
});

test('w6998: unset, the move rescue is on for LothDesktop only; a machine entry wins over the default', () => {
  assert.equal(moveRescueMode(undefined, 'lothdesktop'), 'on');
  assert.equal(moveRescueMode(undefined, 'LothDesktop'), 'on');
  assert.equal(moveRescueMode(undefined, 'beast'), 'off');
  assert.equal(moveRescueMode(undefined, undefined), 'off');
  assert.equal(moveRescueMode({ default: 'warn' }, 'beast'), 'warn');
  assert.equal(moveRescueMode({ default: 'warn', machines: { LOTHDESKTOP: 'on' } }, 'lothdesktop'), 'on');
  assert.equal(moveRescueMode({ default: 'on', machines: { beast: 'off' } }, 'beast'), 'off');
  assert.equal(moveRescueMode({ machines: { beast: 'bogus' } }, 'beast'), 'off');
});

test('w6998: moveRescue config is checked', () => {
  assert.equal(moveRescueConfigError({ default: 'warn', machines: { m5: 'on' } }), undefined);
  assert.equal(moveRescueConfigError({}), undefined);
  assert.match(moveRescueConfigError('on')!, /must be an object/);
  assert.match(moveRescueConfigError({ mode: 'on' })!, /no key "mode"/);
  assert.match(moveRescueConfigError({ default: 'yes' })!, /default must be/);
  assert.match(moveRescueConfigError({ machines: { m5: true } })!, /machines\.m5/);
});

const report = (over: Partial<MoveRescueReport> = {}): MoveRescueReport => ({ session: 'abcdef12', request: 'w9999', saved: true, at: '2026-11-29T00:00:00Z', checkouts: [], ...over });

test('w6998: the handover line names each rescue branch, bundle and attachment', () => {
  const r = report({
    checkouts: [
      { label: 'ffu slot3', branch: 'w9999-fix', dirty: 2, unpushed: 1, rescue: { ref: 'rescue/ffu-slot/slot3-abcdef12-0123abcd', sha: '0123abcd99887766', pushed: true } },
      { label: 'temp clone ff-factory', dirty: 0, unpushed: 3, rescue: { ref: 'rescue/move/w9999-abcdef12-11111111', sha: '1111111122', pushed: false, bundle: 'att_000000000002', error: 'denied' } },
      { label: 'sandbox slot1', dirty: 0, unpushed: 0 },
    ],
    temp: { dir: '/t', files: 4, bytes: 5 * 1024 * 1024, skipped: 1, sample: ['review/a.png'], attachment: 'att_000000000003' },
    slotRescues: [{ branch: 'rescue/ffu-slot/slot2-abcdef12-x', pushed: true, slot: 'slot2' }],
  });
  assert.ok(rescueFoundWork(r));
  const t = rescueText(r, 'beast');
  assert.match(t, /beast ffu slot3 \(on w9999-fix\) had 2 uncommitted file\(s\) and 1 commit\(s\) on no branch of origin's: saved and pushed as branch rescue\/ffu-slot\/slot3-abcdef12-0123abcd/);
  assert.match(t, /git fetch origin rescue\/ffu-slot\/slot3/);
  assert.match(t, /its push failed \(denied\), so it is in git bundle att_000000000002/);
  assert.match(t, /earlier take of beast ffu slot2 saved this worker's work as branch rescue\/ffu-slot\/slot2-abcdef12-x \(on origin\)/);
  assert.match(t, /4 file\(s\) \(5\.0 MB, 1 too big left out\) are in attachment att_000000000003/);
  assert.doesNotMatch(t, /sandbox slot1/);
  assert.doesNotMatch(t, /only reads/);
});

test('w6998: at "warn" the line says nothing was saved; with nothing found it says so', () => {
  const warn = report({ saved: false, checkouts: [{ label: 'sandbox slot2', branch: 'b', dirty: 1, unpushed: 0 }] });
  assert.match(rescueText(warn, 'lothdesktop'), /lothdesktop sandbox slot2 \(on b\) has 1 uncommitted file\(s\), not saved/);
  assert.match(rescueText(warn, 'lothdesktop'), /moveRescue "warn"/);
  const none = report({ checkouts: [{ label: 'sandbox slot2', dirty: 0, unpushed: 0 }], temp: { dir: '/t', files: 0, bytes: 0, skipped: 0, sample: [] } });
  assert.equal(rescueFoundWork(none), false);
  assert.match(rescueText(none, 'm5'), /found nothing unpushed/);
  assert.match(pendingRescueText('beast', 'abcdef12', 'w9999-fix'), /beast is offline.*on w9999-fix is pending/);
});

test('w6998, the ninth review of PR #1673, M-1: a checkout the rescue could not read is named, not "nothing unpushed"', () => {
  const r: MoveRescueReport = { session: 's', request: 'w1', saved: true, at: '', checkouts: [{ label: 'sandbox slot1', dirty: 0, unpushed: 0, error: 'not read: its .git is a link' }] };
  assert.equal(rescueFoundWork(r), true);
  const text = rescueText(r, 'pc');
  assert.doesNotMatch(text, /found nothing unpushed/);
  assert.match(text, /pc sandbox slot1 could not be read by the rescue \(not read: its \.git is a link\), so it may hold work/);
});
