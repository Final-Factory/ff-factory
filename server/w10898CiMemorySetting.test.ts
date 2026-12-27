import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ciMemoryFile, liveCiMemory, writeCiMemory } from '../machine/ciMemory.ts';
import { ciMemoryArg, ciMemoryLine, ciMemoryMarks, ciMemoryOf } from '../shared/ciMemorySetting.ts';
import os from 'node:os';
import path from 'node:path';
import { LOTH, twoComputers, until } from './orchestratorsTestKit.ts';

const entry = (marks: string) => ({ marks, why: 'a try', by: 'x', at: '2026-12-24T10:00:00.000Z' });

test('w10898: marks are two numbers in order with room between them, or off; anything else is refused', () => {
  assert.deepEqual(ciMemoryMarks('8/12'), { pauseBelowAvailGB: 8, resumeAtAvailGB: 12 });
  assert.equal(ciMemoryMarks('off'), null);
  assert.equal(ciMemoryArg(' 8 / 12 '), '8/12');
  assert.equal(ciMemoryArg('Default'), 'default');
  for (const bad of ['', 'on', 8, '12/8', '8/9', '5/12', '8/500', '8/12/16', '-8/12']) assert.throws(() => ciMemoryArg(bad), /takes <pause below>/, String(bad));
});

test('w10898: with no entry biscuit has 8/12 and every other computer none; an entry wins, a broken one does not', () => {
  assert.deepEqual([ciMemoryOf({ id: 'biscuit' }), ciMemoryOf({ id: 'm3' })], ['8/12', 'off']);
  assert.equal(ciMemoryOf({ id: 'biscuit', ciMemory: entry('off') }), 'off');
  assert.equal(ciMemoryOf({ id: 'm3', ciMemory: entry('nonsense') }), 'off');
});

test('w10898: the daemon keeps the marks for a restart; no file or a broken one is the default', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-memory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual([liveCiMemory(root, 'biscuit'), liveCiMemory(root, 'm3'), liveCiMemory(undefined, 'biscuit')], ['8/12', 'off', '8/12']);
  writeCiMemory(root, '7/10');
  assert.equal(liveCiMemory(root, 'biscuit'), '7/10');
  fs.writeFileSync(ciMemoryFile(root), '{"marks":"1/2"}');
  assert.equal(liveCiMemory(root, 'biscuit'), '8/12');
});

test('w10898: the read-back names the marks set and in use, also for an offline or an older daemon', () => {
  assert.match(ciMemoryLine({ id: 'biscuit', online: true }, '8/12'), /8\/12 \(default\); in use there: 8\/12$/);
  assert.match(ciMemoryLine({ id: 'biscuit', online: true, ciMemory: entry('7/10') }, '8/12'), /7\/10 set by x .*in use there: 8\/12 \(DIFFERS/);
  assert.match(ciMemoryLine({ id: 'biscuit', online: true }, undefined), /older than this setting and keeps 8\/12/);
  assert.match(ciMemoryLine({ id: 'm3', online: false }, undefined), /offline/);
});

test('w10898: machine_settings ciMemoryGB: needs why, reaches the running daemon and one that was offline, default undoes', async (t) => {
  const env = await twoComputers(t);
  const orch = env.chat(LOTH).info;
  const call = (args: Record<string, unknown>) => env.call(orch, 'machine_settings', args);
  const root = env.pc.repos.root;
  const daemon = env.pc.daemon as unknown as { cfg: { root?: string }; ws?: { terminate(): void } };
  daemon.cfg.root = root;
  for (const bad of [{ value: '8/12' }, { value: '12/8', why: 'x' }, { value: 'on', why: 'x' }]) assert.equal((await call({ machine: 'pc', setting: 'ciMemoryGB', ...bad })).isError, true, JSON.stringify(bad));
  const set = await call({ machine: 'pc', setting: 'ciMemoryGB', value: '8/12', why: 'CI there runs short of memory' });
  assert.ok(!set.isError, set.text);
  assert.match(set.text, /8\/12 set by Lothsahn's orchestrator/);
  assert.equal(env.store.machines.get('beast')!.ciMemory, undefined);
  await until('the running daemon to keep the marks', () => liveCiMemory(root, 'pc') === '8/12');
  assert.match((await env.call(orch, 'list_machines', {})).text, /Memory marks for builds beside a CI job.*8\/12 set by/);
  daemon.ws!.terminate();
  await until('pc offline', () => !env.machines.isOnline('pc'));
  assert.match((await call({ machine: 'pc', setting: 'ciMemoryGB', value: '9/14', why: 'while it is offline' })).text, /its daemon is offline/i);
  await until('the daemon to link again and take the marks', () => liveCiMemory(root, 'pc') === '9/14', 30_000);
  assert.ok(!(await call({ machine: 'pc', setting: 'ciMemoryGB', value: 'default', why: 'done' })).isError);
  assert.equal(env.store.machines.get('pc')!.ciMemory, undefined);
  await until('the default there too', () => liveCiMemory(root, 'pc') === 'off');
});
