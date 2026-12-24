import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanup, type CleanupGuard } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers, runnerFirstSettings, smallLeavingsModeLine, type ProcLite } from './installLeftovers.ts';
import { ownRecheck, planPlayerSlots, runOwnLeftovers } from './ownLeftovers.ts';
import type { ProcPlace } from './procPlaces.ts';
import { SMALL_LEAVING_RULE, smallLeavingBusyNow, smallLeavings, type SmallLeavingsAsk } from './smallLeavings.ts';

/** w11175: the small leavings no other rule judged, laid out as they were measured on 2026-12-24. */

const HOUR = 3_600_000;
const NOW = Date.now();
const KEY = 'a'.repeat(40);
const KEY2 = 'b'.repeat(40);
const LIVE = '11111111-2222-3333-4444-555555555555';
const tag = (sid: string) => createHash('sha256').update(sid).digest('hex').slice(0, 12);

const put = (p: string, body = 'x') => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};
/** Ages `p` and everything in it; a link itself, never what it leads to. */
function age(p: string, ms: number) {
  const at = (NOW - ms) / 1000;
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return void fs.lutimesSync(p, at, at);
  if (st.isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n), ms);
  fs.utimesSync(p, at, at);
}
const link = (to: string, at: string) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(to, at, process.platform === 'win32' ? 'junction' : 'dir');
};

const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/');

/** What each computer held (Windows, macOS and Linux names together: a place a computer lacks is skipped). */
const GONE = [
  'claude/ff-slots/slot4',
  'claude/ff-slots/sb1',
  'home/workers/slot4',
  'home/editors/slot4',
  'tmp/editor-agent9',
  'tmp/agent9',
  'tmp/w605-e2e',
  'tools-medium/slot-plugins/slot4.replaced',
  'tools/node.old-1790000000000.ffclean-1790000001000',
  `player-cache/${KEY}-mac.lock`,
  'sccache-sock/0123456789ab',
  'timing/runs/tr_0a1b2c',
  'timing/runs/tr_0a1b2c.tar.gz',
].sort();
/** The same shapes, in use or somebody's: never named. */
const KEPT = [
  'claude/ff-slots/slot1/history.jsonl',
  'claude/ff-slots/agent9/history.jsonl',
  'home/workers/slot1/.gitconfig',
  'home/repro-radeon-poweroff-1/log.txt',
  'gamedata/sandboxes/slot4/save.sav',
  'math-factory/slot4/x.txt',
  'tmp/editor-agent1/x.txt',
  'tmp/bench-status/x.txt',
  'tmp/w700-open/x.txt',
  'tools-medium/slot-plugins/slot1.replaced/x.txt',
  'tools/node/node.exe',
  `player-cache/${KEY2}-win/build.json`,
  `player-cache/${KEY2}-win.lock`,
  'timing/keep/x.txt',
];

function made(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-small-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const p of KEPT) put(path.join(root, p));
  put(path.join(root, 'claude/projects/precious.jsonl'));
  put(path.join(root, 'claude/ff-slots/slot4/settings.json'), '{}');
  put(path.join(root, 'claude/ff-slots/slot4/plugins/a.json'));
  link(path.join(root, 'claude', 'projects'), path.join(root, 'claude/ff-slots/slot4/projects'));
  link(path.join(root, 'claude', 'projects'), path.join(root, 'claude/ff-slots/sb1'));
  put(path.join(root, 'home/workers/slot4/.gitconfig'));
  put(path.join(root, 'home/workers/slot4/Desktop/desktop.ini'));
  put(path.join(root, 'home/editors/slot4/AppData/Local/x.txt'));
  for (const d of ['tmp/editor-agent9', 'tmp/agent9', 'tmp/w605-e2e', 'tools-medium/slot-plugins/slot4.replaced', 'tools/node.old-1790000000000.ffclean-1790000001000', 'timing/runs/tr_0a1b2c']) put(path.join(root, d, 'x.txt'));
  put(path.join(root, `player-cache/${KEY}-mac.lock`), '');
  put(path.join(root, 'timing/runs/tr_0a1b2c.tar.gz'));
  for (const d of ['0123456789ab', tag(LIVE)]) fs.mkdirSync(path.join(root, 'sccache-sock', d), { recursive: true });
  fs.mkdirSync(path.join(root, 'sandboxes', 'slot1'), { recursive: true });
  age(root, 10 * 24 * HOUR);
  // The daemon refreshes these in every Claude home, a gone sandbox's too.
  fs.utimesSync(path.join(root, 'claude/ff-slots/slot4/settings.json'), NOW / 1000, NOW / 1000);
  return root;
}

const ask = (root: string, o: Partial<SmallLeavingsAsk> = {}): SmallLeavingsAsk => ({
  root,
  now: NOW,
  slots: ['slot1', 'agent1'],
  open: new Set(['w700']),
  sessions: [LIVE],
  procs: [],
  places: async () => [],
  timedBusy: () => undefined,
  ...o,
});
const guardOf = (root: string): CleanupGuard => ({ keep: [path.join(root, 'sandboxes'), path.join(root, 'daemon'), path.join(root, 'claude'), path.join(root, 'home')], inUse: [], home: path.join(root, 'nohome'), platform: process.platform, root }) as CleanupGuard;

