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
  for (const d of ['tmp/editor-agent9', 'tmp/agent9', 'tmp/w605-e2e', 'tools-medium/slot-plugins/slot4.replaced', 'tools/node.old-1790000000000.ffclean-1790000001000', 'timing/runs/tr_0a1b2c']) put(path.join(root, d, 'x.log'));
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
  closed: new Set(['w605']),
  timedSent: new Set(['tr_0a1b2c']),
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
    timedSent: new Set(['tr_0a1b2c']),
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
  assert.ok(!(await named({ closed: undefined })).includes('tmp/w605-e2e'));
  assert.ok(!(await named({ closed: new Set(['w604']) })).includes('tmp/w605-e2e'));
  assert.ok(!(await named({ sessions: undefined })).some((p) => p.startsWith('sccache-sock')));
  assert.ok(!(await named({ procs: undefined })).some((p) => p.endsWith('.lock')));
  // The timed runs' folder is then named once as a whole, with why, and none of its runs is.
  for (const [timedBusy, why] of [[() => 'a run', /^a run$/], [undefined, /not known/]] as const) {
    const timing = (await smallLeavings(ask(root, { timedBusy }))).filter((l) => rel(root, l.path).startsWith('timing'));
    assert.deepEqual(timing.map((l) => rel(root, l.path)), ['timing/runs']);
    assert.match(timing[0].held ?? '', why);
  }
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
  put(path.join(root, 'tmp/agent9/new.log'));
  assert.match((await now()(it('tmp/agent9'))) ?? '', /written since the plan/);
  // A link that became a folder is no link to take away.
  fs.rmSync(path.join(root, 'claude/ff-slots/sb1'), { recursive: true });
  put(path.join(root, 'claude/ff-slots/sb1/x.txt'));
  const r = await runCleanup([{ ...it('claude/ff-slots/sb1'), why: 'x', base: path.join(root, 'claude', 'ff-slots'), link: true }], guardOf(root));
  assert.match(r.failed[0]?.why ?? '', /no link any more/);
  assert.ok(fs.existsSync(path.join(root, 'claude/ff-slots/sb1/x.txt')));
});

test('w11175: after the rename, its owner is asked for again by name: back or not known, it is put back', async (t) => {
  const root = made(t);
  const moved = (p: string, o: Partial<SmallLeavingsAsk> = {}) => smallLeavingBusyNow(async () => ask(root, o))({ path: path.join(root, p), rule: SMALL_LEAVING_RULE, movedTo: path.join(root, `${p}.ffclean-1`) });
  for (const p of GONE) assert.equal(await moved(p), undefined, p);
  for (const p of ['home/workers/slot4', 'home/editors/slot4', 'claude/ff-slots/slot4', 'tools-medium/slot-plugins/slot4.replaced']) {
    assert.match((await moved(p, { slots: ['slot1', 'slot4'] })) ?? '', /slot4 exists again/, p);
    assert.match((await moved(p, { slots: undefined })) ?? '', /not known/, p);
  }
  assert.match((await moved('tmp/editor-agent9', { slots: ['agent9'] })) ?? '', /agent9 exists again/);
  assert.match((await moved('tmp/w605-e2e', { closed: undefined })) ?? '', /not known/);
  assert.match((await moved('sccache-sock/0123456789ab', { sessions: undefined })) ?? '', /not known/);
  assert.match((await moved('timing/runs/tr_0a1b2c', { timedBusy: () => 'a run' })) ?? '', /^a run$/);
  put(path.join(root, `player-cache/.staging-${KEY}-mac-1/x`));
  assert.match((await moved(`player-cache/${KEY}-mac.lock`)) ?? '', /there again/);
  // The whole way: the sandbox is made again while its home is renamed, and the home is back whole.
  let asked = 0;
  const run = await runCleanup(
    [{ path: path.join(root, 'home/workers/slot4'), rule: SMALL_LEAVING_RULE, why: 'x', base: path.join(root, 'home', 'workers') }],
    guardOf(root),
    smallLeavingBusyNow(async () => ask(root, asked++ ? { slots: ['slot1', 'slot4'] } : {})),
  );
  assert.equal(asked, 2);
  assert.ok(fs.existsSync(path.join(root, 'home/workers/slot4/.gitconfig')));
});

test("w11175: a timed run whose results the portal does not name is kept and told", async (t) => {
  const root = made(t);
  for (const timedSent of [undefined, new Set(['tr_other'])]) {
    const runs = (await smallLeavings(ask(root, { timedSent }))).filter((l) => l.path.includes('tr_0a1b2c'));
    assert.equal(runs.length, 2);
    assert.ok(runs.every((l) => /may exist only here/.test(l.held ?? '')));
  }
});

