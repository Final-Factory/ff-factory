// w7076: the writers check's verdicts, one parser per OS (machine/machineConfigWriters.ts), and how the daemon's report,
// list_machines' line and the update's lines carry it. The real probes on each OS's own files are in
// machine/machineConfigEnforce.test.ts ("w7076 (real files)"), which CI runs on Linux, Windows and macOS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inheritedNote, linuxWriters, machineConfigWriters, macWriters, repairMachineConfigWriters, windowsWritersProblem, WRITERS_UNREAD } from './machineConfigWriters.ts';
import { machineConfigTrust, readMachineConfigReport, writeMachineConfigFile, writeMachineConfigPortal } from './machineConfig.ts';
import { CONFIG_DAEMON_KEYS, SWITCH_DAEMON_KEYS, convergeDaemonConfig, machineConfigLine, machineConfigWritersMode, sanitizeMachineConfigReport, workerFenceOf, type MachineConfigReport } from '../shared/machineConfig.ts';
import { machineConfigBefore, machineConfigBeforeLines, machineConfigWritersFlag } from '../scripts/worker/worker.ts';

const me = 'S-1-5-21-1-2-3-1001';
const task = 'S-1-5-21-1-2-3-1002';
// As Get-Acl prints %ProgramData%\FinalFactory and a file the daemon made there (BEAST's ACLs, w7002 re-review P1-A):
// SYSTEM and Administrators full, CREATOR OWNER inherit-only, Users read and execute plus add-file and add-folder on the
// folder (0x1200a9, and 0x116 = add file, add folder, write attributes and extended attributes), the creator full on the file.
const win = (o: { dir?: string[]; file?: string[]; dirOwner?: string; fileOwner?: string; fileLabel?: string; end?: boolean } = {}) =>
  [
    'obj dir',
    `owner ${o.dirOwner ?? 'S-1-5-32-544'}`,
    'label ok',
    'ace Allow 2032127 0 S-1-5-18 NT AUTHORITY\\SYSTEM',
    'ace Allow 2032127 0 S-1-5-32-544 BUILTIN\\Administrators',
    'ace Allow 268435456 2 S-1-3-0 CREATOR OWNER',
    'ace Allow 1179817 0 S-1-5-32-545 BUILTIN\\Users',
    'ace Allow 278 0 S-1-5-32-545 BUILTIN\\Users',
    ...(o.dir ?? []),
    'obj file',
    `owner ${o.fileOwner ?? me}`,
    `label ${o.fileLabel ?? 'ok'}`,
    'ace Allow 2032127 0 S-1-5-18 NT AUTHORITY\\SYSTEM',
    'ace Allow 2032127 0 S-1-5-32-544 BUILTIN\\Administrators',
    `ace Allow 2032127 0 ${me} BEAST\\worker`,
    'ace Allow 1179817 0 S-1-5-32-545 BUILTIN\\Users',
    ...(o.file ?? []),
    `me ${me}`,
    ...(o.end === false ? [] : ['end']),
  ].join('\r\n');

