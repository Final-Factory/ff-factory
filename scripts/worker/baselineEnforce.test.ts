// w7327: the baseline runner's enforce step (baselineEnforce.ts) on Windows: which of its two steps are due, from readers
// the test gives; the arguments it takes; what it prints; and that it imports nothing the runner's code folder lacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ELEVATED_CODE } from './elevatedRoute.ts';
import { RUNNER_ENFORCE_CODE, enforceLine, enforceRun, parseEnforceArgs, planEnforce, type EnforceReaders } from './baselineEnforce.ts';
import { READ_LOG_TASK_SDDL, readLogTaskXml } from './readLogTask.ts';

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const HELPER = '0123456789ab';
const RUNNER = 'fedcba987654';
const PD = 'C:\\ProgramData';

/** What readLogTaskReadPs prints for a registered task: the ProgramData line, the folder's lock line and the task's XML in base64. */
function taskStdout(o: { exe?: string; sid?: string; locked?: boolean; xml?: (x: string) => string } = {}): string {
  const exe = `${PD}\\FFFactoryReadLog\\bin\\${o.exe ?? `ffreadlog-${HELPER}.exe`}`;
  let x = readLogTaskXml(exe, SID);
  if (o.sid) x = x.replace(`--serve ffw-readlog ${SID}`, `--serve ffw-readlog ${o.sid}`);
  if (o.xml) x = o.xml(x);
  return `FFW-DIR ${PD}\n${o.locked === false ? 'FFW-UNLOCKED C:\\ProgramData\\FFFactoryReadLog inherits its parent\'s rights' : 'FFW-LOCKED'}\nFFW-TASK ${Buffer.from(x, 'utf8').toString('base64')}\n`;
}

function readers(o: Partial<{ conf: string | undefined; runners: string[]; candidate: string | undefined; parses: { ok: boolean; why: string }; task: string; helper: string | undefined }> = {}): EnforceReaders & { parsed: number } {
  const r = {
    parsed: 0,
    conf: () => ('conf' in o ? o.conf : 'machine=lothdesktop\nmode=enforce\n'),
    runners: () => o.runners ?? [`runner-${RUNNER}.ps1`],
    candidateRunner: () => ('candidate' in o ? o.candidate : RUNNER),
    candidateParses: () => {
      r.parsed++;
      return o.parses ?? { ok: true, why: '' };
    },
    taskStdout: () => o.task ?? taskStdout(),
    helper: () => ('helper' in o ? o.helper : HELPER),
  };
  return r;
}

test('w7327: everything current is an empty plan, so no step and no schtasks call runs in the common hour', () => {
  const r = readers();
  assert.deepEqual(planEnforce(r), { steps: [], names: {}, skipped: [] });
  assert.equal(r.parsed, 0, 'the candidate is not parsed when it is the installed runner');
  assert.equal(enforceLine([], [], []), 'FFW-ENFORCE nothing-needed');
});

test('w7327: the read log task is refreshed, with its own SID, when its helper is not the fetched code\'s or its folder is not admin-only', () => {
  const stale = planEnforce(readers({ task: taskStdout({ exe: 'ffreadlog-aaaaaaaaaaaa.exe' }) }));
  assert.deepEqual(stale.steps, [{ kind: 'read-log-task', action: 'add', sid: SID }]);
  assert.equal(stale.names['read-log-task'], `ffreadlog-${HELPER}`);
  // the exe's name is compared whatever its case
  assert.deepEqual(planEnforce(readers({ task: taskStdout({ exe: `FFREADLOG-${HELPER}.EXE` }) })).steps, []);
  // the folder not admin-only: the verdict's folder-not-admin-only drift, helper current or not
  assert.deepEqual(planEnforce(readers({ task: taskStdout({ locked: false }) })).steps, [{ kind: 'read-log-task', action: 'add', sid: SID }]);
  assert.deepEqual(planEnforce(readers({ task: taskStdout({ locked: false, exe: 'ffreadlog-aaaaaaaaaaaa.exe' }) })).steps, [{ kind: 'read-log-task', action: 'add', sid: SID }]);
});

