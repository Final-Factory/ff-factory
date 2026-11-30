import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_NODE, pinnedPosixNode, posixDaemonNodeExe } from './agentNode.ts';
import { toolCommands } from '../machine/baseline.ts';

const isWin = process.platform === 'win32';

test('w7004: the Mac and Linux pinned node is the file tools.sh places, <root>/daemon/node-<version>/bin/node', () => {
  assert.equal(posixDaemonNodeExe('/Users/x/ffw'), `/Users/x/ffw/daemon/node-${AGENT_NODE.version}/bin/node`);
});

test('w7004: pinnedPosixNode takes the placed node only when it answers the pinned version, and says why not', () => {
  const root = '/w';
  const exe = posixDaemonNodeExe(root);
  const ask = (d: Parameters<typeof pinnedPosixNode>[1], r: string | undefined = root) => {
    let why = '';
    const got = pinnedPosixNode(r, { ...d, why: (w) => (why = w) });
    return { got, why };
  };
  const ran: string[] = [];
  const v = (answer: string | undefined) => (e: string) => (ran.push(e), answer);
  assert.deepEqual(ask({ platform: 'darwin', exists: (p) => p === exe, version: v(AGENT_NODE.version) }), { got: exe, why: '' });
  assert.deepEqual(ran, [exe], 'it runs only that file');
  assert.equal(ask({ platform: 'linux', exists: () => true, version: v('v24.21.0') }).got, undefined);
  assert.match(ask({ platform: 'linux', exists: () => true, version: v('v24.21.0') }).why, /answers v24\.21\.0, not the pinned v24\.22\.1/);
  assert.match(ask({ platform: 'darwin', exists: () => true, version: v(undefined) }).why, /did not run/);
  assert.match(ask({ platform: 'darwin', exists: () => false, version: v(AGENT_NODE.version) }).why, /^no file at /);
  assert.match(ask({ platform: 'darwin', exists: () => true, version: v(AGENT_NODE.version) }, '').why, /no worker root/);
  ran.length = 0;
  assert.equal(ask({ platform: 'win32', exists: () => true, version: v(AGENT_NODE.version) }).got, undefined, 'Windows keeps tools\\node');
  assert.deepEqual(ran, [], 'nothing is run on Windows');
});

test('w7004: the drift check reads the node the daemon put on a Mac\'s agents\' PATH, else PATH\'s node as before', () => {
  const node = posixDaemonNodeExe('/Users/x/ffw');
  const o = { root: '/Users/x/ffw', appDir: '/Users/x/ffw/daemon', claude: 'claude', platform: 'darwin' as const, env: {}, exists: () => false };
  assert.deepEqual(toolCommands({ ...o, node }).agentNode, [node, ['--version']]);
  assert.deepEqual(toolCommands({ ...o, node: null }).agentNode, ['node', ['--version']]);
  assert.deepEqual(toolCommands(o).agentNode, ['node', ['--version']], 'a caller that passes no decision gets the old read');
  // Windows: its own tools\node, never the POSIX one.
  assert.equal(toolCommands({ ...o, platform: 'win32', root: 'F:/ffw', node, exists: () => false }).agentNode[0], 'node');
});

test('w7004: a real placed node file that answers the pin is taken, one that answers another version is not', { skip: isWin && 'a fake node is a shell script: Mac and Linux' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'posixnode-'));
  const exe = posixDaemonNodeExe(root);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, `#!/bin/sh\necho ${AGENT_NODE.version}\n`, { mode: 0o755 });
  assert.equal(pinnedPosixNode(root), exe);
  fs.writeFileSync(exe, '#!/bin/sh\necho v26.5.0\n', { mode: 0o755 });
  assert.equal(pinnedPosixNode(root), undefined);
  fs.writeFileSync(exe, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  assert.equal(pinnedPosixNode(root), undefined);
});
