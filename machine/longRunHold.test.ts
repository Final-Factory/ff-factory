import { test } from 'node:test';
import assert from 'node:assert/strict';
import { longRunHolds, nightWords } from './longRunHold.ts';
import type { NightState } from './switchHolds.ts';

test('w8417: the live agents a night runs under: only live ones with a checkout, each checkout asked once, a failing read holds nothing, nor a night that does not say its pid and start', () => {
  const night = { tag: '2026-12-05', status: 'running', request: 'w8398', attempt: 2, step: 'BAL-early-economy-gatling', pid: 58300, started: 1796461200.25 } as NightState;
  assert.equal(nightWords(night), 'night 2026-12-05 (w8398), attempt 2, step BAL-early-economy-gatling, pid 58300');
  assert.equal(nightWords({ status: 'running' } as NightState), 'night unnamed');
  const asked: string[] = [];
  const holds = longRunHolds(
    [
      { session: 'a', cwd: '/w/slot3', live: true },
      { session: 'b', cwd: '/w/slot3', live: true },
      { session: 'c', cwd: '/w/slot3', live: false },
      { session: 'd', live: true },
      { session: 'e', cwd: '/w/slot4', live: true },
      { session: 'f', cwd: '/w/broken', live: true },
      { session: 'g', cwd: '/w/nostart', live: true },
    ],
    (cwd) => {
      asked.push(cwd);
      if (cwd === '/w/broken') throw new Error('unreadable');
      if (cwd === '/w/nostart') return [{ ...night, started: undefined }, { ...night, pid: undefined }];
      return cwd === '/w/slot3' ? [night] : [];
    },
  );
  assert.deepEqual(holds, [
    { session: 'a', what: nightWords(night) },
    { session: 'b', what: nightWords(night) },
  ]);
  assert.deepEqual(asked, ['/w/slot3', '/w/slot4', '/w/broken', '/w/nostart']);
});
