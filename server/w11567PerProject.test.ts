/** w11567 step 4: what one project's daemon sets in a module is not another's in the same process, nor is its fence on a shared thread. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { helperFlagsFor, HELPERS_PENDING } from '../machine/baseline.ts';
import { comparedKept, keepComparedIn, rememberCompared } from '../machine/comparedWithTrunk.ts';
import { trustedGh, useDaemonGh } from '../machine/evidenceGate.ts';
import { ancestorsKept, keepAncestorsIn, onGithub } from '../machine/onGithub.ts';
import { bootAnchorWarningNow, bootedAtMs, initBootAnchor, resetBootAnchor } from '../machine/pids.ts';
import { onPortalRedirect, portalFetch } from '../machine/portalPin.ts';
import { daemonGit, daemonGitBusy } from '../machine/storeLock.ts';
import { checkLane, laneFence } from './checkLane.ts';
import { daemonGitOwner, markDaemonGit } from './gitTree.ts';
import { inProject, projectNow, type ProjectRun } from './projectRun.ts';
import { gitLauncherNow } from './safeGit.ts';
import { tmpDir } from './testTmp.ts';
import { WriteLane } from './writeLane.ts';

const [a, b]: ProjectRun[] = [{ name: 'a' }, { name: 'b' }];
const each = <T>(work: (name: string) => T): T[] => [a, b].map((p) => inProject(p, () => work(p.name!)));

test("the pinned gh, the git mark and the portal's redirect check are each project's own; other work has none of them", async () => {
  each((name) => {
    useDaemonGh(`/${name}/gh`);
    markDaemonGit(`mark-${name}`);
  });
  assert.deepEqual(each(() => [trustedGh('/r', '/app'), daemonGitOwner()]), [['/a/gh', 'mark-a'], ['/b/gh', 'mark-b']]);
  assert.equal(daemonGitOwner(), undefined);
  assert.ok(!['/a/gh', '/b/gh'].includes(trustedGh('/r', '/app')));

  // b follows any redirect, and set its rule last; a refuses hosts it does not know.
  inProject(a, () => onPortalRedirect(() => false));
  inProject(b, () => onPortalRedirect(() => true));
  const moved = (async (url: string) => (String(url).startsWith('https://one.test') ? new Response(null, { status: 302, headers: { location: 'https://two.test/x' } }) : new Response('there'))) as typeof fetch;
  const [fromA, fromB] = await Promise.all(each(() => portalFetch('https://one.test/x', {}, { fetch: moved }).then((r) => r.text(), () => 'refused')));
  assert.deepEqual([fromA, fromB], ['refused', 'there']);
});

test("what GitHub and a comparison answered is written in the asking project's own file", async () => {
  const dir = tmpDir('ff-per-project-');
  each((name) => {
    keepAncestorsIn(path.join(dir, `${name}-github`));
    keepComparedIn(path.join(dir, `${name}-compared`));
  });
  const sha = { a: 'a'.repeat(40), b: 'b'.repeat(40) } as Record<string, string>;
  await Promise.all(each(async (name) => {
    rememberCompared(sha[name], 'digest', true);
    await onGithub(async () => ({ status: 200, body: [] }), 'o/r', sha[name], new Map(), []);
  }));
  await Promise.all([ancestorsKept(), comparedKept()]);
  for (const [own, other] of [['a', 'b'], ['b', 'a']]) for (const f of ['github', 'compared']) {
    const text = fs.readFileSync(path.join(dir, `${own}-${f}`), 'utf8');
    assert.ok(text.includes(sha[own]) && !text.includes(sha[other]), `${own}-${f}: ${text}`);
  }
});

test("a hello carries its own root's install flags, never another project's read", async () => {
  const slow = () => new Promise<never>(() => {});
  assert.deepEqual(await inProject(a, () => helperFlagsFor(async () => ({ 'install.x': 'a' }), 1000)), { 'install.x': 'a' });
  assert.deepEqual(await inProject(b, () => helperFlagsFor(slow, 1)), HELPERS_PENDING, 'its own read has not finished: not a\'s answer');
  assert.deepEqual(await inProject(a, () => helperFlagsFor(slow, 1)), { 'install.x': 'a' });
});

test('a shared thread works in the fence of the project that asked, and in none for one without, also for a write that waited', async (t) => {
  const dir = tmpDir('ff-lane-fence-');
  const file = path.join(dir, 'thread.mjs');
  const at = (f: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, f)).href);
  const fence = `const fence = () => gitLauncherNow()?.refuse ?? 'none'`;
  fs.writeFileSync(file, `
const { serveChecks } = await import(${at('checkLane.ts')});
const { fenceThread } = await import(${at('fenceGuard.ts')});
const { gitLauncherNow } = await import(${at('safeGit.ts')});
${fence};
serveChecks({ fence, write: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); return fence(); } }, fenceThread);
`);
  laneFence(gitLauncherNow);
  t.after(() => laneFence(undefined));
  const fenced: ProjectRun = { gitLauncher: () => ({ refuse: "a's fence" }) };
  const lane = checkLane<{ fence: () => string }>(pathToFileURL(file), 'the test thread', 'w11567');
  t.after(() => lane.stopForTests());
  const ask = (p: ProjectRun) => inProject(p, () => lane.ask('fence'));
  assert.deepEqual([await ask(fenced), await ask(b), await ask(fenced)], ["a's fence", 'none', "a's fence"]);

  const writes = new WriteLane(pathToFileURL(file));
  t.after(() => writes.stopForTests());
  writes.offLoop();
  const write = (p: ProjectRun, name: string) => inProject(p, () => writes.write(path.join(dir, name), 'x')) as Promise<unknown>;
  assert.deepEqual(await Promise.all([write(fenced, '1'), write({}, '2'), write(fenced, '3'), write({}, '4')]), ["a's fence", 'none', "a's fence", 'none']);
  assert.equal(projectNow().gitLauncher, undefined);
});

test('w11567 step 5: boot anchor and daemonGitBusy stay separate per project in one process', async (t) => {
  const dir = tmpDir('ff-per-project-step5-', t);
  const fileA = path.join(dir, 'a', 'boot-anchor.json');
  const fileB = path.join(dir, 'b', 'boot-anchor.json');
  const tA = Date.parse('2027-01-01T00:00:00Z');
  const tB = Date.parse('2027-01-02T00:00:00Z');
  inProject(a, () => initBootAnchor(fileA, tA + 60_000, 60));
  inProject(b, () => initBootAnchor(fileB, tB + 60_000, 60));
  t.after(() => {
    inProject(a, () => resetBootAnchor());
    inProject(b, () => resetBootAnchor());
  });
  assert.equal(inProject(a, () => bootedAtMs(tA + 120_000, 120)), tA);
  assert.equal(inProject(b, () => bootedAtMs(tB + 120_000, 120)), tB);
  assert.equal(inProject(a, () => bootAnchorWarningNow()), undefined);
  assert.equal(inProject(b, () => bootAnchorWarningNow()), undefined);

  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const running = inProject(a, () => daemonGit(held));
  assert.equal(inProject(a, () => daemonGitBusy()), true);
  assert.equal(inProject(b, () => daemonGitBusy()), false);
  release();
  await running;
});