test('w7076 (Windows parser): a file as the daemon makes it in %ProgramData% passes; every other writer of the file or its folder is named', () => {
  assert.equal(windowsWritersProblem(win()), undefined, "Users' add-file on the folder makes new names, never this one");
  // The task's user given Modify by an elevated update (worker.ts machineConfigWrite) is trusted when named.
  assert.equal(windowsWritersProblem(win({ file: [`ace Allow 1245631 0 ${task} BEAST\\task`] }), [task]), undefined);
  assert.match(windowsWritersProblem(win({ file: [`ace Allow 1245631 0 ${task} BEAST\\task`] })) ?? '', /BEAST\\task \(S-1-5-21-1-2-3-1002\) can write data, append data, delete on the file/);
  assert.match(windowsWritersProblem(win({ file: ['ace Allow 278 0 S-1-5-32-545 BUILTIN\\Users'] })) ?? '', /BUILTIN\\Users \(S-1-5-32-545\) can write data, append data on the file/);
  assert.match(windowsWritersProblem(win({ file: ['ace Allow 4 0 S-1-1-0 Everyone'] })) ?? '', /Everyone \(S-1-1-0\) can append data on the file/);
  assert.match(windowsWritersProblem(win({ file: ['ace Allow 1073741824 0 S-1-5-11 NT AUTHORITY\\Authenticated Users'] })) ?? '', /Authenticated Users \(S-1-5-11\) can generic write on the file/);
  assert.match(windowsWritersProblem(win({ file: ['ace Allow 262144 0 S-1-5-32-545 BUILTIN\\Users'] })) ?? '', /can change permissions on the file/);
  assert.match(windowsWritersProblem(win({ file: ['ace Allow 524288 0 S-1-5-32-545 BUILTIN\\Users'] })) ?? '', /can take ownership on the file/);
  // The folder: delete-child or delete lets the file be replaced; an unnamed SID is named by its SID.
  assert.match(windowsWritersProblem(win({ dir: ['ace Allow 64 0 S-1-5-32-545 BUILTIN\\Users'] })) ?? '', /BUILTIN\\Users \(S-1-5-32-545\) can delete its files on its folder/);
  assert.match(windowsWritersProblem(win({ dir: ['ace Allow 65536 0 S-1-5-21-9-9-9-1500 '] })) ?? '', /S-1-5-21-9-9-9-1500 \(S-1-5-21-9-9-9-1500\) can delete on its folder/);
  assert.match(windowsWritersProblem(win({ dir: ['ace Allow 268435456 0 S-1-1-0 Everyone'] })) ?? '', /Everyone \(S-1-1-0\) can generic all on its folder/);
  // Inherit-only and Deny rules give the object itself nothing; OWNER RIGHTS is the owner's.
  assert.equal(windowsWritersProblem(win({ dir: ['ace Allow 2032127 2 S-1-1-0 Everyone'], file: ['ace Deny 2032127 0 S-1-1-0 Everyone', 'ace Allow 2032127 0 S-1-3-4 OWNER RIGHTS'] })), undefined);
  assert.match(windowsWritersProblem(win({ fileOwner: 'S-1-5-21-7-7-7-1005', file: ['ace Allow 2032127 0 S-1-3-4 OWNER RIGHTS'] })) ?? '', /its owner S-1-5-21-7-7-7-1005 can change the file's permissions; OWNER RIGHTS \(S-1-3-4\) can write data/);
  // A Low label: a fenced worker (the task's own user at Low integrity) can write it.
  assert.match(windowsWritersProblem(win({ fileLabel: 'low' })) ?? '', /Low-integrity processes \(a fenced worker\) can write the file/);
  // Several at once, each once.
  const both = windowsWritersProblem(win({ dir: ['ace Allow 64 0 S-1-1-0 Everyone'], file: ['ace Allow 2 0 S-1-1-0 Everyone', 'ace Allow 2 0 S-1-1-0 Everyone'] })) ?? '';
  assert.equal(both.split('; ').length, 2);
  // No verdict from a cut-short answer.
  assert.ok(windowsWritersProblem(win({ end: false }))?.startsWith(WRITERS_UNREAD));
  assert.ok(windowsWritersProblem('obj file\r\nend')?.startsWith(WRITERS_UNREAD));
  assert.ok(windowsWritersProblem('')?.startsWith(WRITERS_UNREAD));
});

test('w7076 (macOS parser): mode bits, the owner and ACL entries (not masked by the mode on macOS)', () => {
  const u = { uid: 501, name: 'ben' };
  const own = { uid: 501, gid: 20, mode: 0o40755 };
  assert.deepEqual(macWriters('its folder', 'drwxr-xr-x  3 ben  staff  96 Nov 29 10:00 /Users/ben/Library/Application Support/FinalFactory\n', own, u), []);
  // ~/Library's own deny entry is no writer; this user's and root's allow entries are trusted.
  assert.deepEqual(macWriters('its folder', 'drwx------+ 3 ben staff 96 x\n 0: group:everyone deny delete\n 1: user:ben allow write,delete\n 2: user:root allow delete_child\n', own, u), []);
  assert.deepEqual(macWriters('the file', '-rw-r--r--+ 1 ben staff 9 x\n 0: group:everyone allow read,write,append\n 1: user:bob inherited allow delete\n', { ...own, mode: 0o100644 }, u), ['group:everyone can write, append on the file (its ACL)', 'user:bob can delete on the file (its ACL)']);
  assert.deepEqual(macWriters('its folder', 'drwxr-xr-x+ 3 ben staff 96 x\n 0: group:staff allow add_file,delete_child,readattr\n', own, u), ['group:staff can add_file, delete_child on its folder (its ACL)']);
  assert.deepEqual(macWriters('the file', '-rw-rw-rw- 1 ben staff 9 x\n', { ...own, mode: 0o100666 }, u), ['group gid 20 can write the file (mode 666)', 'everyone can write the file (mode 666)']);
  assert.deepEqual(macWriters('the file', '-rw-r--r-- 1 eve staff 9 x\n', { uid: 502, gid: 20, mode: 0o100644 }, u), ['its owner uid 502 can write the file']);
  assert.deepEqual(macWriters('the file', '-rw-r--r-- 1 root wheel 9 x\n', { uid: 0, gid: 0, mode: 0o100644 }, u), []);
});

test('w7076 (Linux parser): mode bits, and POSIX ACL entries as far as their mask reaches', () => {
  const st = { uid: 1000, gid: 1000, mode: 0o100644 };
  assert.deepEqual(linuxWriters('the file', undefined, st, 1000), [], 'getfacl not installed: the mode alone');
  assert.deepEqual(linuxWriters('the file', 'user::rw-\ngroup::r--\nother::r--\n', st, 1000), [], 'no ACL beyond the mode');
  assert.deepEqual(linuxWriters('the file', undefined, { ...st, mode: 0o100664 }, 1000), ['group gid 1000 can write the file (mode 664)']);
  assert.deepEqual(linuxWriters('the file', undefined, { ...st, mode: 0o100646 }, 1000), ['everyone can write the file (mode 646)']);
  // A named user with write behind a mask without it writes nothing (the mask is the group bits: 644 here).
  assert.deepEqual(linuxWriters('the file', 'user::rw-\nuser:1001:rw-\t#effective:r--\ngroup::r--\nmask::r--\nother::r--\n', st, 1000), []);
  assert.deepEqual(linuxWriters('the file', 'user::rw-\nuser:1001:rw-\nuser:0:rw-\nuser:1000:rw-\ngroup::r--\ngroup:27:rwx\nmask::rw-\nother::r--\n', { ...st, mode: 0o100664 }, 1000), ['user 1001 can write the file (its ACL)', 'group 27 can write the file (its ACL)']);
  assert.deepEqual(linuxWriters('its folder', 'user::rwx\ngroup::rwx\nmask::rwx\nother::r-x\ndefault:user:1001:rwx\n', { uid: 1000, gid: 1000, mode: 0o40775 }, 1000), ['group gid 1000 can write its folder (its ACL)'], 'a default entry is for new files, not the folder');
  assert.deepEqual(linuxWriters('the file', undefined, { ...st, uid: 1002 }, 1000), ['its owner uid 1002 can write the file']);
});

test('w7076: the daemon reports who else may write the file in warn and in enforce, and a changed file is checked again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7076-report-'));
  try {
    const file = path.join(dir, 'machine.json');
    const cfgFile = path.join(dir, 'daemon.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, id: 'm5', daemon: {}, portal: {}, holds: {} }));
    const writersCheck = async () => 'everyone can write the file (mode 666)';
    for (const mode of ['warn', 'enforce'] as const) {
      const fence = workerFenceOf(process.platform);
      fs.writeFileSync(cfgFile, JSON.stringify({ id: 'm5', machineConfig: mode, [fence.key]: fence.want }));
      const r0 = readMachineConfigReport({ configFile: cfgFile, home: dir, file });
      assert.equal(r0.unchecked, true, 'not checked yet: the daemon starts the check');
      const t = await machineConfigTrust({ configFile: cfgFile, id: 'm5', home: dir, file, ownerCheck: async () => undefined, writersCheck });
      assert.equal(t.writers, 'everyone can write the file (mode 666)');
      assert.equal(t.retry, undefined);
      const r = readMachineConfigReport({ configFile: cfgFile, home: dir, file, trust: t });
      assert.equal(r.writers, 'everyone can write the file (mode 666)');
      assert.equal(r.unchecked, undefined);
      // Warn stage: it holds nothing (the fence on, the owner check passed).
      if (mode === 'enforce') assert.deepEqual([r.trusted, r.held], [true, undefined]);
      assert.match(machineConfigLine(sanitizeMachineConfigReport(r), {}, {}, []) ?? '', /others can write the file \(w7076, warn only: its values are still taken\): everyone can write the file \(mode 666\)/);
      // A check that could not run is tried again (machineConfigRecheckDelay's retry).
      assert.equal((await machineConfigTrust({ configFile: cfgFile, id: 'm5', home: dir, file, ownerCheck: async () => undefined, writersCheck: async () => `${WRITERS_UNREAD} (x)` })).retry, true);
      fs.appendFileSync(file, '\n');
      assert.equal(readMachineConfigReport({ configFile: cfgFile, home: dir, file, trust: t }).unchecked, true, 'a changed file is checked again');
    }
    // No file, warn: nothing to check.
    fs.rmSync(file);
    fs.writeFileSync(cfgFile, JSON.stringify({ id: 'm5', machineConfig: 'warn' }));
    assert.equal(readMachineConfigReport({ configFile: cfgFile, home: dir, file }).unchecked, undefined);
    assert.equal((await machineConfigTrust({ configFile: cfgFile, id: 'm5', home: dir, file, writersCheck })).writers, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7076: the portal keeps the writers within bounds, and the update says them in warn and in enforce', () => {
  const r: MachineConfigReport = { path: '/x/machine.json', state: 'ok', daemon: [], unknown: [], writers: 'x'.repeat(900) };
  assert.equal(sanitizeMachineConfigReport(r)?.writers?.length, 600);
  assert.equal(sanitizeMachineConfigReport({ ...r, writers: 7 })?.writers, undefined);
  const converge = { mode: 'warn' as const, daemon: {}, changed: [] };
  assert.deepEqual(machineConfigBeforeLines({ file: '/x/machine.json', converge }), []);
  const lines = machineConfigBeforeLines({ file: '/x/machine.json', converge, writers: 'everyone can write the file (mode 666)' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^WARNING: machine config \(w7076, warn only\): others can write \/x\/machine.json: everyone can write the file \(mode 666\)\. Its values are taken as before/);
  const enforce = machineConfigBeforeLines({ file: '/x/machine.json', converge: { ...converge, mode: 'enforce' }, writers: 'y' });
  assert.equal(enforce.length, 2, 'the writers line, then what the file changed');
  assert.match(enforce[1], /daemon.json already matches/);
});

test('w7076: the write makes a new temp file of its own, so one planted at the old guessable name is never adopted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7076-plant-'));
  try {
    const file = path.join(dir, 'machine.json');
    const planted = path.join(dir, `.machine.json.${process.pid}.tmp`);
    fs.writeFileSync(planted, 'planted');
    assert.equal(writeMachineConfigFile(file, { version: 1, id: 'm5', daemon: {}, portal: {}, holds: {} }), true);
    assert.equal(fs.readFileSync(planted, 'utf8'), 'planted');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).id, 'm5');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.machine.json.' + process.pid + '.tmp', 'machine.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- w7076 enforce (daemon.json machineConfigWriters)

