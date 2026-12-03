// w7025: the read log's root unit on Linux, as the installer's sudo step makes it (readLogUnit.sh, readLogUnit.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { LINUX_READ_LOG_HELPER_DIR, LINUX_READ_LOG_SOCKET, LINUX_READ_LOG_UNIT, readLogInstance } from '../../machine/readLogNames.ts';
import { READ_LOG_STEP_SRC, READ_LOG_UNIT_FILE, readLogExecStart, readLogHelper, readLogUnitArgs, readLogUnitFile, readLogUnitState, runReadLogUnit } from './readLogUnit.ts';

const SHA = 'a'.repeat(64);

test('w7025: sudo runs the step\'s own text by full paths, the helper named by its SHA-256, nothing from a path the account writes', () => {
  const a = readLogUnitArgs('add', { uid: 1000, unit: 'com.fffactory.daemon.service', sha: SHA }, 'echo step');
  assert.deepEqual(a, ['--', '/bin/sh', '-c', 'echo step', 'ffw-readlog-step', 'add', '1000', 'com.fffactory.daemon.service', SHA]);
  assert.deepEqual(readLogUnitArgs('remove', {}, 'echo step'), ['--', '/bin/sh', '-c', 'echo step', 'ffw-readlog-step', 'remove']);
  assert.deepEqual(readLogUnitArgs('remove', { unit: 'com.fffactory.daemon.light-tree.service' }, 'echo step'), ['--', '/bin/sh', '-c', 'echo step', 'ffw-readlog-step', 'remove', 'com.fffactory.daemon.light-tree.service'], 'w7367: remove names the daemon\'s unit');
  const real = readLogUnitArgs('remove');
  assert.equal(real[3], fs.readFileSync(READ_LOG_STEP_SRC, 'utf8'), 'the script is passed as text, not as a path');
  const h = readLogHelper();
  assert.match(h.sha, /^[0-9a-f]{64}$/);
  assert.equal(readLogExecStart(1000, 'com.fffactory.daemon.service', SHA), `ExecStart=/usr/bin/python3 -I -S -B ${LINUX_READ_LOG_HELPER_DIR}/ffreadlog-${SHA}.py --serve --uid 1000 --unit com.fffactory.daemon.service`);
});

test('w7025: the unit is current only when it runs this helper for this daemon and the helper is there; else stale or missing', () => {
  const D = 'com.fffactory.daemon.service';
  const unit = (uid: number, sha: string) => `[Service]\n${readLogExecStart(uid, D, sha)}\n`;
  const files = (m: Record<string, string>) => (p: string) => m[p];
  const helperThere = (p: string) => p === `${LINUX_READ_LOG_HELPER_DIR}/ffreadlog-${SHA}.py`;
  assert.equal(readLogUnitState(1000, D, SHA, files({}), helperThere), 'missing');
  assert.equal(readLogUnitState(1000, D, SHA, files({ [READ_LOG_UNIT_FILE]: unit(1000, SHA) }), helperThere), 'current');
  assert.equal(readLogUnitState(1000, D, SHA, files({ [READ_LOG_UNIT_FILE]: unit(1000, 'b'.repeat(64)) }), helperThere), 'stale', 'another helper');
  assert.equal(readLogUnitState(1000, D, SHA, files({ [READ_LOG_UNIT_FILE]: unit(1001, SHA) }), helperThere), 'stale', 'another daemon');
  assert.equal(readLogUnitState(1000, D, SHA, files({ [READ_LOG_UNIT_FILE]: unit(1000, SHA) }), () => false), 'stale', 'the helper is gone');
});

