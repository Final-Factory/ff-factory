// w11543: CI's tests load TypeScript stripped once a shard (scripts/stripCache.ts).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { strippedSource } from './stripCache.ts';

const REPO = path.dirname(import.meta.dirname);

function tmp(t: TestContext): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'strip-cache-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}

test('w11543: a file is stripped once, keeps its lines and columns, and is stripped again after an edit', (t) => {
  const root = tmp(t) + path.sep;
  const cache = path.join(root, 'cache');
  fs.mkdirSync(cache);
  const file = path.join(root, 'a.ts');
  const text = 'const a: number = 1;\ninterface B {\n  c: string;\n}\nexport { a };\n';
  fs.writeFileSync(file, text);
  const out = strippedSource(file, cache, root);
  assert.ok(out.startsWith(text.slice(0, 7)));
  assert.equal(out.split('\n').findIndex((l) => l.startsWith('export')), 4);
  assert.equal(out.indexOf('= 1'), text.indexOf('= 1'));
  assert.equal(out.indexOf('export'), text.indexOf('export'));
  assert.doesNotMatch(out, /number|interface/);
  const kept = fs.readdirSync(cache);
  assert.equal(kept.length, 1, 'no half-written file stays');
  fs.writeFileSync(path.join(cache, kept[0]!), 'kept');
  assert.equal(strippedSource(file, cache, root), 'kept', 'read from the cache the second time');
  fs.writeFileSync(file, 'export const other: string = "x";\n');
  assert.match(strippedSource(file, cache, root), /other +=/);
});

test('w11543: a cache folder that cannot be written costs only the time', (t) => {
  const root = tmp(t) + path.sep;
  const file = path.join(root, 'a.ts');
  fs.writeFileSync(file, 'export const a: number = 1;\n');
  assert.match(strippedSource(file, path.join(root, 'none', 'here'), root), /export const a +=/);
});

test('w11543: with FF_STRIP_CACHE a program loads the repository through the cache; without it nothing is written', (t) => {
  const cache = path.join(tmp(t), 'cache');
  const run = (env: NodeJS.ProcessEnv) => {
    const code = "import('./scripts/test-shards.ts').then((m) => console.log(typeof m.deal))";
    return spawnSync(process.execPath, ['--import', './scripts/stripCache.ts', '--input-type=module', '-e', code], { cwd: REPO, env: { ...process.env, ...env }, encoding: 'utf8' });
  };
  const off = run({ FF_STRIP_CACHE: '' });
  assert.equal(off.stdout.trim(), 'function', off.stderr);
  assert.equal(fs.existsSync(cache), false);
  for (let i = 0; i < 2; i++) {
    const on = run({ FF_STRIP_CACHE: cache });
    assert.equal(on.stdout.trim(), 'function', on.stderr);
  }
  assert.ok(fs.readdirSync(cache).some((f) => f.startsWith('scripts__test-shards.ts.')));
});

test('w11543: the cached text is as long as the one node strips itself, so coverage merges the two as one file', (t) => {
  const root = tmp(t);
  const file = path.join(REPO, 'scripts', 'lcov-merge.ts');
  const end = (name: string, FF_STRIP_CACHE: string) => {
    const out = path.join(root, name);
    const r = spawnSync(process.execPath, ['--import', './scripts/stripCache.ts', '--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(file).href)})`], {
      cwd: REPO,
      env: { ...process.env, FF_STRIP_CACHE, NODE_V8_COVERAGE: out },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    type Script = { url: string; functions: { ranges: { startOffset: number; endOffset: number; count: number }[] }[] };
    const scripts = fs.readdirSync(out).flatMap((f) => (JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')) as { result: Script[] }).result);
    const mine = scripts.filter((s) => s.url.endsWith('/scripts/lcov-merge.ts'));
    assert.equal(mine.length, 1);
    return mine[0]!.functions.map((f) => f.ranges);
  };
  const cache = path.join(root, 'cache');
  const plain = end('plain', '');
  assert.deepEqual(end('stripped', cache), plain);
  assert.deepEqual(end('kept', cache), plain);
});
