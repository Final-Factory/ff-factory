/**
 * The read log's macOS administrator step (w7024, scripts/worker/readLogDaemon.ts): the script sudo runs as root, checked
 * here without root: it parses, carries the helper's source byte for byte, never puts the source on a command line, and
 * refuses to run as anyone but root. The root run itself is the person's (the installer's one administrator prompt).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { macReadLogCommand, macReadLogScript, macReadLogSource, runMacReadLogStep } from './readLogDaemon.ts';
import { MAC_READ_LOG_DIR, MAC_READ_LOG_SOCKET } from '../../machine/readLogNames.ts';
import { READ_LOG_SOCKET_RULES, seatbeltProfile } from '../../server/workerFence.ts';

const posix = process.platform !== 'win32';

test('w7024: the root step parses, and its heredoc is the helper source byte for byte', { skip: !posix && 'needs /bin/sh' }, () => {
  const src = macReadLogSource();
  const script = macReadLogScript(501, 'com.fffactory.daemon', src);
  assert.equal(spawnSync('/bin/sh', ['-n'], { input: script }).status, 0, 'sh -n');
  const body = script.split("<<'FFREADLOG_SOURCE_END'\n")[1]!.split('\nFFREADLOG_SOURCE_END\n')[0]! + '\n';
  assert.equal(createHash('sha256').update(body).digest('hex'), src.sha, 'the heredoc writes exactly the hashed source');
  assert.match(script, new RegExp(`SHA=${src.sha}\\n`));
  assert.ok(script.includes(`'${MAC_READ_LOG_DIR}'`) && script.includes(`'${MAC_READ_LOG_SOCKET}'`));
  assert.match(script, /^main\(\) \{\n/, 'one function, read whole before it runs');
  assert.match(script, /\nmain "\$@" <\/dev\/null\n$/);
  const shell = script.replace(body.slice(0, -1), '');
  assert.ok(!/\/Applications|xcrun|xcode-select -p|\$HOME|\$TMPDIR/.test(shell), 'no toolchain or folder the account controls');
});

test('w7024: an account uid only; a source holding the end line is refused', () => {
  for (const bad of ['', '../x', 'a b', "a'b", 'x;rm']) assert.throws(() => macReadLogScript(501, bad), /not a LaunchAgent label/);
  assert.match(macReadLogScript(501, 'com.fffactory.daemon'), /<string>\$UID_D<\/string><string>\$LABEL_D<\/string><\/array>/);
  for (const bad of [0, -1, 1.5, NaN]) assert.throws(() => macReadLogScript(bad, 'com.fffactory.daemon'), /uid must be an account's/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rld-'));
  try {
    const f = path.join(dir, 'x.c');
    fs.writeFileSync(f, 'int main(void){return 0;}\nFFREADLOG_SOURCE_END\n');
    assert.throws(() => macReadLogScript(501, 'com.fffactory.daemon', macReadLogSource(f)), /heredoc's end line/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7024: sudo gets the script on stdin, never on its command line, with an emptied environment', () => {
  const calls: { cmd: string; args: string[]; input: string }[] = [];
  const fake = ((cmd: string, args: string[], o: { input: string }) => {
    calls.push({ cmd, args, input: o.input });
    return { status: 0, signal: null, output: [], pid: 1, stdout: '', stderr: '' };
  }) as never;
  assert.equal(runMacReadLogStep('install', 'com.fffactory.daemon', 501, fake), undefined);
  const c = calls[0]!;
  assert.equal(c.cmd, '/usr/bin/sudo');
  assert.deepEqual(c.args.slice(2), ['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', '/bin/sh', '-s', '--', 'install']);
  assert.ok(c.input.includes('#include'), 'the source is on stdin');
  assert.ok(!c.args.some((a) => a.includes('#include') || a.length > 200), 'and on no argument');
  const failed = ((() => ({ status: 1, signal: null })) as never);
  assert.match(runMacReadLogStep('remove', 'com.fffactory.daemon', 501, failed) ?? '', /sudo ended with 1/);
  assert.equal(macReadLogCommand('/n/node', '/d/worker.ts', '/r'), '"/n/node" "/d/worker.ts" read-log-helper --root "/r"');
});

test('w7024: run without root, the step refuses before it touches anything', { skip: !posix && 'needs /bin/sh' }, () => {
  if (process.getuid?.() === 0) return;
  const r = spawnSync('/bin/sh', ['-s', '--', 'install'], { input: macReadLogScript(501, 'com.fffactory.daemon'), encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /this step runs as root \(sudo\)/);
});

test("w7024: a fenced worker's profile denies the helper's socket", () => {
  const profile = seatbeltProfile({ root: '/r', home: '/Users/u', darwinTemp: '/private/var/folders/x/T', darwinCache: '/private/var/folders/x/C', extraWritable: [] } as never);
  assert.ok(profile.includes(`(deny network-outbound (remote unix-socket (path-literal "${MAC_READ_LOG_SOCKET}")))`), profile.slice(-400));
  assert.ok(READ_LOG_SOCKET_RULES.every((l) => profile.includes(l)));
});