const plan = (root: string, mode: 'off' | 'warn' | 'on', o: { procs?: ProcLite[]; slotIds?: () => string[] | undefined } = {}) =>
  planInstallLeftovers({
    root,
    sandboxes: [path.join(root, 'sandboxes', 'slot1')],
    tempRoots: [path.join(root, 'tmp')],
    guard: guardOf(root),
    procs: o.procs ?? [],
    places: async () => [],
    ctx: { at: new Date(NOW).toISOString(), open: ['w700'], closed: ['w605'] },
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, smallLeavingsMode: mode },
    now: NOW,
    self: [],
    localWork: async () => false,
    sessions: () => [LIVE],
    slotIds: o.slotIds ?? (() => ['slot1', 'agent1']),
    timedBusy: () => undefined,
  });

test('w11175: warn names exactly the leavings and takes none; on takes them, a link as a link, and nothing else', async (t) => {
  const root = made(t);
  const mine = (l: { path: string; why: string }[]) => l.filter((x) => x.why.includes('w11175')).map((x) => rel(root, x.path)).sort();
  assert.deepEqual(mine((await plan(root, 'off')).listed), []);

  const warn = await plan(root, 'warn');
  assert.deepEqual(mine(warn.listed), GONE);
  assert.ok(warn.listed.filter((l) => l.why.includes('w11175')).every((l) => l.why.startsWith('warn-only (smallLeavingsMode warn, w11175): would take ')));
  assert.deepEqual(warn.items.filter((i) => i.rule === SMALL_LEAVING_RULE), []);

  const on = await plan(root, 'on');
  const items = on.items.filter((i) => i.rule === SMALL_LEAVING_RULE);
  assert.deepEqual(mine(items), GONE);
  const run = await runCleanup(items, guardOf(root), smallLeavingBusyNow(async () => ask(root)));
  assert.deepEqual(run.failed, []);
  for (const p of GONE) assert.equal(fs.lstatSync(path.join(root, p), { throwIfNoEntry: false }), undefined, p);
  for (const p of [...KEPT, 'claude/projects/precious.jsonl', `sccache-sock/${tag(LIVE)}`]) assert.ok(fs.existsSync(path.join(root, p)), p);
});

test('w11175: what is not known keeps: no sandboxes, no requests, no sessions, no processes, a timed run in flight', async (t) => {
  const root = made(t);
  const named = async (o: Partial<SmallLeavingsAsk>) => (await smallLeavings(ask(root, o))).map((l) => rel(root, l.path));
  for (const slots of [undefined, []]) assert.deepEqual((await named({ slots })).filter((p) => /slot4|sb1|agent9/.test(p)), []);
  assert.ok(!(await named({ open: undefined })).includes('tmp/w605-e2e'));
  assert.ok(!(await named({ open: new Set(['w605']) })).includes('tmp/w605-e2e'));
  assert.ok(!(await named({ sessions: undefined })).some((p) => p.startsWith('sccache-sock')));
  assert.ok(!(await named({ procs: undefined })).some((p) => p.endsWith('.lock')));
  assert.ok(!(await named({ timedBusy: () => 'a run' })).some((p) => p.startsWith('timing')));
  assert.ok(!(await named({ timedBusy: undefined })).some((p) => p.startsWith('timing')));
  // A process list that cannot be read keeps everything but the links.
  assert.deepEqual(await named({ procs: undefined, places: async () => undefined }), ['claude/ff-slots/sb1']);
  // A session waiting to resume names its sandbox, whatever case the name has.
  assert.ok(!(await named({ slots: ['slot1', 'SLOT4', 'agent9'] })).some((p) => /slot4|agent9/.test(p)));
});

test('w11175: a gone sandbox with work, fresh files or a folder again is kept; work is told', async (t) => {
  const root = made(t);
  put(path.join(root, 'home/workers/slot4/Documents/notes.txt'));
  age(path.join(root, 'home/workers/slot4'), 10 * 24 * HOUR);
  fs.utimesSync(path.join(root, 'home/editors/slot4/AppData/Local/x.txt'), NOW / 1000, NOW / 1000);
  put(path.join(root, 'claude/ff-slots/slot4/history.jsonl'));
  const p = await plan(root, 'on');
  assert.deepEqual(p.items.filter((i) => i.rule === SMALL_LEAVING_RULE && /slot4$/.test(i.path)), []);
  assert.match(p.listed.find((l) => rel(root, l.path) === 'home/workers/slot4')?.why ?? '', /kept: .*Documents/);

  const again = made(t);
  fs.mkdirSync(path.join(again, 'sandboxes', 'slot4'));
  fs.mkdirSync(path.join(again, 'sandboxes', 'agent-work', 'agent9'), { recursive: true });
  assert.deepEqual((await smallLeavings(ask(again))).filter((l) => /slot4|agent9/.test(l.path)), []);
});

