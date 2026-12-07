import '../server/testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  FFU_NEW_SLOT_MIN_FREE_GB,
  FFU_TAKE_MIN_FREE_GB,
  NoFreeSlot,
  TAKE_ADMISSION_LOG_FILE,
  liveTakeAdmissionMode,
  readSlotState,
  realFfuSlotDeps,
  releaseSlot,
  slotCheckout,
  slotsBase,
  takeAdmissionFile,
  takeAdmissionModeLine,
  takeAdmissionModeOf,
  takeSlot,
  takeSlotWaiting,
  writeTakeAdmissionFile,
  FFU_SLOT_RPC_OWNED,
  type FfuSlotDeps,
  type TakeAdmissionModeName,
} from './ffuSlots.ts';

/**
 * w8623: take admission. m3 fell to 10 GB free with three workers on slot1..slot3; a take that adds a concurrent holder waits
 * while the disk has under FFU_TAKE_MIN_FREE_GB free (mode on), says it would (warn, the default), or is as before (off).
 */

{
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
  [['maintenance.auto', 'false'], ['gc.auto', '0']].forEach(([k, v], i) => {
    process.env[`GIT_CONFIG_KEY_${n + i}`] = k;
    process.env[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  process.env.GIT_CONFIG_COUNT = String(n + 2);
}

const NOW = Date.now();
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));
const A = 'aaaa1111';
const B = 'bbbb2222';
const C = 'cccc3333';
const LIVE = [A, B, C];

function git(args: string[], cwd?: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function world(t: { after: (fn: () => void) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8623-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const work = path.join(base, 'src');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'main'], work);
  git(['config', 'user.email', 't@example.com'], work);
  git(['config', 'user.name', 't'], work);
  fs.writeFileSync(path.join(work, 'Cargo.toml'), '[workspace]\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'one'], work);
  const remote = path.join(base, 'origin.git');
  git(['clone', '-q', '--bare', work, remote]);
  const root = path.join(base, 'install');
  fs.mkdirSync(root);
  return { root, remote };
}

function deps(root: string, session: string, o: { mode?: TakeAdmissionModeName; freeGB?: number; env?: NodeJS.ProcessEnv; live?: readonly string[]; owners?: object; resumable?: readonly string[]; when?: number } = {}): FfuSlotDeps & { said: string[] } {
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session, ...o.env });
  return {
    ...real,
    procs: undefined,
    partialView: undefined,
    max: 2,
    facts: { at: new Date(NOW).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: [...(o.live ?? LIVE)], resumable: [...(o.resumable ?? [])], open: [], closed: [], ...(o.owners ? { owners: o.owners } : {}) } as FfuSlotDeps['facts'],
    freeGB: () => o.freeGB ?? 500,
    ...(o.when ? { now: () => o.when! } : {}),
    ...(o.mode ? { admissionMode: () => o.mode! } : {}),
    write: () => {},
    say: (s) => void said.push(s),
    said,
  };
}

