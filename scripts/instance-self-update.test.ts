// w10872: the cell updater never skips its own update silently: one answer of the lead per pass, retried; each reason
// logged; the instances wait while its own update fails for a reason that may pass, up to a limit. Real git throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { type Deps, type InstanceList, type State, LEAD_TRIES, SELF_ALERT, SELF_TRIES, StepTimeout, leadTarget, readState, sh, tick, updaterFirst, writeJson } from './instance/update-all.ts';
import { tmpDir } from '../server/testTmp.ts';

const app = path.resolve(import.meta.dirname, '..');
const LEAD = 'https://lead.test';
const CELL_ON = 'c'.repeat(40);

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** The updater's checkout one commit behind its origin, and one instance that must not be rolled (its app has no git). */
function world(name: string) {
  const dir = tmpDir(`w10872-${name}-`);
  const origin = path.join(dir, 'origin');
  const self = path.join(dir, 'self');
  fs.mkdirSync(path.join(origin, 'scripts', 'instance'), { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  const commit = (text: string) => {
    fs.writeFileSync(path.join(origin, 'scripts', 'instance', 'update-all.ts'), text);
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', text);
    return git(origin, 'rev-parse', 'HEAD');
  };
  const old = commit('one');
  const mine = commit('two');
  git(dir, 'clone', '-q', origin, self);
  const lead = commit('three');

  const cell = path.join(dir, 'demo');
  fs.mkdirSync(path.join(cell, 'app'), { recursive: true });
  fs.mkdirSync(path.join(cell, 'data'));
  fs.writeFileSync(path.join(cell, 'config.json'), JSON.stringify({ port: 9000, dataDir: path.join(cell, 'data') }));
  const list: InstanceList = { version: 1, leader: { url: LEAD, stableMinutes: 5 }, instances: [{ name: 'demo', dir: cell, portalTask: 't' }] };

  const log: string[] = [];
  const cellGit: string[] = [];
  let now = Date.parse('2026-12-24T05:04:28Z');
  let asked = 0;
  /** What the lead answers, in order; the last one goes on. */
  let answers: (string | undefined)[] = [lead.slice(0, 7)];
  const d = {
    now: () => now,
    async health(url: string) {
      if (url !== LEAD) return CELL_ON.slice(0, 7);
      asked++;
      return answers.length > 1 ? answers.shift() : answers[0];
    },
    healthWhy: () => 'no answer within 10 s',
    git(cwd: string, args: string[]) {
      if (cwd === self) return sh('git', args, cwd);
      // The roll of the instance begins with its fetch: refused here, so it goes no further.
      cellGit.push(args[0]);
      return { code: 1, out: 'refused by the test' };
    },
    disabled: () => [],
    async clear() {},
    save() {},
    async sleep(ms: number) {
      now += ms;
    },
    log: (l: string) => log.push(l),
  } as unknown as Deps;
  const state: State = { failed: {}, last: {}, settings: {}, leader: { sha: lead.slice(0, 7), since: '2026-12-24T04:58:07.323Z' } };
  return {
    dir, origin, self, old, mine, lead, list, log, d, state, cellGit, commit,
    asked: () => asked,
    answer: (...a: (string | undefined)[]) => (answers = a),
    advance: (ms: number) => (now += ms),
    head: () => git(self, 'rev-parse', 'HEAD'),
    /** One pass as main() makes it, up to the run from the moved checkout. */
    async pass(s: State = state) {
      const target = await leadTarget(list, s, d);
      const u = updaterFirst(self, target, list, s, d);
      if (u.moved) return u;
      await tick(list, s, d, { target, hold: u.hold });
      return u;
    },
  };
}

const notMoved = (log: string[]) => log.filter((l) => l.startsWith('updater: its own checkout was not moved'));

test('w10872: the lead does not answer at first, then does: the updater moves in the same pass, before any instance', async () => {
  const w = world('retry');
  w.answer(undefined, w.lead.slice(0, 7));
  assert.equal((await w.pass()).moved, true);
  assert.equal(w.head(), w.lead);
  assert.equal(w.asked(), 2);
  assert.deepEqual(w.cellGit, []);
  assert.ok(w.log.includes(`the lead portal ${LEAD} answered on try 2 of ${LEAD_TRIES} (the first: no answer within 10 s)`), w.log.join('\n'));
});

test('w10872: a lead that never answers is asked a few times, and the pass ends with the reason and no update', async () => {
  const w = world('silent');
  w.answer(undefined);
  await w.pass();
  assert.equal(w.asked(), LEAD_TRIES);
  assert.equal(w.head(), w.mine);
  assert.deepEqual(w.cellGit, []);
  const said = w.log.filter((l) => l.includes('does not answer'));
  assert.equal(said.length, 1);
  assert.match(said[0], /4 tries, the last: no answer within 10 s/);
});

test('w10872: the wait runs out in the middle of a pass: neither the updater nor an instance moves until the next one', async () => {
  const w = world('soak');
  // One millisecond short of 5 minutes when the pass decides; past it when it gets to the instances.
  w.state.leader!.since = new Date(w.d.now() - 5 * 60_000 + 1).toISOString();
  const target = await leadTarget(w.list, w.state, w.d);
  assert.equal(target.short, undefined);
  const u = updaterFirst(w.self, target, w.list, w.state, w.d);
  w.advance(1000);
  await tick(w.list, w.state, w.d, { target, hold: u.hold });
  assert.equal(w.asked(), 1, 'asked once');
  assert.deepEqual(w.cellGit, [], 'no instance on an updater that did not move');
  assert.equal((await w.pass()).moved, true);
});

test('w10872: a new commit of the lead is said once, when first seen', async () => {
  const w = world('new');
  delete w.state.leader;
  await w.pass();
  await w.pass();
  assert.equal(w.log.filter((l) => l.includes('first seen now')).length, 1);
  assert.deepEqual(notMoved(w.log), []);
});

/** A reason that may pass by itself: named with git's own words, the instances held, and gone once it works. */
for (const [name, break_, mend, reason] of [
  [
    'fetch fails',
    (w: ReturnType<typeof world>) => fs.renameSync(w.origin, `${w.origin}-gone`),
    (w: ReturnType<typeof world>) => fs.renameSync(`${w.origin}-gone`, w.origin),
    /git fetch failed \(exit \d+\): .*origin/,
  ],
  [
    'checkout fails',
    (w: ReturnType<typeof world>) => fs.writeFileSync(path.join(w.self, '.git', 'index.lock'), ''),
    (w: ReturnType<typeof world>) => fs.rmSync(path.join(w.self, '.git', 'index.lock')),
    /git checkout failed \(exit \d+\): .*index\.lock/,
  ],
] as const) {
  test(`w10872: ${name}: the reason is logged, no instance is updated in that pass, and the next pass moves`, async () => {
    const w = world('transient');
    break_(w);
    const u = await w.pass();
    assert.equal(u.moved, false);
    assert.equal(w.head(), w.mine);
    assert.deepEqual(w.cellGit, [], 'held');
    assert.equal(notMoved(w.log).length, 1);
    assert.match(notMoved(w.log)[0], reason);
    assert.match(notMoved(w.log)[0], new RegExp(`no instance is updated in this pass \\(try 1 of ${SELF_TRIES}\\)`));
    mend(w);
    assert.equal((await w.pass()).moved, true);
    assert.equal(w.head(), w.lead);
    assert.equal(w.state.self, undefined);
  });
}

test('w10872: a git command that times out holds the instances too', async () => {
  const w = world('timeout');
  const real = w.d.git;
  w.d.git = (cwd, args) => {
    if (cwd === w.self && args[0] === 'fetch') throw new StepTimeout('git fetch --quiet origin timed out after 10 min');
    return real(cwd, args);
  };
  assert.equal((await w.pass()).moved, false);
  assert.match(notMoved(w.log)[0], /git fetch --quiet origin timed out after 10 min; no instance is updated/);
  assert.deepEqual(w.cellGit, []);
});

test('w10872: a lasting reason is said once and holds no instance: an older lead, an unknown commit, one off the branch, one with no updater', async () => {
  const w = world('lasting');
  git(w.origin, 'checkout', '-q', '-b', 'side');
  const side = w.commit('side');
  git(w.origin, 'checkout', '-q', 'main');
  fs.rmSync(path.join(w.origin, 'scripts'), { recursive: true });
  git(w.origin, 'commit', '-q', '-a', '-m', 'no updater');
  const bare = git(w.origin, 'rev-parse', 'HEAD');
  for (const [lead, reason] of [
    [w.old, /is older than the updater's own/],
    ['d'.repeat(40), /is not in its origin/],
    [side, /is not on origin\/main/],
    [bare, /has no scripts\/instance\/update-all\.ts/],
  ] as const) {
    w.log.length = 0;
    w.cellGit.length = 0;
    w.answer(lead.slice(0, 9));
    w.state.leader = { sha: lead.slice(0, 9), since: '2026-12-24T04:00:00.000Z' };
    await w.pass();
    // The state goes to disk and back between two passes.
    const file = path.join(w.dir, 'state.json');
    writeJson(file, w.state);
    await w.pass(readState(file));
    assert.equal(notMoved(w.log).length, 1, w.log.join('\n'));
    assert.match(notMoved(w.log)[0], reason);
    assert.deepEqual(w.cellGit, ['fetch', 'fetch'], 'the instances go on in both passes');
    assert.equal(w.head(), w.mine);
  }
});

test('w10872: a self-update that keeps failing raises one ALERT and lets the instances go on, whatever the lead deploys meanwhile', async () => {
  const w = world('limit');
  fs.renameSync(w.origin, `${w.origin}-gone`);
  let s = w.state;
  const file = path.join(w.dir, 'state.json');
  for (let k = 1; k <= SELF_TRIES + 1; k++) {
    // A new commit each time: the count must not start again with it.
    const lead = String(k).repeat(9);
    w.answer(lead);
    s.leader = { sha: lead, since: '2026-12-24T04:00:00.000Z' };
    await w.pass(s);
    assert.equal(w.cellGit.length, Math.max(0, k - SELF_TRIES + 1), `pass ${k}`);
    writeJson(file, s);
    s = readState(file);
  }
  assert.equal(notMoved(w.log).length, SELF_TRIES + 1, 'every skipped self-update is in the log');
  assert.equal(w.log.filter((l) => l.startsWith(`${SELF_ALERT}: ALERT: `)).length, 1);
  fs.renameSync(`${w.origin}-gone`, w.origin);
  w.answer(w.lead.slice(0, 9));
  s.leader = { sha: w.lead.slice(0, 9), since: '2026-12-24T04:00:00.000Z' };
  assert.equal((await w.pass(s)).moved, true);
  assert.equal(s.alerts?.[SELF_ALERT], undefined);
  assert.ok(w.log.some((l) => l.startsWith(`${SELF_ALERT}: alert over`)));
});

test('w10872: the real script asks the lead once, for itself and the run from its moved checkout; a failed fetch is in lastPass', async () => {
  const dir = tmpDir('w10872-script-');
  const origin = path.join(dir, 'origin');
  const self = path.join(dir, 'self');
  fs.mkdirSync(path.join(origin, 'scripts', 'instance'), { recursive: true });
  for (const f of ['update-all.ts', 'priority.ts', 'staged.ts', 'startTree.ts']) fs.copyFileSync(path.join(app, 'scripts', 'instance', f), path.join(origin, 'scripts', 'instance', f));
  for (const f of ['server/githubStep.ts', 'shared/gitCredential.ts']) {
    fs.mkdirSync(path.dirname(path.join(origin, f)), { recursive: true });
    fs.copyFileSync(path.join(app, f), path.join(origin, f));
  }
  fs.writeFileSync(path.join(origin, 'package.json'), '{"type":"module"}');
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'one');
  git(dir, 'clone', '-q', origin, self);
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'two');
  let lead = git(origin, 'rev-parse', 'HEAD');
  let asked = 0;
  const server = http.createServer((_q, r) => {
    asked++;
    r.end(JSON.stringify({ sha: lead }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const list = path.join(dir, 'instances.json');
    fs.writeFileSync(list, JSON.stringify({ version: 1, leader: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, self, instances: [{ name: 'demo', dir: path.join(dir, 'demo'), portalTask: 'ff-w10872-none', enabled: false }] }));
    const run = () =>
      new Promise<{ code: number | null; out: string }>((resolve, reject) => {
        const p = spawn(process.execPath, [path.join(self, 'scripts', 'instance', 'update-all.ts'), '--list', list, '--immediate'], { windowsHide: true, timeout: 120_000 });
        let out = '';
        p.stdout.on('data', (b) => (out += b));
        p.stderr.on('data', (b) => (out += b));
        p.on('error', reject);
        p.on('close', (code) => resolve({ code, out }));
      });
    const stateFile = path.join(dir, 'update-all.json');
    const a = await run();
    assert.equal(a.code, 0, a.out);
    assert.equal(git(self, 'rev-parse', 'HEAD'), lead, a.out);
    assert.equal(asked, 1, a.out);
    assert.ok(readState(stateFile).lastPass, 'the run from the moved checkout ended its pass');

    git(origin, 'commit', '-q', '--allow-empty', '-m', 'three');
    lead = git(origin, 'rev-parse', 'HEAD');
    fs.renameSync(origin, `${origin}-gone`);
    const b = await run();
    assert.equal(b.code, 0, b.out);
    assert.match(fs.readFileSync(path.join(dir, 'update-all.log'), 'utf8'), /its own checkout was not moved to [0-9a-f]{9}: git fetch failed/);
    const s = readState(stateFile);
    assert.equal(s.self?.fails, 1);
    assert.match(s.lastPass!.result, /no instance updated, the updater could not update itself: git fetch failed/);
  } finally {
    server.close();
  }
});
