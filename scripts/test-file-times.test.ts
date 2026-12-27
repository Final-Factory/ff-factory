import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { addEvent, check, lingerS, runLine, type FileTime, type RunTimes } from './test-file-times.ts';
import { tmpDir } from '../server/testTmp.ts';

const cwd = path.resolve('/repo');
const abs = (f: string) => path.join(cwd, f);

test('w5619: a file is its own test: its wall time, its top-level tests added up, nested tests left out', () => {
  const files = new Map<string, FileTime>();
  const f = abs('server/a.test.ts');
  addEvent(files, { name: 'one', nesting: 0, file: f, details: { duration_ms: 1000 } }, cwd, 1000);
  addEvent(files, { name: 'inner', nesting: 1, file: f, details: { duration_ms: 900 } }, cwd, 1500);
  addEvent(files, { name: 'two', nesting: 0, file: f, details: { duration_ms: 2000 } }, cwd, 3000);
  addEvent(files, { name: path.join('server', 'a.test.ts'), nesting: 0, file: f, details: { duration_ms: 284_600 } }, cwd, 284_600);
  addEvent(files, { name: 'no file', nesting: 0, details: { duration_ms: 5 } }, cwd);
  assert.deepEqual([...files.values()], [{ file: 'server/a.test.ts', wallMs: 284_600, testsMs: 3000, lastTestAt: 3000, lingerMs: 281_600, endMs: 284_600 }]);
  assert.equal(lingerS([...files.values()][0]), 281.6);
});

test('w5619: the check fails on a file whose process outlived its tests past the limit, and names it', () => {
  // As measured on CI run 45583623165 (exp base leg): attachmentFlow 284.6 s for 2.9 s of tests; orchestrators slow but busy.
  const rows: FileTime[] = [
    { file: 'server/attachmentFlow.test.ts', wallMs: 284_600, testsMs: 2_900 },
    { file: 'server/orchestrators.test.ts', wallMs: 132_900, testsMs: 125_600 },
    { file: 'server/benchBuilds.test.ts', wallMs: 22_900, testsMs: 4_700 },
  ];
  const { text, over } = check(rows, 45, 2);
  assert.deepEqual(over.map((f) => f.file), ['server/attachmentFlow.test.ts']);
  assert.match(text, /server\/attachmentFlow\.test\.ts: its process lived 282 s past its tests/);
  assert.match(text, /of 3:\n\s+284\.6 s\s+2\.9 s\s+281\.7 s  server\/attachmentFlow\.test\.ts\n\s+132\.9 s/);
  assert.doesNotMatch(text, /benchBuilds.*lived/);
  assert.deepEqual(check(rows, 300, 15).over, []);
});

test('w10337: a slow start is not a handle left open; a process that lives on after its last test is', (t) => {
  const dir = tmpDir('ff-w10337-times-', t);
  const file = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `import { test } from 'node:test';\n${body}\n`);
  file('start.test.mjs', "await new Promise((r) => setTimeout(r, 2500));\ntest('quick', () => {});");
  file('linger.test.mjs', "test('quick', () => {});\nsetTimeout(() => {}, 2500);");
  const out = path.join(dir, 'times.json');
  const env: NodeJS.ProcessEnv = { ...process.env, FF_TEST_FILE_TIMES: out };
  delete env.NODE_TEST_CONTEXT;
  execFileSync(process.execPath, ['--test', `--test-reporter=${pathToFileURL(path.join(import.meta.dirname, 'test-file-times.ts')).href}`, 'start.test.mjs', 'linger.test.mjs'], { cwd: dir, env });
  const run = JSON.parse(fs.readFileSync(out, 'utf8')) as RunTimes;
  const rows = run.files;
  assert.ok(rows.every((r) => r.endMs! >= r.wallMs && r.endMs! <= run.endMs), JSON.stringify(run));
  assert.match(runLine(run), /^The run: \d+ s, its last file ended at \d+ s, then [\d.]+ s to its end/);
  const by = (n: string) => rows.find((r) => r.file === n)!;
  assert.ok(by('start.test.mjs').wallMs > 2400 && by('linger.test.mjs').wallMs > 2400, JSON.stringify(rows));
  assert.ok(lingerS(by('linger.test.mjs')) > 2, JSON.stringify(rows));
  assert.ok(lingerS(by('start.test.mjs')) < lingerS(by('linger.test.mjs')), JSON.stringify(rows));
  // The run of 2026-12-25: 58 s in all, its tests over in 0.04 s, its process gone at once.
  const stalled: FileTime = { file: 'machine/w8946ChildIsolation.test.ts', wallMs: 58_500, testsMs: 40, lingerMs: 300 };
  assert.deepEqual(check([stalled], 45, 15).over, []);
  assert.equal(check([{ ...stalled, lingerMs: 58_000 }], 45, 15).over.length, 1);
});

test('w7031: with --max-wall the check fails on a file that takes longer in all, busy or not, and says to split it', () => {
  // As measured on CI run 46279932486 (Linux shard 1, passed at 591 s of its 600): supervisorWin was one file of 244 s.
  const rows: FileTime[] = [
    { file: 'server/supervisorWin.test.ts', wallMs: 243_700, testsMs: 243_400 },
    { file: 'scripts/fff-migrate-copy.test.ts', wallMs: 77_900, testsMs: 77_000 },
  ];
  const { text, over, long } = check(rows, 45, 15, 150);
  assert.deepEqual(over, []);
  assert.deepEqual(long.map((f) => f.file), ['server/supervisorWin.test.ts']);
  assert.match(text, /server\/supervisorWin\.test\.ts: 244 s in all \(limit 150 s\)\..*split it/);
  assert.deepEqual(check(rows, 45, 15).long, [], 'off unless asked: the Windows full run has a 185 s file');
});

test('w11306: a file past two thirds of --max-wall is a warning that names it and its time, and fails nothing', (t) => {
  const rows: FileTime[] = [
    { file: 'server/over.test.ts', wallMs: 180_100, testsMs: 180_000 },
    { file: 'server/atLimit.test.ts', wallMs: 180_000, testsMs: 179_000 },
    { file: 'server/near.test.ts', wallMs: 136_000, testsMs: 135_000 },
    { file: 'server/fine.test.ts', wallMs: 120_000, testsMs: 119_000 },
  ];
  const { long, near } = check(rows, 45, 15, 180);
  assert.deepEqual(long.map((f) => f.file), ['server/over.test.ts']);
  assert.deepEqual(near.map((f) => f.file), ['server/atLimit.test.ts', 'server/near.test.ts']);
  assert.deepEqual(check(rows, 45, 15).near, [], 'no limit, no warning');

  const json = path.join(tmpDir('ff-w11306-', t), 'times.json');
  fs.writeFileSync(json, JSON.stringify({ files: rows.slice(2), endMs: 140_000 }));
  // It exits 0 (execFileSync throws otherwise).
  const out = execFileSync(process.execPath, [path.join(import.meta.dirname, 'test-file-times.ts'), '--check', json, '--max-wall', '180'], { encoding: 'utf8' });
  assert.match(out, /^::warning file=server\/near\.test\.ts::136 s in all, near the 180 s limit/m);
  assert.doesNotMatch(out, /::error|::warning file=server\/fine/);
});
