// w8420: the small timed computer here was lothlaptop, which takes no timed runs (its noGpuWork and noLoadTests settings, w8509); lunalaptop stands in (it sorts where lothlaptop did).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TimedRuns } from './timedRuns.ts';
import { TIMED_DEFAULTS, type TimedRunOrder } from '../shared/timedRun.ts';
import type { AttachmentStore } from './attachments.ts';
import type { Machine } from '../shared/types.ts';

/**
 * w7026: LunaLaptop powered off at 16:24Z, 16:43Z and 16:57Z on 2026-11-29 (Kernel-Power 41, bugcheck 0, no power
 * button), each time 2 to 4 minutes into timed run tr_35fbf3aa1f's uncapped player legs. Each power-on's hello sent the
 * run again, and it took the laptop down again. A run whose machine booted after its last report is failed, not resent;
 * a daemon restart on a machine that stayed up (an update) still sends its run again.
 */
function rig(t: { after(fn: () => void): void }, state: 'running' | 'sent', updatedAt: string) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w7026-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const order = { id: 'tr_35fbf3aa1f', what: 'w4851', requests: ['w4851'], session: 'sess-d73cd236', variants: [], save: { id: 'att_s', name: 'bench.zip', size: 1, sha256: '0'.repeat(64) }, pieceIds: {}, settings: { ...TIMED_DEFAULTS } } as unknown as TimedRunOrder;
  fs.mkdirSync(path.join(d, 'portal'));
  fs.writeFileSync(path.join(d, 'portal', 'timed-runs.json'), JSON.stringify({ runs: [{ id: order.id, session: order.session, requests: ['w4851'], what: 'w4851', from: 'lunalaptop', machine: 'lunalaptop', state, line: 'turn 1: holds the exclusive bench ticket t00000017', createdAt: updatedAt, updatedAt, order }], pieces: {} }));
  const posted: { type: string; id?: string }[] = [];
  const notes: string[] = [];
  const tr = new TimedRuns({
    dataDir: path.join(d, 'portal'),
    store: { forget: () => {}, grant: () => {}, get: () => ({ id: 'att_s', sha256: '0'.repeat(64) }) } as unknown as AttachmentStore,
    machines: () => [{ id: 'lunalaptop', platform: 'win32' } as unknown as Machine],
    isOnline: () => true,
    offers: () => true,
    post: (_id, msg) => (posted.push(msg as never), true),
    deliver: async () => ({ queued: true }) as never,
    note: (_requests, line) => void notes.push(line),
    log: () => {},
  });
  return { tr, posted, notes };
}

test('w7026: a run whose legs played when its computer went down is not sent again on the next hello', (t) => {
  const { tr, posted, notes } = rig(t, 'running', '2026-11-29T16:23:24.000Z');
  tr.onHello('lunalaptop', [], '2026-11-29T16:34:00.500Z');
  const r = tr.get('tr_35fbf3aa1f');
  assert.equal(r?.state, 'failed');
  assert.match(r?.error ?? '', /lunalaptop went down while its legs played \(it booted at 16:34Z, after the run's last report at 16:23Z\)/);
  assert.ok(!posted.some((m) => m.type === 'timed_run'), 'nothing is sent to the laptop again');
  assert.ok(notes.some((n) => /FAILED: lunalaptop went down/.test(n)), notes.join(' | '));
});

test('w7026: a daemon restart on a computer that stayed up still sends its run again', (t) => {
  const { tr } = rig(t, 'running', '2026-11-29T16:23:24.000Z');
  tr.onHello('lunalaptop', [], '2026-11-29T15:58:54.500Z');
  assert.notEqual(tr.get('tr_35fbf3aa1f')?.state, 'failed');
  assert.equal(tr.get('tr_35fbf3aa1f')?.error, undefined);
});

test('w7026: a run only sent (no leg played yet), or a hello from an older daemon without a boot time, is sent again', (t) => {
  const a = rig(t, 'sent', '2026-11-29T16:23:24.000Z');
  a.tr.onHello('lunalaptop', [], '2026-11-29T16:34:00.500Z');
  assert.notEqual(a.tr.get('tr_35fbf3aa1f')?.state, 'failed');
  const b = rig(t, 'running', '2026-11-29T16:23:24.000Z');
  b.tr.onHello('lunalaptop', []);
  assert.notEqual(b.tr.get('tr_35fbf3aa1f')?.state, 'failed');
});
