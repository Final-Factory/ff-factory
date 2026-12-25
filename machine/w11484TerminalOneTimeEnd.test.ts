import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { TERMINAL_GRANTS, endGrantedTerminals, type TerminalGrant } from './terminalOneTimeEnd.ts';
import { runOffThread } from '../server/hostProbe.ts';

const G: TerminalGrant = { machine: 'a', pid: 7, name: 'WindowsTerminal', startedAt: '2026-12-25T13:42:51Z', maxWindows: 206 };

test('w11484: only the one process lothsahn named is granted, and only its own computer is asked', async () => {
  assert.deepEqual(TERMINAL_GRANTS, [{ machine: 'lothlaptop', pid: 21528, name: 'WindowsTerminal', startedAt: '2026-12-25T13:42:51Z', maxWindows: 206 }]);
  const ran: string[] = [];
  const log: string[] = [];
  const run = async (s: string) => (ran.push(s), 'ended 206\r\n');
  await endGrantedTerminals({ machine: 'beast', log: (l) => log.push(l), run });
  assert.equal(ran.length + log.length, 0);
  await endGrantedTerminals({ machine: 'lothlaptop', log: (l) => log.push(l), run });
  assert.equal(ran.length, 1);
  assert.match(log[0]!, /pid 21528 started 2026-12-25T13:42:51Z: ended 206$/);
});

test('w11484: a run that fails is logged, never thrown', async () => {
  const log: string[] = [];
  await endGrantedTerminals({ machine: 'a', grants: [G], log: (l) => log.push(l), run: async () => { throw new Error('no powershell'); } });
  assert.match(log[0]!, /failed \(no powershell\)/);
});

const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;

test('w11484: the real script leaves a process whose start, name or window count is not the granted one, and ends the granted one', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 90000)'], { windowsHide: true, stdio: 'ignore' });
  try {
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    const at = await runOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${child.pid}).StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')`], 60_000);
    const g: TerminalGrant = { machine: 'a', pid: child.pid!, name: path.basename(process.execPath, '.exe'), startedAt: at.stdout.trim(), maxWindows: 0 };
    const say = async (x: Partial<TerminalGrant>) => {
      const log: string[] = [];
      await endGrantedTerminals({ machine: 'a', grants: [{ ...g, ...x }], log: (l) => log.push(l) });
      return log.join('\n');
    };
    const [start, name, more] = await Promise.all([say({ startedAt: '2026-12-25T13:42:51Z' }), say({ name: 'WindowsTerminal' }), say({ maxWindows: -1 })]);
    assert.match(start, /: other node /i);
    assert.match(name, /: other node /i);
    assert.match(more, /: more 0$/);
    assert.ok(alive(child), 'left running');
    assert.match(await say({}), /: ended 0$/);
    await exited;
    assert.match(await say({}), /: gone$/);
  } finally {
    child.kill();
  }
});