test('w7327: no task, a task a user runs, a task that is not the installer\'s, or a SID that is not one: no read log step', () => {
  for (const [what, task] of [
    ['not registered', 'FFW-DIR C:\\ProgramData\nFFW-NOTASK\n'],
    ['not read', 'garbage'],
    ['a user\'s task', taskStdout({ xml: (x) => x.replace('<UserId>S-1-5-18</UserId>', `<UserId>${SID}</UserId>`), locked: false })],
    ['another program', taskStdout({ xml: (x) => x.replace(/ffreadlog-[0-9a-f]{12}\.exe/, 'evil.exe'), locked: false })],
    ['another folder', taskStdout({ xml: (x) => x.replace('FFFactoryReadLog\\bin', 'Users\\bin'), locked: false })],
  ] as const) {
    const p = planEnforce(readers({ task }));
    assert.deepEqual(p.steps, [], what);
    assert.deepEqual(p.skipped, [], `${what}: the update's prompt keeps it, nothing to say`);
  }
  // the verdict is the installer's but the SID in its arguments is not a SID, or its session is not the read log's
  for (const sid of ['S-1-5-21-1-2-3; calc', 'notasid', '..\\x', 'S-1-5-21-1-2-3" /f']) {
    const p = planEnforce(readers({ task: taskStdout({ sid, locked: false }) }));
    assert.deepEqual(p.steps, [], sid);
    assert.deepEqual(p.skipped, ['read-log-task:the registered task\'s account is not a SID'], sid);
  }
  const other = planEnforce(readers({ task: taskStdout({ locked: false, xml: (x) => x.replace('--serve ffw-readlog', '--serve other-session') }) }));
  assert.deepEqual(other.steps, []);
  const extra = planEnforce(readers({ task: taskStdout({ locked: false, xml: (x) => x.replace('</Arguments>', ' /extra</Arguments>') }) }));
  assert.deepEqual(extra.steps, [], 'an argument beyond the session and the SID is not read as one');
  // nothing to build it from
  const none = planEnforce(readers({ task: taskStdout({ exe: 'ffreadlog-aaaaaaaaaaaa.exe' }), helper: undefined }));
  assert.deepEqual(none.steps, []);
  assert.deepEqual(none.skipped, ['read-log-task:the fetched code has no machine/winReadLog.cs']);
  assert.ok(READ_LOG_TASK_SDDL);
});

test('w7327: the runner is refreshed, last, when the fetched one differs and parses; one that does not parse is skipped and said', () => {
  const task = taskStdout({ exe: 'ffreadlog-aaaaaaaaaaaa.exe' });
  const both = planEnforce(readers({ task, candidate: '111111111111' }));
  assert.deepEqual(both.steps, [{ kind: 'read-log-task', action: 'add', sid: SID }, { kind: 'baseline-runner', action: 'add', machine: 'lothdesktop' }], 'the runner\'s own refresh is last');
  assert.equal(both.names['baseline-runner'], 'runner-111111111111');
  const r = readers({ candidate: '111111111111', parses: { ok: false, why: 'Unexpected token' } });
  const bad = planEnforce(r);
  assert.deepEqual(bad.steps, []);
  assert.deepEqual(bad.skipped, ['baseline-runner:the fetched runner does not parse (Unexpected token)']);
  assert.equal(r.parsed, 1);
  assert.equal(enforceLine([], bad.skipped, []), 'FFW-ENFORCE made= skipped=baseline-runner:the fetched runner does not parse (Unexpected token) failed=');
  // two runners in the folder (a refresh that did not finish) is not "current": the step puts one in and deletes the rest
  assert.equal(planEnforce(readers({ runners: [`runner-${RUNNER}.ps1`, 'runner-111111111111.ps1'] })).steps.length, 1);
  assert.equal(planEnforce(readers({ runners: [] })).steps.length, 1);
  // the machine is runner.conf's, and only a name the runner takes
  for (const conf of [undefined, 'mode=enforce\n', 'machine=Bad Name\n', 'machine=-x\n']) {
    const p = planEnforce(readers({ conf, candidate: '111111111111' }));
    assert.deepEqual(p.steps, [], String(conf));
    assert.deepEqual(p.skipped, ['baseline-runner:runner.conf names no machine'], String(conf));
  }
  assert.deepEqual(planEnforce(readers({ conf: 'mode=warn\r\nmachine=m5\r\n', candidate: '111111111111' })).steps, [{ kind: 'baseline-runner', action: 'add', machine: 'm5' }]);
  assert.deepEqual(planEnforce(readers({ candidate: undefined })).skipped, ['baseline-runner:the fetched code has no scripts/worker/baselineRunner.ps1']);
});