test('w7367: each daemon\'s unit has its own instance: the main one keeps today\'s unit, socket and ExecStart; another has ffw-readlog-<x>', () => {
  const main = 'com.fffactory.daemon.service';
  assert.equal(readLogUnitFile(main), READ_LOG_UNIT_FILE);
  assert.equal(readLogInstance(main).linuxSocket, LINUX_READ_LOG_SOCKET);
  assert.equal(READ_LOG_UNIT_FILE, `/etc/systemd/system/${LINUX_READ_LOG_UNIT}`);
  const lt = 'com.fffactory.daemon.light-tree.service';
  assert.equal(readLogUnitFile(lt), '/etc/systemd/system/ffw-readlog-light-tree.service');
  assert.equal(readLogExecStart(1000, lt, SHA), `ExecStart=/usr/bin/python3 -I -S -B ${LINUX_READ_LOG_HELPER_DIR}/ffreadlog-${SHA}.py --serve --uid 1000 --unit ${lt} --socket /run/ffw-readlog-light-tree/readlog.sock`);
  assert.ok(!readLogExecStart(1000, main, SHA).includes('--socket'), 'the main one is the unit text from before w7367: an installed one stays current');
  assert.throws(() => readLogExecStart(1000, 'd.service', SHA), /no read log instance/);
  // each instance reads its own unit file
  const text = (u: string) => `[Service]\n${readLogExecStart(1000, u, SHA)}\n`;
  const there = () => true;
  const files = { [READ_LOG_UNIT_FILE]: text(main), [readLogUnitFile(lt)]: text(lt) };
  assert.equal(readLogUnitState(1000, main, SHA, (p) => files[p], there), 'current');
  assert.equal(readLogUnitState(1000, lt, SHA, (p) => files[p], there), 'current');
  assert.equal(readLogUnitState(1000, lt, SHA, (p) => ({ [READ_LOG_UNIT_FILE]: text(main) })[p], there), 'missing', 'the main unit is not light-tree\'s');
  assert.equal(readLogUnitState(1000, lt, SHA, (p) => ({ [readLogUnitFile(lt)]: text(main).replace(main, lt) })[p], there), 'stale', 'light-tree\'s unit without its own socket');
});

// readLogUnit.sh's instance_of and unit text against readLogInstance, run as the account (nothing here writes a file)
test('w7367: readLogUnit.sh names the same instance, RuntimeDirectory and --socket as readLogInstance, and refuses a unit with none', { skip: process.platform === 'win32' }, () => {
  const script = fs.readFileSync(READ_LOG_STEP_SRC, 'utf8');
  const fn = script.slice(script.indexOf('instance_of() {'), script.indexOf('\naction='));
  const sh = (code: string, ...args: string[]) => spawnSync('/bin/sh', ['-c', `die() { echo "$*" >&2; exit 1; }\n${fn}\n${code}`, 'x', ...args], { encoding: 'utf8' });
  const line = script.split('\n').find((l) => l.startsWith('ExecStart='))!;
  for (const unit of ['com.fffactory.daemon.service', 'com.fffactory.daemon.light-tree.service', 'com.fffactory.daemon.lens-scout.service', 'com.fffactory.daemon.a.service', `com.fffactory.daemon.${'a'.repeat(32)}.service`]) {
    const inst = readLogInstance(unit);
    const r = sh('instance_of "$1"; echo "$inst|$UNIT|$sockarg"', unit);
    assert.equal(r.stdout.trim(), `${inst.linuxRuntimeDir}|/etc/systemd/system/${inst.linuxUnit}|${inst.suffix ? ` --socket ${inst.linuxSocket}` : ''}`, r.stderr);
    // the unit's ExecStart line as the heredoc writes it
    const e = sh(`DIR=${LINUX_READ_LOG_HELPER_DIR} sha=${SHA} uid=1000 unit=$1; instance_of "$1"; cat <<EOF\n${line}\nRuntimeDirectory=$inst\nEOF`, unit);
    assert.equal(e.stdout, `${readLogExecStart(1000, unit, SHA)}\nRuntimeDirectory=${inst.linuxRuntimeDir}\n`, e.stderr);
  }
  for (const bad of ['d.service', 'ffw-readlog-test.service', 'com.fffactory.daemon..service', 'com.fffactory.daemon.-x.service', 'com.fffactory.daemon.X.service', 'com.fffactory.daemon.a.b.service', `com.fffactory.daemon.${'a'.repeat(33)}.service`]) {
    assert.match(sh('instance_of "$1"', bad).stderr, /not a daemon unit with a read log instance/, bad);
    assert.throws(() => readLogInstance(bad), /no read log instance/, bad);
  }
  // a label (the Mac's name for the same daemon) has the instance of its unit
  assert.equal(readLogInstance('com.fffactory.daemon.light-tree').linuxUnit, readLogInstance('com.fffactory.daemon.light-tree.service').linuxUnit);
  // the step itself: add and remove refuse such a unit before they touch anything
  const run = (...a: string[]) => spawnSync('/bin/sh', ['-c', script, 'ffw-readlog-step', ...a], { encoding: 'utf8' });
  assert.match(run('add', '1000', 'd.service', SHA).stderr, /not a daemon unit with a read log instance/);
  assert.match(run('remove', 'd.service').stderr, /not a daemon unit with a read log instance/);
  assert.match(run('remove', 'a.service', 'b').stderr, /usage: remove \[<unit>\]/);
  assert.match(script, /usage: add <uid> <unit> <sha256> \| remove \[<unit>\]/);
});

