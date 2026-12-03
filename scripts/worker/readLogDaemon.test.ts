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
  assert.ok(profile.includes(`(deny network-outbound (remote unix-socket (subpath "${MAC_READ_LOG_DIR}/run")))`), profile.slice(-400));
  assert.ok(READ_LOG_SOCKET_RULES.every((l) => profile.includes(l)));
});

const LD = '/Library/LaunchDaemons';

test('w7367: a second daemon gets its own label, plist and socket in the script; the main daemon\'s script keeps today\'s names', { skip: !posix && 'needs /bin/sh' }, () => {
  const second = macReadLogScript(501, 'com.fffactory.daemon.light-tree');
  assert.equal(spawnSync('/bin/sh', ['-n'], { input: second }).status, 0, 'sh -n');
  assert.ok(second.includes(`LABEL='com.finalfactory.readlog.light-tree'\n`));
  assert.ok(second.includes(`PLIST='${LD}/com.finalfactory.readlog.light-tree.plist'\n`));
  assert.ok(second.includes(`SOCK='${MAC_READ_LOG_DIR}/run/ffw-readlog-light-tree.sock'\n`));
  assert.ok(second.includes('LABEL_D=com.fffactory.daemon.light-tree\n'), 'it serves that daemon\'s job alone');
  assert.ok(second.includes(`D='${MAC_READ_LOG_DIR}'\n`), 'the folder is shared');
  const main = macReadLogScript(501, 'com.fffactory.daemon');
  assert.ok(main.includes(`LABEL='com.finalfactory.readlog'\n`) && main.includes(`PLIST='${LD}/com.finalfactory.readlog.plist'\n`) && main.includes(`SOCK='${MAC_READ_LOG_SOCKET}'\n`));
  assert.throws(() => macReadLogScript(501, 'com.fffactory.agent'), /no read log instance/);
  assert.throws(() => macReadLogScript(501, 'com.fffactory.daemon.Light'), /no read log instance/);
});

test('w7367: remove takes one instance\'s plist and socket and the shared folder only with the last plist; install keeps the builds another plist names', { skip: !posix && 'needs /bin/sh' }, () => {
  const script = macReadLogScript(501, 'com.fffactory.daemon.light-tree');
  const block = (from: string, to: string) => script.slice(script.indexOf(from), script.indexOf(to, script.indexOf(from)) + to.length);
  const remove = block('if [ "$ACTION" = remove ]; then', '\n  exit 0\nfi');
  const clean = block('# the builds of earlier installs go', '\n  /bin/rm -f "$f"\ndone');
  assert.ok(remove.includes('removed $LABEL and $D') && clean.includes('rm -f'), 'the blocks were found');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rld7367-'));
  try {
    const ld = path.join(tmp, 'ld');
    const D = path.join(tmp, 'FFFactoryReadLog');
    const touch = (...p: string[]) => fs.writeFileSync(path.join(...p), '');
    const reset = (plists: string[]) => {
      fs.rmSync(ld, { recursive: true, force: true });
      fs.rmSync(D, { recursive: true, force: true });
      for (const d of [ld, path.join(D, 'run'), path.join(D, 'bin')]) fs.mkdirSync(d, { recursive: true });
      for (const f of plists) touch(ld, f);
      for (const s of ['ffw-readlog.sock', 'ffw-readlog-light-tree.sock', 'ffw-readlog-lens-scout.sock']) touch(D, 'run', s);
    };
    // the real text, the folders pointed into the test's own and launchctl made a no-op: no root, nothing outside tmp
    const run = (code: string) => spawnSync('/bin/sh', ['-c', `set -eu\nfail() { echo "$*" >&2; exit 1; }\nD='${D}'\nLABEL=com.finalfactory.readlog.light-tree\nPLIST='${ld}/com.finalfactory.readlog.light-tree.plist'\nSOCK="$D/run/ffw-readlog-light-tree.sock"\nACTION=remove\nEXE="$D/bin/ffreadlog-new"\n${code.split(LD).join(ld).split('/bin/launchctl').join('/usr/bin/true')}\n`], { encoding: 'utf8' });
    const left = (d: string) => fs.readdirSync(path.join(D, d)).sort();

    reset(['com.finalfactory.readlog.plist', 'com.finalfactory.readlog.light-tree.plist']);
    let r = run(remove);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(ld), ['com.finalfactory.readlog.plist'], 'only its own plist goes');
    assert.deepEqual(left('run'), ['ffw-readlog-lens-scout.sock', 'ffw-readlog.sock'], 'only its own socket goes');
    assert.match(r.stdout, /stays for .*com\.finalfactory\.readlog\.plist/);

    reset(['com.finalfactory.readlog.light-tree.plist']);
    r = run(remove);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(D) && fs.readdirSync(ld).length === 0, 'the last one takes the folder');

    // install: the builds no plist names go, the new one and another instance's stay
    reset(['com.finalfactory.readlog.plist', 'com.finalfactory.readlog.light-tree.plist']);
    for (const b of ['ffreadlog-new', 'ffreadlog-old', 'ffreadlog-main']) touch(D, 'bin', b);
    fs.writeFileSync(path.join(ld, 'com.finalfactory.readlog.plist'), `<array><string>${D}/bin/ffreadlog-main</string><string>--serve</string></array>`);
    r = run(clean);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(left('bin'), ['ffreadlog-main', 'ffreadlog-new'], 'the main instance\'s build is kept, the unused one goes');
    reset([]);
    touch(D, 'bin', 'ffreadlog-old');
    r = run(clean);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(left('bin'), [], 'with no plist at all, every other build goes');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