test('w11175: a cached player that is fetched, pinned or removed right now keeps its lock', async (t) => {
  for (const n of [`.staging-${KEY}-mac-1`, `${KEY}-mac.ffclean-1`, `${KEY}-mac`, `${KEY}-mac.pins/1.json`]) {
    const root = made(t);
    put(path.join(root, 'player-cache', n, 'x'));
    assert.ok(!(await smallLeavings(ask(root))).some((l) => l.path.endsWith('.lock')), n);
  }
});

test('w11175: Windows, macOS and Linux path shapes: a program inside a leaving keeps it', async (t) => {
  const root = made(t);
  const dir = path.join(root, 'tmp', 'agent9');
  for (const cmd of [`${path.join(dir, 'x.exe')} -batchmode`, `"${path.join(dir, 'Final Factory.app', 'Contents', 'MacOS', 'x')}"`, `/bin/sh -c ${path.join(dir, 'run.sh')}`]) {
    const named = await smallLeavings(ask(root, { procs: [{ pid: 7, ppid: 1, cmd }] }));
    assert.ok(!named.some((l) => l.path === dir), cmd);
  }
  const place = { pid: 7, cwd: dir } as unknown as ProcPlace;
  assert.ok(!(await smallLeavings(ask(root, { places: async () => [place] }))).some((l) => l.path === dir));
});

test('w11175: the look before the removal keeps what came back since the plan', async (t) => {
  const root = made(t);
  const it = (p: string) => ({ path: path.join(root, p), rule: SMALL_LEAVING_RULE });
  const now = (o: Partial<SmallLeavingsAsk> = {}) => smallLeavingBusyNow(async () => ask(root, o));
  assert.equal(await now()(it('tmp/agent9')), undefined);
  assert.equal(await now()({ path: path.join(root, 'tmp/agent9'), rule: 'scratch' }), undefined);
  assert.match((await now({ slots: ['slot1', 'agent9'] })(it('tmp/agent9'))) ?? '', /in use again/);
  const procs = [{ pid: 7, ppid: 1, cmd: path.join(root, 'tmp', 'agent9', 'x.exe') }];
  assert.ok(await now({ procs })({ ...it('tmp/agent9'), movedTo: path.join(root, 'tmp/agent9.ffclean-1') }));
  put(path.join(root, 'tmp/agent9/new.txt'));
  assert.match((await now()(it('tmp/agent9'))) ?? '', /written since the plan/);
  // A link that became a folder is no link to take away.
  fs.rmSync(path.join(root, 'claude/ff-slots/sb1'), { recursive: true });
  put(path.join(root, 'claude/ff-slots/sb1/x.txt'));
  const r = await runCleanup([{ ...it('claude/ff-slots/sb1'), why: 'x', base: path.join(root, 'claude', 'ff-slots'), link: true }], guardOf(root));
  assert.match(r.failed[0]?.why ?? '', /no link any more/);
  assert.ok(fs.existsSync(path.join(root, 'claude/ff-slots/sb1/x.txt')));
});

test("w11175: a light folder's player slot goes by the slots' own rule: listed under warn, taken under on", async (t) => {
  const root = made(t);
  const slots = path.join(root, 'players');
  for (const s of ['agent1-0', 'agent3-0', 'agentx']) put(path.join(slots, s, 'player', 'x.bin'));
  age(slots, 3 * 24 * HOUR);
  put(path.join(slots, 'agent1-0', 'leases', 'a.json'), JSON.stringify({ host: 'h', pid: 42, time: NOW / 1000 }));
  const o = { roots: [slots], guard: guardOf(root), host: 'h', alive: (pid: number) => pid === 42, now: NOW };
  assert.deepEqual((await planPlayerSlots(o)).items, []);
  const warn = await planPlayerSlots({ ...o, agentSlots: 'warn' });
  assert.deepEqual(warn.items, []);
  assert.deepEqual(warn.listed.map((l) => path.basename(l.path)), ['agent3-0']);
  const on = await planPlayerSlots({ ...o, agentSlots: 'on' });
  assert.deepEqual(on.items.map((i) => path.basename(i.path)), ['agent3-0']);
  const run = await runOwnLeftovers(on, ownRecheck({ guard: o.guard, busy: [], host: 'h', alive: o.alive, agentSlots: 'on', procs: async () => [], clock: () => NOW }));
  assert.deepEqual(run.failed, []);
  assert.deepEqual(fs.readdirSync(slots).sort(), ['agent1-0', 'agentx']);
});

test('w11175: smallLeavingsMode warns until daemon.json says on; a mistyped value warns, and the start line says so', () => {
  assert.equal(runnerFirstSettings({}).smallLeavingsMode, 'warn');
  assert.equal(runnerFirstSettings({ smallLeavingsMode: 'on' }).smallLeavingsMode, 'on');
  assert.equal(runnerFirstSettings({ smallLeavingsMode: 'off' }).smallLeavingsMode, 'off');
  assert.match(smallLeavingsModeLine({ smallLeavingsMode: 'yes' }), /: warn \(daemon\.json smallLeavingsMode "yes" is not/);
});