const fileOf = (dir: string, daemon: Record<string, unknown> = {}) => {
  const file = path.join(dir, 'machine.json');
  writeMachineConfigFile(file, { version: 1, id: 'm5', daemon: { writeLock: true, ...daemon }, portal: {}, holds: {} });
  return file;
};
const OPEN = 'everyone can write the file (mode 666)';

test('w7076 enforce: machineConfigWriters is a daemon.json switch, warn unless it says enforce, and a file carrying it changes nothing', () => {
  assert.equal(machineConfigWritersMode(undefined), 'warn');
  assert.equal(machineConfigWritersMode('on'), 'warn');
  assert.equal(machineConfigWritersMode('enforce'), 'enforce');
  assert.ok(SWITCH_DAEMON_KEYS.includes('machineConfigWriters'));
  assert.ok(!CONFIG_DAEMON_KEYS.includes('machineConfigWriters'), 'the file never turns its own writers check on or off');
  const daemon = { id: 'm5', writeLock: true, machineConfig: 'enforce' };
  for (const says of ['enforce', 'warn']) {
    const text = JSON.stringify({ version: 1, id: 'm5', daemon: { writeLock: true, machineConfigWriters: says }, portal: {}, holds: {} });
    // As with machineConfig in the file: not a key its daemon section holds, so the file is refused and nothing is taken.
    const c = convergeDaemonConfig({ daemon, id: 'm5', platform: 'linux', read: { state: 'read', text }, writersProblem: OPEN });
    assert.match(c.held ?? '', /machineConfigWriters is not a key the daemon section holds/, `a file saying ${says} does not turn the writers hold on`);
    assert.deepEqual([c.daemon, c.changed], [daemon, []], `nor is ${says} taken into daemon.json`);
    const on = convergeDaemonConfig({ daemon: { ...daemon, machineConfigWriters: 'enforce' }, id: 'm5', platform: 'linux', read: { state: 'read', text: text.replace(`"machineConfigWriters":"${says}"`, '"machineConfigWriters":"warn"') }, writersProblem: OPEN });
    assert.equal(on.held, `others can write the file (w7076): ${OPEN}`, 'nor turns it off');
    assert.equal(on.daemon.machineConfigWriters, 'enforce');
  }
  // machineConfig warn: nothing holds, whatever machineConfigWriters says.
  assert.equal(convergeDaemonConfig({ daemon: { ...daemon, machineConfig: 'warn', machineConfigWriters: 'enforce' }, id: 'm5', platform: 'linux', read: { state: 'read', text: '{}' }, writersProblem: OPEN }).held, undefined);
});

