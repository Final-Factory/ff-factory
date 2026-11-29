// w7076: the writers check's verdicts, one parser per OS (machine/machineConfigWriters.ts), and how the daemon's report,
// list_machines' line and the update's lines carry it. The real probes on each OS's own files are in
// machine/machineConfigEnforce.test.ts ("w7076 (real files)"), which CI runs on Linux, Windows and macOS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linuxWriters, macWriters, windowsWritersProblem, WRITERS_UNREAD } from './machineConfigWriters.ts';
import { machineConfigTrust, readMachineConfigReport, writeMachineConfigFile } from './machineConfig.ts';
import { machineConfigLine, sanitizeMachineConfigReport, workerFenceOf, type MachineConfigReport } from '../shared/machineConfig.ts';
import { machineConfigBeforeLines } from '../scripts/worker/worker.ts';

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
