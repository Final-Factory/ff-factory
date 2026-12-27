// w11567 step 3f: whose message a daemon was handling when it died, kept on disk (machine/handling.ts), with real processes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { DaemonRpc, RpcKeys, RPC_ENV, TOKEN_ENV, rpcCall } from '../machine/daemonRpc.ts';
import { Handling, handlingDir, HANDLING_KEPT, startHandling } from '../machine/handling.ts';
import { inProject } from './projectRun.ts';
import { tmpDir } from './testTmp.ts';

const url = (rel: string) => JSON.stringify(new URL(rel, import.meta.url).href);

/** A process that handles messages as the daemon does. `body` has `h`, `inProject`, `hold()` (never comes back) and `say(line)`. */
function daemonLike(t: TestContext, dir: string, body: string) {
  const code = `
    import fs from 'node:fs';
    const { Handling } = await import(${url('../machine/handling.ts')});
    const { inProject } = await import(${url('./projectRun.ts')});
    const say = (l) => fs.writeSync(1, l + '\\n');
    const hold = () => { for (;;); };
    const h = new Handling({ dir: process.argv[1], log: say });
    ${body}`;
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '--input-type=module', '-e', code, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => p.kill('SIGKILL'));
  return { p, file: path.join(dir, `${p.pid}.json`), gone: once(p, 'exit') };
}

const until = async (what: string, f: () => boolean) => {
  const end = Date.now() + 20_000;
  while (!f()) {
    assert.ok(Date.now() < end, `waited for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const holds = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);

/** What the next daemon says of the ones before it. */
async function next(t: TestContext, dir: string): Promise<string[]> {
  const said: string[] = [];
  const h = new Handling({ dir, log: (l) => said.push(l) });
  t.after(() => h.stop());
  inProject({ name: 'hub' }, () => h.run('link next', () => {}));
  await until('the next daemon\'s own file', () => holds(path.join(dir, `${process.pid}.json`), 'link next'));
  await new Promise((r) => setTimeout(r, 50));
  return said;
}

test('a daemon killed while one project\'s message holds its loop: the next one names the project and the message', async (t) => {
  const dir = handlingDir(tmpDir('w11567-handling-', t));
  const d = daemonLike(t, dir, `
    inProject({ name: 'hub' }, () => h.run('link welcome', () => {}));
    inProject({ name: 'light-one' }, () => h.run('link sandbox_take', hold));`);
  await until('the message on disk', () => holds(d.file, 'sandbox_take'));
  d.p.kill('SIGKILL');
  await d.gone;
  const said = await next(t, dir);
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], new RegExp(`\\(pid ${d.p.pid}\\) did not end in order; it was still handling link sandbox_take of light-one \\(since \\d{4}-.*handled before: link welcome of hub at`));
  assert.equal(fs.existsSync(d.file), false, 'said once');
});

test('a death after the await names no project, only what came before it', async (t) => {
  const dir = handlingDir(tmpDir('w11567-handling-', t));
  const d = daemonLike(t, dir, `
    void inProject({ name: 'light-one' }, () => h.run('link later', async () => { await null; hold(); }));`);
  await until('the message closed on disk', () => holds(d.file, '"ms":'));
  d.p.kill('SIGKILL');
  await d.gone;
  assert.match((await next(t, dir))[0], /no message was open; handled before: link later of light-one at/);
});

test('a daemon that ends in order leaves nothing, also when it ends inside a message', async (t) => {
  const dir = handlingDir(tmpDir('w11567-handling-', t));
  const d = daemonLike(t, dir, `
    const file = process.argv[1] + '/' + process.pid + '.json';
    while (!fs.existsSync(file)) await new Promise((r) => setTimeout(r, 10));
    inProject({ name: 'hub' }, () => h.run('link restart', () => process.exit(0)));`);
  await d.gone;
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(await next(t, dir), []);
});

test('ended before its thread is up, it makes nothing; ended() waits until the thread writes no more (w11726)', async (t) => {
  const top = tmpDir('w11567-handling-', t);
  const early = new Handling({ dir: path.join(top, 'early'), log: (l) => assert.fail(l) });
  early.stop();
  await early.ended();
  assert.deepEqual(fs.readdirSync(top), []);
  const dir = path.join(top, 'up');
  const h = new Handling({ dir, log: (l) => assert.fail(l) });
  await until('its file', () => fs.existsSync(path.join(dir, `${process.pid}.json`)));
  h.stop();
  await h.ended();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a daemon that still runs keeps its file; one that cannot be read is said and removed', async (t) => {
  const dir = handlingDir(tmpDir('w11567-handling-', t));
  const d = daemonLike(t, dir, `
    inProject({ name: 'hub' }, () => h.run('link welcome', () => {}));
    setInterval(() => {}, 1000);`);
  await until('its message on disk', () => holds(d.file, 'welcome'));
  // no process has this number
  fs.writeFileSync(path.join(dir, '999999999.json'), '{"pid":');
  const said = await next(t, dir);
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /999999999\.json could not be read/);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${d.p.pid}.json`, `${process.pid}.json`].sort());
});

test('the file is whole after many messages, keeps the last ones, and cuts a long name', async (t) => {
  const dir = handlingDir(tmpDir('w11567-handling-', t));
  const file = path.join(dir, `${process.pid}.json`);
  const h = new Handling({ dir, log: (l) => assert.fail(l) });
  t.after(() => h.stop());
  inProject({ name: 'é'.repeat(200) }, () => h.run('x'.repeat(5000), () => {}));
  await until('the long one', () => holds(file, 'xxx'));
  assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as { last: { project: string }[] }).last[0].project, 'é'.repeat(32));
  for (let i = 0; i < 20_000; i++) h.run(`link ${i}`, () => {});
  assert.throws(() => h.run('link bad', () => { throw new Error('its own'); }), /its own/);
  await until('the last one closed', () => {
    const last = (JSON.parse(fs.readFileSync(file, 'utf8')) as { last: { what: string; ms?: number }[] }).last;
    return last.at(-1)!.what === 'link bad' && last.at(-1)!.ms !== undefined && last.length === HANDLING_KEPT;
  });
});

test('a worker\'s call is kept as its project\'s, and FF_HANDLING=off keeps nothing', async (t) => {
  const dir = tmpDir('w11567-handling-', t);
  assert.equal(startHandling(dir, assert.fail, { FF_HANDLING: 'off' }), undefined);
  assert.deepEqual(fs.readdirSync(dir), []);
  const h = startHandling(dir, assert.fail, {})!;
  t.after(() => h.stop());
  const keys = new RpcKeys();
  const light = { name: 'light-one' };
  keys.load(light, path.join(dir, 'k'));
  const rpc = new DaemonRpc({ key: keys, infoFile: path.join(dir, 'rpc.json'), handlers: { 'slot/list': () => ({}) }, handling: h });
  t.after(() => rpc.close());
  await rpc.start();
  const token = inProject(light, () => keys.token({ session: 's1', sandbox: 'agent1' }));
  await rpcCall('slot/list', {}, { [RPC_ENV]: path.join(dir, 'rpc.json'), [TOKEN_ENV]: token });
  await until('the call on disk', () => holds(path.join(handlingDir(dir), `${process.pid}.json`), '"project":"light-one","what":"rpc slot/list"'));
});
