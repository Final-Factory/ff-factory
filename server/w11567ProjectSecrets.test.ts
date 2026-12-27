// w11567 step 3e: the values masked and the key of the daemon's calls, per project in one process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DaemonRpc, RpcKeys, RPC_ENV, TOKEN_ENV, loadRpcKey, rpcCall } from '../machine/daemonRpc.ts';
import { inProject, projectNow, type ProjectRun } from './projectRun.ts';
import { addSecretValues, knownSecretValues, redactSecrets, registerSecretValues } from './secrets.ts';
import { tmpDir } from './testTmp.ts';

const refusedRead = () => {
  throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
};

test('one project\'s values never push out another\'s, and every text is masked by all of them', () => {
  const a: ProjectRun = {};
  const b: ProjectRun = {};
  inProject(a, () => addSecretValues(['value-of-a-0001']));
  assert.equal(inProject(b, () => addSecretValues(['value-of-a-0001'])), 0, 'known already: nothing to scan for again');
  inProject(b, () => addSecretValues(Array.from({ length: 2100 }, (_, i) => `value-of-b-${String(i).padStart(5, '0')}`)));
  assert.equal(knownSecretValues().length, 2001);
  inProject(b, () => assert.doesNotMatch(redactSecrets('x value-of-a-0001 y'), /value-of-a/));
  inProject(a, () => assert.doesNotMatch(redactSecrets('x value-of-b-00003 y'), /value-of-b/));
  inProject(b, () => registerSecretValues([]));
  assert.deepEqual(knownSecretValues(), ['value-of-a-0001'], 'a list replaced is the project\'s own');
  inProject(a, () => registerSecretValues([]));
});

test('a key that is there and cannot be read is never replaced; a missing or cut one is made', (t) => {
  const dir = tmpDir('w11567-key-', t);
  const file = path.join(dir, 'secrets', 'daemon-rpc.key');
  const key = loadRpcKey(file);
  assert.throws(() => loadRpcKey(file, refusedRead), /EACCES/);
  assert.deepEqual(loadRpcKey(file), key);
  fs.writeFileSync(file, 'cut');
  assert.equal(loadRpcKey(file).length, 32);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['daemon-rpc.key']);
});

test('a call is its own project\'s, by the key its token was signed with; a project without a key takes nothing down', async (t) => {
  const dir = tmpDir('w11567-keys-', t);
  const [a, b, c, d]: ProjectRun[] = [{ token: 'a' }, { token: 'b' }, { token: 'c' }, { token: 'd' }];
  const keys = new RpcKeys();
  keys.load(a, path.join(dir, 'a.key'));
  keys.load(b, path.join(dir, 'b.key'));
  assert.throws(() => keys.load(c, path.join(dir, 'c.key'), refusedRead), /EACCES/);
  fs.copyFileSync(path.join(dir, 'a.key'), path.join(dir, 'd.key'));
  assert.throws(() => keys.load(d, path.join(dir, 'd.key')), /another project's key/);

  const infoFile = path.join(dir, 'rpc.json');
  const rpc = new DaemonRpc({ key: keys, infoFile, handlers: { 'who/asks': async (caller) => (await null, { session: caller.session, login: projectNow().token }) } });
  await rpc.start();
  t.after(() => rpc.close());
  const ask = (token: string | undefined) => rpcCall('who/asks', {}, { [RPC_ENV]: infoFile, [TOKEN_ENV]: token });
  const tokenOf = (p: ProjectRun) => inProject(p, () => keys.token({ session: 'same' }));
  const [ta, tb] = [tokenOf(a), tokenOf(b)];
  assert.notEqual(ta, tb, 'one session name in two projects is two callers');
  const got = await Promise.all([ask(ta), ask(tb)]);
  assert.deepEqual(got.map((g) => [g.session, g.login]), [['same', 'a'], ['same', 'b']]);
  assert.equal(tokenOf(c), undefined);
  assert.equal(tokenOf(d), undefined);
  await assert.rejects(ask('v1.e30.forged'), /no valid/);
});