test('w7025: the step refuses bad arguments before it touches anything (run as the account: it stops at its checks)', { skip: process.platform !== 'linux' }, () => {
  const run = (...a: string[]) => spawnSync('/bin/sh', ['-c', fs.readFileSync(READ_LOG_STEP_SRC, 'utf8'), 'ffw-readlog-step', ...a], { encoding: 'utf8' });
  assert.match(run('add', '0', 'com.fffactory.daemon.service', SHA).stderr, /never runs as root/);
  assert.match(run('add', '1x', 'd.service', SHA).stderr, /must be a number/);
  assert.match(run('add', '1000', 'a b.service', SHA).stderr, /not a unit name/);
  assert.match(run('add', '1000', '-x.service', SHA).stderr, /not a unit name/);
  assert.match(run('add', '1000', 'd.scope', SHA).stderr, /not a service/);
  assert.match(run('add', '1000', 'd.service', 'A'.repeat(64)).stderr, /not a SHA-256/);
  assert.match(run('add', '1000', 'd.service', 'a'.repeat(63)).stderr, /not a SHA-256/);
  assert.match(run('nothing').stderr, /usage/);
});

// The real unit as root: CI's Linux job sets FF_READLOG_ROOT_TEST=1, where sudo needs no password and the machine is thrown
// away after; anywhere else it is skipped (a worker elevates nothing).
test('w7025: as root the step installs the unit, whose socket answers only the daemon\'s unit; refuses a folder it did not make clean; removes it all', { skip: process.platform !== 'linux' || process.env.FF_READLOG_ROOT_TEST !== '1' }, async (t) => {
  const sudo = (...a: string[]) => spawnSync('sudo', ['-n', ...a], { encoding: 'utf8' });
  const uid = process.getuid!();
  // the daemon's unit stands in as com.fffactory.daemon.cirt.service (w7367: a second daemon's instance, ffw-readlog-cirt.service,
  // its socket in /run/ffw-readlog-cirt): its clients run in it by systemd-run, as this uid
  const unit = 'com.fffactory.daemon.cirt.service';
  const inst = readLogInstance(unit);
  t.after(() => {
    sudo('find', LINUX_READ_LOG_HELPER_DIR, '-mindepth', '1', '-maxdepth', '1', '-type', 'l', '-delete');
    sudo('chown', '0:0', LINUX_READ_LOG_HELPER_DIR);
    void runReadLogUnit('remove', { unit, sudoFlags: ['-n'] });
  });
  assert.equal(await runReadLogUnit('add', { uid, unit, sudoFlags: ['-n'] }), 0);
  assert.equal(readLogUnitState(uid, unit, readLogHelper().sha), 'current');
  assert.equal(sudo('systemctl', 'is-active', inst.linuxUnit).stdout.trim(), 'active');
  const st = fs.statSync(LINUX_READ_LOG_HELPER_DIR);
  assert.equal(st.uid, 0);
  assert.equal(st.mode & 0o777, 0o755);
  for (let i = 0; i < 100 && !fs.existsSync(inst.linuxSocket); i++) await new Promise((r) => setTimeout(r, 100));
  const sock = fs.statSync(inst.linuxSocket);
  assert.equal(sock.uid, uid, 'the socket is the daemon\'s');
  assert.equal(sock.mode & 0o077, 0, 'nobody else may connect');
  const first = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const c = net.connect(inst.linuxSocket);
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) {
        c.destroy();
        resolve(JSON.parse(buf.slice(0, buf.indexOf('\n'))));
      }
    });
    c.on('error', reject);
  });
  assert.equal(first.event, 'refused', `this test runs in another cgroup: ${JSON.stringify(first)}`);

  // clients in the daemon's unit (systemd-run --uid): the first is served; a second while it is open is refused (w7106 L1)
  const client = `import socket,sys
def first():
    s = socket.socket(socket.AF_UNIX); s.connect(${JSON.stringify(inst.linuxSocket)}); return s, s.makefile().readline().strip()
a, la = first()
print(la)
if len(sys.argv) > 1:
    b, lb = first()
    print(lb)
`;
  const inUnit = (props: string[], ...extra: string[]) => sudo('systemd-run', '--quiet', `--uid=${uid}`, '--pipe', '--wait', '--collect', '--unit=com.fffactory.daemon.cirt', ...props.flatMap((p) => ['-p', p]), '/usr/bin/python3', '-I', '-c', client, ...extra);
  const served = inUnit([], 'twice');
  assert.equal(served.status, 0, served.stderr);
  const [hello, again] = served.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(hello.event, 'hello', served.stdout);
  assert.deepEqual(again, { event: 'refused', why: 'busy' }, served.stdout);
  // the same unit and uid with no_new_privs, as every fenced worker has it: refused
  const nnp = inUnit(['NoNewPrivileges=yes']);
  assert.equal(JSON.parse(nnp.stdout.trim()).event, 'refused', nnp.stdout + nnp.stderr);
  // another uid cannot even connect (the socket is 0600, the daemon's)
  const other = sudo('-u', 'nobody', '/usr/bin/python3', '-I', '-c', client);
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /PermissionError/);
  const journal = sudo('journalctl', '-u', inst.linuxUnit, '-o', 'cat', '--no-pager').stdout;
  assert.match(journal, /has no_new_privs \(a fenced worker\)/, journal);
  assert.match(journal, /another is being served/, journal);

  // an add again refreshes it (a fresh copy, the same name); a link planted in the folder, or the folder given to the account,
  // is refused and left as it is
  assert.equal(await runReadLogUnit('add', { uid, unit, sudoFlags: ['-n'] }), 0);
  assert.equal(sudo('ln', '-s', '/etc/passwd', `${LINUX_READ_LOG_HELPER_DIR}/planted`).status, 0);
  assert.notEqual(await runReadLogUnit('add', { uid, unit, sudoFlags: ['-n'] }), 0);
  assert.ok(fs.lstatSync(`${LINUX_READ_LOG_HELPER_DIR}/planted`).isSymbolicLink(), 'left as it is');
  sudo('rm', '-f', `${LINUX_READ_LOG_HELPER_DIR}/planted`);
  assert.equal(sudo('chown', String(uid), LINUX_READ_LOG_HELPER_DIR).status, 0);
  assert.notEqual(await runReadLogUnit('add', { uid, unit, sudoFlags: ['-n'] }), 0);
  assert.notEqual(await runReadLogUnit('remove', { unit, sudoFlags: ['-n'] }), 0, 'remove leaves a folder it does not trust');
  sudo('chown', '0:0', LINUX_READ_LOG_HELPER_DIR);

  assert.equal(await runReadLogUnit('remove', { unit, sudoFlags: ['-n'] }), 0);
  assert.ok(!fs.existsSync(readLogUnitFile(unit)));
  assert.ok(!fs.existsSync(LINUX_READ_LOG_HELPER_DIR));
  assert.equal(readLogUnitState(uid, unit, readLogHelper().sha), 'missing');
});