test("w11741: a package's readme, a player's own tables and a run's log do not keep a temp folder", async (t) => {
  const root = made(t);
  for (const f of ['node_modules/x/docs.md', 'pkg/README.md', 'win/UnityPlayer.dll', 'win/Localization/de.csv', 'win/AgentKit/a.md', 'run.log', 'step.sh', 'repo/.git/HEAD', 'repo/notes.md']) put(path.join(root, 'tmp/w605-run', f));
  age(path.join(root, 'tmp/w605-run'), 10 * 24 * HOUR);
  const l = (await smallLeavings(ask(root))).find((x) => rel(root, x.path) === 'tmp/w605-run');
  assert.ok(l);
  assert.equal(l.held, undefined);
});

test('w11175: loose work outside a repository is kept and told', async (t) => {
  const root = made(t);
  const work = ['tmp/w605-e2e/only-copy.patch', 'tmp/w605-notes/findings.md', 'tmp/w605-perf/runs/bench.csv', 'tmp/agent9/a/b.diff', 'home/editors/slot4/AppData/LocalLow/Co/Saves/a.ffs', 'home/workers/slot4/.config/tool/own.toml', 'claude/ff-slots/slot4/skills/mine/SKILL.md', 'claude/ff-slots/slot4/CLAUDE.md'];
  for (const w of work) {
    put(path.join(root, w));
    const top = w.split('/').slice(0, w.startsWith('tmp') ? 2 : 3).join('/');
    age(path.join(root, top), 10 * 24 * HOUR);
    const l = (await smallLeavings(ask(root))).find((x) => rel(root, x.path) === top);
    assert.match(l?.held ?? '', /may exist only there|files somebody saved/, w);
    fs.rmSync(path.join(root, w));
  }
});

test('w11175: a renamed copy a program still runs from is not taken as a leftover', async (t) => {
  const root = made(t);
  const p = path.join(root, 'tmp', 'agent9.ffclean-1790000001000');
  put(path.join(p, 'x.exe'));
  const look = (procs: ProcLite[]) => smallLeavingBusyNow(async () => ask(root, { procs }))({ path: p, rule: 'leftover' });
  assert.ok(await look([{ pid: 7, ppid: 1, cmd: path.join(p, 'x.exe') }]));
  assert.equal(await look([]), undefined);
});

test('w11175: a folder whose parent is a link out of the root is left alone', async (t) => {
  const root = made(t);
  const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-small-out-')));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  put(path.join(out, 'editors/slot4/x.txt'));
  age(out, 10 * 24 * HOUR);
  fs.renameSync(path.join(root, 'home'), path.join(root, 'home-was'));
  link(out, path.join(root, 'home'));
  // By the root's own home and the link's target, not any "/home/" in the path: on Linux the temp folder itself may be under /home (w11366).
  const linked = [path.join(root, 'home'), out].map((d) => d + path.sep);
  assert.deepEqual((await smallLeavings(ask(root))).filter((l) => linked.some((d) => l.path.startsWith(d))), []);
  // The timed runs' folder: none of its runs goes, and the pass says why, whether it is the link or its parent is.
  put(path.join(out, 'runs/tr_0a1b2c/x.txt'));
  age(out, 10 * 24 * HOUR);
  const timing = async () => (await smallLeavings(ask(root))).filter((l) => rel(root, l.path).startsWith('timing')).map((l) => [rel(root, l.path), l.held]);
  fs.renameSync(path.join(root, 'timing', 'runs'), path.join(root, 'runs-was'));
  link(path.join(out, 'runs'), path.join(root, 'timing', 'runs'));
  assert.deepEqual(await timing(), [['timing/runs', 'the folder is a link, which is never followed']]);
  fs.renameSync(path.join(root, 'timing'), path.join(root, 'timing-was'));
  link(out, path.join(root, 'timing'));
  assert.deepEqual(await timing(), [['timing/runs', 'the folder leads out of the install folder, or where it leads cannot be read']]);
  // One that cannot be read (a file stands there) is named too; one that is not there is not.
  fs.renameSync(path.join(root, 'timing'), path.join(root, 'timing-link'));
  assert.deepEqual(await timing(), []);
  put(path.join(root, 'timing', 'runs'));
  assert.deepEqual(await timing(), [['timing/runs', 'the folder cannot be read (ENOTDIR)']]);
});

