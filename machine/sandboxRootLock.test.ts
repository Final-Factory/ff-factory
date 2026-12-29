import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCKED_SDDL, PROBE_NAME, ROOT_AUDIT_QUIET_MS, ROOT_AUDIT_SEND_MS, SandboxRootAudit, applySandboxRootLock, isLockedLabel, oneLabelScript, sandboxRootMode, type SandboxRootMode } from './sandboxRootLock.ts';
import type { FolderRead } from './auditLooks.ts';
import type { Exec } from './lowIntegrity.ts';

const OPEN = 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)';
const LOCKED = 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(IO)(NW)';

function tmp(t: TestContext): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11589-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A Windows whose labels are kept in a map: icacls reads them, the label script sets them. */
function fake(labels: Map<string, string>, fail?: string) {
  const sets: string[] = [];
  const exec: Exec = async (cmd, args) => {
    if (cmd === 'icacls') return { code: 0, stdout: `${args[0]} ${labels.get(args[0]!) ?? OPEN}`, stderr: '' };
    const script = args.at(-1)!;
    const out: string[] = [];
    for (const m of script.matchAll(/\[FfLabel\]::Set\('([^']+)', '([^']+)'\); if \(\$r -eq 0\) \{ 'ok (\d+)'/g)) {
      if (m[2] === fail) out.push(`err ${m[3]} 5`);
      else {
        labels.set(m[1]!, m[2] === LOCKED_SDDL ? LOCKED : OPEN);
        sets.push(`${path.basename(m[1]!)} ${m[2] === LOCKED_SDDL ? 'locked' : 'open'}`);
        out.push(`ok ${m[3]}`);
      }
    }
    return { code: 0, stdout: out.join('\r\n'), stderr: '' };
  };
  return { exec, sets };
}

test('w11589: unset and unknown values are warn, and only the inherit-only Low label reads as locked', () => {
  for (const v of [undefined, 'warn', 'enforce', true]) assert.equal(sandboxRootMode(v), 'warn');
  assert.equal(sandboxRootMode('on'), 'on');
  assert.equal(sandboxRootMode('off'), 'off');
  assert.equal(isLockedLabel(LOCKED), true);
  for (const l of [OPEN, OPEN.replace(':', ':(I)'), 'BUILTIN\\Users:(OI)(CI)(IO)(F)', LOCKED.replace('Low', 'Medium')]) assert.equal(isLockedLabel(l), false, l);
});

test('w11589: the label is set on the one folder, never walking what is inside it', () => {
  const s = oneLabelScript([{ path: 'V:\\ffw\\sandboxes', sddl: LOCKED_SDDL }]);
  assert.match(s, /SetFileSecurityW\(path, 0x10, sd\)/);
  assert.doesNotMatch(s, /SetNamedSecurityInfoW/);
});

test('w11589: on closes both folders after a check at Low, warn and off change nothing and put the old label back', async (t) => {
  const root = tmp(t);
  const labels = new Map<string, string>();
  const { exec, sets } = fake(labels);
  const lines: string[] = [];
  const asked: { closed: string[]; open: string[] }[] = [];
  const go = (mode: SandboxRootMode) =>
    applySandboxRootLock({ mode, sandboxRoot: root, exec, log: (l) => lines.push(l), reach: async (w) => { asked.push(w); assert.ok(w.open.every((p) => fs.existsSync(p))); return { ok: true }; } });
  assert.equal(await go('warn'), false);
  assert.deepEqual([sets, lines, asked, fs.readdirSync(root)], [[], [], [], []], 'warn: no label, no line, no check, no folder');
  assert.equal(await go('on'), true);
  assert.deepEqual(sets.splice(0), [`${path.basename(root)} locked`, 'agent-work locked']);
  assert.deepEqual(asked[0]!.closed, [root, path.join(root, 'agent-work')]);
  assert.deepEqual(asked[0]!.open.map((p) => path.dirname(p)), asked[0]!.closed, 'a folder made in each is tried');
  assert.deepEqual(fs.readdirSync(root), ['agent-work'], 'the tried folders are gone');
  assert.equal(await go('on'), true);
  assert.deepEqual(sets, [], 'a second start labels nothing again, and still checks');
  assert.equal(asked.length, 2);
  await go('off');
  assert.deepEqual(sets.splice(0), [`${path.basename(root)} open`, 'agent-work open']);
  await go('on');
  sets.length = 0;
  await go('warn');
  assert.deepEqual(sets, [`${path.basename(root)} open`, 'agent-work open'], 'warn after on opens it too');
});

test('w11589: a check that fails, or a label that cannot be set, leaves the old label and says NOT on', async (t) => {
  const root = tmp(t);
  const labels = new Map<string, string>();
  const lines: string[] = [];
  const base = { mode: 'on' as const, sandboxRoot: root, log: (l: string) => lines.push(l) };
  assert.equal(await applySandboxRootLock({ ...base, exec: fake(labels).exec, reach: async () => ({ ok: false, why: 'could not write x' }) }), false);
  assert.ok([...labels.values()].every((l) => l === OPEN));
  assert.match(lines.at(-1)!, /NOT on: could not write x; the old label is back/);
  assert.equal(await applySandboxRootLock({ ...base, exec: fake(labels, LOCKED_SDDL).exec, reach: async () => assert.fail('not asked') }), false);
  assert.match(lines.at(-1)!, /NOT on: .*Windows error 5/);
  assert.equal(await applySandboxRootLock({ ...base, exec: fake(labels).exec, isLink: () => true, reach: async () => assert.fail('not asked') }), false);
  assert.match(lines.at(-1)!, /is a link/);
  assert.equal(await applySandboxRootLock({ ...base, sandboxRoot: path.join(root, 'gone'), exec: fake(labels).exec, reach: async () => assert.fail('not asked') }), false);
  assert.equal(fs.existsSync(path.join(root, 'gone')), false, 'a missing root is never made: the host guard reads its absence');
});

test('w11589: the audit counts names no daemon makes and things made and gone between two looks', async (t) => {
  const root = tmp(t);
  const light = path.join(root, 'agent-work');
  fs.mkdirSync(light);
  fs.mkdirSync(path.join(root, 'game1'));
  fs.writeFileSync(path.join(root, 'old.json'), '');
  let now = Date.UTC(2026, 11, 26);
  const sent: string[] = [];
  const a = new SandboxRootAudit({ mode: () => 'warn', sandboxRoot: () => root, known: () => ['Game1'], log: () => {}, send: (s) => sent.push(s), now: () => now });
  // Folder times set by hand, so the test does not hang on the file system's clock.
  let tick = 1_700_000_000;
  const touch = (d: string) => fs.utimesSync(d, ++tick, tick);
  touch(root);
  touch(light);
  await a.look();
  assert.match(sent[0]!, /first look at .*: 1 name\(s\) there that no daemon makes \(.*old\.json/);
  for (const d of ['slot2', 'slot2.remake', '.ff-workers', `${PROBE_NAME}7`, 'agent-work/agent3', 'agent-work/.trash-agent3-123']) fs.mkdirSync(path.join(root, d));
  touch(root);
  touch(light);
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.equal(sent.length, 1, 'what the daemons make is no news');
  fs.mkdirSync(path.join(root, 'slot2_clone_0'));
  fs.writeFileSync(path.join(light, 'notes.txt'), '');
  touch(root);
  touch(light);
  await a.look();
  assert.match(sent[1]!, /2 new name\(s\) no daemon makes \(.*slot2_clone_0.*notes\.txt.*\), 0 made and gone/);
  touch(root);
  await a.look();
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[2]!, /: 0 new name\(s\) no daemon makes, 1 made and gone between two looks, 0 looks failed/);
  now += ROOT_AUDIT_QUIET_MS - 1;
  await a.look();
  assert.equal(sent.length, 3);
  now += 1;
  await a.look();
  assert.match(sent[3]!, /0 new name\(s\) no daemon makes, 0 made and gone/, 'silence is never read as zero');
});

test('w11816: a look waits off the loop: one at a time, a folder made meanwhile is the daemon\'s, and a lost thread is a failed look', async () => {
  const root = path.resolve('sb');
  let now = Date.UTC(2026, 11, 26);
  let known: string[] = ['old'];
  let asked = 0;
  let mtimeMs = 1;
  let read: () => Promise<FolderRead[]> = async () => [{ names: ['old'], mtimeMs }, 'gone'];
  const sent: string[] = [];
  const a = new SandboxRootAudit({ mode: () => 'on', sandboxRoot: () => root, known: () => known, log: () => {}, send: (s) => sent.push(s), now: () => now, read: (dirs) => (asked++, assert.equal(dirs.length, 2), read()) });
  await a.look();
  assert.match(sent[0]!, /, on\): first look .*: 0 name\(s\)/);
  let answer = (_: FolderRead[]) => {};
  read = () => new Promise((r) => (answer = r));
  const slow = a.look();
  await a.look();
  await a.look();
  assert.equal(asked, 2, 'the timer firing again starts no second look');
  known = ['mine']; // 'old' removed and 'mine' made while the disk was read
  answer([{ names: ['old', 'mine', 'planted'], mtimeMs: ++mtimeMs }, 'failed']);
  await slow;
  read = async () => Promise.reject(new Error('the check thread ended'));
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[1]!, /: 1 new name\(s\) no daemon makes \(.*planted.*\), 0 made and gone between two looks, 3 looks failed/, 'one folder failed, then both');
  read = async () => [{ names: ['old', 'mine', 'planted'], mtimeMs: ++mtimeMs }, 'gone'];
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[2]!, /: 0 new .*, 1 made and gone between two looks, 0 looks failed/, 'the last read one is what the next is held against');
});

