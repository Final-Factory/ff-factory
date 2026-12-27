/**
 * w11567 step 1b: whose each thing on a computer is, written beside it (machine/scopeLabel.ts). Nothing acts on a label yet; what is
 * checked here is that each is written, by whom, and that a take or a note by code that knows no label never leaves a wrong one.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { placeText } from '../machine/agentHost.ts';
import { readSlotState, releaseSlot, takeSlot } from '../machine/ffuSlots.ts';
import { SandboxPool } from '../machine/sandboxes.ts';
import { SandboxWorkers, workersNoted } from '../machine/sandboxWorkers.ts';
import { labelTempFolder, scopeOf, TEMP_LABEL } from '../machine/scopeLabel.ts';
import { sessionTempDir } from './cleanup.ts';
import { deps, world } from './ffuSlotsTestKit.ts';
import type { LaunchSpec } from './launch.ts';
import { removeTree } from './renameAway.ts';

const tmp = (t: TestContext) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'w11567l-'));
  t.after(() => removeTree(d));
  return d;
};
const json = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;

test('w11567: the scope is the project, or hub for the main daemon', () => {
  assert.equal(scopeOf({}), 'hub');
  assert.equal(scopeOf({ project: 'other' }), 'other');
});

test('w11567: an agent host is labelled in its place file, and one without a scope reads as before', () => {
  const spec = { cwd: '/w', sandbox: 'agent1' } as LaunchSpec;
  assert.deepEqual(JSON.parse(placeText(spec, 'other')), { ...JSON.parse(placeText(spec)), scope: 'other' });
  assert.equal('scope' in JSON.parse(placeText(spec)), false);
});

test('w11567: a temp folder is labelled once, never through a link its worker left, and only the worker\'s own', async (t) => {
  const root = tmp(t);
  const dir = sessionTempDir(root, 's1');
  const file = path.join(dir, TEMP_LABEL);
  fs.mkdirSync(dir);
  await labelTempFolder(dir, 's1', 'other');
  assert.deepEqual(json(file), { session: 's1', scope: 'other' });
  await labelTempFolder(dir, 's1', 'hub');
  assert.equal(json(file).scope, 'other', 'what is there stays');
  await labelTempFolder(root, 's1', 'hub');
  await labelTempFolder(undefined, 's1', 'hub');
  await labelTempFolder(sessionTempDir(root, 's2'), 's2', 'hub');
  assert.deepEqual(fs.readdirSync(root), ['ffa-s1'], 'no label in a shared temp folder, and no folder made for one');

  const target = path.join(root, 'outside.txt');
  fs.rmSync(file);
  try {
    fs.symlinkSync(target, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return t.diagnostic('no right to make links here');
    throw e;
  }
  await labelTempFolder(dir, 's1', 'hub');
  assert.equal(fs.existsSync(target), false);
});

test('w11567: a worker is noted with its daemon\'s scope; one noted from memory, or by nobody known, has none', (t) => {
  const root = tmp(t);
  const workers = (scope: string | undefined, remembered: string[] = []) =>
    new SandboxWorkers({
      ...(scope ? { scope: () => scope } : {}),
      places: () => ['a', 'b', 'c'].map((id) => ({ id, path: path.join(root, id) })),
      stranger: () => undefined,
      remembered: () => new Map(remembered.map((w) => [w, 1])),
      running: () => undefined,
      processIn: async () => undefined,
      hostDir: () => undefined,
      alive: () => false,
      changed() {},
      log() {},
    });
  for (const id of ['a', 'b', 'c']) fs.mkdirSync(path.join(root, id));
  const note = (sandbox: string, w: string) => json(path.join(root, '.ff-workers', sandbox, `${w}.json`));

  assert.equal(workers('other', ['old1']).ran('a', 's1'), undefined);
  assert.equal(note('a', 's1').scope, 'other');
  assert.equal('scope' in note('a', 'old1'), false);
  assert.equal(workers('hub').ran('b', 's1'), undefined);
  assert.deepEqual(workersNoted(path.join(root, 'b'))?.sort(), ['s1', 'unrecorded']);
  assert.equal('scope' in note('b', 'unrecorded'), false);
  // Code of the release before writes its note without one: not known, never the main daemon's.
  assert.equal(workers(undefined).ran('a', 's1'), undefined);
  assert.equal('scope' in note('a', 's1'), false);
});

test('w11567: an ffu slot is labelled for the session that took it; a take by code without labels leaves none that passes for its own', (t) => {
  const { root, remote } = world(t);
  const slot = () => readSlotState(root).slots.find((s) => s.id === 'slot1');
  const a = { ...deps(root, 'aaaa1111', { live: ['aaaa1111'], max: 1 }), scope: 'other' };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.deepEqual(slot()?.label, { session: 'aaaa1111', scope: 'other' });
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(slot()?.label, { session: 'aaaa1111', scope: 'other' }, 'whose build it holds is still known');
  assert.equal(takeSlot(deps(root, 'bbbb2222', { live: ['bbbb2222'], max: 1 }), { remote }), 'slot1');
  assert.equal(slot()?.label, undefined);
});

test('w11567: every sandbox in a daemon\'s list carries its scope from the next save, also one the other daemon listed before', async (t) => {
  const root = tmp(t);
  const stateFile = path.join(root, 'daemon', 'sandboxes.json');
  const sandboxes = path.join(root, 'sandboxes');
  const repoPath = path.join(root, 'repo');
  for (const d of [sandboxes, repoPath]) fs.mkdirSync(d);
  const pool = (scope: string | undefined) =>
    new SandboxPool(
      { repoPath, stateFile, scope, settings: { root: sandboxes, maxSandboxes: 9, maxAgentsPerSandbox: 1, maxAgents: 9, maxUnity: 1 }, activity: () => ({ busy: false, lastActivityMs: Date.now() }), onChange() {}, onEvent() {} } as unknown as ConstructorParameters<typeof SandboxPool>[0],
      { git: async (args: string[]) => ({ code: 0, stdout: args.includes('--git-common-dir') ? path.join(repoPath, '.git') : args.includes('symbolic-ref') ? 'main' : '', stderr: '' }), gitStatus: async () => ({ branch: 'main', dirty: 0, ahead: 0, behind: 0 }), findEditor: async () => undefined, now: () => Date.now(), unityProcesses: async () => [] } as unknown as ConstructorParameters<typeof SandboxPool>[1],
    );
  const adopt = async (p: SandboxPool, id: string) => {
    fs.mkdirSync(path.join(sandboxes, id));
    await p.adopt({ id, path: path.join(sandboxes, id), branch: 'main', base: 'origin/x', createdAt: new Date().toISOString() });
  };
  const scopes = () => Object.fromEntries((json(stateFile) as unknown as { id: string; scope?: string }[]).map((r) => [r.id, r.scope]));
  await adopt(pool(undefined), 'agent1');
  assert.deepEqual(scopes(), { agent1: undefined });
  await adopt(pool('hub'), 'agent2');
  assert.deepEqual(scopes(), { agent1: 'hub', agent2: 'hub' });
  await adopt(pool('final-factory'), 'agent3');
  assert.deepEqual(scopes(), { agent1: 'final-factory', agent2: 'final-factory', agent3: 'final-factory' });
  await adopt(pool(undefined), 'agent4');
  assert.equal(scopes().agent1, 'final-factory', 'the release before keeps what it does not know');
});
