import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_COMPUTERS_AFTER_MS, NoComputersAlert } from './noComputersAlert.ts';
import type { ProjectRecord } from './projects.ts';
import { linkOf, projectLinkText } from '../shared/projectLink.ts';

type Shares = ProjectRecord['machines'];
const share = (more: { pendingAssign?: boolean; leaving?: boolean; lapsed?: boolean } = {}) => ({ cap: 2, reserve: 1, ...more });

function rig() {
  const r = { now: Date.parse('2026-12-26T00:00:00Z'), saved: undefined as unknown, told: [] as string[][], savedAtTell: [] as string[] };
  const make = () =>
    new NoComputersAlert({
      now: () => r.now,
      load: () => r.saved,
      save: (v) => void (r.saved = JSON.parse(JSON.stringify(v))),
      report: (...a) => {
        r.savedAtTell.push(JSON.stringify(r.saved));
        r.told.push(a);
      },
    });
  let alert = make();
  return {
    r,
    restart: () => void (alert = make()),
    tick: (machines?: Shares, minutes = 0) => {
      r.now += minutes * 60_000;
      alert.tick([{ id: 'final-factory', name: 'Final Factory', machines }]);
    },
    none: () => alert.tick([]),
  };
}

test('w11545: where a computer stands with a project', () => {
  assert.equal(linkOf(undefined), 'none');
  assert.equal(linkOf(share()), 'connected');
  assert.equal(linkOf(share({ pendingAssign: true })), 'queued');
  assert.equal(linkOf(share({ leaving: true })), 'leaving');
  assert.equal(linkOf(share({ lapsed: true })), 'none');
  assert.equal(projectLinkText('connected'), undefined);
  assert.equal(projectLinkText(undefined), undefined);
  assert.match(projectLinkText('none')!, /not connected to this project/);
});

test('w11545: a project with no computers is told once after 15 minutes, across restarts, and once when it has one', () => {
  const { r, tick, restart } = rig();
  tick();
  tick(undefined, NO_COMPUTERS_AFTER_MS / 60_000 - 1);
  assert.equal(r.told.length, 0);
  restart();
  tick(undefined, 1);
  assert.equal(r.told.length, 1, 'the wait is kept over a restart');
  assert.match(r.told[0].join(' '), /"Final Factory" has no computers.*Projects page/);
  assert.match(r.savedAtTell[0], /"told":true/, 'saved before it is told');
  restart();
  tick(undefined, 60);
  assert.equal(r.told.length, 1);
  tick({ beast: share() }, 1);
  tick({ beast: share() }, 1);
  assert.equal(r.told.length, 2);
  assert.match(r.told[1].join(' '), /has a computer again.*beast/);
  tick({}, 1);
  tick({}, 15);
  assert.equal(r.told.length, 3, 'a new time without any is told again');
});

test('w11545: a queued computer is not connected, a short gap is not told, and a removed project is forgotten', () => {
  const { r, tick, none } = rig();
  tick({ beast: share() });
  tick({}, 1);
  tick({ beast: share() }, 5);
  tick({ beast: share({ pendingAssign: true }) }, 20);
  assert.equal(r.told.length, 0);
  tick({ beast: share({ pendingAssign: true }) }, 15);
  assert.equal(r.told.length, 1);
  assert.match(r.told[0][2], /Waiting to be connected: beast/);
  none();
  assert.deepEqual(r.saved, {});
  assert.equal(r.told.length, 1);
});
