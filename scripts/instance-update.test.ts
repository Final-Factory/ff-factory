import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Deps, type InstanceList, type State, DOWN_ALERT_STARTS, DOWN_START_MINUTES, StepTimeout, checkoutArgs, dirMark, failedInstancesFor, failedKey, followSelf, formatGitError, isFailedFor, listProblem, lockHeld, logExits, migrateFailed, readState, rollTasks, runWatched, settingsDiff, sh, stableTarget, startScriptProblem, takeLock, tick, winGitFlags, worktreeAddArgs, writeJson } from './instance/update-all.ts';
import { tmpDir } from '../server/testTmp.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const LEAD = 'https://lead.test';

/** A computer with instances: each portal answers its commit on its port; git moves HEAD; the portal drains on request. */
function world(names: string[], o: { headOf?: Record<string, string>; failBuild?: (sha: string) => boolean; noHealth?: Set<string>; onMain?: boolean; ahead?: Set<string>; noControl?: Set<string>; hang?: (name: string, where: 'prepare' | 'build', sha: string) => boolean } = {}) {
  const root = tmpDir('w14-');
  const port: Record<string, number> = {};
  const head: Record<string, string> = {};
  const up: Record<string, boolean> = {};
  const calls: string[] = [];
  const log: string[] = [];
  /** Tasks now Disabled, and each state the updater saved to disk (a copy). */
  const off = new Set<string>();
  const saved: State[] = [];
  let now = Date.parse('2026-11-14T20:00:00Z');
  let lead: string | undefined = B.slice(0, 7);
  const list: InstanceList = { version: 1, leader: { url: LEAD, stableMinutes: 5 }, drainMinutes: 1, healthMinutes: 1, instances: [] };
  names.forEach((n, k) => {
    const dir = path.join(root, n);
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'data'));
    port[n] = 9000 + k;
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: port[n], dataDir: path.join(dir, 'data'), trustProxy: false }));
    head[n] = o.headOf?.[n] ?? A;
    up[n] = true;
    list.instances.push({ name: n, dir, portalTask: `ff${n}-portal`, expect: { trustProxy: true } });
  });
  const byApp = (cwd: string) => names.find((n) => path.join(root, n, 'app') === cwd)!;
  const byPort = (url: string) => names.find((n) => url === `http://127.0.0.1:${port[n]}`)!;
  const d: Deps = {
    now: () => now,
    async health(url) {
      if (url === LEAD) return lead;
      const n = byPort(url);
      return up[n] && !o.noHealth?.has(n) ? head[n].slice(0, 7) : undefined;
    },
    git(cwd, args) {
      const n = byApp(cwd);
      calls.push(`${n}: git ${args.filter((a) => !a.startsWith('-') && a !== 'advice.detachedHead=false' && a !== 'core.symlinks=false').join(' ')}`);
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, out: head[n] + '\n' };
      if (args[0] === 'rev-parse') return { code: 0, out: (args[3].startsWith('b') ? B : A) + '\n' };
      // An instance updated ahead of the lead: its HEAD is not an ancestor of the lead's commit.
      if (args[0] === 'merge-base' && o.ahead?.has(n) && args[2] === head[n]) return { code: 1, out: '' };
      if (args[0] === 'merge-base') return { code: o.onMain === false ? 1 : 0, out: '' };
      if (args[0] === 'status') return { code: 0, out: '' };
      if (args.includes('checkout')) head[n] = args[args.length - 1];
      return { code: 0, out: '' };
    },
    build(app) {
      const n = byApp(app);
      calls.push(`${n}: build ${head[n].slice(0, 1)}`);
      if (o.hang?.(n, 'build', head[n])) throw new StepTimeout(`npm ci in ${app} made no progress for 8 min (no output and no change in node_modules, .bin), after 9 min; ended pid 1 and its children`);
      if (o.failBuild?.(head[n])) throw new Error('npm ci failed: boom');
    },
    async prepare(i, target) {
      calls.push(`${i.name}: prepare ${target.slice(0, 1)}`);
      assert.ok(up[i.name], 'the staging install runs while the portal still answers');
      if (o.hang?.(i.name, 'prepare', target)) throw new StepTimeout(`npm ci in ${i.app}-staging ran over its limit of 20 min, after 20 min; ended pid 1 and its children`);
    },
    rename: (from, to) => fs.renameSync(from, to),
    async clear(i) {
      calls.push(`${i.name}: clear`);
    },
    async stop(i) {
      calls.push(`${i.name}: stop`);
      // After a drain, only once the plain request is there; a heal of a portal that is down stops it with no request (w7265).
      const req = path.join(i.dataDir, 'restart.request');
      if (fs.existsSync(req)) assert.equal(fs.readFileSync(req, 'utf8'), '', 'stopped only after the plain request');
      up[i.name] = false;
      for (const t of rollTasks(i)) off.add(t);
    },
    start(i) {
      calls.push(`${i.name}: start`);
      for (const t of rollTasks(i)) off.delete(t);
      up[i.name] = true;
    },
    enable(i) {
      calls.push(`${i.name}: enable`);
      for (const t of rollTasks(i)) off.delete(t);
    },
    disabled: (i) => rollTasks(i).filter((t) => off.has(t)),
    save: (st) => saved.push(JSON.parse(JSON.stringify(st))),
    control(i) {
      calls.push(`${i.name}: control`);
      return o.noControl?.has(i.name) ? `this user cannot disable its task ${i.portalTask} (Access is denied.)` : undefined;
    },
    async sleep(ms) {
      now += ms;
      // The portal: a drain request is answered by drain.done.
      for (const i of list.instances) {
        const data = path.join(i.dir, 'data');
        const req = path.join(data, 'restart.request');
        if (fs.existsSync(req) && fs.readFileSync(req, 'utf8').includes('"drain"')) fs.writeFileSync(path.join(data, 'drain.done'), '');
      }
    },
    log: (l) => log.push(l),
  };
  return {
    root, list, d, calls, log, head, port, off, saved, up,
    setLead: (s: string | undefined) => (lead = s),
    advance: (min: number) => (now += min * 60_000),
    data: (n: string) => path.join(root, n, 'data'),
  };
}

test('list: names, dirs and tasks are checked', () => {
  const ok: InstanceList = { version: 1, leader: { url: 'https://fff.example' }, instances: [{ name: 'lens', dir: 'F:/x', portalTask: 't' }] };
  assert.equal(listProblem(ok), undefined);
  assert.match(listProblem({ ...ok, leader: { url: 'fff' } })!, /leader\.url/);
  assert.match(listProblem({ ...ok, instances: [...ok.instances, ...ok.instances] })!, /twice/);
  assert.match(listProblem({ ...ok, instances: [{ name: 'Lens Scout', dir: 'x', portalTask: 't' }] })!, /lower case/);
  assert.match(listProblem({ ...ok, instances: [{ name: 'lens', dir: 'x', portalTask: 't', daemonInApp: true }] })!, /daemonTask/);
});

test('settings: dotted paths that differ from the list are named', () => {
  assert.deepEqual(settingsDiff({ deviceApproval: 'members', machines: { keepAgentsOnRestart: true } }, { deviceApproval: 'members', 'machines.keepAgentsOnRestart': true }), []);
  assert.deepEqual(settingsDiff({ trustProxy: false }, { trustProxy: true, 'machines.keepAgentsOnRestart': true }), [
    'trustProxy: false, expected true',
    'machines.keepAgentsOnRestart: unset, expected true',
  ]);
});

test('target: the lead\'s commit only once it has held for stableMinutes', () => {
  const s = readState('/no/such/file');
  const t0 = Date.parse('2026-11-14T20:00:00Z');
  assert.equal(stableTarget('bbbbbbb', s, t0, 5), undefined);
  assert.equal(stableTarget('bbbbbbb', s, t0 + 4 * 60_000, 5), undefined);
  assert.equal(stableTarget('bbbbbbb', s, t0 + 5 * 60_000, 5), 'bbbbbbb');
  // A deploy that rolled back: the old commit again starts the clock again.
  assert.equal(stableTarget('ccccccc', s, t0 + 6 * 60_000, 5), undefined);
  assert.equal(stableTarget(undefined, s, t0 + 20 * 60_000, 5), undefined);
  assert.equal(stableTarget('not-a-sha', s, t0 + 20 * 60_000, 5), undefined);
});

test('roll: each instance in turn is drained, stopped, updated, started, verified, and told to update its daemons', async () => {
  const w = world(['demo', 'lens'], { headOf: { lens: B } });
  const s = readState(path.join(w.root, 'none.json'));
  assert.deepEqual((await tick(w.list, s, w.d)).rolled, [], 'a new lead commit waits for stableMinutes');
  w.advance(6);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['demo'], 'lens is on the target already');
  assert.equal(w.head.demo, B);
  assert.deepEqual(w.calls.filter((c) => c.startsWith('demo') && !c.includes('git rev-parse') && !c.includes('merge-base') && !c.includes('status')), [
    'demo: git fetch origin',
    'demo: control',
    'demo: prepare b',
    'demo: stop',
    `demo: git checkout ${B}`,
    'demo: build b',
    'demo: start',
  ]);
  const verified = JSON.parse(fs.readFileSync(path.join(w.data('demo'), 'update.verified.json'), 'utf8'));
  assert.deepEqual([verified.sha, verified.previous], [B, A], 'the portal\'s machine rollout starts from this marker');
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.data('demo'), 'update.result.json'), 'utf8')).ok, true);
  assert.equal(fs.existsSync(path.join(w.data('demo'), 'drain.done')), false);
  assert.ok(s.last.demo.ok);
  assert.deepEqual(s.settings.demo, ['trustProxy: false, expected true']);
  // Nothing more to do on the next pass.
  w.calls.length = 0;
  assert.deepEqual((await tick(w.list, s, w.d)).rolled, []);
  assert.deepEqual(w.calls, []);
});

