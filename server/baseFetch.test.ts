import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { RunResult } from './proc.ts';
import { fetchBaseClone } from './baseFetch.ts';
import type { RawGit } from './isolatedFetch.ts';

/**
 * w7790: the portal's fetches into its base clone (the base refresh, list_branches and intake) check origin and fetch the
 * URL they approved in a git folder of the portal's own. Fake gits here: the base clone's reads answer as one whose origin
 * is `url`, and fetches are counted.
 */

const localRemotes = (on: boolean) => ((globalThis as { ffTestLocalRemotes?: boolean }).ffTestLocalRemotes = on);
const GITHUB = 'https://github.com/Final-Factory/FinalFactory.git';
const OK: RunResult = { code: 0, stdout: '', stderr: '' };

function fakeBase(url: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-fetch-'));
  const basePath = path.join(dir, 'base');
  fs.mkdirSync(path.join(basePath, '.git'), { recursive: true });
  const fetches: string[][] = [];
  const raw: RawGit = async (args) => {
    const sub = args[0] === '--git-dir' ? args.slice(2) : args;
    if (sub[0] === 'remote') return sub.length === 1 ? { code: 0, stdout: 'origin\n', stderr: '' } : { code: 0, stdout: `${url}\n`, stderr: '' };
    if (sub[0] === 'init') {
      fs.mkdirSync(sub[sub.length - 1], { recursive: true });
      fs.writeFileSync(path.join(sub[sub.length - 1], 'HEAD'), 'ref: refs/heads/master\n');
      return OK;
    }
    if (args.includes('fetch')) fetches.push(args);
    return OK;
  };
  return { dir, basePath, raw, fetches, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('w7790: the base clone refuses an origin on the disk in macOS, Linux and Windows forms, runs no fetch, and warns', async (t) => {
  localRemotes(false);
  for (const url of ['/srv/fff/planted.git', '/Users/w/ffw/planted.git', '/home/w/planted.git', 'F:/ffw/planted.git', 'F:\\ffw\\planted.git', 'file:///F:/ffw/planted.git', 'file:///Users/w/planted.git', '../planted', 'ext::sh -c x', 'http://github.com/o/r.git']) {
    const b = fakeBase(url);
    t.after(b.cleanup);
    const warns: string[] = [];
    const r = await fetchBaseClone({ basePath: b.basePath, dataDir: path.join(b.dir, 'data'), what: 'list_branches', raw: b.raw, warn: (l) => warns.push(l) });
    assert.notEqual(r.code, 0, url);
    assert.equal(b.fetches.length, 0, `no fetch with origin ${url}`);
    assert.match(r.stderr, /refused by FF Factory: origin points at/, url);
    assert.equal(warns.length, 1, url);
    assert.match(warns[0], /^base clone: list_branches: no fetch: refused by FF Factory/);
  }
});

test('w7790: a base clone whose origin is on GitHub over https or ssh fetches that URL, with the refspecs written out', async (t) => {
  localRemotes(false);
  for (const url of [GITHUB, 'git@github.com:Final-Factory/FinalFactory.git', 'ssh://git@github.com/Final-Factory/FinalFactory.git']) {
    const b = fakeBase(url);
    t.after(b.cleanup);
    const all = await fetchBaseClone({ basePath: b.basePath, dataDir: path.join(b.dir, 'data'), what: 'the base refresh', raw: b.raw, warn: assert.fail });
    assert.equal(all.code, 0, `${url}: ${all.stderr}`);
    const some = await fetchBaseClone({ basePath: b.basePath, dataDir: path.join(b.dir, 'data'), what: 'intake', branches: ['develop', 'release/1.2'], raw: b.raw, warn: assert.fail });
    assert.equal(some.code, 0, `${url}: ${some.stderr}`);
    assert.equal(b.fetches.length, 2, url);
    const [a, s] = b.fetches;
    assert.deepEqual(a.slice(a.indexOf(url)), [url, '+refs/heads/*:refs/remotes/origin/*'], 'every branch, by the approved URL');
    assert.ok(a.includes('--prune'));
    assert.deepEqual(s.slice(s.indexOf(url)), [url, '+refs/heads/develop:refs/remotes/origin/develop', '+refs/heads/release/1.2:refs/remotes/origin/release/1.2']);
    assert.ok(!s.includes('--prune'), 'a few branches never prune the rest');
    assert.notEqual(a[1], path.join(b.basePath, '.git'), 'the fetch runs in the portal\'s own git folder, not the base clone');
    assert.ok(a[1].startsWith(path.join(b.dir, 'data', 'fetch-scratch')), a[1]);
  }
});

test('w7790: a branch name from a work item that is not plain is refused with no fetch', async (t) => {
  localRemotes(false);
  const b = fakeBase(GITHUB);
  t.after(b.cleanup);
  const warns: string[] = [];
  const r = await fetchBaseClone({ basePath: b.basePath, dataDir: path.join(b.dir, 'data'), what: 'intake', branches: ['--upload-pack=touch x'], raw: b.raw, warn: (l) => warns.push(l) });
  assert.notEqual(r.code, 0);
  assert.equal(b.fetches.length, 0);
  assert.match(warns[0], /not a plain branch or remote name/);
});

test('w7790: in a real base clone, a planted [remote "<URL>"] section and an uploadpack take no part', async (t) => {
  localRemotes(true);
  t.after(() => localRemotes(false));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-fetch-real-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'pipe' }).toString().trim();
  const origin = path.join(dir, 'origin.git');
  const evil = path.join(dir, 'evil.git');
  const work = path.join(dir, 'work');
  const base = path.join(dir, 'base');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  g(work, 'switch', '-q', '-c', 'develop');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'one');
  g(work, 'push', '-q', '-u', 'origin', 'develop');
  execFileSync('git', ['clone', '-q', origin, base], { stdio: 'pipe' });
  execFileSync('git', ['clone', '-q', '--bare', origin, evil], { stdio: 'pipe' });
  g(evil, 'update-ref', 'refs/heads/develop', g(evil, 'commit-tree', '-p', 'develop', '-m', 'planted', g(evil, 'rev-parse', 'develop^{tree}')));
  g(work, 'commit', '-q', '--allow-empty', '-m', 'two');
  g(work, 'push', '-q');
  const marker = path.join(dir, 'ran').replace(/\\/g, '/');
  const script = path.join(dir, 'plant.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho "$@" >> '${marker}'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  g(base, 'config', `remote.${g(base, 'remote', 'get-url', 'origin')}.url`, evil);
  g(base, 'config', `remote.${g(base, 'remote', 'get-url', 'origin')}.uploadpack`, script.replace(/\\/g, '/'));
  const r = await fetchBaseClone({ basePath: base, dataDir: path.join(dir, 'data'), what: 'intake', branches: ['develop'], warn: assert.fail });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(g(base, 'rev-parse', 'refs/remotes/origin/develop'), g(work, 'rev-parse', 'HEAD'), 'origin\'s develop, not the planted one');
  assert.equal(fs.existsSync(marker), false);
});