test('w7076 enforce: the daemon holds a file others can write, an unread answer holds and is retried, and a writers-warn verdict is not trusted under enforce', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7076-enforce-'));
  try {
    const file = fileOf(dir);
    const cfgFile = path.join(dir, 'daemon.json');
    const fence = workerFenceOf(process.platform);
    const warnD = { id: 'm5', machineConfig: 'enforce', [fence.key]: fence.want };
    const enfD = { ...warnD, machineConfigWriters: 'enforce' };
    const ownerCheck = async () => undefined;
    const open = async () => OPEN;
    // Writers warn: said, the file trusted (as today).
    const tWarn = await machineConfigTrust({ daemon: warnD, id: 'm5', home: dir, file, ownerCheck, writersCheck: open });
    assert.equal(tWarn.held, undefined);
    assert.equal(readMachineConfigReport({ daemon: warnD, home: dir, file, trust: tWarn }).trusted, true);
    // That verdict, read under writers enforce: not checked yet, and the portal's write is refused (the file unchanged).
    fs.writeFileSync(cfgFile, JSON.stringify(enfD));
    const switched = readMachineConfigReport({ configFile: cfgFile, home: dir, file, trust: tWarn });
    assert.deepEqual([switched.trusted, switched.held, switched.unchecked], [undefined, 'not checked yet', true]);
    const bytes = fs.readFileSync(file, 'utf8');
    assert.match(writeMachineConfigPortal({ configFile: cfgFile, home: dir, file, trust: tWarn, values: { maxUnity: 1 } }) ?? '', /changed since its check/);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes, 'nothing was written');
    // Writers enforce: held for its writers, with no retry (a real verdict).
    const tEnf = await machineConfigTrust({ configFile: cfgFile, id: 'm5', home: dir, file, ownerCheck, writersCheck: open });
    assert.equal(tEnf.held, `others can write the file (w7076): ${OPEN}`);
    assert.equal(tEnf.retry, undefined);
    const r = readMachineConfigReport({ configFile: cfgFile, home: dir, file, trust: tEnf });
    assert.deepEqual([r.trusted, r.held, r.writersMode], [undefined, tEnf.held, 'enforce']);
    assert.match(writeMachineConfigPortal({ configFile: cfgFile, home: dir, file, trust: tEnf, values: { maxUnity: 1 } }) ?? '', /others can write the file \(w7076\)/);
    const line = machineConfigLine(sanitizeMachineConfigReport(r), {}, {}, []) ?? '';
    assert.match(line, /the portal takes nothing from the file: others can write the file \(w7076\): everyone can write the file \(mode 666\)/);
    assert.doesNotMatch(line, /warn only: its values are still taken/);
    // An answer that could not be read holds too (it fails closed), in its own words, and is tried again.
    for (const writersCheck of [async () => `${WRITERS_UNREAD} (powershell timed out)`, async () => Promise.reject(new Error('powershell timed out'))]) {
      const u = await machineConfigTrust({ configFile: cfgFile, id: 'm5', home: dir, file, ownerCheck, writersCheck });
      assert.equal(u.held, 'who else can write the file could not be read (w7076) (powershell timed out)');
      assert.equal(u.retry, true);
    }
    // Nobody else: trusted, and the portal's write goes in.
    const ok = await machineConfigTrust({ configFile: cfgFile, id: 'm5', home: dir, file, ownerCheck, writersCheck: async () => undefined });
    assert.equal(ok.held, undefined);
    assert.equal(readMachineConfigReport({ configFile: cfgFile, home: dir, file, trust: ok }).trusted, true);
    assert.equal(writeMachineConfigPortal({ configFile: cfgFile, home: dir, file, trust: ok, values: { maxUnity: 1 } }), undefined);
    assert.notEqual(fs.readFileSync(file, 'utf8'), bytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7076 enforce: the update repairs the file before it holds it, holds only while others can still write it, and machine_config_writers warn takes its values again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7076-before-'));
  try {
    const file = fileOf(dir, { sandboxIdleStopMinutes: 4 });
    const fenced = { id: 'm5', portalUrl: 'https://p', writeLock: true, machineConfig: 'enforce' };
    let open = true;
    let repairs = 0;
    const hooks = (fixes: boolean) => ({
      file,
      platform: 'linux' as const,
      ownerCheck: async () => undefined,
      writersCheck: async () => (open ? OPEN : undefined),
      repair: async () => {
        repairs++;
        if (fixes) open = false;
        return [fixes ? `Machine config (w7076): ${file} was open to other writers (${OPEN}); now only its owner, administrators and SYSTEM (root) can write it.` : `WARNING: machine config (w7076): ${file} can still be written by others after its repair: ${OPEN}.`];
      },
    });
    // Writers warn (unset): said, its values taken, nothing repaired.
    const warn = await machineConfigBefore(fenced, {}, 'm5', hooks(true));
    assert.deepEqual([warn.converge.held, warn.converge.daemon.sandboxIdleStopMinutes, repairs], [undefined, 4, 0]);
    assert.match(machineConfigBeforeLines(warn)[0], /w7076, warn only\): others can write/);
    // Writers enforce, the repair closes it: checked again, not held, its values taken; the lines say the repair first.
    const fixed = await machineConfigBefore({ ...fenced, machineConfigWriters: 'enforce' }, {}, 'm5', hooks(true));
    assert.deepEqual([fixed.converge.held, fixed.writers, fixed.converge.daemon.sandboxIdleStopMinutes, repairs], [undefined, undefined, 4, 1]);
    const fixedLines = machineConfigBeforeLines(fixed);
    assert.match(fixedLines[0], /was open to other writers .*now only its owner/);
    assert.match(fixedLines[1], /daemon.json takes 1 value\(s\)/);
    // Still open after the repair: held, daemon.json as it was, and the lines say both.
    open = true;
    const held = await machineConfigBefore({ ...fenced, machineConfigWriters: 'enforce' }, {}, 'm5', hooks(false));
    assert.equal(repairs, 2);
    assert.equal(held.converge.held, `others can write the file (w7076): ${OPEN}`);
    assert.equal(held.converge.daemon.sandboxIdleStopMinutes, undefined);
    const heldLines = machineConfigBeforeLines(held);
    assert.equal(heldLines.length, 2, heldLines.join('\n'));
    assert.match(heldLines[0], /can still be written by others after its repair/);
    assert.match(heldLines[1], /^WARNING: machine config \(w7076, enforce\): .* held for its writers, not acted on: others can write the file \(w7076\): everyone can write the file \(mode 666\), still after its repair\. .*machine_config_writers warn/);
    // The way back: the same file, an update with --machine-config-writers warn: not held, its values taken, and the
    // daemon.json the update writes holds machineConfigWriters warn. No repair runs in warn.
    const back = await machineConfigBefore({ ...fenced, machineConfigWriters: 'enforce' }, { machineConfigWriters: 'warn' }, 'm5', hooks(false));
    assert.equal(repairs, 2);
    assert.deepEqual([back.converge.held, back.converge.daemon.sandboxIdleStopMinutes, back.converge.daemon.machineConfigWriters], [undefined, 4, 'warn']);
    assert.match(machineConfigBeforeLines(back)[0], /w7076, warn only\): others can write/);
    // A check that could not run: no repair (nothing to go on), held in its own words.
    const unread = await machineConfigBefore({ ...fenced, machineConfigWriters: 'enforce' }, {}, 'm5', { ...hooks(true), writersCheck: async () => `${WRITERS_UNREAD} (x)` });
    assert.equal(repairs, 2);
    assert.equal(unread.converge.held, 'who else can write the file could not be read (w7076) (x)');
    assert.doesNotMatch(machineConfigBeforeLines(unread).join('\n'), /still after its repair|others can write/);
    // The fence off: held for the fence, no repair (the file is not acted on).
    const off = await machineConfigBefore({ ...fenced, writeLock: false, machineConfigWriters: 'enforce' }, {}, 'm5', hooks(true));
    assert.equal(repairs, 2);
    assert.match(off.converge.held ?? '', /fence is off/);
    assert.equal(machineConfigWritersFlag('warn'), 'warn');
    assert.equal(machineConfigWritersFlag(undefined), undefined);
    assert.throws(() => machineConfigWritersFlag('on'), /--machine-config-writers is warn or enforce, not "on"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7076 (review w7097 P3 #2): a writers check that could not run is said as such, never as others who can write the file', () => {
  const unread = `${WRITERS_UNREAD} (PowerShell's answer was cut short)`;
  const r: MachineConfigReport = { path: '/x/machine.json', state: 'ok', daemon: [], unknown: [], writers: unread };
  const line = machineConfigLine(sanitizeMachineConfigReport(r), {}, {}, []) ?? '';
  assert.match(line, /who else can write the file could not be read \(w7076, warn only: its values are still taken\) \(PowerShell's answer was cut short\)/);
  assert.doesNotMatch(line, /others can write/);
  const lines = machineConfigBeforeLines({ file: '/x/machine.json', converge: { mode: 'warn', daemon: {}, changed: [] }, writers: unread });
  assert.deepEqual(lines, ["WARNING: machine config (w7076, warn only): who else can write /x/machine.json could not be read (PowerShell's answer was cut short). Its values are taken as before."]);
});

// ---------------------------------------------------------------- w7076 probe follow-ups (w7140, w7141, w7142)

test('w7076 probes: a missing file is not repaired, and enforce never holds a machine for having none yet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7076-missing-'));
  try {
    // As on m5 and biscuit: no file, and on m5 no folder either. The real check runs, no stub.
    for (const file of [path.join(dir, 'machine.json'), path.join(dir, 'FinalFactory', 'machine.json')]) {
      // Asked directly, the check fails closed (w7145 P1): its callers never ask it about a file they did not read.
      assert.ok((await machineConfigWriters(file))?.startsWith(WRITERS_UNREAD), `${file}: could not be read`);
      assert.deepEqual(await repairMachineConfigWriters(file), [], 'nothing to repair');
      const fence = workerFenceOf(process.platform);
      const daemon = { id: 'm5', machineConfig: 'enforce', machineConfigWriters: 'enforce', [fence.key]: fence.want };
      const t = await machineConfigTrust({ daemon, id: 'm5', home: dir, file, ownerCheck: async () => undefined });
      assert.doesNotMatch(t.held ?? '', /w7076/, 'the daemon holds nothing for writers');
      assert.equal(t.writers, undefined);
      const upd = await machineConfigBefore(daemon, { machineConfig: 'enforce', machineConfigWriters: 'enforce' }, 'm5', { file, ownerCheck: async () => undefined });
      assert.doesNotMatch(upd.converge.held ?? '', /w7076/, 'nor does the update');
      assert.deepEqual([upd.writers, upd.repaired], [undefined, undefined]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7076 probes: Windows names an inherited grant as inherited, and the older five-field line still reads', () => {
  const lines = (ace: string) => ['obj dir', 'owner S-1-5-32-544', 'label ok', 'obj file', `owner ${me}`, 'label ok', ace, `me ${me}`, 'end'].join('\n');
  assert.match(windowsWritersProblem(lines('ace Allow 1245631 0 True S-1-5-11 NT AUTHORITY\\Authenticated Users')) ?? '',
    /^NT AUTHORITY\\Authenticated Users \(S-1-5-11\) can .* on the file \(inherited from the folder above, which icacls \/reset keeps\)$/);
  assert.match(windowsWritersProblem(lines('ace Allow 1245631 0 S-1-5-11 NT AUTHORITY\\Authenticated Users')) ?? '', /^NT AUTHORITY\\Authenticated Users \(S-1-5-11\) can .* on the file$/, 'the older line');
  assert.doesNotMatch(windowsWritersProblem(lines('ace Allow 1245631 0 False S-1-1-0 Everyone')) ?? '', /inherited/);
  assert.match(windowsWritersProblem(lines('ace Allow 1245631 0 False S-1-1-0 Everyone')) ?? '', /^Everyone \(S-1-1-0\) can /);
  assert.equal(windowsWritersProblem(lines(`ace Allow 2032127 0 True ${me} BEAST\worker`)), undefined, 'an inherited grant to this account is fine');
});

test('w7076 probes: Linux says the real mode when an ACL is there (biscuit: 666 read as 646)', () => {
  const st = { uid: 1000, gid: 1000, mode: 0o100666 };
  assert.deepEqual(linuxWriters('the file', 'user::rw-\nuser:1001:rw-\ngroup::rw-\nmask::rw-\nother::rw-\n', st, 1000),
    ['everyone can write the file (mode 666)', 'user 1001 can write the file (its ACL)', 'group gid 1000 can write the file (its ACL)']);
});

test('w7076 probes (w7145 P1): a file read and then gone by the writers check is held under enforce, by the daemon and the update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7076-gone-'));
  try {
    const fence = workerFenceOf(process.platform);
    const daemon = { id: 'm5', machineConfig: 'enforce', machineConfigWriters: 'enforce', [fence.key]: fence.want };
    // The real check, run after the file was moved away (someone who can write the folder, between the read and the check).
    const gone = (file: string) => async () => {
      fs.rmSync(file);
      return machineConfigWriters(file);
    };
    const f1 = fileOf(dir, { sandboxIdleStopMinutes: 4 });
    const t = await machineConfigTrust({ daemon, id: 'm5', home: dir, file: f1, ownerCheck: async () => undefined, writersCheck: gone(f1) });
    assert.match(t.held ?? '', /^who else can write the file could not be read \(w7076\)/, 'the daemon holds it');
    assert.equal(t.retry, true);
    const f2 = fileOf(dir, { sandboxIdleStopMinutes: 4 });
    // The owner check passes, as it would for the real file put back before it.
    const u = await machineConfigBefore(daemon, { machineConfig: 'enforce', machineConfigWriters: 'enforce' }, 'm5', { file: f2, ownerCheck: async () => undefined, writersCheck: gone(f2) });
    assert.match(u.converge.held ?? '', /could not be read \(w7076\)/, 'the update holds it');
    assert.equal(u.converge.daemon.sandboxIdleStopMinutes, undefined, 'and takes none of its values');
    assert.equal(u.repaired, undefined, 'an unread answer is not repaired');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7076 probes (w7145 P3): a folder\'s own inherited grant says the folder above it', () => {
  const out = ['obj dir', 'owner S-1-5-32-544', 'label ok', 'ace Allow 1245631 0 True S-1-5-11 NT AUTHORITY\\Authenticated Users', 'obj file', `owner ${me}`, 'label ok', `me ${me}`, 'end'].join('\n');
  assert.match(windowsWritersProblem(out) ?? '', / on its folder \(inherited from the folder above it, which icacls \/reset keeps\)$/);
});

test('w7076 (w7146 P3): the repair\'s inherited note reads only the clause at an item\'s end, not an account name', () => {
  const tail = ' (inherited from the folder above, which icacls /reset keeps)';
  assert.match(inheritedNote(`Users (S-1-5-32-545) can write data on the file${tail}`), /close them there/);
  assert.match(inheritedNote(`Everyone (S-1-1-0) can write data on the file; Users (S-1-5-32-545) can write data on its folder (inherited from the folder above it, which icacls /reset keeps)`), /close them there/);
  assert.equal(inheritedNote(`odd${tail} (S-1-5-21-9) can write data on the file`), '', 'the words inside an account name add nothing');
  assert.equal(inheritedNote('Everyone (S-1-1-0) can write data on the file'), '');
});
