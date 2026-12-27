import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon, type Probes } from '../machine/daemon.ts';
import { lowFenceWanted, type LowEditorFence } from '../machine/unity.ts';

/**
 * w6085 (item 6 of the w5838 reviews): every start of a Low claude or a Low editor runs `LowCopies.check` first and starts
 * what it answers, never the path it was handed. Every agent's spawn takes its spec from runSpec (daemon.ts: the hosted
 * spec and buildOptions), and every sandbox editor's start asks the pool's fence getter, `() => this.editorFence()`
 * (unity.ts `this.fence?.()` in start), so these two are the points before each spawn.
 * The daemon reaches the check through lowCheck, which needs a worker root (`cfg.root`, w6314's shared-writes mark), so it
 * is given one.
 */

const PROBES: Probes = {
  stats: async () => ({}) as Awaited<ReturnType<Probes['stats']>>,
  usage: async () => ({ account: { email: 'someone@example.com', plan: 'Claude Max' }, reply: { subscription_type: 'max', rate_limits_available: false } }) as Awaited<ReturnType<Probes['usage']>>,
};

type Inside = {
  low?: { claude: string; editor?: LowEditorFence };
  lowCopies?: { check(copy: string): string | undefined };
  fence: { allowsSandboxRun(): boolean };
  runSpec(info: { id: string }, spec: Record<string, unknown>): { claudeExecutable?: string };
  editorFence(): LowEditorFence | undefined;
  shutdown(): void;
};