test('roll: a build that fails puts the old commit back, stops the batch, and that commit is not tried again', async () => {
  const w = world(['demo', 'lens'], { failBuild: (sha) => sha === B });
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.deepEqual(r.rolled, []);
  assert.equal(w.head.demo, A, 'back on the previous commit');
  assert.equal(w.head.lens, A, 'the instance after it is untouched');
  assert.ok(!w.calls.some((c) => c.startsWith('lens: stop')));
  const res = JSON.parse(fs.readFileSync(path.join(w.data('demo'), 'update.result.json'), 'utf8'));
  assert.equal(res.ok, false);
  assert.match(res.error, /npm ci failed/);
  assert.equal(fs.existsSync(path.join(w.data('demo'), 'update.verified.json')), false, 'no daemon rollout for a failed commit');
  assert.ok(isFailedFor(s, 'demo', B));
  assert.ok(!isFailedFor(s, 'lens', B), 'per-instance failure does not poison lens');
  w.calls.length = 0;
  await tick(w.list, s, w.d);
  assert.ok(!w.calls.some((c) => c.startsWith('demo: stop')), 'the failed commit is not retried on demo');
  // Once lens also fails B (>=2 cells), B is a verified bad commit and neither is retried on the next pass.
  assert.ok(isFailedFor(s, 'lens', B));
  w.calls.length = 0;
  await tick(w.list, s, w.d);
  assert.ok(!w.calls.some((c) => c.includes('stop')), 'verified bad commit across >=2 cells is not retried');
});

test('roll: a portal that does not come up on the new commit is rolled back', async () => {
  const w = world(['demo']);
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  // The new commit starts but never answers: only the old one does.
  const health = w.d.health;
  w.d.health = async (url) => {
    const sha = await health(url);
    return url !== LEAD && sha === B.slice(0, 7) ? undefined : sha;
  };
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.equal(w.head.demo, A);
  assert.match(s.last.demo.note, /did not report .* rolled back/);
});

test('roll: no lead, a portal that does not answer, or a commit off main: nothing is touched', async () => {
  for (const [what, o, lead] of [
    ['lead down', {}, undefined],
    ['instance down', { noHealth: new Set(['demo']) }, B.slice(0, 7)],
    ['not on main', { onMain: false }, B.slice(0, 7)],
  ] as const) {
    const w = world(['demo'], o);
    w.setLead(lead);
    const s = readState(path.join(w.root, 'none.json'));
    await tick(w.list, s, w.d);
    w.advance(6);
    await tick(w.list, s, w.d);
    assert.ok(!w.calls.some((c) => c.includes('stop')), what);
    assert.equal(w.head.demo, A, what);
  }
});

test('w14: an instance updated ahead of the lead by hand is not rolled back, and that is said once', async () => {
  const C = 'c'.repeat(40);
  const w = world(['demo', 'lens'], { headOf: { lens: C }, ahead: new Set(['lens']) });
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['demo']);
  assert.equal(w.head.demo, B);
  assert.equal(w.head.lens, C, 'lens keeps its newer commit');
  assert.ok(!w.calls.some((c) => c.startsWith('lens: stop') || c.startsWith('lens: build')));
  w.advance(5);
  await tick(w.list, s, w.d);
  assert.equal(w.log.filter((l) => l.includes('lens: it runs ccccccccc') && l.includes('not rolled back')).length, 1, w.log.join(' | '));
});

test('roll: a dry run says what it would do and does nothing', async () => {
  const w = world(['demo']);
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  await tick(w.list, s, w.d, { dryRun: true });
  assert.ok(w.log.some((l) => /would roll/.test(l)));
  assert.ok(!w.calls.some((c) => c.includes('stop')));
});

test('w14: the updater follows the lead forward only, and only to a commit that carries it', () => {
  // main: OLD (before the updater) <- MINE (the updater's own checkout) <- NEW; BARE is on main but lacks the script.
  const [OLD, MINE, NEW, BARE] = ['1', '2', '3', '4'].map((c) => c.repeat(40));
  const order = [OLD, MINE, NEW, BARE];
  const fresh = () => {
    let head = MINE;
    const d = {
      git(_cwd: string, args: string[]) {
        let rest = args;
        while (rest[0] === '-c') rest = rest.slice(2);
        const [verb, a, b] = rest;
        if (verb === 'rev-parse' && a === 'HEAD') return { code: 0, out: head };
        if (verb === 'fetch') return { code: 0, out: '' };
        if (verb === 'rev-parse') return { code: 0, out: order.find((s) => s.startsWith(args[3].replace('^{commit}', ''))) ?? '' };
        if (verb === 'merge-base') {
          const x = order.indexOf(args[2]);
          const y = args[3] === 'origin/main' ? order.length : order.indexOf(args[3]);
          return { code: x >= 0 && x <= y ? 0 : 1, out: '' };
        }
        if (verb === 'cat-file') return { code: b.startsWith(BARE) ? 1 : 0, out: '' };
        if (verb === 'checkout') {
          head = args[args.length - 1];
          return { code: 0, out: '' };
        }
        return { code: 1, out: '' };
      },
      log() {},
    } as unknown as Deps;
    return { d, head: () => head };
  };
  for (const [lead, moves] of [
    [OLD, false],
    [MINE, false],
    [NEW, true],
    [BARE, false],
  ] as const) {
    const w = fresh();
    assert.equal(followSelf('/updater', lead.slice(0, 7), w.d, 'main') === 'moved', moves, `lead on ${lead[0]}`);
    assert.equal(w.head(), moves ? lead : MINE);
  }
});

test('roll: an instance whose task this user cannot disable is not drained or stopped, and is rolled once it can be (w4218)', async () => {
  const noControl = new Set(['lens']);
  const w = world(['lens', 'demo'], { noControl });
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  let r = await tick(w.list, s, w.d);
  assert.deepEqual(r.skipped, ['lens']);
  assert.deepEqual(r.rolled, ['demo'], 'the instances after it still roll');
  assert.equal(fs.existsSync(path.join(w.data('lens'), 'restart.request')), false, 'no drain asked of it');
  assert.ok(!w.calls.some((c) => c.startsWith('lens: stop') || c.startsWith('lens: git checkout')));
  assert.equal(w.head.lens, A);
  assert.equal(s.failed[B], undefined, 'not recorded as a failed commit');
  assert.equal(w.log.filter((l) => l.includes('lens: not touched: this user cannot disable')).length, 1);
  await tick(w.list, s, w.d);
  assert.equal(w.log.filter((l) => l.includes('lens: not touched: this user cannot disable')).length, 1, 'said once');
  noControl.clear();
  r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['lens']);
  assert.equal(w.head.lens, B);
  assert.equal(s.blocked?.lens, undefined);
});