test('w7327: the steps run in this process and the line says what each made or failed; a step the check refuses is a failure too', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-enforce-'));
  try {
    const log = path.join(tmp, 'enforce.log');
    const sha = 'a'.repeat(40);
    const task = taskStdout({ exe: 'ffreadlog-aaaaaaaaaaaa.exe' });
    const calls: string[] = [];
    const ok = { readLog: async (s: { sid?: string }) => (calls.push(`read-log-task ${s.sid}`), { ok: true, why: '' }), baseline: async (s: { machine?: string }) => (calls.push(`baseline-runner ${s.machine}`), { ok: true, why: '' }) };
    let line = await enforceRun({ dir: tmp, sha, log, readers: readers({ task, candidate: '111111111111' }), ...ok });
    assert.deepEqual(calls, [`read-log-task ${SID}`, 'baseline-runner lothdesktop']);
    assert.equal(line, `FFW-ENFORCE made=read-log-task:ffreadlog-${HELPER}; baseline-runner:runner-111111111111 skipped= failed=`);
    line = await enforceRun({ dir: tmp, sha, log, readers: readers({ task, candidate: '111111111111' }), readLog: async () => ({ ok: false, why: 'csc.exe\nfailed' }), baseline: ok.baseline });
    assert.equal(line, 'FFW-ENFORCE made=baseline-runner:runner-111111111111 skipped= failed=read-log-task:csc.exe failed');
    // nothing due: no step, no log words, one line
    calls.length = 0;
    const before = fs.readFileSync(log, 'utf8');
    assert.equal(await enforceRun({ dir: tmp, sha, log, readers: readers(), ...ok }), 'FFW-ENFORCE nothing-needed');
    assert.deepEqual(calls, []);
    assert.equal(fs.readFileSync(log, 'utf8'), before);
    assert.match(before, /enforce a{40}: running read-log-task add, baseline-runner add/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w7327: the arguments are --dir, --sha and --log and nothing else, and the script is where the runner extracted that commit', () => {
  const sha = 'b'.repeat(40);
  const dir = 'C:\\ProgramData\\FFFactoryBaseline';
  const here = `${dir}\\code\\${sha}\\scripts\\worker`;
  assert.deepEqual(parseEnforceArgs(['--dir', dir, '--sha', sha, '--log', `${dir}\\enforce.log`], here), { dir, sha, log: `${dir}\\enforce.log` });
  assert.ok(parseEnforceArgs(['--dir', dir, '--sha', sha, '--log', `${dir}\\enforce.log`], here.toLowerCase()));
  for (const bad of [
    ['--dir', dir, '--sha', sha],
    ['--dir', dir, '--sha', sha, '--log', `${dir}\\enforce.log`, '--steps', 'x'],
    ['--dir', dir, '--dir', dir, '--sha', sha, '--log', `${dir}\\enforce.log`],
    ['--dir', dir, '--sha', 'abc', '--log', `${dir}\\enforce.log`],
    ['--dir', 'relative', '--sha', sha, '--log', `${dir}\\enforce.log`],
    ['--dir', dir, '--sha', sha, '--log', 'C:\\elsewhere\\enforce.log'],
    ['--dir', dir, '--sha', sha, '--log', `${dir}\\sub\\enforce.log`],
  ]) assert.throws(() => parseEnforceArgs(bad, here), Error, bad.join(' '));
  assert.throws(() => parseEnforceArgs(['--dir', dir, '--sha', sha, '--log', `${dir}\\enforce.log`], 'D:\\checkout\\scripts\\worker'), /is not/);
});

test('w7327: baselineEnforce.ts imports only node\'s modules and files the elevated code already has (it runs as SYSTEM from the runner\'s code folder)', () => {
  const root = path.join(import.meta.dirname, '..', '..');
  for (const f of RUNNER_ENFORCE_CODE) {
    assert.ok(fs.existsSync(path.join(root, f)), f);
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    // as elevatedRoute.test.ts reads them: static imports, re-exports, import() and require, in either quote
    const specs = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*(['"])([^'"]+)\1|\bimport\s*\(\s*(['"])([^'"]+)\3|\brequire\s*\(\s*(['"])([^'"]+)\5|^import\s*(['"])([^'"]+)\7/gm)].map((m) => m[2] ?? m[4] ?? m[6] ?? m[8]!);
    assert.ok(specs.length >= 6, `${f}: imports read`);
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      assert.ok(ELEVATED_CODE.includes(target), `${f} imports ${spec}, which the code folder's elevated files do not include`);
    }
  }
});
