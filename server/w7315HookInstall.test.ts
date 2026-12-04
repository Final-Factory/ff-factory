import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readActiveHook, type RunnerCensus } from '../machine/benchRunners.ts';
import { HOOK_DIR, HookRefresh, firstOnPath, gitBlobId, hookInstallMode, readText, wantText, writeTextAtomic, type HookRefreshDeps, type HookSource } from '../machine/hookRefresh.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w7315: LothDesktop's ffu-lothdesktop-1 and -2 and biscuit's ffu-biscuit never had a ci-park hook (bench runners warned "has
 * no ci-park hook" at every exclusive ticket, 2026-11-30), and the refresh (w6847) left a runner with no hook alone, so
 * exclusive tickets waited up to 90 min behind their CI jobs. These tests give the install stage real runner folders in a
 * temp dir (POSIX) or an in-memory one (Windows paths); no real runner or game repo is touched.
 */

const PY = 'queue = os.path.join(root, "daemon", "bench.queue")\n';
const SH = '#!/usr/bin/env bash\r\n"$py" -I "$here/bench_queue.py" ci-park\r\n';
const src = (): Record<string, HookSource> => ({
  'bench_queue.py': { text: PY, earlier: new Set([gitBlobId('old\n')]) },
  'ci_runner_hook.sh': { text: SH, earlier: new Set() },
});

function runner(base: string, name: string, env: string | null = 'CARGO_HOME=/x/cargo\nPATH=/x/cargo/bin:/usr/bin\n', configured = true): string {
  const root = path.join(base, name);
  fs.mkdirSync(root, { recursive: true });
  if (configured) fs.writeFileSync(path.join(root, '.runner'), '{}');
  if (env !== null) fs.writeFileSync(path.join(root, '.env'), env);
  return root;
}

type TestDeps = HookRefreshDeps & { lines: string[] };
function deps(roots: string[], over: Partial<HookRefreshDeps> = {}): TestDeps {
  const d: TestDeps = {
    lines: [],
    mode: 'enforce',
    installMode: () => 'enforce',
    platform: 'linux',
    root: roots[0] ? path.dirname(roots[0]) : undefined,
    source: async () => src(),
    census: async (): Promise<RunnerCensus> => ({ listeners: roots.map((root, i) => ({ pid: 100 + i, root, busy: false })), workers: [], leftovers: [] }),
    opsRunner: (root: string) => fs.existsSync(path.join(root, 'ff-ops-runner')),
    owns: () => true,
    ownershipEnforced: () => true,
    read: readText,
    write: writeTextAtomic,
    log(line: string) {
      d.lines.push(line);
    },
    now: () => 1_000_000,
    ...over,
  };
  return d;
}

test('w7315: enforce installs the hook on a configured runner with none: both files, worker-root, and the .env line last, other lines kept', async () => {
  const base = tmpDir('hookinstall');
  const r = runner(base, 'ffu-biscuit');
  const d = deps([r]);
  const done = await new HookRefresh(d).tick();
  assert.deepEqual(done, [path.posix.join(r, '.env')]);
  assert.equal(fs.readFileSync(path.join(r, HOOK_DIR, 'bench_queue.py'), 'utf8'), PY);
  assert.equal(fs.readFileSync(path.join(r, HOOK_DIR, 'ci_runner_hook.sh'), 'utf8'), wantText('ci_runner_hook.sh', SH));
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(r, HOOK_DIR, 'ci_runner_hook.sh')).mode & 0o100, 'the hook is executable');
  assert.equal(fs.readFileSync(path.join(r, HOOK_DIR, 'worker-root'), 'utf8'), `${base}\n`);
  assert.ok(!fs.existsSync(path.join(r, HOOK_DIR, 'python-path')), 'no python-path off Windows (the hook runs python3)');
  assert.equal(fs.readFileSync(path.join(r, '.env'), 'utf8'), `CARGO_HOME=/x/cargo\nPATH=/x/cargo/bin:/usr/bin\nACTIONS_RUNNER_HOOK_JOB_STARTED=${path.posix.join(r, HOOK_DIR, 'ci_runner_hook.sh')}\n`);
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /^ci hook install: runner .* ci-park hook installed: .*ACTIONS_RUNNER_HOOK_JOB_STARTED=.*\(w7315\)$/);
  // the next look finds it installed and current: nothing written, nothing said
  const again = await new HookRefresh(d).tick();
  assert.deepEqual(again, []);
  assert.equal(d.lines.length, 1);
});

