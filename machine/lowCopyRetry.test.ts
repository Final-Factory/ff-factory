/**
 * w11809: the second try at an old Low copy (LowCopies.removeHeld: File.Delete in a PowerShell of the daemon's own) is made only
 * where the copy really is in the root's own `tools/low`. The real program on Windows, a stand-in for it elsewhere.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { guardFiles } from '../server/fenceGuard.ts';
import { type GitLaunch, setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { runPlaces } from './childGit.ts';
import { fenced, win } from './fencedTestKit.ts';
import { execSync, type ExecSync, LowCopies, readOnlyGrants, removeEntry } from './lowIntegrity.ts';

const NAME = 'node-1-2.exe';
type Inside = { removeCopies(p: string[]): unknown; drive(g: unknown): Map<string, string>; driveAsync(g: unknown): Promise<Map<string, string>> };
const refuses = (p: string) => {
  throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${p}'`), { code: 'EPERM' });
};

/** The programs, counted: PowerShell itself on Windows; elsewhere what its File.Delete does, which follows a folder's link too. */
function programs() {
  const ran: string[] = [];
  const exec: ExecSync = (cmd, args) => {
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
    ran.push(script);
    if (win) return execSync(cmd, args);
    for (const [, p] of /^\$p = @\((.*)\)$/m.exec(script)![1]!.matchAll(/'([^']*)'/g)) fs.rmSync(p!, { force: true });
    return { code: 0, stdout: 'gone 0', stderr: '' };
  };
  return { ran, exec };
}

function place(t: TestContext, launch: Partial<GitLaunch> = {}) {
  const dir = fs.realpathSync.native(tmpDir('w11809-', t));
  const root = path.join(dir, 'root');
  const outside = path.join(dir, 'outside');
  for (const d of [path.join(root, 'tools'), outside]) fs.mkdirSync(d, { recursive: true });
  const low = path.join(root, 'tools', 'low');
  const fence = () => setGitLauncher(() => ({ cmd: 'none', pre: [], ...launch, ...runPlaces({ root, platform: 'win32' }) }) as GitLaunch);
  t.after(() => setGitLauncher(undefined));
  return { root, outside, low, copy: path.join(low, NAME), other: path.join(outside, NAME), fence };
}

for (const how of ['drive', 'driveAsync'] as const) {
  for (const when of ['before', 'after'] as const)
    test(`w11809: ${how}: the second try leaves what is not in the root's own tools/low (places read ${when === 'before' ? 'after' : 'before'} the change)`, async (t) => {
      const { root, outside, low, copy, other, fence } = place(t);
      fs.writeFileSync(other, 'not a copy');
      if (when === 'after') {
        const seen = (fs.mkdirSync(low), runPlaces({ root, platform: 'win32' }));
        fs.rmdirSync(low);
        setGitLauncher(() => ({ cmd: 'none', pre: [], ...seen }) as GitLaunch);
      }
      fs.symlinkSync(outside, low, 'junction');
      if (when === 'before') fence();
      const { ran, exec } = programs();
      const copies = new LowCopies(root, () => undefined, exec, undefined, undefined, refuses) as unknown as Inside;
      const kept = await copies[how](copies.removeCopies([copy]));
      assert.equal(fs.existsSync(other) && fs.readFileSync(other, 'utf8'), 'not a copy');
      assert.deepEqual(ran, [], 'no program was started for it');
      assert.match(kept.get(copy) ?? '', /^Node: EPERM; File\.Delete: not tried/);
    });

  test(`w11809: ${how}: a read-only copy in the root's own tools/low still goes on the second try`, async (t) => {
    const { root, low, copy, fence } = place(t);
    fs.mkdirSync(low);
    fs.writeFileSync(copy, 'old');
    if (win) {
      const who = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      assert.equal(execSync('icacls', [low, '/grant', `${who}:(OI)(CI)F`]).code, 0);
      assert.equal(execSync('icacls', [copy, ...readOnlyGrants(who)]).code, 0);
    }
    fence();
    const { ran, exec } = programs();
    const copies = new LowCopies(root, () => undefined, exec, undefined, undefined, refuses) as unknown as Inside;
    assert.deepEqual([...(await copies[how](copies.removeCopies([copy])))], []);
    assert.deepEqual([fs.existsSync(copy), ran.length], [false, 1]);
  });
}

for (const how of ['drive', 'driveAsync'] as const)
  test(`w11809: ${how}: the second try leaves a copy where the fence does not keep tools/low`, async (t) => {
    const { root, low, copy } = place(t);
    fs.mkdirSync(low);
    fs.writeFileSync(copy, 'old');
    setGitLauncher(() => ({ cmd: 'none', pre: [], open: [path.join(root, 'tools')], shut: [] }) as unknown as GitLaunch);
    const { ran, exec } = programs();
    const copies = new LowCopies(root, () => undefined, exec, undefined, undefined, refuses) as unknown as Inside;
    const kept = await copies[how](copies.removeCopies([copy]));
    assert.deepEqual([fs.existsSync(copy), ran], [true, []]);
    assert.match(kept.get(copy) ?? '', /^Node: EPERM; File\.Delete: not tried/);
  });

test("w11809: the same after the Low helper's own EPERM", { skip: !win && 'needs Windows' }, async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const { root, outside, low, copy, other, fence } = place(t, f.launch);
  fs.writeFileSync(other, 'not a copy');
  fs.symlinkSync(outside, low, 'junction');
  const undo = guardFiles();
  t.after(async () => {
    setGitLauncher(undefined);
    undo();
    await stopLanesForTests();
  });
  fence();
  assert.throws(() => removeEntry(copy), { code: 'EPERM' }, 'the helper is refused it');
  for (const how of ['drive', 'driveAsync'] as const) {
    const copies = new LowCopies(root, () => undefined) as unknown as Inside;
    const kept = await copies[how](copies.removeCopies([copy]));
    assert.ok(fs.existsSync(other), `${how}: ${JSON.stringify([...kept])}`);
    assert.match(kept.get(copy) ?? '', /^Node: EPERM; File\.Delete: not tried/);
  }
});