test('w11175: an interrupted removal is taken up again after an hour, whoever has the name now', async (t) => {
  const root = made(t);
  const old = NOW - 2 * HOUR;
  const dirs = ['claude/ff-slots/slot4', 'home/workers/slot1', 'home/editors/slot4', 'tmp/agent9', 'tools-medium/slot-plugins/slot4.replaced', 'timing/runs/tr_9'];
  for (const d of dirs) for (const at of [old, NOW - 60_000]) put(path.join(root, `${d}.ffclean-${at}`, d.startsWith('home') ? 'AppData/x.txt' : 'x.log'));
  const named = (await smallLeavings(ask(root))).filter((l) => /ffclean-/.test(l.path) && !l.path.includes('node.old') && !l.held).map((l) => rel(root, l.path));
  assert.deepEqual(named.sort(), dirs.map((d) => `${d}.ffclean-${old}`).sort());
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

test('w11175, w11366: smallLeavingsMode defaults to on everywhere except m5 (warn); daemon.json overrides, mistyped warns, and the start line says so', () => {
  assert.equal(runnerFirstSettings({}).smallLeavingsMode, 'on');
  assert.equal(runnerFirstSettings({ id: 'lothdesktop' }).smallLeavingsMode, 'on');
  assert.equal(runnerFirstSettings({ id: 'biscuit' }).smallLeavingsMode, 'on');
  assert.equal(runnerFirstSettings({ id: 'm5' }).smallLeavingsMode, 'warn');
  assert.equal(runnerFirstSettings({ id: 'M5' }).smallLeavingsMode, 'warn');
  assert.equal(runnerFirstSettings({ id: 'm5', smallLeavingsMode: 'on' }).smallLeavingsMode, 'on');
  assert.equal(runnerFirstSettings({ smallLeavingsMode: 'warn' }).smallLeavingsMode, 'warn');
  assert.equal(runnerFirstSettings({ smallLeavingsMode: 'on' }).smallLeavingsMode, 'on');
  assert.equal(runnerFirstSettings({ smallLeavingsMode: 'off' }).smallLeavingsMode, 'off');
  assert.equal(runnerFirstSettings({ smallLeavingsMode: 'yes' }).smallLeavingsMode, 'warn');
  assert.match(smallLeavingsModeLine({}), /: on \(the default\)/);
  assert.match(smallLeavingsModeLine({ id: 'm5' }), /: warn \(the default on m5: Ben's hold\)/);
  assert.match(smallLeavingsModeLine({ smallLeavingsMode: 'yes' }), /: warn \(daemon\.json smallLeavingsMode "yes" is not/);
});

test('w11366, w11175: timing/runs beside a full-profile child daemon (childSlots): kept and named until the child says it plays no timed run', async (t) => {
  const root = made(t);
  const runDir = path.join(root, 'timing', 'runs', 'tr_child1');
  put(path.join(runDir, 'out.json'), '{}');
  age(runDir, 10 * 24 * HOUR);
  const base = {
    root,
    sandboxes: [] as string[],
    tempRoots: [] as string[],
    guard: guardOf(root),
    procs: [{ pid: 1, ppid: 0, cmd: 'node other.js' }],
    now: NOW,
    timedBusy: () => undefined,
    timedSent: new Set(['tr_child1']),
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, smallLeavingsMode: 'on' as const },
  };
  const withChild = await planInstallLeftovers({ ...base, childSlots: true });
  assert.deepEqual(withChild.items.filter((i) => i.rule === SMALL_LEAVING_RULE && i.path.includes('timing')), []);
  assert.deepEqual(withChild.listed.filter((l) => l.path.includes('timing')).map((l) => rel(root, l.path)), ['timing/runs']);
  assert.match(withChild.listed.find((l) => l.path.includes('timing'))!.why, /3 older than 7 days\), not judged in this pass, kept: another daemon uses this root and has not said/);
  const plays = await planInstallLeftovers({ ...base, childSlots: true, peerTimed: () => "project x's daemon plays a timed run" });
  assert.deepEqual(plays.items.filter((i) => i.path.includes('timing')), []);
  assert.match(plays.listed.find((l) => l.path.includes('timing'))!.why, /kept: project x's daemon plays a timed run/);
  const idle = await planInstallLeftovers({ ...base, childSlots: true, peerTimed: () => undefined });
  assert.deepEqual(idle.items.filter((i) => i.path.includes('timing')).map((i) => path.basename(i.path)), ['tr_child1']);
  // The results only this computer may have stay, child or not.
  const unsent = await planInstallLeftovers({ ...base, childSlots: true, peerTimed: () => undefined, timedSent: new Set() });
  assert.deepEqual(unsent.items.filter((i) => i.path.includes('timing')), []);
  assert.match(unsent.listed.find((l) => l.path.endsWith('tr_child1'))!.why, /may exist only here/);
  // A timing ticket in the computer's one bench queue holds them too, whichever daemon took it.
  const ticket = path.join(root, 'daemon', 'bench.queue', 't00000001');
  put(path.join(ticket, 'info.json'), JSON.stringify({ pid: process.pid, reason: 'timing', timed_run: true, what: 'x', created: new Date().toISOString() }));
  const queued = await planInstallLeftovers({ ...base, childSlots: true, peerTimed: () => undefined, alive: () => true });
  assert.deepEqual(queued.items.filter((i) => i.path.includes('timing')), []);
  assert.match(queued.listed.find((l) => rel(root, l.path) === 'timing/runs')!.why, /bench ticket t00000001/);
  fs.rmSync(ticket, { recursive: true });
  const withoutChild = await planInstallLeftovers(base);
  assert.deepEqual(withoutChild.items.filter((i) => i.rule === SMALL_LEAVING_RULE && i.path.includes('timing')).map((i) => path.basename(i.path)), ['tr_child1']);
});

test('w11366: with no child connected or after a disconnect, all five smallLeavings kinds keep unknown-portal work (or only take rebuildable caches)', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11366-unknown-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = 10 * 24 * HOUR;
  // 1. Sandbox home of an unknown sandbox whose folder still exists on disk
  put(path.join(root, 'sandboxes', 'slot9', 'marker.txt'), 'ok');
  put(path.join(root, 'claude', 'ff-slots', 'slot9', 'state.json'), '{}');
  // 2. Request-named temp folder of a request unknown to the main portal (not in ctx.closed)
  put(path.join(root, 'tmp', 'w99999-ff', 'notes.txt'), 'work');
  // 3. Sccache socket folder: non-empty (in-use socket) vs empty (rebuildable socket dir)
  const liveTag = tag('unknown-ff-session-live');
  const emptyTag = tag('unknown-ff-session-empty');
  put(path.join(root, 'sccache-sock', liveTag, 'sock'), 's');
  fs.mkdirSync(path.join(root, 'sccache-sock', emptyTag), { recursive: true });
  // 4. Light-folder player slot: leased (on-computer PID) vs unleased (refillable player copy)
  put(path.join(root, 'players', 'agent9-0', 'player', 'game.bin'), 'bin');
  put(path.join(root, 'players', 'agent8-0', 'player', 'game.bin'), 'bin');
  // 5. Timed run whose results the main portal has not acknowledged (not in timedSent)
  put(path.join(root, 'timing', 'runs', 'tr_unknown99', 'result.json'), '{}');
  put(path.join(root, 'timing', 'runs', 'tr_unknown99.tar.gz'), 'tar');
  age(root, old);
  // Fresh live lease on agent9-0 (on-computer only, no portal state)
  put(path.join(root, 'players', 'agent9-0', 'leases', 'l.json'), JSON.stringify({ host: 'h', pid: 77, time: NOW / 1000 }));

  const base = {
    root,
    sandboxes: [] as string[],
    tempRoots: [] as string[],
    guard: guardOf(root),
    procs: [{ pid: 1, ppid: 0, cmd: 'node other.js' }],
    now: NOW,
    timedBusy: () => undefined,
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, smallLeavingsMode: 'on' as const },
  };

  // Case A: no child daemon connected (childProjects: false, childSlots: false), main portal knows only slot1/w100/tr_known1
  const noChild = await planInstallLeftovers({
    ...base,
    childProjects: false,
    childSlots: false,
    slotIds: () => ['slot1'],
    sessions: () => [LIVE],
    ctx: { at: new Date(NOW).toISOString(), open: [], closed: ['w100'] },
    timedSent: new Set(['tr_known1']),
  });
  const noChildSmall = noChild.items.filter((i) => i.rule === SMALL_LEAVING_RULE).map((i) => rel(root, i.path));
  // Sandbox home (slot9), unknown request temp (w99999-ff), non-empty socket, and unknown timed run are all KEPT;
  // only the completely empty sccache socket dir (>24 h, recreated on next sccache start) is taken.
  assert.deepEqual(noChildSmall, [`sccache-sock/${emptyTag}`]);
  assert.ok(noChild.listed.some((l) => rel(root, l.path) === 'timing/runs/tr_unknown99' && /does not say it holds/.test(l.why)));

  // Player slots (on-computer only): leased agent9-0 is KEPT; unleased idle agent8-0 (refillable copy) is taken.
  const slots = await planPlayerSlots({ roots: [path.join(root, 'players')], guard: guardOf(root), host: 'h', alive: (pid) => pid === 77, now: NOW, agentSlots: 'on' });
  assert.deepEqual(slots.items.map((i) => path.basename(i.path)), ['agent8-0']);

  // Case B: after a disconnect (slotIds/sessions/ctx/timedSent all undefined), even the empty sccache socket dir is KEPT.
  const disconnected = await planInstallLeftovers({
    ...base,
    childProjects: false,
    childSlots: false,
    slotIds: () => undefined,
    sessions: () => undefined,
    ctx: undefined,
    timedSent: undefined,
  });
  assert.deepEqual(disconnected.items.filter((i) => i.rule === SMALL_LEAVING_RULE), []);
});