test('w6603: start-portal.sh: the one-shot raise and a missing raise are named, the current one is not', () => {
  assert.match(startScriptProblem('portal=$!\nFF_PORTAL_PID=$(cat "/proc/$portal/winpid") powershell.exe -EncodedCommand x\n')!, /one-shot priority raise ff-factory #1508 replaced/);
  assert.match(startScriptProblem('#!/bin/bash\nexec node server/index.ts\n')!, /raises no priority/);
  assert.match(startScriptProblem("read -r -d '' PRIO <<'PS'\nx\nPS\n")!, /without the winpid retry/);
  assert.equal(startScriptProblem("read -r -d '' PRIO <<'PS'\nx\nPS\nfor try in 1 2 3 4 5; do\n"), undefined);
});

test('w6603: the updater logs a start-portal.sh that lacks the current raise once, and changes nothing', async () => {
  const w = world(['lens', 'ben']);
  const old = 'portal=$!\nFF_PORTAL_PID=$(cat "/proc/$portal/winpid") powershell.exe\n';
  fs.writeFileSync(path.join(w.root, 'lens', 'start-portal.sh'), old);
  const s = readState('/no/such/file');
  await tick(w.list, s, w.d);
  await tick(w.list, s, w.d);
  const lines = w.log.filter((l) => l.includes('start-portal.sh'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^lens: start-portal.sh has the one-shot priority raise/);
  assert.equal(fs.readFileSync(path.join(w.root, 'lens', 'start-portal.sh'), 'utf8'), old);
  assert.equal(s.scripts?.ben, '');
  assert.match(s.scripts?.lens ?? '', /^has the one-shot priority raise/);
});

// ---------------------------------------------------------------- w7265: a roll that dies or fails heals

/** A pass whose lead commit B has held long enough: the next tick rolls. */
function stableState(root: string): State {
  const s = readState(path.join(root, 'none.json'));
  s.leader = { sha: B.slice(0, 7), since: '2026-11-14T19:00:00Z' };
  return s;
}

/**
 * The updater in a process of its own, killed in the middle of its dependency install: its build starts a stand-in for
 * `npm ci` (a node that sleeps) and the test kills the updater from outside once that has started, as BEAST's power loss
 * did on 2026-11-30 (Kernel-Power 41 at 17:43Z, in the middle of Lens Scout's web `npm ci`). Only the files survive.
 */
const CRASH_CHILD = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { tick, readState, rollTasks } = await import(cfg.module);
const w = { head: cfg.A, off: [], up: true };
const keep = () => fs.writeFileSync(cfg.worldFile, JSON.stringify(w));
let now = Date.parse('2026-11-14T20:00:00Z');
const d = {
  now: () => now,
  async health(url) { return url === cfg.lead ? cfg.B.slice(0, 7) : w.up ? w.head.slice(0, 7) : undefined; },
  git(cwd, args) {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, out: w.head };
    if (args[0] === 'rev-parse') return { code: 0, out: cfg.B };
    if (args.includes('checkout')) { w.head = args[args.length - 1]; keep(); }
    return { code: 0, out: '' };
  },
  async prepare() {},
  build() {
    // The stand-in for npm ci: says it started, then sleeps until the test kills this process (and it).
    spawnSync(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 20000)', cfg.installingFile], { stdio: 'ignore' });
  },
  async stop(i) { w.up = false; w.off = rollTasks(i); keep(); },
  start(i) { w.up = true; w.off = []; keep(); },
  enable() { w.off = []; keep(); },
  disabled: (i) => rollTasks(i).filter((t) => w.off.includes(t)),
  control: () => undefined,
  save: (s) => fs.writeFileSync(cfg.stateFile, JSON.stringify(s)),
  async sleep(ms) {
    now += ms;
    const req = path.join(cfg.data, 'restart.request');
    if (fs.existsSync(req) && fs.readFileSync(req, 'utf8').includes('"drain"')) fs.writeFileSync(path.join(cfg.data, 'drain.done'), '');
  },
  log: (l) => fs.appendFileSync(cfg.logFile, l + '\n'),
};
const s = readState(cfg.stateFile);
s.leader = { sha: cfg.B.slice(0, 7), since: '2026-11-14T19:00:00Z' };
await tick(cfg.list, s, d);
fs.appendFileSync(cfg.logFile, 'the pass ended (it should have been killed)\n');
`;

test('w7265: an updater killed in the middle of npm ci leaves a roll marker, and the next pass finishes the roll and enables the tasks', async (t) => {
  const w = world(['lens']);
  w.list.instances[0].daemonTask = 'fflens-daemon';
  w.list.instances[0].daemonInApp = true;
  const tmp = tmpDir('w7265-', t);
  const cfg = {
    module: pathToFileURL(path.resolve(import.meta.dirname, 'instance', 'update-all.ts')).href,
    list: w.list, A, B, lead: LEAD, data: w.data('lens'),
    stateFile: path.join(tmp, 'update-all.json'), worldFile: path.join(tmp, 'world.json'),
    logFile: path.join(tmp, 'update-all.log'), installingFile: path.join(tmp, 'installing'),
  };
  fs.writeFileSync(path.join(tmp, 'cfg.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(tmp, 'child.mjs'), CRASH_CHILD);
  const child = spawn(process.execPath, [path.join(tmp, 'child.mjs'), path.join(tmp, 'cfg.json')], { stdio: 'ignore' });
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  for (let k = 0; k < 300 && !fs.existsSync(cfg.installingFile); k++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(cfg.installingFile), 'the stand-in npm ci started');
  // Killed from outside, as a power loss or a task kill would: no handler of its own runs.
  child.kill('SIGKILL');
  await exited;
  for (let k = 0; k < 20; k++) {
    try {
      process.kill(Number(fs.readFileSync(cfg.installingFile, 'utf8')), 'SIGKILL');
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const log = fs.existsSync(cfg.logFile) ? fs.readFileSync(cfg.logFile, 'utf8') : '';
  assert.ok(!log.includes('the pass ended'), log);
  assert.ok(!log.includes('verified'), 'it died before it could say anything: the 2026-11-30 Lens Scout case');
  const after = JSON.parse(fs.readFileSync(cfg.worldFile, 'utf8'));
  assert.deepEqual(after.off, ['fflens-portal', 'fflens-daemon'], 'both tasks left disabled');
  assert.equal(after.head, B, 'the new code checked out');
  const s = readState(cfg.stateFile);
  assert.equal(s.rolling?.lens.step, 'update', 'the marker on disk names the step it died in');
  assert.deepEqual([s.rolling?.lens.from, s.rolling?.lens.to, s.rolling?.lens.attempts], [A, B, 1]);

  // The next pass: the same computer after the crash (the portal down, its tasks disabled, B half installed).
  w.head.lens = after.head;
  w.up.lens = false;
  for (const x of after.off) w.off.add(x);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['lens']);
  assert.equal(r.failed, undefined);
  assert.match(w.log.join('\n'), /lens: found a roll aaaaaaaaa -> bbbbbbbbb that did not finish .* step "update", run 1/);
  assert.deepEqual(w.calls.filter((c) => !c.includes('rev-parse') && !c.includes('merge-base')), ['lens: stop', `lens: git checkout ${B}`, 'lens: build b', 'lens: start']);
  assert.deepEqual([...w.off], [], 'both tasks enabled again');
  assert.equal(s.rolling, undefined, 'the marker is gone');
  assert.ok(s.last.lens.ok);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.data('lens'), 'update.verified.json'), 'utf8')).sha, B);
  assert.equal(w.saved.at(-1)?.rolling?.lens, undefined, 'and gone on disk too');
});

test('w7265: the marker is on disk before the task check and follows each step, and is gone after the roll', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  await tick(w.list, s, w.d);
  assert.deepEqual(w.saved.map((x) => x.rolling?.demo?.step ?? 'none'), ['check', 'prepare', 'drain', 'stop', 'update', 'start', 'none']);
  assert.deepEqual(w.saved[0].rolling?.demo.tasks, ['ffdemo-portal']);
});

test('w7265: a health check that fails after the roll puts the old commit back, enables the tasks and clears the marker', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  const health = w.d.health;
  w.d.health = async (url) => {
    const sha = await health(url);
    return url !== LEAD && sha === B.slice(0, 7) ? undefined : sha;
  };
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.equal(w.head.demo, A);
  assert.deepEqual([...w.off], []);
  assert.equal(s.rolling, undefined);
  assert.equal(s.alerts, undefined, 'back on its old commit: nothing for a person');
  assert.deepEqual(w.saved.map((x) => x.rolling?.demo?.step ?? 'none'), ['check', 'prepare', 'drain', 'stop', 'update', 'start', 'rollback', 'none']);
});

test('w7265: a rollback that does not come up still enables the tasks and raises an ALERT in the log and the state', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  // It answers before the roll, then never again.
  let rolled = false;
  const health = w.d.health;
  w.d.health = async (url) => (url !== LEAD && rolled ? undefined : health(url));
  const stop = w.d.stop;
  w.d.stop = async (i) => {
    rolled = true;
    return stop(i);
  };
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.deepEqual([...w.off], [], 'tasks enabled even so');
  assert.match(s.alerts?.demo ?? '', /rollback did not come up/);
  assert.equal(w.log.filter((l) => l.startsWith('demo: ALERT:')).length, 1);
  assert.equal(s.rolling, undefined);
});

test('w7265: a heal that finds the portal on the target enables the tasks and verifies it; on the old commit, it rolls again', async () => {
  for (const on of [B, A]) {
    const w = world(['demo']);
    w.head.demo = on;
    const s = stableState(w.root);
    w.off.add('ffdemo-portal');
    s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'start', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
    const r = await tick(w.list, s, w.d);
    assert.deepEqual([...w.off], [], 'enabled');
    assert.equal(s.rolling, undefined);
    assert.ok(w.calls.includes('demo: start'), `a Disabled task is enabled and started: ${w.calls.join(' | ')}`);
    assert.deepEqual(r.rolled, ['demo']);
    assert.equal(w.head.demo, B);
    if (on === B) assert.ok(!w.calls.some((c) => c.includes('stop')), 'on the target: nothing rolled again');
    else assert.ok(w.calls.includes('demo: stop'), 'on the old commit: rolled as usual');
  }
});

test('w7265: a heal that died too reverts; after that it only starts the tasks and raises an ALERT', async () => {
  const w = world(['demo']);
  w.head.demo = B;
  const s = stableState(w.root);
  w.up.demo = false;
  w.off.add('ffdemo-portal');
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'update', tasks: ['ffdemo-portal'], attempts: 2, pid: 1 } };
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.equal(w.head.demo, A, 'the previous commit put back');
  assert.deepEqual([...w.off], []);
  assert.ok(isFailedFor(s, 'demo', B), 'a commit whose roll died twice is not tried again');
  assert.equal(s.rolling, undefined);

  const w2 = world(['demo']);
  w2.head.demo = B;
  const s2 = stableState(w2.root);
  w2.up.demo = false;
  w2.off.add('ffdemo-portal');
  s2.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'rollback', tasks: ['ffdemo-portal'], attempts: 3, pid: 1 } };
  await tick(w2.list, s2, w2.d);
  assert.deepEqual(w2.calls.filter((c) => !c.includes('rev-parse')), ['demo: start'], 'no more building: the tasks only');
  assert.deepEqual([...w2.off], []);
  assert.match(s2.alerts?.demo ?? '', /died 3 times/);
  assert.equal(s2.rolling, undefined);
});

test('w7265: a heal removes the index.lock a crash in the middle of a checkout left', async () => {
  const w = world(['demo']);
  w.head.demo = B;
  const s = stableState(w.root);
  w.up.demo = false;
  const lock = path.join(w.root, 'demo', 'app', '.git', 'index.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'update', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
  await tick(w.list, s, w.d);
  assert.equal(fs.existsSync(lock), false);
  assert.ok(s.last.demo.ok, w.log.join(' | '));
});

test('w7265: a step that throws in the middle of a roll is healed at once, not left for the next pass', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  const health = w.d.health;
  let threw = false;
  w.d.health = async (url) => {
    if (url !== LEAD && w.head.demo === B && !threw) {
      threw = true;
      throw new Error('fetch blew up');
    }
    return health(url);
  };
  const r = await tick(w.list, s, w.d);
  assert.ok(w.log.some((l) => /demo: the roll threw at step "start": Error: fetch blew up/.test(l)), w.log.join(' | '));
  assert.deepEqual(r.rolled, ['demo'], 'the heal found it on the target');
  assert.deepEqual([...w.off], []);
  assert.equal(s.rolling, undefined);
});

test('w7265: a portal that is down with its tasks disabled and no roll of ours is an ALERT, said once, and left alone', async () => {
  const w = world(['lens']);
  const s = stableState(w.root);
  w.up.lens = false;
  w.off.add('fflens-portal');
  await tick(w.list, s, w.d);
  await tick(w.list, s, w.d);
  assert.equal(w.log.filter((l) => /^lens: ALERT: its portal on :\d+ does not answer and its task\(s\) fflens-portal are Disabled/.test(l)).length, 1, w.log.join(' | '));
  assert.ok(!w.calls.some((c) => /enable|start|stop|build/.test(c)), 'warn only: a person brings it back');
  w.up.lens = true;
  w.off.clear();
  await tick(w.list, s, w.d);
  assert.ok(w.log.some((l) => l.startsWith('lens: alert over')));
  assert.equal(s.alerts?.lens, undefined);
});

test('w8913: a portal down with its task enabled and no roll of ours gets its task started after 10 minutes, lead or no lead', async () => {
  // left-to-solve, 2026-12-06: the roll's stop timed out, its Start found the task still running, then the portal exited
  // cleanly; nothing started it again for 2.5 days.
  const w = world(['demo', 'lens']);
  const s = stableState(w.root);
  w.setLead(undefined);
  w.up.lens = false;
  await tick(w.list, s, w.d);
  w.advance(6);
  await tick(w.list, s, w.d);
  assert.ok(!w.calls.includes('lens: start'), `not before ${DOWN_START_MINUTES} min: ${w.calls.join(' | ')}`);
  assert.ok(w.log.some((l) => l.startsWith('lens: its portal on') && l.includes('it may be starting')));
  w.advance(5);
  await tick(w.list, s, w.d, { dryRun: true });
  assert.ok(!w.calls.includes('lens: start'), 'a dry run only says so');
  assert.ok(w.log.some((l) => l.includes('lens: ') && l.includes('would start its task (dry run)')));
  await tick(w.list, s, w.d);
  assert.deepEqual(w.calls.filter((c) => c.endsWith(': start')), ['lens: start'], 'only the one that is down');
  assert.equal(s.down?.lens?.starts, 1);
  await tick(w.list, s, w.d);
  assert.equal(s.down?.lens, undefined, 'it answers again');
  assert.ok(w.log.some((l) => l.startsWith('lens: its portal answers again')));
  assert.equal(s.alerts?.lens, undefined);

  // A portal its starts do not bring back: started every 10 minutes, and a person alerted once after the third.
  const start = w.d.start;
  w.d.start = (i) => {
    w.calls.push(`${i.name}: start`);
  };
  w.up.lens = false;
  for (let k = 0; k < 5; k++) {
    await tick(w.list, s, w.d);
    w.advance(DOWN_START_MINUTES);
  }
  assert.equal(w.calls.filter((c) => c === 'lens: start').length, 1 + 4);
  assert.equal(w.log.filter((l) => l.startsWith('lens: ALERT:') && l.includes(`started ${DOWN_ALERT_STARTS} times or more`)).length, 1, w.log.join(' | '));
  w.d.start = start;
  w.up.lens = true;
  w.setLead(B.slice(0, 7));
  await tick(w.list, s, w.d);
  assert.equal(s.down?.lens, undefined);
  assert.ok(w.log.some((l) => l.startsWith('lens: alert over')), 'the alert ends once it answers');
});

test('w7265: readState keeps the marker, the alerts and the last pass', (t) => {
  const dir = tmpDir('w7265-state-', t);
  const f = path.join(dir, 'update-all.json');
  const s = stableState(dir);
  s.rolling = { demo: { from: A, to: B, at: 'x', step: 'update', tasks: ['t'], attempts: 1, pid: 1 } };
  s.alerts = { demo: 'down' };
  s.lastPass = { at: 'y', result: 'rolled none' };
  // w9520: the portal-down clock (w8913) and the timed-out rolls' waits survive the pass too.
  s.down = { demo: { since: 'a', last: 'b', starts: 1 } };
  s.deferred = { demo: { to: B, until: 'z', why: 'npm ci ran over' } };
  writeJson(f, s);
  assert.deepEqual(readState(f), s);
});

/** A process stand-in: logExits only needs on, exit and platform. */
function fakeProcess(platform: string) {
  const e = new EventEmitter() as EventEmitter & { platform: string; exit: (code?: number) => void; exited?: number };
  e.platform = platform;
  e.exit = (code = 0) => {
    e.exited = code;
    e.emit('exit', code);
  };
  return e;
}

test('w7265: every exit the process can see leaves one line: exceptions, rejections, signals, a bad exit code', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const lines: string[] = [];
    const p = fakeProcess(platform);
    logExits((l) => lines.push(l), p as unknown as NodeJS.Process);
    p.emit('uncaughtException', new Error('boom'));
    assert.equal(p.exited, 1);
    assert.match(lines[0], /^updater: ended by an exception nobody caught: Error: boom/);
    assert.equal(lines.length, 1, 'the exit after it adds no second line');
  }
  const lines: string[] = [];
  const p = fakeProcess('linux');
  logExits((l) => lines.push(l), p as unknown as NodeJS.Process);
  p.emit('unhandledRejection', new Error('nope'));
  assert.match(lines[0], /promise rejection nobody caught: Error: nope/);
  for (const [platform, sig, code] of [['linux', 'SIGTERM', 143], ['darwin', 'SIGHUP', 129], ['win32', 'SIGBREAK', 149], ['win32', 'SIGHUP', 129]] as const) {
    const l2: string[] = [];
    const q = fakeProcess(platform);
    logExits((l) => l2.push(l), q as unknown as NodeJS.Process);
    q.emit(sig);
    assert.deepEqual([l2, q.exited], [[`updater: ended by ${sig}`], code]);
  }
  const l3: string[] = [];
  const q = fakeProcess('win32');
  logExits((l) => l3.push(l), q as unknown as NodeJS.Process);
  q.exit(3);
  assert.deepEqual(l3, ['updater: exited with code 3']);
  const l4: string[] = [];
  const ok = fakeProcess('win32');
  const done = logExits((l) => l4.push(l), ok as unknown as NodeJS.Process);
  done();
  ok.exit(0);
  assert.deepEqual(l4, [], 'a normal end adds nothing');
});

test('w7265: a real process that throws at the top level logs it before it exits', (t) => {
  const tmp = tmpDir('w7265-exit-', t);
  const logFile = path.join(tmp, 'log');
  const mod = pathToFileURL(path.resolve(import.meta.dirname, 'instance', 'update-all.ts')).href;
  for (const [what, body, want] of [
    ['throw', `throw new Error('top-level boom');`, /exception nobody caught: Error: top-level boom/],
    ['await', `await Promise.reject(new Error('awaited boom'));`, /nobody caught.*awaited boom/],
    ['exit', `process.exit(7);`, /exited with code 7/],
  ] as const) {
    const f = path.join(tmp, `${what}.mjs`);
    fs.writeFileSync(f, `import fs from 'node:fs';\nconst { logExits } = await import(${JSON.stringify(mod)});\nlogExits((l) => fs.appendFileSync(${JSON.stringify(logFile)}, l + '\\n'));\n${body}\n`);
    fs.rmSync(logFile, { force: true });
    const r = spawnSync(process.execPath, [f], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, what);
    assert.match(fs.readFileSync(logFile, 'utf8'), want, what);
  }
});

// ---------------------------------------------------------------- w7265 review (w7272): --only, a stale lock, the heal's target

test('w7265: --only leaves the markers of the instances it leaves out, with no alert, for a pass that includes them', async () => {
  const w = world(['demo', 'lens']);
  const s = stableState(w.root);
  s.rolling = { lens: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'update', tasks: ['fflens-portal'], attempts: 1, pid: 1 } };
  const only = { ...w.list, instances: w.list.instances.filter((i) => i.name === 'demo') };
  await tick(only, s, w.d, { listed: ['demo', 'lens'] });
  assert.deepEqual(Object.keys(s.rolling ?? {}), ['lens'], 'kept');
  assert.equal(s.alerts?.lens, undefined);
  assert.ok(w.log.some((l) => /^lens: .*--only leaves it out/.test(l)));
  // Not in the whole list either: that one is for a person.
  await tick(only, s, w.d, { listed: ['demo'] });
  assert.equal(s.rolling, undefined);
  assert.match(s.alerts?.lens ?? '', /no longer in the list/);
});

test('w7265: a lock is held only by a live pid that wrote it since the last boot and within the age limit', (t) => {
  const dir = tmpDir('w7265-lock-', t);
  const lock = path.join(dir, 'update-all.lock');
  const now = Date.now();
  const alive = () => true;
  assert.equal(lockHeld(lock, { now, bootAt: now - 3600_000, alive }), undefined, 'no lock');
  fs.writeFileSync(lock, '4242');
  assert.match(lockHeld(lock, { now, bootAt: now - 3600_000, alive }) ?? '', /another pass \(pid 4242/);
  assert.equal(lockHeld(lock, { now, bootAt: now - 3600_000, alive: () => false }), undefined, 'its process is gone');
  assert.equal(lockHeld(lock, { now, bootAt: now + 1000, alive }), undefined, 'written before the last boot: the pid may be reused');
  assert.equal(lockHeld(lock, { now: now + 8 * 3600_000, bootAt: now - 3600_000, alive }), undefined, 'older than the task can run');
  fs.writeFileSync(lock, 'junk');
  assert.equal(lockHeld(lock, { now, bootAt: now - 3600_000, alive }), undefined, 'unreadable');
});

test('w7265: a heal whose target failed since, or whose lead went back, puts the old commit back instead of finishing', async () => {
  for (const why of ['failed', 'lead'] as const) {
    const w = world(['demo']);
    w.head.demo = B;
    const s = stableState(w.root);
    w.up.demo = false;
    w.off.add('ffdemo-portal');
    if (why === 'failed') s.failed[failedKey('demo', B)] = { instance: 'demo', at: 'x', error: 'boom' };
    else {
      const health = w.d.health;
      w.d.health = async (url) => (url === LEAD ? A.slice(0, 7) : health(url));
    }
    s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'update', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
    await tick(w.list, s, w.d);
    assert.equal(w.head.demo, A, why);
    assert.deepEqual([...w.off], [], why);
    assert.equal(s.rolling, undefined, why);
    assert.ok(w.log.some((l) => /putting aaaaaaaaa back rather than finishing the roll/.test(l)), why);
    if (why === 'lead') assert.equal(s.failed[B], undefined, 'gone back for the lead only: the target is not marked failed');
  }
});

test('w7265: a pass that died in the task check only starts the tasks again', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  w.up.demo = false;
  w.off.add('ffdemo-portal');
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'check', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
  await tick(w.list, s, w.d);
  assert.equal(w.calls.filter((c) => !c.includes('rev-parse'))[0], 'demo: start');
  assert.deepEqual([...w.off], []);
  assert.equal(s.rolling, undefined);
  assert.equal(s.alerts, undefined);
});

test('w7265: a task check the account may not do drops its marker', async () => {
  const w = world(['demo'], { noControl: new Set(['demo']) });
  const s = stableState(w.root);
  await tick(w.list, s, w.d);
  assert.equal(s.rolling, undefined);
  assert.deepEqual(w.saved.map((x) => x.rolling?.demo?.step ?? 'none'), ['check', 'none']);
});

test('w7265: a heal that finds the portal answering ends the roll for the exit log too', async () => {
  const lines: string[] = [];
  const p = fakeProcess('win32');
  logExits((l) => lines.push(l), p as unknown as NodeJS.Process);
  const w = world(['demo']);
  w.head.demo = B;
  const s = stableState(w.root);
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'start', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
  await tick(w.list, s, w.d);
  p.exit(0);
  assert.deepEqual(lines, [], 'no "in the middle of rolling" line after a clean pass');
});

// ---------------------------------------------------------------- w7265 re-review (w7273): a heal never rolls forward to a target that failed

test('w7265: an updater that died in the middle of a rollback is put back on the next pass, never rolled forward', async () => {
  for (const [head, answers] of [[B, false], [B, true], [A, false]] as const) {
    const w = world(['demo']);
    w.head.demo = head;
    const s = stableState(w.root);
    w.up.demo = answers;
    w.off.add('ffdemo-portal');
    s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'rollback', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
    await tick(w.list, s, w.d);
    const what = `on ${head.slice(0, 1)}, ${answers ? 'answering' : 'down'}`;
    assert.equal(w.head.demo, A, what);
    assert.ok(!w.calls.includes(`demo: git checkout ${B}`), `${what}: never checked out the failed target`);
    assert.ok(isFailedFor(s, 'demo', B), `${what}: the target is recorded as failed`);
    assert.deepEqual([...w.off], [], what);
    assert.equal(s.rolling, undefined, what);
  }
});

test('w7265: a rollback that throws in the same pass is healed back, not forward', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  let thrown = false;
  const health = w.d.health;
  w.d.health = async (url) => {
    // In the rollback: its health wait throws once.
    if (url !== LEAD && !thrown && w.saved.at(-1)?.rolling?.demo?.step === 'rollback') {
      thrown = true;
      throw new Error('fetch blew up');
    }
    const sha = await health(url);
    return url !== LEAD && sha === B.slice(0, 7) ? undefined : sha;
  };
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.ok(w.log.some((l) => /the roll threw at step "rollback"/.test(l)), w.log.join(' | '));
  assert.equal(w.head.demo, A);
  assert.equal(w.calls.filter((c) => c === `demo: git checkout ${B}`).length, 1, 'B checked out once, by the roll itself');
  assert.ok(isFailedFor(s, 'demo', B));
  assert.deepEqual([...w.off], []);
  assert.equal(s.rolling, undefined);
});

test('w7265: a task check that disables a task and cannot enable it keeps the marker and alerts; the next pass enables it', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  w.d.control = (i) => {
    w.off.add(i.portalTask);
    return `could not enable ${i.portalTask} (Access is denied.)`;
  };
  await tick(w.list, s, w.d);
  assert.equal(s.rolling?.demo.step, 'check');
  assert.match(s.alerts?.demo ?? '', /left ffdemo-portal Disabled/);
  assert.ok(!w.calls.includes('demo: stop'));
  w.d.control = () => undefined;
  await tick(w.list, s, w.d);
  assert.ok(w.calls.includes('demo: start'), `a Disabled task is enabled and started: ${w.calls.join(' | ')}`);
  assert.equal(s.alerts?.demo, undefined);
});

test('w7265: the rollback step is on disk before the stop that precedes it, so an updater that dies there heals backwards', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  const health = w.d.health;
  w.d.health = async (url) => {
    const sha = await health(url);
    return url !== LEAD && sha === B.slice(0, 7) ? undefined : sha;
  };
  // The second stop is the one before the rollback: the state on disk then is what a death during it leaves.
  const stop = w.d.stop;
  let stops = 0;
  let left: State | undefined;
  w.d.stop = async (i) => {
    if (++stops === 2) left = JSON.parse(JSON.stringify(w.saved.at(-1)));
    return stop(i);
  };
  await tick(w.list, s, w.d);
  assert.equal(left?.rolling?.demo.step, 'rollback', 'saved before the stop');
  // The updater died in that stop: the portal still runs B (or not), its tasks are Disabled. The next pass puts A back.
  for (const answers of [true, false]) {
    const v = world(['demo']);
    v.head.demo = B;
    v.up.demo = answers;
    v.off.add('ffdemo-portal');
    const st: State = { ...stableState(v.root), rolling: JSON.parse(JSON.stringify(left!.rolling)) };
    await tick(v.list, st, v.d);
    assert.equal(v.head.demo, A, `answering: ${answers}`);
    assert.ok(!v.calls.includes(`demo: git checkout ${B}`), 'never rolled forward to the failed target');
    assert.ok(isFailedFor(st, 'demo', B), 'the target is recorded as failed');
    assert.equal(st.rolling, undefined);
    assert.deepEqual([...v.off], []);
  }
});

test('w7265: a heal whose enable is refused keeps the marker and the ALERT, and the instance is not rolled, until it can enable', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  w.off.add('ffdemo-portal');
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'check', tasks: ['ffdemo-portal'], attempts: 0, pid: 1 } };
  s.alerts = { demo: 'the task check left ffdemo-portal Disabled' };
  const enable = w.d.enable;
  const start = w.d.start;
  w.d.enable = () => {
    throw new Error('Access is denied.');
  };
  w.d.start = () => {
    throw new Error('Access is denied.');
  };
  for (let k = 0; k < 2; k++) {
    await tick(w.list, s, w.d);
    assert.equal(s.rolling?.demo.step, 'check', `pass ${k}: the marker is kept`);
    assert.match(s.alerts?.demo ?? '', /could not be enabled again: Access is denied/, `pass ${k}: the ALERT is kept`);
    assert.ok(!w.calls.includes(`demo: git checkout ${B}`), `pass ${k}: not rolled while a task is Disabled`);
    assert.deepEqual([...w.off], ['ffdemo-portal']);
  }
  w.d.enable = enable;
  w.d.start = start;
  await tick(w.list, s, w.d);
  assert.deepEqual([...w.off], []);
  assert.equal(s.alerts?.demo, undefined, 'the ALERT ends once the task is enabled');
  assert.equal(w.head.demo, B, 'then rolled as usual');
  assert.equal(s.rolling, undefined);
});

test('w7265: a heal that dies in the step it starts in still counts its attempt, so it reverts and then gives up', async () => {
  for (const step of ['stop', 'rollback'] as const) {
    let st: State | undefined;
    const seen: number[] = [];
    let gaveUp = false;
    for (let pass = 0; pass < 6 && !gaveUp; pass++) {
      const w = world(['demo']);
      w.head.demo = B;
      w.up.demo = false;
      w.off.add('ffdemo-portal');
      const s: State = st ? JSON.parse(JSON.stringify(st)) : { ...stableState(w.root), rolling: { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step, tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } } };
      seen.push(s.rolling?.demo?.attempts ?? -1);
      // The updater dies (a power loss, the task's 6 h limit) in the step's own work: what is on disk is the last save,
      // or the state the pass began with when nothing was saved.
      let left: State | undefined;
      const atStart = JSON.stringify(s);
      const die = () => {
        left ??= JSON.parse(w.saved.length ? JSON.stringify(w.saved.at(-1)) : atStart);
      };
      const build = w.d.build;
      w.d.build = (a) => {
        if (s.rolling?.demo?.step === 'rollback' || s.rolling?.demo?.step === 'update') die();
        return build(a);
      };
      const stop = w.d.stop;
      w.d.stop = async (i) => {
        die();
        return stop(i);
      };
      await tick(w.list, s, w.d);
      if (!left) {
        gaveUp = w.log.some((l) => /ALERT: .*died \d+ times/.test(l));
        break;
      }
      st = left;
    }
    assert.ok(gaveUp, `${step}: the heal reaches the give-up and its ALERT; attempts on disk at each pass: ${seen.join(',')}`);
    assert.deepEqual(seen, [1, 2, 3], `${step}: attempts on disk at the start of each pass`);
  }
});

test('w7265: a rollback whose portal comes up but whose daemon task stays Disabled keeps the marker and an ALERT until a heal enables it', async () => {
  const w = world(['demo']);
  w.list.instances[0].daemonInApp = true;
  w.list.instances[0].daemonTask = 'ffdemo-daemon';
  const s = stableState(w.root);
  const health = w.d.health;
  w.d.health = async (url) => {
    const sha = await health(url);
    return url !== LEAD && sha === B.slice(0, 7) ? undefined : sha; // B never answers
  };
  // Like realDeps.start: the portal's task is enabled and started, then the daemon's Enable is refused.
  const start = w.d.start;
  w.d.start = (i) => {
    w.calls.push(`${i.name}: start`);
    w.off.delete(i.portalTask);
    w.up[i.name] = true;
    throw new Error(`Enable ${i.daemonTask}: Access is denied.`);
  };
  const enable = w.d.enable;
  w.d.enable = () => {
    throw new Error('Access is denied.');
  };
  await tick(w.list, s, w.d);
  assert.equal(w.head.demo, A);
  assert.deepEqual([...w.off], ['ffdemo-daemon']);
  assert.equal(s.rolling?.demo.step, 'rollback', 'the roll stays open');
  assert.match(s.alerts?.demo ?? '', /ffdemo-daemon are still Disabled/);
  assert.ok(isFailedFor(s, 'demo', B));
  assert.ok(w.log.some((l) => /back on aaaa.*ffdemo-daemon are still Disabled.*Access is denied/.test(l)), w.log.join(' | '));
  await tick(w.list, s, w.d);
  assert.ok(s.rolling?.demo, 'enable refused again: still open');
  assert.ok(s.alerts?.demo, 'and still an ALERT');
  w.d.start = start;
  w.d.enable = enable;
  await tick(w.list, s, w.d);
  assert.deepEqual([...w.off], []);
  assert.equal(s.rolling, undefined);
  assert.equal(s.alerts?.demo, undefined);
  assert.equal(w.head.demo, A, 'B failed here: not rolled again');
});

/** w7278: a daemon task, a start that acts like realDeps.start when the daemon's Enable is refused (the portal's task is
 *  enabled and started, then it throws), an enable that is refused, and a control like realDeps.control. */
function refusing() {
  const w = world(['demo']);
  w.list.instances[0].daemonInApp = true;
  w.list.instances[0].daemonTask = 'ffdemo-daemon';
  w.d.start = (i) => {
    w.calls.push(`${i.name}: start`);
    w.off.delete(i.portalTask);
    w.up[i.name] = true;
    if (w.off.has(i.daemonTask!)) throw new Error(`Enable ${i.daemonTask}: Access is denied.; Start ${i.daemonTask}: the task is disabled`);
  };
  w.d.enable = () => {
    throw new Error('Access is denied.');
  };
  w.d.control = (i) => {
    const off = w.d.disabled(i);
    return off.length ? `its task ${off[0]} is disabled; enable it to let it be rolled` : undefined;
  };
  return w;
}

test('w7265: a portal that answers while its daemon task stays Disabled keeps its ALERT, after a give-up, a died check or a stop that threw', async () => {
  const marker = (step: 'stop' | 'check', attempts: number): State['rolling'] => ({ demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step, tasks: ['ffdemo-portal', 'ffdemo-daemon'], attempts, pid: 1 } });
  const cases: [string, () => { w: ReturnType<typeof refusing>; s: State }][] = [
    ['the heal gave up', () => {
      const w = refusing();
      w.up.demo = false;
      w.off.add('ffdemo-portal').add('ffdemo-daemon');
      return { w, s: { ...stableState(w.root), rolling: marker('stop', 3) } };
    }],
    ['it died in the task check', () => {
      const w = refusing();
      w.up.demo = false;
      w.off.add('ffdemo-portal').add('ffdemo-daemon');
      return { w, s: { ...stableState(w.root), rolling: marker('check', 1) } };
    }],
    ['its stop threw after the disable', () => {
      const w = refusing();
      w.d.stop = async (i) => {
        w.calls.push(`${i.name}: stop`);
        for (const t of rollTasks(i)) w.off.add(t);
        throw new Error(`pid 123 still listens on :${i.port}`);
      };
      return { w, s: stableState(w.root) };
    }],
  ];
  for (const [what, make] of cases) {
    const { w, s } = make();
    for (let pass = 1; pass <= 3; pass++) {
      await tick(w.list, s, w.d);
      assert.deepEqual([...w.off], ['ffdemo-daemon'], `${what}, pass ${pass}`);
      assert.ok(s.alerts?.demo, `${what}, pass ${pass}: a Disabled task with no ALERT: ${w.log.slice(-3).join(' | ')}`);
    }
    assert.match(s.alerts?.demo ?? '', /ffdemo-daemon are Disabled/, what);
  }
});

test('w7265: the heal that closes a rollback with a Disabled daemon task starts it, not only enables it', async () => {
  const w = refusing();
  const s = stableState(w.root);
  const health = w.d.health;
  w.d.health = async (url) => {
    const sha = await health(url);
    return url !== LEAD && sha === B.slice(0, 7) ? undefined : sha; // B never answers
  };
  await tick(w.list, s, w.d);
  assert.equal(s.rolling?.demo.step, 'rollback');
  const n = w.calls.length;
  // Now the account may enable it: a start enables and starts every task.
  w.d.start = (i) => {
    w.calls.push(`${i.name}: start`);
    for (const t of rollTasks(i)) w.off.delete(t);
    w.up[i.name] = true;
  };
  await tick(w.list, s, w.d);
  assert.ok(w.calls.slice(n).includes('demo: start'), w.calls.slice(n).join(', '));
  assert.deepEqual([...w.off], []);
  assert.equal(s.rolling, undefined);
  assert.equal(s.alerts?.demo, undefined);
  assert.ok(isFailedFor(s, 'demo', B));
});

test('w7285: a lead-only revert that dies in its rollback does not mark the target failed, so the instance follows it again', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  w.up.demo = false;
  w.off.add('ffdemo-portal');
  w.head.demo = B;
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'update', tasks: ['ffdemo-portal'], attempts: 1, pid: 1 } };
  w.setLead(A.slice(0, 7));
  const health = w.d.health;
  // Pass 1: the heal goes back because the lead did, and dies while it waits for A's health.
  w.d.health = async (url) => {
    if (url !== LEAD && w.head.demo === A) throw new Error('killed while it waited for health');
    return health(url);
  };
  await tick(w.list, s, w.d).catch(() => undefined);
  const disk = JSON.parse(JSON.stringify(w.saved.at(-1))) as State;
  assert.equal(disk.rolling?.demo.step, 'rollback');
  assert.equal(disk.rolling?.demo.leadOnly, true);
  // Pass 2, from what is on disk: the next heal finishes going back.
  w.d.health = health;
  w.up.demo = false;
  w.off.add('ffdemo-portal');
  await tick(w.list, disk, w.d);
  assert.equal(w.head.demo, A);
  assert.equal(disk.rolling, undefined);
  assert.equal(disk.failed[B], undefined, 'the target did not fail here');
  assert.ok(w.log.some((l) => /the lead had gone back to it/.test(l)), w.log.join(' | '));
  // Pass 3: the lead is on B again; the instance follows it.
  w.setLead(B.slice(0, 7));
  disk.leader = { sha: B.slice(0, 7), since: '2026-11-14T19:00:00Z' };
  const r = await tick(w.list, disk, w.d);
  assert.deepEqual(r.rolled, ['demo']);
  assert.equal(w.head.demo, B);
});

test('w7285: a lead-only go-back that reaches the give-up marks nothing failed, and its ALERT says the portal answers', async () => {
  const w = world(['demo']);
  const s = stableState(w.root);
  w.up.demo = false;
  w.off.add('ffdemo-portal');
  s.rolling = { demo: { from: A, to: B, at: '2026-11-14T19:59:00Z', step: 'rollback', tasks: ['ffdemo-portal'], attempts: 3, pid: 1, leadOnly: true } };
  await tick(w.list, s, w.d);
  assert.equal(s.failed[B], undefined);
  assert.deepEqual([...w.off], []);
  assert.match(s.alerts?.demo ?? '', /it answers on aaaaaaa.*gave up/);
  assert.doesNotMatch(s.alerts?.demo ?? '', /does not answer/);
});

test('w7285: a task-state read that fails keeps the ALERT of an answering portal whose daemon task is Disabled, and says so', async () => {
  const w = world(['demo']);
  w.list.instances[0].daemonInApp = true;
  w.list.instances[0].daemonTask = 'ffdemo-daemon';
  w.head.demo = B;
  w.off.add('ffdemo-daemon');
  const s = stableState(w.root);
  await tick(w.list, s, w.d);
  assert.match(s.alerts?.demo ?? '', /ffdemo-daemon are Disabled/);
  const disabled = w.d.disabled;
  w.d.disabled = () => {
    throw new Error('powershell timed out');
  };
  await tick(w.list, s, w.d);
  assert.match(s.alerts?.demo ?? '', /ffdemo-daemon are Disabled/, 'kept while the read fails');
  assert.ok(w.log.some((l) => /could not be read \(powershell timed out\); its ALERT is kept/.test(l)), w.log.join(' | '));
  w.d.disabled = disabled;
  w.off.delete('ffdemo-daemon');
  await tick(w.list, s, w.d);
  assert.equal(s.alerts?.demo, undefined, 'a good read with every task enabled ends it');
});

test('w7265: the lock is created exclusively; a stale one is taken over once and said, a live one is not', (t) => {
  const dir = tmpDir('w7265-take-', t);
  const lock = path.join(dir, 'update-all.lock');
  const now = Date.now();
  const lines: string[] = [];
  const o = { now, bootAt: now - 3600_000, alive: (pid: number) => pid === 4242 };
  assert.equal(takeLock(lock, o, (l) => lines.push(l)), undefined);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  assert.equal(lines.length, 0);
  fs.writeFileSync(lock, '4242');
  assert.match(takeLock(lock, o, (l) => lines.push(l)) ?? '', /pid 4242/);
  assert.equal(fs.readFileSync(lock, 'utf8'), '4242', 'a live lock stays');
  fs.writeFileSync(lock, '999999');
  assert.equal(takeLock(lock, o, (l) => lines.push(l)), undefined);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  assert.match(lines.join(' | '), /took over a stale lock \(999999/);
});

test('w9520: an install that hangs beside the running portal never stops it, marks nothing failed, and the next instance still rolls', async () => {
  const w = world(['lens', 'wingman'], { hang: (n, where) => n === 'lens' && where === 'prepare' });
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['wingman'], 'the cell behind it is not held up');
  assert.equal(r.failed, undefined);
  assert.ok(r.skipped.includes('lens'));
  assert.ok(!w.calls.some((c) => c === 'lens: stop'), 'lens was never stopped: no downtime');
  assert.equal(w.head.lens, A);
  assert.ok(w.up.lens);
  assert.deepEqual([...w.off], []);
  assert.equal(s.failed[B], undefined, 'a hung install says nothing about the commit');
  assert.equal(s.rolling, undefined);
  assert.equal(s.deferred?.lens.to, B);
  assert.match(w.log.join('\n'), /lens: TIMEOUT: the roll to bbbbbbbbb timed out \(the install of bbbbbbbbb beside it timed out: npm ci in .* ran over its limit of 20 min.*Going on with the next instance/);
  // Not tried again while it waits; tried again once retryMinutes have passed, and rolled once its install works.
  w.calls.length = 0;
  await tick(w.list, s, w.d);
  assert.ok(!w.calls.some((c) => c.startsWith('lens: prepare')));
  w.advance(61);
  w.calls.length = 0;
  const later = await tick(w.list, s, w.d);
  assert.ok(w.calls.includes('lens: prepare b'), 'tried again after the wait');
  assert.equal(later.skipped.includes('lens'), true, 'still hanging: waits again');
  const w2 = world(['lens'], { hang: () => false });
  const s2 = readState(path.join(w2.root, 'none.json'));
  s2.deferred = { lens: { to: B, until: '2026-11-14T19:00:00.000Z', why: 'timed out' } };
  await tick(w2.list, s2, w2.d);
  w2.advance(6);
  assert.deepEqual((await tick(w2.list, s2, w2.d)).rolled, ['lens'], 'a wait that is over does not hold it');
  assert.equal(s2.deferred?.lens, undefined);
});

test('w9520: an install that hangs after the stop is ended, rolled back with the tasks enabled, and the next instance rolls', async () => {
  let hangs = true;
  const w = world(['lens', 'wingman'], { hang: (n, where, sha) => hangs && n === 'lens' && where === 'build' && sha === B });
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['wingman'], 'Wingman behind it is not held up');
  assert.equal(r.failed, undefined);
  assert.equal(w.head.lens, A, 'back on the previous commit');
  assert.ok(w.up.lens, 'its portal answers again');
  assert.deepEqual([...w.off], [], 'its tasks are enabled again');
  assert.deepEqual(w.calls.filter((c) => c.startsWith('lens: ') && /prepare|stop|checkout|build|start/.test(c)), [
    'lens: prepare b', 'lens: stop', `lens: git checkout ${B}`, 'lens: build b', `lens: git checkout ${A}`, 'lens: build a', 'lens: start',
  ]);
  assert.equal(s.failed[B], undefined);
  assert.equal(s.rolling, undefined);
  assert.equal(s.last.lens.ok, false);
  assert.match(s.last.lens.note, /made no progress for 8 min.*rolled back/);
  const res = JSON.parse(fs.readFileSync(path.join(w.data('lens'), 'update.result.json'), 'utf8'));
  assert.equal(res.ok, false);
  assert.match(w.log.join('\n'), /lens: TIMEOUT in its install of bbbbbbbbb with its portal stopped: npm ci .* made no progress/);
  assert.match(w.log.join('\n'), /lens: TIMEOUT: the roll to bbbbbbbbb timed out/);
  // The next try after the wait goes through.
  hangs = false;
  w.advance(61);
  assert.deepEqual((await tick(w.list, s, w.d)).rolled, ['lens']);
  assert.equal(w.head.lens, B);
  assert.equal(s.deferred?.lens, undefined);
});

test('w9520: a real command that hangs silently is ended with its children for making no progress', async (t) => {
  const dir = tmpDir('w9520-hang-', t);
  const pidFile = path.join(dir, 'grandchild.pid');
  // A parent that starts a child which sleeps silently (npm, and the node it runs), and sleeps itself.
  const script = `const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},60000)`;
  const t0 = Date.now();
  await assert.rejects(runWatched(process.execPath, ['-e', script], { cwd: dir, what: 'npm ci in test', limitMs: 20_000, stallMs: 600, pollMs: 100, watch: [path.join(dir, 'node_modules')] }), (e: Error) => {
    assert.ok(e instanceof StepTimeout);
    assert.match(e.message, /^npm ci in test made no progress for \d+ s \(no output and no change in node_modules\)/);
    return true;
  });
  assert.ok(Date.now() - t0 < 15_000, 'ended long before its own end');
  if (process.platform !== 'win32') {
    const gc = Number(fs.readFileSync(pidFile, 'utf8'));
    let gone = false;
    for (let k = 0; k < 100 && !gone; k++) {
      try {
        process.kill(gc, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        gone = true;
      }
    }
    assert.ok(gone, 'its child was ended too');
  }
});

test('w9520: output or a growing folder is progress; the hard limit still ends it; a failure is not a timeout', async (t) => {
  const dir = tmpDir('w9520-progress-', t);
  // Prints every 100 ms: never stalls, so only the limit ends it.
  await assert.rejects(runWatched(process.execPath, ['-e', 'setInterval(()=>console.log("GET 200 x"),100)'], { cwd: dir, what: 'npm ci', limitMs: 1200, stallMs: 500, pollMs: 100 }), (e: Error) => {
    assert.ok(e instanceof StepTimeout);
    assert.match(e.message, /ran over its limit of 1 s.*last output: GET 200 x/);
    return true;
  });
  // Silent, but adds a package folder every 100 ms for 1.5 s: progress, so it finishes.
  const nm = path.join(dir, 'node_modules');
  fs.mkdirSync(nm);
  const grow = `let k=0;const t=setInterval(()=>{require('fs').mkdirSync(require('path').join(${JSON.stringify(nm)},'p'+k++));if(k>15)clearInterval(t)},100)`;
  const ok = await runWatched(process.execPath, ['-e', grow], { cwd: dir, what: 'npm ci', limitMs: 20_000, stallMs: 500, pollMs: 100, watch: [nm] });
  assert.ok(ok.ms >= 1400);
  assert.notEqual(dirMark([nm]), dirMark([path.join(dir, 'nothing')]));
  await assert.rejects(runWatched(process.execPath, ['-e', 'console.error("npm ERR! code EINTEGRITY");process.exit(1)'], { cwd: dir, what: 'npm ci', limitMs: 20_000, stallMs: 5000 }), (e: Error) => {
    assert.ok(!(e instanceof StepTimeout));
    assert.match(e.message, /npm ci failed \(code 1\): npm ERR! code EINTEGRITY/);
    return true;
  });
});

test('w10801 (a): sh() throws StepTimeout on ETIMEDOUT and prepare() timeout does not poison other cells', async () => {
  // Real spawnSync timeout produces ETIMEDOUT -> sh() must throw StepTimeout.
  assert.throws(
    () => sh(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], undefined, undefined, 150),
    (e: unknown) => {
      assert.ok(e instanceof StepTimeout);
      assert.match((e as Error).message, /timed out/);
      return true;
    },
  );
  // A prepare() timeout defers only that cell, never marks the commit failed, and still rolls subsequent cells.
  const w = world(['light-tree', 'lens-scout'], { hang: (n, where) => n === 'light-tree' && where === 'prepare' });
  const s = readState(path.join(w.root, 'none.json'));
  await tick(w.list, s, w.d);
  w.advance(6);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['lens-scout']);
  assert.deepEqual(r.skipped, ['light-tree']);
  assert.equal(r.failed, undefined);
  assert.equal(isFailedFor(s, 'light-tree', B), false);
  assert.equal(isFailedFor(s, 'lens-scout', B), false);
  assert.equal(s.deferred?.['light-tree']?.to, B);
});

test('w10801 (b): one cell failing in prepare() skips only that cell and still rolls subsequent healthy cells; >=2 cells or --stop-on-fail halts', async () => {
  // Single cell fails in prepare(): skipped, subsequent healthy cell still rolls.
  const w1 = world(['light-tree', 'lens-scout']);
  const origPrepare = w1.d.prepare;
  w1.d.prepare = async (i, target) => {
    if (i.name === 'light-tree') throw new Error('git worktree add failed: unable to create symlink AGENTS.md: Permission denied');
    return origPrepare(i, target);
  };
  const s1 = readState(path.join(w1.root, 'none.json'));
  await tick(w1.list, s1, w1.d);
  w1.advance(6);
  const r1 = await tick(w1.list, s1, w1.d);
  assert.deepEqual(r1.rolled, ['lens-scout'], 'healthy cell behind light-tree still rolls');
  assert.deepEqual(r1.skipped, ['light-tree']);
  assert.equal(r1.failed, undefined);
  assert.equal(w1.head['lens-scout'], B);
  assert.equal(w1.head['light-tree'], A);
  assert.ok(!w1.calls.includes('light-tree: stop'), 'live folder was never touched');
  assert.equal(isFailedFor(s1, 'light-tree', B), true);
  assert.equal(isFailedFor(s1, 'lens-scout', B), false);

  // Explicit --stop-on-fail halts even on a single prepare() failure.
  const w2 = world(['light-tree', 'lens-scout']);
  w2.d.prepare = async (i) => {
    if (i.name === 'light-tree') throw new Error('prepare boom');
  };
  const s2 = readState(path.join(w2.root, 'none.json'));
  await tick(w2.list, s2, w2.d);
  w2.advance(6);
  const r2 = await tick(w2.list, s2, w2.d, { stopOnFail: true });
  assert.equal(r2.failed, 'light-tree');
  assert.deepEqual(r2.rolled, []);
  assert.equal(w2.head['lens-scout'], A);

  // Verified bad commit across >=2 cells halts the batch before reaching the 3rd cell.
  const w3 = world(['cell-a', 'cell-b', 'cell-c']);
  w3.d.prepare = async (i) => {
    if (i.name === 'cell-a' || i.name === 'cell-b') throw new Error(`prepare failed on ${i.name}`);
  };
  const s3 = readState(path.join(w3.root, 'none.json'));
  await tick(w3.list, s3, w3.d);
  w3.advance(6);
  const r3 = await tick(w3.list, s3, w3.d);
  assert.equal(r3.failed, 'cell-b', 'halts once 2nd cell fails the same commit');
  assert.deepEqual(r3.rolled, []);
  assert.equal(w3.head['cell-c'], A, '3rd cell is not attempted after 2 cells fail the commit');
  assert.deepEqual(failedInstancesFor(s3, B).sort(), ['cell-a', 'cell-b']);
});

test('w10801 (c): Windows worktree add and checkout pass -c core.symlinks=false and preserve full git error context', () => {
  assert.deepEqual(winGitFlags('win32'), ['-c', 'core.symlinks=false']);
  assert.deepEqual(winGitFlags('linux'), []);
  const wtWin = worktreeAddArgs('F:/ffw/lens/app-staging', B, 'win32');
  assert.deepEqual(wtWin, ['-c', 'advice.detachedHead=false', '-c', 'core.symlinks=false', 'worktree', 'add', '--force', '--detach', 'F:/ffw/lens/app-staging', B]);
  const wtLinux = worktreeAddArgs('/tmp/app-staging', B, 'linux');
  assert.deepEqual(wtLinux, ['-c', 'advice.detachedHead=false', 'worktree', 'add', '--force', '--detach', '/tmp/app-staging', B]);
  const coWin = checkoutArgs(B, { force: true, platform: 'win32' });
  assert.deepEqual(coWin, ['-c', 'advice.detachedHead=false', '-c', 'core.symlinks=false', 'checkout', '--quiet', '--force', '--detach', B]);
  // Full error context preserved (not truncated to .slice(-2)).
  const stderr = [
    'Preparing worktree (detached HEAD bbbbbbbbb)',
    'error: unable to create symlink AGENTS.md: Permission denied',
    'Updating files: 100% (500/500), done.',
    'fatal: Could not reset index file to revision bbbbbbbbb.',
  ].join('\n');
  const formatted = formatGitError(stderr);
  assert.match(formatted, /unable to create symlink AGENTS\.md: Permission denied/);
  assert.match(formatted, /Could not reset index file/);
});

test('w10801 (d): existing update-all.json migrates legacy bare-sha failed keys to (instance, sha) cleanly', async (t) => {
  const dir = tmpDir('w10801-migrate-', t);
  const stateFile = path.join(dir, 'update-all.json');
  const legacy = {
    leader: { sha: B.slice(0, 7), since: '2026-12-23T00:00:00.000Z' },
    failed: {
      [B]: { instance: 'light-tree', at: '2026-12-15T12:00:00.000Z', error: 'worktree add failed' },
    },
    last: {},
    settings: {},
  };
  fs.writeFileSync(stateFile, JSON.stringify(legacy, null, 2));
  const migrated = readState(stateFile);
  assert.equal(migrated.failed[B], undefined, 'legacy bare-sha key is removed');
  assert.deepEqual(migrated.failed[failedKey('light-tree', B)], legacy.failed[B]);
  assert.equal(isFailedFor(migrated, 'light-tree', B), true);
  assert.equal(isFailedFor(migrated, 'lens-scout', B), false, 'migrated light-tree failure does not poison lens-scout');
  // Idempotent on already-migrated state.
  assert.deepEqual(migrateFailed(migrated.failed), migrated.failed);

  // Confirm lens-scout rolls cleanly under the migrated state while light-tree is skipped.
  const w = world(['light-tree', 'lens-scout']);
  const r = await tick(w.list, migrated, w.d, { immediate: true });
  assert.deepEqual(r.skipped, ['light-tree']);
  assert.deepEqual(r.rolled, ['lens-scout']);
  assert.equal(w.head['lens-scout'], B);
  assert.equal(w.head['light-tree'], A);
});

// ---------------------------------------------------------------- w11104: a slow start, a failed stop, a rollback that does not come up

/** A world whose portal answers `min(commit, start)` minutes after its n-th start; the clock moves only in sleep(). */
function slowWorld(min: (sha: string, start: number) => number, look?: (sha: string, start: number, ranMs: number) => { count: number; portal?: string; work: number }) {
  const w = world(['demo']);
  let at = -Infinity;
  let n = 0;
  const start = w.d.start;
  w.d.start = (i) => {
    start(i);
    n++;
    at = w.d.now();
  };
  const health = w.d.health;
  w.d.health = async (url) => (url === LEAD || !n || w.d.now() - at >= min(w.head.demo, n) * 60_000 ? health(url) : undefined);
  w.d.look = () => (w.up.demo ? (look ?? ((_s, k, ran) => ({ count: 2, portal: `${k}`, work: ran })))(w.head.demo, n, w.d.now() - at) : { count: 0, work: 0 });
  return w;
}
const rollCalls = (w: ReturnType<typeof world>) => w.calls.filter((c) => /: (stop|start|git checkout .*)$/.test(c)).map((c) => c.replace(A, 'A').replace(B, 'B'));

test('w11104: a start that is still loading past healthMinutes is waited for, and verified when it answers', async () => {
  const w = slowWorld(() => 14); // healthMinutes is 1 here
  const s = stableState(w.root);
  const r = await tick(w.list, s, w.d);
  assert.deepEqual(r.rolled, ['demo']);
  assert.deepEqual(rollCalls(w), ['demo: stop', 'demo: git checkout B', 'demo: start']);
  assert.match(w.log.join('\n'), /does not answer after 1 min, but its start is still working; waiting on, at most 20 min in all/);
  assert.match(w.log.join('\n'), /verified by its \/api\/health; .*; it was offline 14/);
});

test('w11104: a start that hangs, one that ended, and one that is gone get healthMinutes only', async () => {
  for (const [what, look] of [
    ['its start is running but has done nothing', () => ({ count: 2, portal: 'p', work: 5 })],
    ['its portal ended', (_s: string, _n: number, ran: number) => ({ count: 2, portal: `p${Math.floor(ran / 25_000)}`, work: ran })],
    ['none of its start is running', () => ({ count: 0, work: 0 })],
  ] as const) {
    const w = slowWorld((sha) => (sha === B ? 1e6 : 0), look);
    const s = stableState(w.root);
    const t0 = w.d.now();
    const r = await tick(w.list, s, w.d);
    assert.equal(r.failed, 'demo', what);
    assert.match(s.last.demo.note, new RegExp(what));
    assert.match(s.last.demo.note, /rolled back/);
    assert.equal(w.head.demo, A);
    assert.ok(w.d.now() - t0 < 5 * 60_000, `${what}: ${(w.d.now() - t0) / 1000} s`);
    assert.deepEqual(rollCalls(w), ['demo: stop', 'demo: git checkout B', 'demo: start', 'demo: stop', 'demo: git checkout A', 'demo: start'], what);
  }
});

test('w11104: a start still loading at startMinutes is rolled back, and its commit is not marked failed', async () => {
  const w = slowWorld((sha) => (sha === B ? 1e6 : 0));
  w.list.startMinutes = 10;
  const s = stableState(w.root);
  await tick(w.list, s, w.d);
  assert.equal(w.head.demo, A);
  assert.deepEqual(s.failed, {});
  assert.equal(s.deferred?.demo.to, B);
  assert.match(w.log.join('\n'), /did not report bbbbbbbbb within 10 min, though its start was still loading/);
  assert.match(w.log.join('\n'), /back on aaaaaaaaa; it was offline 10/);
});

test('w11104: a rollback that does not answer is started again, at most three times, each in the log', async () => {
  const dead = (_s: string, n: number) => ({ count: 0, work: n });
  // B never answers; the rollback's start (the 2nd) and its first restart do not either, the 4th start does.
  const w = slowWorld((sha, n) => (sha === B || n < 4 ? 1e6 : 0), dead);
  const s = stableState(w.root);
  await tick(w.list, s, w.d);
  assert.deepEqual(rollCalls(w).slice(3), ['demo: stop', 'demo: git checkout A', 'demo: start', 'demo: stop', 'demo: start', 'demo: stop', 'demo: start']);
  assert.match(w.log.join('\n'), /starting it again \(restart 1 of 3\)[\s\S]*starting it again \(restart 2 of 3\)[\s\S]*back on aaaaaaaaa/);
  assert.equal(s.alerts, undefined);

  const never = slowWorld(() => 1e6, dead);
  const s2 = stableState(never.root);
  await tick(never.list, s2, never.d);
  assert.equal(never.calls.filter((c) => c === 'demo: start').length, 5, 'the roll, the rollback and three more');
  assert.match(never.log.join('\n'), /NOT answering after the rollback and 3 more starts/);
  assert.match(s2.alerts?.demo ?? '', /rollback did not come up/);
  assert.equal(s2.rolling, undefined);
});

test('w11104: no file is swapped while the failed start cannot be ended; the next pass puts the old commit back', async () => {
  const w = slowWorld((sha) => (sha === B ? 1e6 : 0), () => ({ count: 1, work: 0 }));
  const s = stableState(w.root);
  const stop = w.d.stop;
  let stops = 0;
  w.d.stop = async (i) => {
    if (++stops > 1 && stops <= 4) throw new Error('cannot tell whose portal node.exe 400 is');
    return stop(i);
  };
  const r = await tick(w.list, s, w.d);
  assert.equal(r.failed, 'demo');
  assert.equal(stops, 4, 'three tries before the rollback');
  assert.deepEqual(rollCalls(w), ['demo: stop', 'demo: git checkout B', 'demo: start', 'demo: start']);
  assert.deepEqual([...w.off], [], 'its task is enabled');
  assert.equal(s.rolling?.demo.step, 'rollback');
  assert.match(s.alerts?.demo ?? '', /could not be ended \(cannot tell whose portal node\.exe 400 is\).*was not put back/);
  w.advance(5);
  await tick(w.list, s, w.d);
  assert.equal(w.head.demo, A);
  assert.equal(s.rolling, undefined);
});

test("w11104: a roll raises the cell's task after the stop and before the start, and a refused raise does not stop it", async () => {
  for (const refused of [false, true]) {
    const w = world(['lens']);
    w.d.raiseTask = (i) => {
      assert.ok(w.off.has(i.portalTask), 'only while its task is Disabled');
      w.calls.push(`${i.name}: raise task`);
      if (refused) throw new Error('Access is denied.');
      return 'priority 7 to 4';
    };
    const st = stableState(w.root);
    await tick(w.list, st, w.d);
    const did = w.calls.filter((c) => /: (stop|raise task|start)$/.test(c));
    assert.deepEqual(did, ['lens: stop', 'lens: raise task', 'lens: start'], w.log.join('\n'));
    assert.equal(w.head.lens, B);
    assert.ok(w.log.some((x) => (refused ? /fflens-portal could not be raised: Access is denied\.; the update goes on/ : /fflens-portal: priority 7 to 4, as new cells have/).test(x)), w.log.join('\n'));
  }
});

test('w11104: cells that cannot be stopped are started again at once; the commit is not marked bad, for them or for others', async () => {
  const w = world(['demo', 'lens', 'wing']);
  const s = stableState(w.root);
  const stop = w.d.stop;
  const start = w.d.start;
  let broken = true;
  let ignored = 0;
  w.d.stop = async (i) => {
    await stop(i); // its processes are ended, and then the stop gives an error
    if (broken) throw new Error('PowerShell exit 1: ');
  };
  // The first Start after the stop does nothing, as Lens Scout's on 2026-12-24.
  w.d.start = (i) => {
    if (broken && !(ignored++ % 2)) return void w.calls.push(`${i.name}: start ignored`);
    start(i);
  };
  w.d.look = (i) => ({ count: w.up[i.name] ? 2 : 0, work: 1 });
  for (const n of ['demo', 'lens']) {
    const t0 = w.d.now();
    const r = await tick(w.list, s, w.d);
    assert.equal(r.failed, n, 'the batch stops for this pass');
    assert.ok(w.up[n] && w.head[n] === A, `${n} runs on its old commit when the pass ends`);
    assert.ok(w.d.now() - t0 < 6 * 60_000);
    assert.equal(s.deferred?.[n].to, B);
  }
  assert.ok(!w.calls.some((c) => c.includes('checkout')), 'no file was swapped');
  assert.deepEqual([s.failed, [...w.off], s.alerts, s.rolling], [{}, [], undefined, undefined]);
  assert.match(w.log.join('\n'), /lens: it does not answer on aaaaaaaaa after the failed stop \(none of its start is running\): starting it again \(restart 1 of 3\)[\s\S]*lens: it answers on aaaaaaaaa again; it was offline/);
  assert.doesNotMatch(w.log.join('\n'), /verified bad commit/);

  broken = false;
  assert.deepEqual((await tick(w.list, s, w.d)).rolled, ['wing'], 'the third cell takes the same commit');
  w.advance(61);
  assert.deepEqual((await tick(w.list, s, w.d)).rolled, ['demo', 'lens'], 'and so do the first two after their wait');
});

test('w11104: after a failed stop, a portal that still answers and then exits is started again; one that never comes up raises an ALERT', async () => {
  for (const comesUp of [true, false]) {
    const w = world(['demo']);
    const s = stableState(w.root);
    let starts = 0;
    let exitAt = Infinity;
    w.d.stop = async () => {
      if (!starts) exitAt = w.d.now() + 10_000;
      throw new Error('pid 123 still listens on :9000');
    };
    w.d.start = () => void (starts++, starts > 1 && comesUp && (exitAt = Infinity));
    const health = w.d.health;
    w.d.health = async (url) => (url === LEAD || w.d.now() < exitAt ? health(url) : undefined);
    await tick(w.list, s, w.d);
    assert.equal(starts, comesUp ? 2 : 4);
    assert.match(w.log.join('\n'), /it answered, then stopped/);
    assert.deepEqual(s.failed, {});
    if (comesUp) assert.equal(s.alerts, undefined);
    else assert.match(s.alerts?.demo ?? '', /does not answer after the roll; a person must look/);
  }
});
