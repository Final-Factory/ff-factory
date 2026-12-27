import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { guardSocket, isBlocking } from './socketGuard.ts';

const linux = process.platform === 'linux';

test('w10825: a socket that became blocking is put back before the write, so a stopped reader holds nothing', { skip: !linux }, async () => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // The reader is another process that never reads, ended after 3 s: an unguarded write would wait here for that long.
  const reader = spawn(process.execPath, ['-e', `require('net').connect(${(server.address() as net.AddressInfo).port}, '127.0.0.1').pause(); setTimeout(() => process.exit(), 3000)`], { stdio: 'ignore' });
  const [socket] = (await once(server, 'connection')) as [net.Socket];
  try {
    socket.on('error', () => undefined);
    const lines: string[] = [];
    guardSocket(socket, 'the /ws socket of test', (l) => lines.push(l));
    const fd = (socket as unknown as { _handle: { fd: number } })._handle.fd;
    assert.equal(isBlocking(fd), false);
    socket.write('x');
    assert.deepEqual(lines, [], 'a healthy socket is not logged');
    // A child's stdio is made blocking, and the flag is the shared socket's.
    await once(spawn('/bin/true', [], { stdio: ['ignore', fd, 'ignore'] }), 'close');
    assert.equal(isBlocking(fd), true, 'the fault is there');
    const t0 = performance.now();
    socket.write(Buffer.alloc(32 * 1024 * 1024));
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `the write came back in ${Math.round(ms)} ms`);
    assert.equal(isBlocking(fd), false);
    assert.ok(socket.writableLength > 0, 'the rest is queued in Node');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /the \/ws socket of test .*made non-blocking again, time 1/);
  } finally {
    reader.kill('SIGKILL');
    socket.destroy();
    server.close();
  }
});

test('w10825: a stream with no descriptor, or another platform, writes as before', () => {
  const s = new PassThrough();
  guardSocket(s, 'x', assert.fail, 'linux');
  s.write('a');
  const other = new PassThrough();
  const { write } = other;
  guardSocket(other, 'x', assert.fail, 'win32');
  assert.equal(other.write, write);
  assert.equal(String(s.read()), 'a');
});