/** slot1 held by A, slot2 made by C and released: free, and the one a take by B picks. */
function crowded(t: { after: (fn: () => void) => void }) {
  const { root, remote } = world(t);
  assert.equal(takeSlot(deps(root, A), { remote }), 'slot1');
  const c = deps(root, C);
  assert.equal(takeSlot(c, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(c), ['slot2']);
  return { root, remote };
}

const head = (root: string, id: string) => git(['rev-parse', 'HEAD'], slotCheckout(root, id));

test('w8623: mode on, low disk, another worker holds a slot: the take waits with the picked slot untouched, and the taker is in line', (t) => {
  const { root, remote } = crowded(t);
  const before = readSlotState(root);
  const headBefore = head(root, 'slot2');
  const b = deps(root, B, { mode: 'on', freeGB: 20 });
  assert.throws(
    () => takeSlot(b, { remote }),
    (e: unknown) => e instanceof NoFreeSlot && /slot2 is free, but 20\.0 GB is free on this disk and 1 other worker\(s\) are building in ffu slots \(slot1 \(aaaa1111\)\)/.test(e.message) && /\(w8623 take admission\)/.test(e.message) && /ffu-slot take --wait/.test(e.message),
  );
  const after = readSlotState(root);
  assert.deepEqual(after.slots, before.slots, 'no holder field, branch, time or rescue of any slot changed');
  assert.equal(head(root, 'slot2'), headBefore, 'the checkout is as it was');
  assert.deepEqual(after.waiters?.map((w) => w.session), [B], 'in line');
  assert.deepEqual(b.said, [], 'a refusal says nothing of its own: the throw is the message');
});

test('w8623: mode on, low disk, nobody else holds a slot: the take goes through (one worker can always build)', (t) => {
  const { root, remote } = world(t);
  const c = deps(root, C);
  assert.equal(takeSlot(c, { remote }), 'slot1');
  releaseSlot(c);
  assert.equal(takeSlot(deps(root, B, { mode: 'on', freeGB: 10 }), { remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0]?.holder, B);
});

test('w8623: mode on, low disk: a worker keeps the slot it holds, whoever else holds one', (t) => {
  const { root, remote } = crowded(t);
  const low = deps(root, A, { mode: 'on', freeGB: 10 });
  assert.equal(takeSlot(low, { remote }), 'slot1');
  assert.deepEqual(low.said, []);
});

test('w8623: mode warn (the default): the take goes through, says it would wait, and logs one JSON line', (t) => {
  const { root, remote } = crowded(t);
  const b = deps(root, B, { mode: 'warn', freeGB: 20 });
  assert.equal(takeSlot(b, { remote }), 'slot2');
  const line = b.said.find((s) => s.startsWith('ffu-slot: warn-only (take admission warn, w8623): with the rule on this take would have waited: '));
  assert.ok(line, b.said.join(''));
  assert.match(line, /slot2 is free, but 20\.0 GB is free on this disk and 1 other worker\(s\) are building in ffu slots \(slot1 \(aaaa1111\)\)/);
  assert.doesNotMatch(line, /ffu-slot take --wait/, 'the advice is for a worker that waits');
  const logged = fs.readFileSync(path.join(slotsBase(root), TAKE_ADMISSION_LOG_FILE), 'utf8').trim().split('\n');
  assert.equal(logged.length, 1);
  const row = JSON.parse(logged[0]!);
  assert.deepEqual({ ...row, at: typeof row.at }, { at: 'string', session: B, slot: 'slot2', freeGB: 20, building: ['slot1'], mode: 'warn' });
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot2')?.holder, B);
});

test('w8623: the default with no mode file and no variable is warn, and a log that cannot be written never fails the take', (t) => {
  const { root, remote } = crowded(t);
  const b = deps(root, B, { freeGB: 20 });
  assert.equal(b.admissionMode?.(), 'warn');
  fs.mkdirSync(path.join(slotsBase(root), TAKE_ADMISSION_LOG_FILE));
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.ok(b.said.some((s) => s.includes('would have waited')));
});

test('w8623: mode off is as before, and so is mode on with enough disk', (t) => {
  for (const [mode, freeGB] of [['off', 5], ['on', FFU_TAKE_MIN_FREE_GB], ['on', 500]] as const) {
    const { root, remote } = crowded(t);
    const b = deps(root, B, { mode, freeGB });
    assert.equal(takeSlot(b, { remote }), 'slot2', `${mode} ${freeGB}`);
    assert.deepEqual(b.said.filter((s) => s.includes('admission')), [], `${mode} ${freeGB}`);
    assert.equal(fs.existsSync(path.join(slotsBase(root), TAKE_ADMISSION_LOG_FILE)), false, `${mode} ${freeGB}: nothing logged`);
  }
});

test('w8623: a new slot with another holder under mode on keeps the 40 GB floor, and is made at 40', (t) => {
  assert.ok(FFU_TAKE_MIN_FREE_GB < FFU_NEW_SLOT_MIN_FREE_GB);
  const { root, remote } = world(t);
  assert.equal(takeSlot(deps(root, A), { remote }), 'slot1');
  for (const gb of [FFU_TAKE_MIN_FREE_GB, 36, 39.9]) {
    assert.throws(() => takeSlot(deps(root, B, { mode: 'on', freeGB: gb }), { remote }), (e: unknown) => e instanceof NoFreeSlot && /a new one is not made with \d+ GB free \(under 40 GB\)/.test(e.message));
    assert.equal(readSlotState(root).slots.length, 1, `${gb}: no slot was made`);
  }
  assert.equal(takeSlot(deps(root, B, { mode: 'on', freeGB: FFU_NEW_SLOT_MIN_FREE_GB }), { remote }), 'slot2');
});

test('w8623: take --wait on a refused take gets the slot once the other holder releases it', (t) => {
  const { root, remote } = crowded(t);
  const b = deps(root, B, { mode: 'on', freeGB: 20 });
  let slept = 0;
  b.sleep = () => {
    if (++slept === 1) assert.deepEqual(releaseSlot(deps(root, A)), ['slot1']);
  };
  let at = NOW;
  b.now = () => (at += 1000);
  assert.match(takeSlotWaiting(b, { remote }, 5), /^slot[12]$/, 'with nobody else holding a slot, any free one');
  assert.equal(slept, 1);
});

test('w8623: the mode file is read before the environment, and the environment when there is no file', (t) => {
  const { root, remote } = crowded(t);
  const env = { FF_FFU_TAKE_ADMISSION: 'on' };
  assert.equal(liveTakeAdmissionMode(root, env), 'on', 'no file: the environment');
  assert.equal(liveTakeAdmissionMode(root, {}), 'warn', 'neither: warn');
  writeTakeAdmissionFile(root, 'off');
  assert.equal(JSON.parse(fs.readFileSync(takeAdmissionFile(root), 'utf8')).mode, 'off');
  assert.equal(liveTakeAdmissionMode(root, env), 'off', 'the file wins over the environment');
  const b = deps(root, B, { freeGB: 5, env });
  assert.equal(takeSlot(b, { remote }), 'slot2', 'a running agent whose environment says on, and a file that says off, takes');
  writeTakeAdmissionFile(root, 'on');
  const again = deps(root, A, { freeGB: 5, env: { FF_FFU_TAKE_ADMISSION: 'off' } });
  assert.equal(again.admissionMode?.(), 'on', 'and a flip to on reaches it the same way');
});

test('w8623: daemon.json ffuTakeAdmissionMode parses on, warn and off, falls back to warn, and the daemon says it at start', () => {
  assert.equal(takeAdmissionModeOf({}), 'warn');
  assert.equal(takeAdmissionModeOf({ ffuTakeAdmissionMode: 'on' }), 'on');
  assert.equal(takeAdmissionModeOf({ ffuTakeAdmissionMode: 'Off' }), 'off');
  assert.equal(takeAdmissionModeOf({ ffuTakeAdmissionMode: 'yes' }), 'warn');
  assert.equal(takeAdmissionModeLine({}), "ffu slots' take admission (wait while the disk cannot hold another build): warn (the default) (w8623)");
  assert.match(takeAdmissionModeLine({ ffuTakeAdmissionMode: 'on' }), /: on \(daemon\.json ffuTakeAdmissionMode\) \(w8623\)$/);
  assert.match(takeAdmissionModeLine({ ffuTakeAdmissionMode: 1 }), /: warn \(daemon\.json ffuTakeAdmissionMode 1 is not "on", "warn" or "off"\)/);
  assert.ok((FFU_SLOT_RPC_OWNED as readonly string[]).includes(TAKE_ADMISSION_LOG_FILE), "a brokered take's write of the log is the daemon's, not a worker's");
});

test('w8623 (first review): a slot whose holder is gone, or runs on no open request, is a swap, not another build: on takes it at low disk', (t) => {
  for (const [what, o] of [['gone', { live: [B] }], ['on no open request', { owners: {} }]] as const) {
    const { root, remote } = world(t);
    assert.equal(takeSlot(deps(root, A), { remote }), 'slot1');
    const b = deps(root, B, { mode: 'on', freeGB: 20, ...o });
    assert.equal(takeSlot(b, { remote }), 'slot1', what);
    assert.equal(readSlotState(root).slots[0]?.holder, B, what);
  }
});

test('w8623 (second review): a worker’s second slot is its own build, so it is not held up; a stopped holder or one idle past 25 min holds up nobody', (t) => {
  {
    const { root, remote } = crowded(t);
    git(['push', '-q', remote, 'main:feat'], path.join(path.dirname(root), 'src'));
    assert.equal(takeSlot(deps(root, A, { mode: 'on', freeGB: 20 }), { remote, branch: 'feat' }), 'slot2');
  }
  const own = () => ({ requests: [{ id: 'w1', status: 'active', with: true }] });
  const owners = { [A]: own(), [B]: own(), [C]: own() };
  for (const [what, o] of [
    ['stopped with its request open, an hour on', { live: [B], resumable: [A], when: NOW + 60 * 60_000 }],
    ['running but idle for 26 min', { when: NOW + 26 * 60_000 }],
  ] as const) {
    const { root, remote } = crowded(t);
    assert.equal(takeSlot(deps(root, B, { mode: 'on', freeGB: 20, owners, ...o }), { remote }), 'slot2', what);
  }
});

test('w8623 (second review): the warn line comes once the take went through', (t) => {
  const { root, remote } = crowded(t);
  const b = deps(root, B, { mode: 'warn', freeGB: 20 });
  assert.equal(takeSlot(b, { remote }), 'slot2');
  const i = b.said.findIndex((s) => s.includes('would have waited'));
  assert.ok(i >= 0 && i === b.said.length - 1, b.said.join(''));
});
