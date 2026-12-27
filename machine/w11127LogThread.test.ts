import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

const thread = JSON.stringify(new URL('./logThread.ts', import.meta.url).href);

/** Runs `body` in a node whose stdout is a file, as the daemon's is: the file's lines, what stderr said, and its exit code. */
function inFile(t: TestContext, body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11127-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'run.ts');
  fs.writeFileSync(script, `import { logOffLoop } from ${thread};\n${body}`);
  const file = path.join(dir, 'daemon.log');
  const fd = fs.openSync(file, 'w');
  // Ended by force in one test: its coverage file would stay empty (CONTRIBUTING.md).
  const r = spawnSync(process.execPath, [script], { stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_V8_COVERAGE: '' } });
  fs.closeSync(fd);
  return { lines: fs.readFileSync(file, 'utf8').split('\n').slice(0, -1), err: r.stderr, status: r.status };
}
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} é`);
const countOnLoop = 'let onLoop = 0;\nconst own = process.stdout._write;\nprocess.stdout._write = function (...a) { onLoop++; return own.apply(this, a); };\n';

test('w11127: the log is written off the event loop, whole and in order, also when the daemon exits right after logging', (t) => {
  const r = inFile(t, `${countOnLoop}logOffLoop();\nfor (let i = 0; i < 2000; i++) console.log('line ' + i + ' é');\nprocess.on('exit', () => { process.stderr.write(String(onLoop)); console.log('last'); });\nprocess.exit(0);`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.err, '0', 'lines written on the event loop');
  assert.deepEqual(r.lines, [...numbered(2000), 'last']);
});

test('w11127: a line logged just before the main loop froze and the process was ended is in the log', (t) => {
  const r = inFile(t, `import fs from 'node:fs';\nlogOffLoop();\nconsole.log('ready');\nsetTimeout(() => {\n  console.log('line A');\n  console.log('line B');\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);\n  process.kill(process.pid, 'SIGKILL');\n}, 500);\nsetInterval(() => {}, 1000);`);
  assert.deepEqual(r.lines, ['ready', 'line A', 'line B']);
});

test('w11127: a log thread that cannot run leaves the log to the event loop, with no line lost or doubled', (t) => {
  const r = inFile(t, `import { Worker } from 'node:worker_threads';\nconst post = Worker.prototype.postMessage;\nlet n = 0;\nWorker.prototype.postMessage = function (m) { if (++n === 5) void this.terminate(); return post.call(this, m); };\nlogOffLoop();\nfor (let i = 0; i < 20; i++) console.log('line ' + i + ' é');\nsetTimeout(() => console.log('later'), 500);`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines, [...numbered(20), 'later']);
});

test('w11127: the daemon writes its log through the thread', () => {
  const src = fs.readFileSync(new URL('./daemon.ts', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('if (isMainModule(import.meta.filename))'));
  assert.ok(main.indexOf('logOffLoop()') > 0 && main.indexOf('logOffLoop()') < main.indexOf('log('), 'the thread is set up before the first line');
});