test('w7315: enforce is the default; warn only says "would install" once; off and an absent dep do nothing', async () => {
  assert.equal(hookInstallMode(true), 'enforce', 'unset installs (the enforce default)');
  assert.equal(hookInstallMode(true, 'nonsense'), 'warn');
  assert.equal(hookInstallMode(true, 'enforce'), 'enforce');
  assert.equal(hookInstallMode(true, 'off'), 'off');
  assert.equal(hookInstallMode(false, 'enforce'), 'off', 'a test daemon installs nothing');
  const base = tmpDir('hookinstall');
  const r = runner(base, 'r1');
  const d = deps([r], { installMode: () => 'warn' });
  const h = new HookRefresh(d);
  assert.equal((await h.tick()).length, 1);
  await h.tick(true);
  assert.ok(!fs.existsSync(path.join(r, HOOK_DIR)));
  assert.equal(fs.readFileSync(path.join(r, '.env'), 'utf8'), 'CARGO_HOME=/x/cargo\nPATH=/x/cargo/bin:/usr/bin\n');
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /would install runner .* ci-park hook: bench-hook\/ \(bench_queue\.py, ci_runner_hook\.sh, worker-root\) and ACTIONS_RUNNER_HOOK_JOB_STARTED=.*warn-only: daemon\.json ciHookInstall/);
  for (const installMode of [() => 'off' as const, undefined]) {
    const e = deps([r], { installMode });
    assert.deepEqual(await new HookRefresh(e).tick(), []);
    assert.deepEqual(e.lines, []);
  }
});

test('w7315: no install on an unconfigured runner, an operations runner, one outside the worker root, one not owned, or while ownership is warn-only', async () => {
  const base = tmpDir('hookinstall');
  const bare = runner(base, 'bare', null, false);
  const ops = runner(base, 'ops');
  fs.writeFileSync(path.join(ops, 'ff-ops-runner'), '');
  const d = deps([bare, ops]);
  await new HookRefresh(d).tick();
  assert.ok(!fs.existsSync(path.join(bare, HOOK_DIR)) && !fs.existsSync(path.join(ops, HOOK_DIR)));
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /bare has no ci-park hook and is not given one: no \.runner/);

  const outside = runner(tmpDir('hookinstall'), 'r');
  const o = deps([outside], { root: base });
  await new HookRefresh(o).tick();
  assert.ok(!fs.existsSync(path.join(outside, HOOK_DIR)));
  assert.match(o.lines[0], /outside this install's worker root/);

  const mine = runner(base, 'mine');
  const n = deps([mine], { owns: () => false });
  await new HookRefresh(n).tick();
  assert.ok(!fs.existsSync(path.join(mine, HOOK_DIR)));
  assert.deepEqual(n.lines, []);

  const w = deps([mine], { ownershipEnforced: () => false });
  await new HookRefresh(w).tick();
  assert.ok(!fs.existsSync(path.join(mine, HOOK_DIR)));
  assert.match(w.lines[0], /runner ownership is warn-only here/);
});

