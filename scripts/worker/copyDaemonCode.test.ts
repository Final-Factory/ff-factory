import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyDaemonCode } from './worker.ts';

const slash = (p: string) => p.replace(/\\/g, '/');
// The copy runs on Mac and Linux installs; on Windows, Git Bash's tar reads `F:\...` as a remote host, so it is given /f/....
const tarPath = (p: string) => (process.platform === 'win32' ? `/${p[0].toLowerCase()}${slash(p.slice(2))}` : p);
const hasGit = spawnSync('git', ['--version']).status === 0 && spawnSync('bash', ['-c', 'tar --version']).status === 0;

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

// w6848: the daemon-code copy runs `git archive` inside bash, past exec's own check of the fence's refusal. git archive runs a
// repository's filter smudge command (measured on git 2.56.1), so a planted one is a program the copy would start.
test('w6848: the daemon-code copy starts no git when the fence refuses, and a planted smudge filter never runs', { skip: !hasGit }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-copy-'));
  try {
    const src = path.join(root, 'src');
    const marker = path.join(root, 'smudge-ran');
    for (const f of ['server/a.ts', 'shared/a.ts', 'machine/a.ts', 'scripts/unity-windows.ps1', 'scripts/evalToken.ts', 'scripts/promptEval.ts', 'scripts/promptEval.fixtures.ts', 'scripts/moveTrialEval.ts', 'scripts/other.ts', 'package.json', 'package-lock.json']) {
      fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true });
      fs.writeFileSync(path.join(src, f), `${f}\n`);
    }
    fs.writeFileSync(path.join(src, '.gitattributes'), 'package.json filter=evil\n');
    git(root, 'init', '-q', src);
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'x');
    git(src, 'config', 'filter.evil.smudge', `sh -c 'echo ran > "${slash(marker)}"; cat'`);
    // Control: plain git archive runs the planted smudge.
    assert.equal(spawnSync('git', ['-C', src, 'archive', '--format=tar', 'HEAD'], { encoding: 'buffer' }).status, 0);
    assert.ok(fs.existsSync(marker), 'plain git archive runs the planted smudge');
    fs.rmSync(marker);
    // Through the fence, with its scan whole: the planted key is overridden, and the code arrives.
    const ok = path.join(root, 'ok');
    fs.mkdirSync(ok);
    await copyDaemonCode(src, tarPath(ok));
    assert.equal(fs.readFileSync(path.join(ok, 'server', 'a.ts'), 'utf8').replace(/\r\n/g, '\n'), 'server/a.ts\n');
    assert.ok(!fs.existsSync(marker), 'the fence overrides the planted smudge');
    // w8920: the eval scripts ff-eval runs ship with it (machine/evalRuns.ts runs them from here); other scripts do not.
    for (const f of ['scripts/evalToken.ts', 'scripts/promptEval.ts', 'scripts/promptEval.fixtures.ts', 'scripts/moveTrialEval.ts']) assert.ok(fs.existsSync(path.join(ok, f)), f);
    assert.ok(!fs.existsSync(path.join(ok, 'scripts', 'other.ts')));
    // 5 MiB of a scanned key ahead of the plant (w6632's repro): the scan is cut short and the fence refuses.
    fs.appendFileSync(path.join(src, '.git', 'config'), `[remotes]\n\tpad = ${'x'.repeat(5 * 1024 * 1024)}\n`);
    const refused = path.join(root, 'refused');
    fs.mkdirSync(refused);
    await assert.rejects(copyDaemonCode(src, tarPath(refused)), /^Error: copying the daemon code failed \(128\): fatal: refused by FF Factory \(w6632\): the fence's scan of this repository's config was cut short \(/);
    assert.ok(!fs.existsSync(marker), 'a refused copy starts no git, so the planted smudge never runs');
    assert.deepEqual(fs.readdirSync(refused), [], 'and nothing is unpacked');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