test('w11816: a thread lost at the first look leaves the first look to the next one; looks passed over and a look that never ends are said', async () => {
  const root = path.resolve('sb');
  let now = Date.UTC(2026, 11, 26);
  let read: () => Promise<FolderRead[]> = async () => Promise.reject(new Error('the check thread ended'));
  const sent: string[] = [];
  const logged: string[] = [];
  const a = new SandboxRootAudit({ mode: () => 'warn', sandboxRoot: () => root, known: () => [], log: (l) => logged.push(l), send: (s) => sent.push(s), now: () => now, read: () => read() });
  await a.look();
  assert.deepEqual(sent, [], 'nothing was read, so nothing is said to be there or not');
  read = async () => [{ names: ['planted'], mtimeMs: 1 }, 'gone'];
  await a.look();
  assert.match(sent[0]!, /first look .*: 1 name\(s\) there that no daemon makes \(.*planted/);
  let answer = (_: FolderRead[]) => {};
  read = () => new Promise((r) => (answer = r));
  const slow = a.look();
  for (let i = 0; i < 12; i++) {
    now += 60_000;
    await a.look();
  }
  assert.equal(logged.filter((l) => /WARNING: the look begun .* still waits/.test(l)).length, 1);
  answer([{ names: ['planted'], mtimeMs: 1 }, 'gone']);
  await slow;
  read = async () => [{ names: ['planted'], mtimeMs: 1 }, 'gone'];
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[1]!, /2 looks failed, 12 looks passed over while one waited for the disk$/);
});
