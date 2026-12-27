/**
 * w11732: the Low node a light child's git starts through is checked again each minute (Daemon.gitLowNode). The check asks a
 * thread for the copy's hash, the ask carries the fence as it is now, and that fence names the Low node: the check asked for
 * itself until the stack ran out ("could not be checked (Maximum call stack size exceeded)", Wingman on BEAST, 2026-12-27).
 * The daemon's own gitLowNode, childGit and LowCopies over the real guard and thread; Windows' programs alone are stood in for.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { guardFiles, readFenced } from '../server/fenceGuard.ts';
import { LOW_START_SCRIPT } from '../server/lowStart.ts';
import { launchedProgram, setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { Daemon } from './daemon.ts';
import { LowCopies, type ExecSync } from './lowIntegrity.ts';

type Inside = {
  gitNode: { copy: string; at: number; bad?: boolean; again?: Promise<void> };
  lowPassed: Map<string, unknown>;
  gitLowNode(): string | undefined;
  lowCheckAsync(c: string): Promise<boolean>;
  childGit(): Parameters<typeof setGitLauncher>[0] extends (() => infer R) | undefined ? R : never;
};

/** PowerShell's lock and icacls, each answering that it worked: the copies' folder is Medium, a copy in it Low and read-only. */
const works: ExecSync = (cmd, args) => {
  const label = path.basename(args[0]!) === 'low' ? 'Medium Mandatory Level:(OI)(CI)(NW)' : 'Low Mandatory Level:(NW)';
  return { code: 0, stdout: cmd === 'powershell.exe' ? 'ok\r\n' : `${args[0]} OWNER RIGHTS:(RX)\nMandatory Label\\${label}`, stderr: '' };
};

async function child(t: TestContext) {
  const root = path.join(fs.realpathSync.native(tmpDir('w11732-', t)), 'root');
  const own = path.join(root, 'daemon');
  const source = path.join(root, 'daemon', 'node.exe');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(source, 'node');
  const said: string[] = [];
  const copies = new LowCopies(own, (l) => void said.push(l), works, 'BEAST\\rydin');
  const copy = copies.make(source)!;
  let checks = 0;
  const checkAsync = copies.checkAsync.bind(copies);
  copies.checkAsync = (c) => (checks++, checkAsync(c));
  const d = Object.create(Daemon.prototype) as Inside;
  Object.assign(d, {
    cfg: { root, tempDir: path.join(root, 'tmp'), appDir: own, repoPath: root },
    lowCopies: copies,
    lowPassed: new Map(),
    sharedWrites: { begin: () => undefined },
    sandboxRoot: () => path.join(root, 'sandboxes'),
    slotMailbox: path.join(root, 'unity-slots'),
    socketGap: () => undefined,
    readFenceEnforced: () => false,
    agentGitDir: () => undefined,
    fenceInTheMaking: false,
    gitNode: { copy, at: Date.now() },
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const undo = guardFiles();
  t.after(async () => {
    setGitLauncher(undefined);
    undo();
    Object.defineProperty(process, 'platform', platform);
    await stopLanesForTests();
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  Object.defineProperty(d, 'workerFence', { value: undefined });
  setGitLauncher(() => d.childGit());
  assert.ok(await d.lowCheckAsync(copy), said.join('\n'));
  checks = 0;
  said.length = 0;
  assert.ok(copies.stillThe((d.lowPassed as Map<string, { path: string; key: string }>).get(copy)!), 'the copy counts as passed, so the check goes off the loop');
  return { d, copy, own, said, checks: () => checks };
}

test("w11732: the minute's check of the Low node starts one check, not one inside another", async (t) => {
  const { d, copy, said, checks } = await child(t);
  d.gitNode.at -= 61_000;
  assert.equal(d.gitLowNode(), copy);
  await d.gitNode.again;
  assert.deepEqual({ checks: checks(), said, node: d.gitLowNode() }, { checks: 1, said: [], node: copy });
});

test('w11732: the same while the daemon reads inside the fence (a clean-up pass): the Low node is looked at outside it', async (t) => {
  const { d, copy, own, said, checks } = await child(t);
  d.gitNode.at -= 61_000;
  const launch = readFenced([own], () => d.childGit());
  assert.equal('cmd' in launch ? launch.cmd : launch.refuse, copy);
  await d.gitNode.again;
  assert.deepEqual({ checks: checks(), said, bad: d.gitNode.bad }, { checks: 1, said: [], bad: undefined });
});

test('w11732: fenced node work on Windows runs the Low node copy directly instead of spawning process.execPath', async (t) => {
  const { copy } = await child(t);
  const direct = launchedProgram(process.execPath, ['-e', 'console.log(1)', '--', 'arg'])!;
  assert.deepEqual([direct.cmd, direct.args], [copy, ['-e', 'console.log(1)', '--', 'arg']]);
  const other = launchedProgram('cmd.exe', ['/c', 'echo', 'hi'])!;
  assert.deepEqual([other.cmd, other.args], [copy, ['-e', LOW_START_SCRIPT, '--', 'cmd.exe', '/c', 'echo', 'hi']]);
  // A custom launcher whose pre is not LOW_START_SCRIPT keeps its wrapper even for process.execPath (e.g. fenceGuard tests).
  setGitLauncher(() => ({ cmd: copy, pre: ['-e', 'process.exit(3)', '--'] }));
  try {
    const custom = launchedProgram(process.execPath, ['-e', '0'])!;
    assert.deepEqual([custom.cmd, custom.args], [copy, ['-e', 'process.exit(3)', '--', process.execPath, '-e', '0']]);
  } finally {
    setGitLauncher(undefined);
  }
});
