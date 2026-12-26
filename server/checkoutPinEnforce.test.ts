import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { recordForeign, saveWork } from './saveWork.ts';
import { CHECKOUT_PIN_VAR, checkoutPinConfigError, checkoutPinFile, checkoutPinMode, checkoutPinModeOf, FOREIGN_FILE, liveCheckoutPinMode, pinRefusal, writeCheckoutPinFile, type CheckoutPinMode } from './checkoutPin.ts';
import { Daemon } from '../machine/daemon.ts';
import { readSlotState, realFfuSlotDeps, rescueWork, slotCheckout, sweepSlots, takeSlot, takeSlotWaiting, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { startCheck } from './startChecks.ts';

/**
 * w7100, the enforce stage of w7089's checkout pin (server/checkoutPin.ts): under "enforce" a pin warning refuses the save or
 * the ffu slot rescue before git writes, the work stays where it was, and the portal's checkoutPin setting set back to "warn"
 * (no one at the machine) restores w7089's behaviour on the same checkout. With w7099's findings M1 and L1.
 */

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
const fwd = (p: string) => p.replace(/\\/g, '/');

function repos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-pin-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  sh(work, 'config', 'user.email', 't@t');
  sh(work, 'config', 'user.name', 't');
  sh(work, 'switch', '-q', '-c', 'develop');
  fs.writeFileSync(path.join(work, 'a.cs'), 'a');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-q', '-m', 'base');
  sh(work, 'push', '-q', '-u', 'origin', 'develop');
  sh(work, 'switch', '-q', '-c', 'w1-feature');
  fs.mkdirSync(path.join(root, 'outside'));
  return { root, origin, work, outside: path.join(root, 'outside'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function onOrigin(origin: string, branch: string): string[] {
  const r = spawnSync('git', ['-C', origin, 'ls-tree', '-r', '--name-only', branch], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

/** A directory link of the platform's kind: a junction on Windows (no privilege needed), a symlink elsewhere. */
function dirLink(target: string, at: string) {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/** S-2's checkout: a link inside .git where a commit writes the branch's reflog; and the worker's uncommitted file. */
function linkedLogs() {
  const r = repos();
  const logs = path.join(r.root, 'outside-logs');
  fs.mkdirSync(logs);
  const heads = path.join(r.work, '.git', 'logs', 'refs', 'heads');
  fs.rmSync(heads, { recursive: true, force: true });
  dirLink(logs, heads);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'x');
  return { ...r, logs };
}

test('w7100: the mode setting: LothDesktop enforces by default, every other machine warns, a machine entry wins, and anything else reads as warn', () => {
  assert.equal(checkoutPinMode(undefined, 'lothdesktop'), 'enforce');
  assert.equal(checkoutPinMode(undefined, 'LothDesktop'), 'enforce');
  for (const m of ['beast', 'biscuit', 'lothlaptop', 'm3', 'm5', undefined]) assert.equal(checkoutPinMode(undefined, m), 'warn', String(m));
  assert.equal(checkoutPinMode({ machines: { LOTHDESKTOP: 'warn' } }, 'lothdesktop'), 'warn', 'the recovery switch for LothDesktop');
  assert.equal(checkoutPinMode({ default: 'warn' }, 'lothdesktop'), 'warn', 'a default set from the portal wins over the built-in per-machine one');
  assert.equal(checkoutPinMode({ default: 'enforce' }, 'beast'), 'enforce');
  assert.equal(checkoutPinMode({ default: 'enforce', machines: { beast: 'warn' } }, 'beast'), 'warn');
  assert.equal(checkoutPinMode({ machines: { beast: 'nonsense' } }, 'beast'), 'warn');
  assert.equal(checkoutPinModeOf('enforce'), 'enforce');
  for (const v of [undefined, '', 'ENFORCE', 'on', 'warn']) assert.equal(checkoutPinModeOf(v), 'warn', String(v));
  assert.equal(checkoutPinConfigError({ default: 'warn', machines: { lothdesktop: 'enforce' } }), undefined);
  assert.match(checkoutPinConfigError({ default: 'on' }) ?? '', /default must be "warn" or "enforce"/);
  assert.match(checkoutPinConfigError({ machines: { beast: 'off' } }) ?? '', /machines\.beast must be/);
  assert.match(checkoutPinConfigError({ lothdesktop: 'warn' }) ?? '', /no key "lothdesktop"/);
  assert.match(checkoutPinConfigError('warn') ?? '', /must be an object/);
});

test('w7100: under enforce a save whose pin warns is refused before git writes: the work stays uncommitted, nothing is pushed or written through the link', async (t) => {
  const r = linkedLogs();
  t.after(r.cleanup);
  const head = sh(r.work, 'rev-parse', 'HEAD');
  await assert.rejects(saveWork({ dir: r.work, branch: 'w1-feature', message: 'm', pinMode: 'enforce' }), /^Error: refused \(w7100 checkoutPin enforce\): its \.git\/logs\/refs\/heads is a link.*nothing was saved: the work stays uncommitted.*set_app_config checkoutPin/);
  assert.equal(sh(r.work, 'rev-parse', 'HEAD'), head, 'no commit');
  assert.match(sh(r.work, 'status', '--porcelain'), /\?\? mine\.cs/, 'the work is still there, uncommitted');
  assert.deepEqual(onOrigin(r.origin, 'w1-feature'), [], 'nothing pushed');
  assert.deepEqual(fs.readdirSync(r.logs), [], 'git wrote nothing through the link');
});

test('w7100 recovery: the portal setting flipped back to warn saves the same checkout as w7089 did (said, and saved), with no one at the machine', async (t) => {
  const r = linkedLogs();
  t.after(r.cleanup);
  const enforced: { machines: Record<string, CheckoutPinMode> } = { machines: { lothdesktop: 'enforce' } };
  await assert.rejects(saveWork({ dir: r.work, branch: 'w1-feature', message: 'm', pinMode: checkoutPinMode(enforced, 'lothdesktop') }), /refused \(w7100/);
  // The way back: set_app_config checkoutPin { machines: { lothdesktop: "warn" } }; the daemon reads its mode from that push.
  const res = await saveWork({ dir: r.work, branch: 'w1-feature', message: 'm', pinMode: checkoutPinMode({ machines: { lothdesktop: 'warn' } }, 'lothdesktop') });
  assert.ok(res.notes.some((n) => /^w7089 warn: its \.git\/logs\/refs\/heads is a link/.test(n)), res.notes.join('\n'));
  assert.ok(res.pushed && onOrigin(r.origin, 'w1-feature').includes('mine.cs'), JSON.stringify(res));
});

test('w7100: a normal checkout saves under enforce as before (no lockout)', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'x');
  const res = await saveWork({ dir: r.work, branch: 'w1-feature', message: 'm', pinMode: 'enforce' });
  assert.ok(res.pushed && !res.notes.some((n) => /w7089|w7100/.test(n)), res.notes.join('\n'));
});

test('w7100 (w7099 M1): the record of foreign untracked files replaces a link at its name instead of writing through it', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const victim = path.join(r.outside, 'victim.txt');
  fs.writeFileSync(victim, 'keep me\n');
  const at = path.join(r.work, '.git', FOREIGN_FILE);
  fs.linkSync(victim, at); // a hard link: no privilege needed on Windows
  fs.writeFileSync(path.join(r.work, 'left.cs'), 'x');
  assert.deepEqual(await recordForeign(r.work, 'w1-feature', {}), ['left.cs']);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me\n', 'written through the hard link');
  assert.equal(fs.lstatSync(at).nlink, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(at, 'utf8')), { branch: 'w1-feature', files: ['left.cs'] });
  // The S-2 look counts it too, so a link put there later is a warning (and refused under enforce).
  fs.rmSync(at);
  fs.linkSync(victim, at);
  await assert.rejects(saveWork({ dir: r.work, branch: 'w1-feature', message: 'm', pinMode: 'enforce' }), new RegExp(`its \\.git/${FOREIGN_FILE.replace(/\./g, '\\.')} is a hard link`));
});

test('w7100: under enforce the record is not written where the pin warns, and the warning is said in warn (w7099 L3)', async (t) => {
  const r = linkedLogs();
  t.after(r.cleanup);
  await assert.rejects(recordForeign(r.work, 'w1-feature', { pinMode: 'enforce' }), /refused \(w7100.*record of the untracked files/);
  assert.equal(fs.existsSync(path.join(r.work, '.git', FOREIGN_FILE)), false);
  const said: string[] = [];
  assert.deepEqual(await recordForeign(r.work, 'w1-feature', { pinMode: 'warn' }, (l) => void said.push(l)), ['mine.cs']);
  assert.ok(said.some((l) => /^w7089 warn: its \.git\/logs\/refs\/heads is a link/.test(l)), said.join('\n'));
});

// The ffu slots (machine/ffuSlots.ts): a take under enforce never resets a checkout whose rescue was refused.

const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));
function g(args: string[], cwd?: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function ffuWorld(t: { after: (fn: () => void) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w7100-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const src = path.join(base, 'src');
  fs.mkdirSync(src);
  g(['init', '-q', '-b', 'main'], src);
  g(['config', 'user.email', 't@example.com'], src);
  g(['config', 'user.name', 't'], src);
  fs.writeFileSync(path.join(src, 'Cargo.toml'), '[workspace]\n');
  g(['add', '.'], src);
  g(['commit', '-qm', 'one'], src);
  g(['checkout', '-qb', 'feat'], src);
  g(['checkout', '-q', 'main'], src);
  const remote = path.join(base, 'origin.git');
  g(['clone', '-q', '--bare', src, remote]);
  const root = path.join(base, 'install');
  fs.mkdirSync(root);
  return { base, root, remote };
}

const NOW = Date.now();
function at(root: string, session: string, live: string[], mode?: CheckoutPinMode): FfuSlotDeps & { said: string[] } {
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session, ...(mode ? { [CHECKOUT_PIN_VAR]: mode } : {}) });
  const owners = { [session]: { requests: [{ id: 'w1', status: 'active', with: true }] } };
  return {
    ...real,
    refusalFreshMs: undefined, // w10397: every look judges the slots
    max: 1,
    facts: { at: new Date(NOW + 60_000).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live, resumable: [], open: [], closed: [], owners, known: ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'] } as unknown as FfuSlotDeps['facts'],
    now: () => NOW + 60_000,
    freeGB: () => 500,
    write: () => undefined,
    say: (s) => void said.push(s),
    said,
  };
}

/** aaaa1111's slot1, its work uncommitted, its `.git` pointed at a git folder of its own (a layout the pin does not know). */
function plantedSlot(t: { after: (fn: () => void) => void }) {
  const w = ffuWorld(t);
  takeSlot(at(w.root, 'aaaa1111', ['aaaa1111']), { branch: 'feat', remote: w.remote });
  const wt = slotCheckout(w.root, 'slot1');
  fs.writeFileSync(path.join(wt, 'wip.rs'), '// not committed\n');
  const own = path.join(w.base, 'own.git');
  g(['init', '-q', '--bare', own]);
  fs.rmSync(path.join(wt, '.git'), { recursive: true, force: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${fwd(own)}\n`);
  return { ...w, wt };
}

function take(d: FfuSlotDeps, remote: string): string {
  try {
    takeSlot(d, { branch: 'feat', remote });
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

test('w7100: under enforce a take whose rescue the pin refuses fails, and the holder keeps the slot and its uncommitted work (no reset, no clean)', (t) => {
  const w = plantedSlot(t);
  const b = at(w.root, 'bbbb2222', ['bbbb2222'], 'enforce');
  assert.equal(b.pinMode, 'enforce', 'ffu-slot reads the mode from the environment the daemon sets');
  const err = take(b, w.remote);
  // w7321 M2: the take skips the slot (at most 1 here, so none other to take) rather than trying its rescue: no reset either way.
  assert.match(err, /all 1 ffu slots are held \(slot1: refused \(w7100 checkoutPin enforce\): not pinned: its \.git file names .*it was skipped, its checkout neither rescued nor reset/);
  // The rescue itself refuses too, before any git call (the sweep's path and a take's own last guard).
  const slot = readSlotState(w.root).slots.find((s) => s.id === 'slot1')!;
  assert.throws(() => rescueWork(b, slot), /slot1: refused \(w7100 checkoutPin enforce\): not pinned: .*aaaa1111's work there was not rescued, and the slot was not reset/);
  assert.equal(fs.readFileSync(path.join(w.wt, 'wip.rs'), 'utf8'), '// not committed\n', 'the holder\'s work is where it was');
  const st = readSlotState(w.root);
  assert.equal(st.slots.find((s) => s.id === 'slot1')?.holder, 'aaaa1111', 'still the holder\'s');
  assert.deepEqual(st.rescues ?? [], []);
});

test('w7100 recovery: the same take with the mode back at warn rescues and takes the slot, as w7089 did', (t) => {
  const w = plantedSlot(t);
  assert.notEqual(take(at(w.root, 'bbbb2222', ['bbbb2222'], 'enforce'), w.remote), '');
  const b = at(w.root, 'bbbb2222', ['bbbb2222'], 'warn');
  const err = take(b, w.remote);
  assert.match(b.said.join('') + err, /w7089 warn: not pinned: its \.git file names/);
  assert.doesNotMatch(err, /refused .w7100/);
});

test('w7100: the daemon\'s sweep under enforce keeps a slot whose rescue the pin refuses held, with its work, and goes on', (t) => {
  const w = plantedSlot(t);
  const d = at(w.root, '', [], 'enforce');
  assert.deepEqual(sweepSlots(d), []);
  assert.match(d.said.join(''), /ffu-slot: kept slot1 held by aaaa1111: slot1: refused \(w7100/);
  assert.equal(readSlotState(w.root).slots.find((s) => s.id === 'slot1')?.holder, 'aaaa1111');
  assert.ok(fs.existsSync(path.join(w.wt, 'wip.rs')));
  // In warn (the way back) the same sweep tries the rescue, as w7089 did: here it commits in the holder's own git folder and
  // cannot branch from that commit in the shared clone, so the rescue fails, and the slot is kept held with its work (before
  // w7100 that failure threw out of the sweep and left every later slot unswept).
  const back = at(w.root, '', [], 'warn');
  assert.deepEqual(sweepSlots(back), []);
  const said = back.said.join('');
  assert.match(said, /w7089 warn: not pinned/);
  assert.match(said, /ffu-slot: kept slot1 held by aaaa1111: git branch failed/);
  assert.doesNotMatch(said, /refused .w7100/);
});

test('w7100: a sweep with a normal slot under enforce frees it with its work rescued, as before', (t) => {
  const w = ffuWorld(t);
  takeSlot(at(w.root, 'aaaa1111', ['aaaa1111']), { branch: 'feat', remote: w.remote });
  fs.writeFileSync(path.join(slotCheckout(w.root, 'slot1'), 'wip.rs'), '// not committed\n');
  const d = at(w.root, '', [], 'enforce');
  assert.deepEqual(sweepSlots(d), ['slot1'], d.said.join(''));
  assert.doesNotMatch(d.said.join(''), /w7089 warn|refused .w7100/);
  assert.equal(readSlotState(w.root).rescues?.length, 1);
});

test('w7100 (w7321 M2): under enforce a take skips a free slot whose checkout the pin refuses and takes another, leaving that slot and its work as they were', (t) => {
  const w = plantedSlot(t);
  const b = { ...at(w.root, 'bbbb2222', ['bbbb2222'], 'enforce'), max: 2 };
  const err = take(b, w.remote);
  assert.equal(err, '', `the take got a slot: ${err} | ${b.said.join('')}`);
  const st = readSlotState(w.root);
  assert.equal(st.slots.find((s) => s.holder === 'bbbb2222')?.id, 'slot2', 'a new slot, not the refused one');
  assert.equal(st.slots.find((s) => s.id === 'slot1')?.holder, 'aaaa1111', 'slot1 is still the holder\'s');
  assert.equal(fs.readFileSync(path.join(w.wt, 'wip.rs'), 'utf8'), '// not committed\n');
  assert.deepEqual(st.rescues ?? [], []);
  assert.match(b.said.join(''), /ffu-slot: skipped slot1: refused \(w7100 checkoutPin enforce\)/);
});

test('w7100 (w7321 M1): a flip back to warn reaches an agent already running: the daemon writes the mode file, and ffu-slot reads it over the agent\'s old FF_CHECKOUT_PIN', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w7100-daemon-'));
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w7100-box', token: 't', repoPath: tmp, appDir: tmp, root: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => {
    d.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const dd = d as unknown as { onMessage(m: unknown): void };
  // The agent started while its machine enforced: its environment says so, and keeps saying so.
  const agentEnv = { FF_WORKER_ROOT: tmp, FF_SESSION_ID: 'aaaa1111', [CHECKOUT_PIN_VAR]: 'enforce' };
  dd.onMessage({ type: 'cleanup_config', config: { checkoutPin: 'enforce' } });
  assert.equal(realFfuSlotDeps(agentEnv).pinMode, 'enforce');
  // The portal flips the machine back (set_app_config checkoutPin, pushed as cleanup_config): the same agent's next ffu-slot warns.
  dd.onMessage({ type: 'cleanup_config', config: { checkoutPin: 'warn' } });
  // Written on the file-check thread (w11127), whose lane answers in order.
  await startCheck('notes', 'benchTickets', tmp);
  assert.equal(realFfuSlotDeps(agentEnv).pinMode, 'warn');
  assert.equal(liveCheckoutPinMode(tmp, agentEnv), 'warn');
  // A daemon from before this wrote no file: the environment's mode stands.
  fs.rmSync(checkoutPinFile(tmp));
  assert.equal(liveCheckoutPinMode(tmp, agentEnv), 'enforce');
});

test('w7100 (w7324 L1): under enforce a worker switching its own clean slot to another branch is refused before the reset, the checkout as it was', (t) => {
  // A clean slot of aaaa1111's whose git folder holds a hard link where git writes in place (S-2): status reads clean, the pin warns.
  const w = ffuWorld(t);
  takeSlot(at(w.root, 'aaaa1111', ['aaaa1111']), { branch: 'feat', remote: w.remote });
  const wt = slotCheckout(w.root, 'slot1');
  const gitDir = path.resolve(wt, g(['rev-parse', '--git-dir'], wt));
  const outside = path.join(w.base, 'victim');
  fs.writeFileSync(outside, 'keep');
  // w5616: a slot clone's take fetches into its own git folder, so FETCH_HEAD is already there.
  fs.rmSync(path.join(gitDir, 'FETCH_HEAD'), { force: true });
  fs.linkSync(outside, path.join(gitDir, 'FETCH_HEAD'));
  const a = at(w.root, 'aaaa1111', ['aaaa1111'], 'enforce');
  let err = '';
  try {
    takeSlot(a, { branch: 'main', remote: w.remote });
  } catch (e) {
    err = (e as Error).message;
  }
  assert.match(err, /slot1: refused \(w7100 checkoutPin enforce\): .*hard link.*its checkout was not reset/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep', 'nothing written through the link');
  assert.equal(g(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat', 'the checkout was not switched');
  assert.equal(readSlotState(w.root).slots.find((s) => s.id === 'slot1')?.branch, 'feat', 'still on its branch');
});

test('w7100 (w7324 L3): the mode file is written under a worker root reached through a link (a Dev Drive junction), and the refusal names the setting as set_app_config takes it (L5)', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w7100-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const real = path.join(base, 'real');
  fs.mkdirSync(real);
  const linked = path.join(base, 'root');
  fs.symlinkSync(real, linked, process.platform === 'win32' ? 'junction' : 'dir');
  writeCheckoutPinFile(linked, 'warn');
  assert.equal(liveCheckoutPinMode(linked, { [CHECKOUT_PIN_VAR]: 'enforce' }), 'warn');
  assert.ok(fs.existsSync(path.join(real, 'checkout-pin.json')));
  assert.match(pinRefusal('w7089 warn: x', 'y'), /set_app_config checkoutPin \{"machines":\{"<this machine's id>":"warn"\}\}/);
});

test('w7100 (w7324 L4): take --wait reads the mode again between its looks, so a flip back to warn reaches a waiting take', (t) => {
  const w = plantedSlot(t);
  // The clock moves with each wait, so without the re-read the take gives up after 5 minutes instead of looping.
  let clock = NOW + 60_000;
  const b = {
    ...at(w.root, 'bbbb2222', ['bbbb2222'], 'enforce'),
    now: () => clock,
    sleep: (ms: number) => {
      clock += ms;
      writeCheckoutPinFile(w.root, 'warn');
    },
  };
  let err = '';
  try {
    takeSlotWaiting(b, { branch: 'feat', remote: w.remote }, 5);
  } catch (e) {
    err = (e as Error).message;
  }
  assert.equal(b.pinMode, 'warn', 'the second look ran in warn');
  assert.match(b.said.join('') + err, /w7089 warn: not pinned/);
});
