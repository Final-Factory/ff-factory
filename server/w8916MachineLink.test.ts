import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { matchMachineToken, stagedKey } from './machineTokens.ts';
import { shellSafeRoot, workerToolsRemote, workerUpdateRemote } from './opsWorker.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const COMMIT = 'a'.repeat(40);

test('w8916: a machine credential matches only a hash the tokens file itself holds under that name', () => {
  const token = `ffm_beast_${'A'.repeat(43)}`;
  const staged = `ffm_m3_${'B'.repeat(43)}`;
  const file = JSON.parse(JSON.stringify({ beast: sha(token), [stagedKey('m3')]: sha(staged) })) as Record<string, string>;
  assert.deepEqual(matchMachineToken(file, 'beast', token), { hash: sha(token), staged: false });
  assert.deepEqual(matchMachineToken(file, 'm3', staged), { hash: sha(staged), staged: true });
  assert.equal(matchMachineToken(file, 'beast', staged), undefined);
  assert.equal(matchMachineToken(file, 'gone', token), undefined);
  // A name every object answers for by inheritance is no key of the file: no match, and nothing thrown.
  for (const id of ['constructor', 'valueof', 'tostring', 'hasownproperty'])
    assert.doesNotThrow(() => assert.equal(matchMachineToken(file, id, `ffm_${id}_${'C'.repeat(43)}`), undefined), id);
  // A value that is not a hash (a damaged file) matches nothing either.
  assert.equal(matchMachineToken({ beast: 'not-a-hash' }, 'beast', token), undefined);
});

test('w8916: the installer command takes only a plain root folder', () => {
  for (const root of ['C:\\ffw', 'D:\\work\\ffw', '/Users/ben/ffw', '/home/fff/ffw-2', 'F:/ffw']) {
    assert.ok(shellSafeRoot(root), root);
    assert.match(workerToolsRemote({ root, platform: root.includes(':') ? 'win32' : 'darwin' }, COMMIT), /ffw/);
  }
  for (const root of ['C:\\ffw; calc', 'C:\\ffw & calc', '/home/fff/ffw$(id)', '/home/fff/ffw`id`', '/home/fff/ffw|id', 'C:\\ffw" x', "/home/fff/ffw' x", 'C:\\Program Files\\ffw', '/home/fff/ffw\nid', '', undefined as unknown as string]) {
    assert.equal(shellSafeRoot(root), false, String(root));
    for (const platform of ['win32', 'linux']) {
      assert.throws(() => workerToolsRemote({ root, platform }, COMMIT), /root folder/, `${platform} tools ${String(root)}`);
      assert.throws(() => workerUpdateRemote({ root, platform }, COMMIT), /root folder/, `${platform} update ${String(root)}`);
    }
  }
});
