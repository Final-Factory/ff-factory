import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_ENTRIES, loadedBy, report, syncCalls, syncGrowth } from './check-sync-calls.ts';

test('syncCalls: calls count, comments and written reasons do not', () => {
  const s = ["fs.statSync(a); fs.readFileSync(b);", '// fs.statSync(a)', ' * fs.statSync(a)', 'x(); // not statSync(a)', 'fs.realpathSync.native(p);', 'fs.rmSync(a); // sync-ok: a thread', '// sync-ok: start-up', 'fs.rmSync(b);', 'fs.rmSync(c); // sync-ok:'].join('\n');
  assert.deepEqual(syncCalls(s).map((c) => c.line), [1, 1, 5, 9]);
  assert.deepEqual(syncCalls(`// sync-ok-file: runs on a thread only\n${s}`), []);
});

test('a branch may move synchronous calls, not add them; only the code the daemon loads counts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w10397-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  const put = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), text));
  put('machine/daemon.ts', "import { a } from './a.ts';\nimport type { T } from './typed.ts';\n");
  put('machine/a.ts', 'export const a = () => fs.statSync(x);\nfs.rmSync(y);\n');
  put('machine/typed.ts', 'fs.statSync(x);\n');
  put('web/other.ts', 'fs.statSync(x);\n');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  assert.deepEqual([...loadedBy(root, 'machine/daemon.ts')].sort(), ['machine/a.ts', 'machine/daemon.ts']);
  assert.equal(syncGrowth(root, 'HEAD').net, 0);

  put('web/other.ts', 'fs.statSync(x);\nfs.statSync(y);\n');
  put('machine/daemon.ts', "import { a } from './a.ts';\nimport { b } from './b.ts';\n");
  put('machine/a.ts', 'export const a = () => fs.statSync(x);\n');
  put('machine/b.ts', 'fs.rmSync(y);\n');
  git('add', '.');
  assert.equal(syncGrowth(root, 'HEAD').net, 0, 'moved to a new file');

  put('machine/b.ts', 'fs.rmSync(y);\nfs.readdirSync(z);\n');
  const g = syncGrowth(root, 'HEAD');
  assert.equal(g.net, 1);
  assert.match(report(g), /machine\/b\.ts:2: fs\.readdirSync\(z\);/);
  put('machine/b.ts', 'fs.rmSync(y);\nfs.readdirSync(z); // sync-ok: before the loop starts\n');
  assert.equal(syncGrowth(root, 'HEAD').net, 0);
});

test('w11874: portal code (server/index.ts and its imports) is checked alongside machine/daemon.ts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11874-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  const put = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), text));
  put('server/index.ts', "import { poll } from './poll.ts';\npoll();\n");
  put('server/poll.ts', 'export async function poll() { return 1; }\n');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  assert.equal(syncGrowth(root, 'HEAD').net, 0);

  put('server/poll.ts', 'export async function poll() { return fs.existsSync(x); }\n');
  const g = syncGrowth(root, 'HEAD');
  assert.equal(g.net, 1);
  assert.match(report(g), /server\/poll\.ts:1: .*existsSync/);

  // Real repo: default entries cover the portal paths that previously froze BEAST's event loop.
  const loaded = loadedBy(path.resolve(import.meta.dirname, '..'), DEFAULT_ENTRIES);
  for (const rel of ['server/index.ts', 'server/h4KeepSettings.ts', 'server/attachments.ts', 'server/config.ts']) {
    assert.ok(loaded.has(rel), `${rel} should be covered by check-sync-calls`);
  }
});
