import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DEVICES, Policy, loadPolicy, parseHujson } from './tailnetPolicy.ts';

const DIR = path.resolve(import.meta.dirname, '..', 'deploy', 'tailnet');
const policy = loadPolicy(path.join(DIR, 'policy.hujson'));
const stageA = loadPolicy(path.join(DIR, 'stage-a-tags.hujson'));

test('HuJSON: comments (not inside strings) and trailing commas', () => {
  assert.deepEqual(parseHujson('{ // c\n "a": "x//y", /* b */ "b": [1, 2,],\n}'), { a: 'x//y', b: [1, 2] });
});

test('w7721 policy: every test and sshTest line passes against its own grants', () => {
  assert.deepEqual(policy.runTests(), []);
  assert.ok(policy.p.tests.length >= 20 && policy.p.sshTests.length >= 4);
});

test('w7721 stage A: every test passes, and the tags it adds take nothing away', () => {
  assert.deepEqual(stageA.runTests(), []);
  // a tagged worker reaches what a member device reached: everything, everywhere
  for (const [name] of Object.entries(DEVICES).filter(([, d]) => d.tags.includes('tag:fff-worker'))) {
    assert.ok(stageA.allows({ tags: ['tag:fff-worker'] }, undefined, name, 'udp', 12345), name);
    assert.ok(stageA.allows({ tags: [], user: 'ben@REPLACE' }, undefined, name, 'tcp', 3389), name);
  }
});

test('w7721: every tag is owned and every host a test names is defined', () => {
  assert.deepEqual(policy.undefinedNames(), []);
  assert.deepEqual(stageA.undefinedNames(), []);
  for (const h of Object.keys(DEVICES)) assert.ok(policy.p.hosts[h], h);
});

test('w7721: the only logins are the REPLACE placeholders (the repo is public)', () => {
  for (const p of [policy, stageA]) {
    const logins = [...new Set(JSON.stringify(p.p).match(/[a-z0-9._-]+@[a-zA-Z0-9.-]+/g) ?? [])];
    assert.deepEqual(logins.filter((l) => !l.endsWith('@REPLACE')), []);
  }
});

test('w7721: what the least-access policy closes', () => {
  const worker = { tags: ['tag:fff-worker'] };
  const portal = { tags: ['tag:fff-portal'] };
  // workers no longer reach people's devices, nor each other outside the game, ffu and ssh ports
  assert.equal(policy.allows(worker, undefined, 'ben-laptop', 'tcp', 22), false);
  assert.equal(policy.allows(worker, undefined, 'm5', 'tcp', 5900), false);
  assert.equal(policy.allows(worker, undefined, 'beast', 'tcp', 3389), false);
  // the portal reaches the workers on 22 only
  assert.equal(policy.allows(portal, undefined, 'beast', 'tcp', 22), true);
  assert.equal(policy.allows(portal, undefined, 'beast', 'tcp', 8891), false);
  // the same lines in stage A were open
  assert.equal(stageA.allows(worker, undefined, 'ben-laptop', 'tcp', 22), true);
  // w7727's review: ping between workers (the nightly's remote peer), and the railgun audit's 7863, stay open
  assert.equal(policy.allows(worker, undefined, 'm5', 'icmp', 0), true);
  assert.equal(policy.allows(worker, undefined, 'm3', 'tcp', 7863), true);
  assert.equal(policy.allows(portal, undefined, 'm5', 'icmp', 0), false);
  // Cassidy's PC, a Lens worker: Lens on beast only, never Light Tree or the portal
  const scout = { tags: ['tag:fff-instance-worker'] };
  assert.equal(policy.allows(scout, undefined, 'beast', 'tcp', 8892), true);
  assert.equal(policy.allows(scout, undefined, 'beast', 'tcp', 8891), false);
  assert.equal(policy.allows(scout, undefined, 'fff', 'tcp', 443), false);
  // w7733's review: beast's 443 is the main portal's rollback host, not Lens: closed to Cassidy and her PC
  assert.equal(policy.allows(scout, undefined, 'beast', 'tcp', 443), false);
  assert.equal(policy.allows({ tags: [], user: 'cassidy@REPLACE' }, undefined, 'beast', 'tcp', 443), false);
  // w7731's review: the desks reach the workers but not Cassidy's PC; the owners' own devices still do
  const desk = { tags: ['tag:fff-worker', 'tag:fff-desk'] };
  assert.equal(policy.allows(desk, undefined, 'beast', 'tcp', 3389), true);
  assert.equal(policy.allows(desk, undefined, 'cassidy-pc', 'tcp', 3389), false);
  assert.equal(policy.allows({ tags: [], user: 'lothsahn@REPLACE' }, undefined, 'cassidy-pc', 'tcp', 3389), true);
  // stage A: a tagged Lens worker keeps its member reach, ping included
  assert.equal(stageA.allows(scout, undefined, 'm5', 'icmp', 0), true);
  assert.equal(stageA.allows({ tags: [], user: 'ben@REPLACE' }, undefined, 'cassidy-pc', 'tcp', 3389), true);
  // a failing line is reported
  const broken = new Policy({ ...policy.p, grants: policy.p.grants.slice(1) });
  assert.ok(broken.runTests().includes('tag:fff-worker should reach fff:443'));
});