function daemon(t: { after: (f: () => void) => void }, answer: (copy: string) => string | undefined) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6085-'));
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'mx', token: 't', repoPath: root, appDir: root, root, tempDir: path.join(root, 'tmp'), maxEventsFile: null }, () => {
    throw new Error('no sessions here');
  }, PROBES) as unknown as Inside;
  t.after(() => {
    d.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const checked: string[] = [];
  d.lowCopies = { check: (copy) => (checked.push(copy), answer(copy)) };
  d.fence.allowsSandboxRun = () => true;
  return { d, checked };
}

test('w6085: runSpec checks the Low claude before every sandbox run and runs what the check answers', (t) => {
  const { d, checked } = daemon(t, (c) => c.replace('claude-1-2.exe', 'claude-1-2-1.exe'));
  d.low = { claude: 'X:/ffw/tools/low/claude-1-2.exe' };
  const spec = d.runSpec({ id: 's1' }, { sandbox: 'slot1', env: {}, prompt: 'p' });
  assert.deepEqual(checked, ['X:/ffw/tools/low/claude-1-2.exe']);
  assert.equal(spec.claudeExecutable, 'X:/ffw/tools/low/claude-1-2-1.exe', 'the copy made again, not the one handed in');
  d.runSpec({ id: 's2' }, { sandbox: 'slot1', env: {}, prompt: 'p' });
  assert.equal(checked.length, 2, 'checked again before the next run');
  assert.equal(checked[1], 'X:/ffw/tools/low/claude-1-2-1.exe');
  // A run that is not a sandbox agent's starts no Low copy, so nothing is checked.
  d.runSpec({ id: 's3' }, { env: {}, prompt: 'p' });
  assert.equal(checked.length, 2);
});

test('w6085: a Low claude that cannot be checked or made again holds the run, never starts it', (t) => {
  const { d } = daemon(t, () => undefined);
  d.low = { claude: 'X:/ffw/tools/low/claude-1-2.exe' };
  assert.throws(() => d.runSpec({ id: 's1' }, { sandbox: 'slot1', env: {}, prompt: 'p' }), /could not be checked or made again; sandbox runs are held/);
});

test('w6085: editorFence checks the Low node launcher before each editor start; one that fails holds that editor (w11732), never unfenced or the replaced program', (t) => {
  let ok = true;
  const { d, checked } = daemon(t, (c) => (ok ? `${c}-again` : undefined));
  // The Low node launcher is Windows' editor fence; macOS and Linux take their own (daemon.ts editorFence), so the
  // test runs it as Windows does on every CI runner.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const editor: LowEditorFence = { launcher: 'X:/ffw/tools/low/node-1-2.exe', unityDir: 'X:/ffw/tools/unity-low', licensingIpc: 'ipc', env: {} };
  d.low = { claude: 'X:/ffw/tools/low/claude-1-2.exe', editor };
  assert.equal(d.editorFence()?.launcher, 'X:/ffw/tools/low/node-1-2.exe-again');
  assert.deepEqual(checked, ['X:/ffw/tools/low/node-1-2.exe']);
  ok = false;
  assert.throws(() => d.editorFence(), /could not be checked or made again; sandbox editors are held/);
  assert.equal(checked.length, 2, 'checked at every start, not once');
  // The pool asks the getter at each start, never a value taken once (daemon.ts realPoolDeps; unity.ts start).
  const daemonSrc = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8');
  assert.match(daemonSrc, /realPoolDeps\([^;]*\(sandbox\) => this\.editorFence\(sandbox\)/);
  const unitySrc = fs.readFileSync(new URL('../machine/unity.ts', import.meta.url), 'utf8');
  const start = unitySrc.indexOf('const wanted = this.fence?.();');
  assert.ok(start > 0 && start < unitySrc.indexOf('fencedEditorBin(bin, fence.unityDir', start), 'the start asks the fence just before it starts the editor');
});

test('w11732: a Windows editor is held while the fence it should start in is failed, being made or without a launcher; off on purpose starts it', async (t) => {
  const { d } = daemon(t, (c) => c);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const inside = d as unknown as {
    cfg: { editorFence?: boolean };
    low?: { claude: string; editorHeld?: string };
    fence: object;
    lowMakeAsync(f: string): Promise<string | undefined>;
    bareProbeAsync(): Promise<{ ok: boolean; why?: string }>;
    lowEditors(junctions: boolean, root: string, exec: unknown, say: () => void): Promise<{ editorHeld?: string }>;
  };
  const gate = (state: string, why?: string) => Object.defineProperty(inside.fence, 'state', { configurable: true, value: { state, why } });
  gate('failed', 'no Low claude copy');
  assert.throws(() => d.editorFence(), /the worker fence failed \(no Low claude copy\); sandbox editors are held/);
  gate('setting_up');
  assert.throws(() => d.editorFence(), /still being set up.*sandbox editors are held/);

  const setup = (junctions = true) => inside.lowEditors(junctions, 'X:/ffw', undefined, () => undefined);
  inside.lowMakeAsync = async () => undefined;
  assert.match((await setup()).editorHeld!, /no Low copy of node/);
  inside.lowMakeAsync = async () => 'X:/node.exe';
  inside.bareProbeAsync = async () => ({ ok: false, why: 'exit 5' });
  assert.match((await setup()).editorHeld!, /could not run \(exit 5\)/);
  assert.match((await setup(false)).editorHeld!, /no Unity install had a junction/);
  gate('on');
  inside.low = { claude: 'X:/claude.exe', ...(await setup()) };
  assert.throws(() => d.editorFence(), /exit 5.*sandbox editors are held.*editor_fence false/);

  inside.cfg.editorFence = false;
  assert.deepEqual(await setup(), {});
  for (const s of ['on', 'failed', 'setting_up']) {
    gate(s);
    assert.equal(d.editorFence(), undefined, `the off switch, with the fence ${s}`);
  }
  delete inside.cfg.editorFence;
  inside.low = undefined;
  gate('off');
  assert.equal(d.editorFence(), undefined, 'no worker fence on this computer: as before');
});

test('w11732: a held editor counts as a Low one where the git packages are made ready, and does not throw there', () => {
  assert.equal(lowFenceWanted(() => { throw new Error('held'); }), true);
  assert.equal(lowFenceWanted(() => undefined), false);
  assert.equal(lowFenceWanted(undefined), false);
});