/** An in-memory Windows runner folder: V:\ffw\ffu-runners\ffu-lothdesktop-2 as LothDesktop has it (2026-11-30). */
function winDeps(env: string | undefined, over: Partial<HookRefreshDeps> = {}) {
  const real = runner(tmpDir('hookinstall'), 'ffu-lothdesktop-2');
  const r = real.replace(/\//g, '\\');
  const files = new Map<string, string>([[`${r}\\.runner`, '{}']]);
  if (env !== undefined) files.set(`${r}\\.env`, env);
  const order: string[] = [];
  const exists = new Set(['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\bash.exe']);
  const d = deps([real], {
    platform: 'win32',
    read: (f) => files.get(f),
    write: (f, t) => {
      files.set(f, t);
      order.push(f);
    },
    mkdir: () => {},
    exists: (f) => exists.has(f),
    python: () => 'V:\\ffw\\tools\\python\\python.exe',
    ...over,
  });
  return { d, files, r, order };
}

const LOTH_ENV = 'CARGO_HOME=V:\\ffw\\ffu-runners\\cargo\nPATH=V:\\ffw\\ffu-runners\\cargo\\bin;C:\\Program Files\\Git\\bin;C:\\Windows\\System32\n';

test('w7315: Windows installs python-path and a Windows .env line, and never rewrites the .env PATH', async () => {
  const { d, files, r, order } = winDeps(LOTH_ENV);
  const done = await new HookRefresh(d).tick();
  assert.equal(done.length, 1, d.lines.join('\n'));
  assert.equal(files.get(`${r}\\bench-hook\\python-path`), 'V:\\ffw\\tools\\python\\python.exe\n');
  assert.ok(!files.get(`${r}\\bench-hook\\ci_runner_hook.sh`)!.includes('\r'), 'the shell hook without CRs');
  assert.equal(files.get(`${r}\\.env`), `${LOTH_ENV}ACTIONS_RUNNER_HOOK_JOB_STARTED=${r}\\bench-hook\\ci_runner_hook.sh\n`);
  // the .env is written last: the runner is never pointed at a hook that is not all there
  assert.equal(order.at(-1), `${r}\\.env`);
});

test('w7315: Windows installs nothing unless Git Bash is the first bash on the .env PATH, or with no python', async () => {
  const cases: [string | undefined, Partial<HookRefreshDeps>, RegExp][] = [
    ['PATH=C:\\Windows\\System32;C:\\Program Files\\Git\\bin\n', {}, /first bash on its \.env PATH is C:\\Windows\\System32\\bash\.exe, not Git Bash/],
    ['CARGO_HOME=x\n', {}, /sets no PATH/],
    [undefined, {}, /sets no PATH/],
    ['PATH=V:\\nothing\n', {}, /first bash on its \.env PATH is \(none\)/],
    [LOTH_ENV, { python: () => undefined }, /python .* is not there/],
  ];
  for (const [env, over, why] of cases) {
    const { d, files, r } = winDeps(env, over);
    const before = new Map(files);
    assert.deepEqual(await new HookRefresh(d).tick(), []);
    assert.deepEqual(files, before, `nothing written for ${env}`);
    assert.equal(d.lines.length, 1);
    assert.match(d.lines[0], why);
    assert.ok(d.lines[0].includes(r.replace(/\\/g, '/')) || d.lines[0].includes(path.basename(r)));
  }
});

test('w7315: firstOnPath reads a Windows PATH in order, quotes and blanks included', () => {
  const has = (f: string) => f === 'C:\\Git\\bin\\bash.exe' || f === 'C:\\Windows\\System32\\bash.exe';
  assert.equal(firstOnPath(';"C:\\Git\\bin";C:\\Windows\\System32', 'bash.exe', has), 'C:\\Git\\bin\\bash.exe');
  assert.equal(firstOnPath('C:\\Windows\\System32;C:\\Git\\bin', 'bash.exe', has), 'C:\\Windows\\System32\\bash.exe');
  assert.equal(firstOnPath('', 'bash.exe', has), undefined);
});

test('w7315 review: an install cut short (copy there, no .env line) is installed again; a .env naming another hook is left alone', async () => {
  const base = tmpDir('hookinstall');
  const cut = runner(base, 'cut');
  fs.mkdirSync(path.join(cut, HOOK_DIR));
  fs.writeFileSync(path.join(cut, HOOK_DIR, 'bench_queue.py'), PY);
  const changed: string[] = [];
  const d = deps([cut], { envChanged: (root) => changed.push(root) });
  assert.equal((await new HookRefresh(d).tick()).length, 1);
  assert.match(fs.readFileSync(path.join(cut, '.env'), 'utf8'), /^ACTIONS_RUNNER_HOOK_JOB_STARTED=.*ci_runner_hook\.sh$/m);
  assert.ok(fs.existsSync(path.join(cut, HOOK_DIR, 'worker-root')));
  assert.deepEqual(changed, [cut], 'runner env is told to look at the listener again');

  const env = 'PATH=/usr/bin\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/their-hook.sh\n';
  const other = runner(base, 'other', env);
  const o = deps([other]);
  assert.deepEqual(await new HookRefresh(o).tick(), []);
  assert.equal(fs.readFileSync(path.join(other, '.env'), 'utf8'), env);
  assert.ok(!fs.existsSync(path.join(other, HOOK_DIR)));
  assert.match(o.lines[0], /already names a job-started hook \(\/opt\/their-hook\.sh\).*left alone/);
});

test('w7315 review: warn says nothing would install while ownership is warn-only; a bench-hook folder linked out of the root is refused', async () => {
  const base = tmpDir('hookinstall');
  const r = runner(base, 'r');
  const w = deps([r], { installMode: () => 'warn', ownershipEnforced: () => false });
  await new HookRefresh(w).tick();
  assert.equal(w.lines.length, 1);
  assert.doesNotMatch(w.lines[0], /would install/);
  assert.match(w.lines[0], /ownership is warn-only/);
  if (process.platform === 'win32') return; // a directory symlink needs privileges there
  const away = tmpDir('hookinstall-away');
  fs.symlinkSync(away, path.join(r, HOOK_DIR));
  const l = deps([r]);
  assert.deepEqual(await new HookRefresh(l).tick(), []);
  assert.deepEqual(fs.readdirSync(away), []);
  assert.match(l.lines[0], /bench-hook is a link or a junction: left alone/); // w8254: refused before the install looks (any link, not only one out of the root)
});

test('w7315 review: Windows writes bench_queue.py last of the hook files and keeps a CRLF .env CRLF', async () => {
  const crlf = LOTH_ENV.replace(/\n/g, '\r\n');
  const { d, files, r, order } = winDeps(crlf);
  assert.equal((await new HookRefresh(d).tick()).length, 1, d.lines.join('\n'));
  assert.deepEqual(order.slice(-2), [`${r}\\bench-hook\\bench_queue.py`, `${r}\\.env`]);
  assert.equal(files.get(`${r}\\.env`), `${crlf}ACTIONS_RUNNER_HOOK_JOB_STARTED=${r}\\bench-hook\\ci_runner_hook.sh\r\n`);
});

test('w7315 review: the bench pause counts a hook only when .env names it', () => {
  const base = tmpDir('hookinstall');
  const r = runner(base, 'r');
  assert.equal(readActiveHook(r), undefined);
  fs.mkdirSync(path.join(r, HOOK_DIR));
  fs.writeFileSync(path.join(r, HOOK_DIR, 'bench_queue.py'), PY);
  assert.equal(readActiveHook(r), undefined, 'a copy with no .env line parks nothing');
  fs.appendFileSync(path.join(r, '.env'), 'ACTIONS_RUNNER_HOOK_JOB_STARTED=/x/ci_runner_hook.sh\n');
  assert.equal(readActiveHook(r), PY);
});
