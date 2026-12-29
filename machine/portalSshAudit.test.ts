import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { auditLine, auditPortalSsh, fingerprintOf, fromAllows, parseAuthorizedLine, parseSshdLogins, recordCount, sameAddress } from './portalSshAudit.ts';
import { keyFiles, loginReadCommand, readPortalSshAudit, readsSystemJournal } from './portalSshAuditRead.ts';
import { portalSshConfigError, portalSshMessage, portalSshUnused, tailnetAddresses } from '../server/machineSsh.ts';

// A made-up key body (random bytes, not a real key): the audit only compares and hashes it.
const BLOB = crypto.randomBytes(51).toString('base64');
const OTHER = crypto.randomBytes(51).toString('base64');
const PORTAL = ['100.124.172.97', 'fd7a:115c:a1e0::1'];
const STRICT = `from="100.124.172.97",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ${BLOB} fff-portal@fff-portal`;
const login = (user: string, addr: string, blob = BLOB) => `sshd[1]: Accepted publickey for ${user} from ${addr} port 50123 ssh2: ED25519 ${fingerprintOf(blob)}`;

test('parseAuthorizedLine: options with quoted commas, the key, comments and junk', () => {
  const p = parseAuthorizedLine(`from="100.1.2.3,fd7a::1",command="echo a b",no-pty ssh-ed25519 ${BLOB} c`);
  assert.equal(p?.blob, BLOB);
  assert.deepEqual(p?.options, [{ name: 'from', value: '100.1.2.3,fd7a::1' }, { name: 'command', value: 'echo a b' }, { name: 'no-pty' }]);
  assert.deepEqual(parseAuthorizedLine(`ssh-ed25519 ${BLOB}`)?.options, []);
  assert.equal(parseAuthorizedLine('# ssh-ed25519 x'), undefined);
  assert.equal(parseAuthorizedLine('garbage'), undefined);
});

test('fromAllows: exact, glob, CIDR, negation, IPv4-mapped', () => {
  assert.equal(fromAllows('100.124.172.97', '100.124.172.97'), true);
  assert.equal(fromAllows('100.124.172.97', '100.124.172.98'), false);
  assert.equal(fromAllows('100.*', '100.9.9.9'), true);
  assert.equal(fromAllows('100.64.0.0/10', '100.124.172.97'), true);
  assert.equal(fromAllows('100.64.0.0/10', '203.0.113.7'), false);
  assert.equal(fromAllows('100.*,!100.1.1.1', '100.1.1.1'), false);
  assert.equal(fromAllows('100.124.172.97', '::ffff:100.124.172.97'), true);
  assert.equal(fromAllows('fd7a:115c:a1e0::1', 'FD7A:115C:A1E0::1'), true);
});

test('a strict line, logins from the portal: ok, no warnings', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: `ssh-ed25519 ${OTHER} me\n${STRICT}\n` }], logins: { text: login('ben', '100.124.172.97'), source: 'log' } });
  assert.deepEqual(a.warnings, []);
  assert.equal(a.loginsOk, 1);
  assert.match(auditLine(a), /1 key line\(s\).*1 from the portal, 0 from elsewhere \(1 sshd record\(s\) read\)\. ok$/);
});

test('what enforce would change: no from=, missing options, duplicates, a wide from=, logins from elsewhere', () => {
  const text = [`ssh-ed25519 ${BLOB} hand`, `from="100.*",no-agent-forwarding ssh-ed25519 ${BLOB}`].join('\n');
  const a = auditPortalSsh({
    blob: BLOB,
    portalAddrs: PORTAL,
    files: [{ file: 'k', text }],
    logins: { text: [login('ben', '100.124.172.97'), login('ben', 'fd7a:115c:a1e0::1'), login('ben', '100.70.1.2'), login('ben', '100.70.1.2'), login('ben', '100.70.1.2', OTHER)].join('\n'), source: 'log' },
    sudoNoPassword: true,
  });
  const w = a.warnings.join('\n');
  assert.match(w, /would keep one line: 2 lines/);
  assert.match(w, /would add from=: k:1/);
  assert.match(w, /would add no-agent-forwarding, no-port-forwarding, no-X11-forwarding to k:1/);
  assert.match(w, /would add no-port-forwarding, no-X11-forwarding to k:2/);
  assert.match(w, /would refuse 2 login\(s\) .* from 100\.70\.1\.2/, 'another key from there is not counted');
  assert.match(w, /sudo rule that needs no password/);
  assert.equal(a.loginsOk, 2, 'the IPv6 address counts as the portal');
  assert.doesNotMatch(w, /would narrow/, '100.* stays on the tailnet');
});

test('a from= that allows the whole internet, or no portal address', () => {
  const w1 = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: `from="*",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ${BLOB}` }], logins: { text: '', source: 'log' } }).warnings;
  assert.match(w1.join(), /would narrow from=/);
  const w2 = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: `from="100.1.1.1" ssh-ed25519 ${BLOB}` }], logins: { text: '', source: 'log' } }).warnings;
  assert.match(w2.join(), /would rewrite from=/);
});

test('unused machine: would remove the key, and says so if the portal logged in anyway', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: STRICT }], logins: { text: login('x', '100.124.172.97'), source: 'log' }, unused: true });
  assert.match(a.warnings.join(), /would remove/);
  assert.match(a.warnings.join(), /logged in 1 time/);
  assert.match(auditLine(a, { unused: true, admin: false }), /not an administrator; portal: unused here/);
});

test('unread files and logins are reported, never as fine', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'admin', unread: 'no access' }], logins: { unread: 'denied', source: 'ev' } });
  const l = auditLine(a);
  assert.match(l, /WARNING .*cannot tell: admin \(no access\) is unread/);
  assert.match(l, /cannot tell: logins unread \(ev: denied\)/);
  assert.doesNotMatch(l, /\. ok$/);
});

test('w7729 B1: everything unread (Windows, unelevated) is a warning, never ok', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'C:/ProgramData/ssh/administrators_authorized_keys', unread: 'no access' }, { file: 'C:/Users/x/.ssh/authorized_keys', text: '' }], logins: { unread: 'UnauthorizedAccessException', source: 'ev' } });
  assert.ok(a.warnings.length >= 2);
  assert.match(auditLine(a, { admin: true }), /^no key line; account: administrator\. WARNING/);
});

test('w7729 B2: no key line in files that were all read, on a used machine, is a warning', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: `ssh-ed25519 ${OTHER}` }], logins: { text: login('a', '100.124.172.97', OTHER), source: 'log' } });
  assert.match(a.warnings.join(), /no line authorizes the portal's key in the files read \(k\)/);
  const u = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: '' }], logins: { text: 'x', source: 'log' }, unused: true });
  assert.deepEqual(u.warnings, [], 'an unused machine without the key is what enforce wants');
});

test('a reader that ran but returned no sshd record says so, never ok', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: STRICT }], logins: { text: '-- No entries --\n', source: 'journal' } });
  assert.deepEqual(a.warnings, []);
  assert.match(auditLine(a), /\(0 sshd record\(s\) read\)\. no logins seen to check/);
  assert.equal(recordCount('Filtering the log data using "process BEGINSWITH \\"sshd\\""\nTimestamp (process)[PID]\n'), 0);
});

test('unknown portal addresses: says so, and judges no login as refused', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: [], files: [{ file: 'k', text: STRICT }], logins: { text: login('a', '100.9.9.9'), source: 'log' } });
  assert.match(a.warnings.join(), /portal's own addresses are unknown/);
  assert.deepEqual(a.wouldRefuse, []);
});

test('IPv6: long and short forms, CIDR; restrict is not "also carries"', () => {
  assert.equal(sameAddress('FD7A:115C:A1E0:0:0:0:0:1', 'fd7a:115c:a1e0::1'), true);
  assert.equal(fromAllows('fd7a:115c:a1e0::/48', 'fd7a:115c:a1e0::1'), true);
  assert.equal(fromAllows('fd7a:115c:a1e0::/48', 'fd7a:115c:a1e1::1'), false);
  assert.equal(fromAllows('fd7a:115c:a1e0:0:0:0:0:1', 'fd7a:115c:a1e0::1'), true);
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: ['fd7a:115c:a1e0::1'], files: [{ file: 'k', text: `from="fd7a:115c:a1e0::1",restrict ssh-ed25519 ${BLOB}` }], logins: { text: login('a', 'fd7a:115c:a1e0:0:0:0:0:1'), source: 'log' } });
  assert.deepEqual(a.warnings, []);
  assert.equal(a.loginsOk, 1);
  assert.match(auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: `from="*:*" ssh-ed25519 ${BLOB}` }], logins: { text: '', source: 'log' } }).warnings.join(), /would narrow/);
});

test('the audit line never carries the key or its fingerprint', () => {
  const a = auditPortalSsh({ blob: BLOB, portalAddrs: PORTAL, files: [{ file: 'k', text: `ssh-ed25519 ${BLOB}` }], logins: { text: login('a', '100.9.9.9'), source: 'log' } });
  const l = auditLine(a, { admin: true });
  assert.ok(!l.includes(BLOB) && !l.includes(fingerprintOf(BLOB)) && !l.includes(fingerprintOf(BLOB).slice(7, 20)));
});

test('parseSshdLogins: macOS unified log and journal lines', () => {
  const g = parseSshdLogins(`2026-12-02 10:00:00.1 localhost sshd-session[123]: Accepted publickey for benryding from 100.124.172.97 port 51000 ssh2: ED25519 ${fingerprintOf(BLOB)}\nnoise`);
  assert.deepEqual(g, [{ user: 'benryding', addr: '100.124.172.97', fingerprint: fingerprintOf(BLOB) }]);
});

test('keyFiles: root.json authorized-key files and the account file, deduplicated; the blob from the note', async () => {
  const root = JSON.stringify({ outside: [{ kind: 'authorized-key', name: '/h/.ssh/authorized_keys', note: BLOB }, { kind: 'other', name: 'x' }] });
  const r = await keyFiles('/r', '/h', (f) => (f.endsWith('root.json') ? root : ''));
  assert.deepEqual(r.files, ['/h/.ssh/authorized_keys'], 'the same file in / and the OS separator is read once');
  assert.equal(r.blob, BLOB);
  assert.deepEqual((await keyFiles(undefined, '/h', () => { throw new Error('none'); })).files, [path.join('/h', '.ssh', 'authorized_keys')]);
});

test('readPortalSshAudit: missing file is empty, no access is unread, an account outside the journal groups is unread', async () => {
  const files: Record<string, string | NodeJS.ErrnoException> = {
    '/r/root.json': JSON.stringify({ outside: [{ kind: 'authorized-key', name: 'C:/ProgramData/ssh/administrators_authorized_keys', note: BLOB }] }),
    'C:/ProgramData/ssh/administrators_authorized_keys': Object.assign(new Error('EPERM'), { code: 'EPERM' }),
  };
  const read = (f: string) => {
    // path.join gives \r\root.json on Windows (the daily Windows run, review w7741).
    const v = files[f.replace(/\\/g, '/')];
    if (v === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    if (typeof v !== 'string') throw v;
    return v;
  };
  const calls: string[] = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'journalctl') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'id') return { code: 0, stdout: 'ben sudo', stderr: '' };
    return { code: 1, stdout: '', stderr: 'sudo: a password is required' };
  };
  const r = await readPortalSshAudit({ cfg: { addrs: PORTAL, mode: 'warn' }, root: '/r', run: run as never, platform: 'linux', home: '/h', read });
  assert.ok(r);
  assert.equal(r.admin, true);
  assert.match(r.audit.unread.join(), /administrators_authorized_keys \(no access as this account/);
  assert.match(r.audit.loginsUnread ?? '', /journal: .*none of systemd-journal, adm or wheel/);
  assert.ok(!calls.some((c) => c.startsWith('journalctl')), 'a reader that would see only the account journal is not trusted');
  assert.ok(calls.some((c) => c === 'sudo -n -k -l true'));
  assert.ok(!r.audit.warnings.some((w) => /sudo/.test(w)));
});

test('readPortalSshAudit: journal reader with rights, its hint, and no sudo try for a non-admin', async () => {
  const root = JSON.stringify({ outside: [{ kind: 'authorized-key', name: '/h/.ssh/authorized_keys', note: BLOB }] });
  const mk = (stderr: string) => {
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'id') return { code: 0, stdout: 'ben adm', stderr: '' };
      if (cmd === 'journalctl') return { code: 0, stdout: login('ben', '100.124.172.97'), stderr };
      return { code: 1, stdout: '', stderr: '' };
    };
    return { calls, run };
  };
  const a = mk('');
  const r = await readPortalSshAudit({ cfg: { addrs: PORTAL, mode: 'warn' }, root: '/r', run: a.run as never, platform: 'linux', home: '/h', uid: 1000, read: (f) => (f.endsWith('root.json') ? root : STRICT) });
  assert.equal(r?.audit.loginsOk, 1);
  assert.equal(r?.admin, false);
  assert.ok(!a.calls.some((c) => c.startsWith('sudo')), 'sudo is not asked for a non-admin account');
  assert.ok(!a.calls.some((c) => / -q( |$)/.test(c)), 'no -q: it hides the rights warning');
  const b = mk('Hint: You are currently not seeing messages from other users and the system.');
  const r2 = await readPortalSshAudit({ cfg: { addrs: PORTAL, mode: 'warn' }, root: '/r', run: b.run as never, platform: 'linux', home: '/h', uid: 1000, read: (f) => (f.endsWith('root.json') ? root : STRICT) });
  assert.match(r2?.audit.loginsUnread ?? '', /not seeing messages/);
  assert.equal(readsSystemJournal(['ben'], 0), true);
  assert.equal(readsSystemJournal(['ben', 'systemd-journal'], 1000), true);
  assert.equal(readsSystemJournal(['ben', 'sudo'], 1000), false);
});

test('readPortalSshAudit: Windows access denied is unread, an empty window is a read', async () => {
  const root = JSON.stringify({ outside: [{ kind: 'authorized-key', name: 'C:/ProgramData/ssh/administrators_authorized_keys', note: BLOB }] });
  const read = (f: string) => {
    if (f.endsWith('root.json')) return root;
    if (f.startsWith('C:/ProgramData')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return '';
  };
  const run = (ev: { code: number; stdout: string; stderr: string }) => (async (cmd: string, args: string[]) => (args.join(' ').includes('Get-WinEvent') ? ev : { code: 0, stdout: 'admin=1', stderr: '' })) as never;
  const denied = await readPortalSshAudit({ cfg: { addrs: PORTAL, mode: 'warn' }, root: '/r', run: run({ code: 3, stdout: '', stderr: 'UnauthorizedAccessException: Attempted to perform an unauthorized operation.' }), platform: 'win32', home: 'C:/Users/x', read });
  assert.match(denied?.audit.loginsUnread ?? '', /UnauthorizedAccessException/);
  assert.match(auditLine(denied!.audit), /WARNING/);
  const empty = await readPortalSshAudit({ cfg: { addrs: PORTAL, mode: 'warn' }, root: '/r', run: run({ code: 0, stdout: '', stderr: '' }), platform: 'win32', home: 'C:/Users/x', read });
  assert.equal(empty?.audit.records, 0);
});

test('readPortalSshAudit: no key known means no audit', async () => {
  const r = await readPortalSshAudit({ cfg: { addrs: [], mode: 'warn' }, run: (async () => ({ code: 0, stdout: '', stderr: '' })) as never, platform: 'darwin', home: '/h', read: () => '' });
  assert.equal(r, undefined);
});

test('loginReadCommand: a reader on each OS, read only', () => {
  for (const p of ['darwin', 'linux', 'win32'] as const) assert.ok(loginReadCommand(p));
  assert.equal(loginReadCommand('darwin')?.cmd, '/usr/bin/log');
  assert.ok(loginReadCommand('darwin')!.args.includes('--info'), 'sshd logs Accepted at info level');
  assert.ok(!loginReadCommand('linux')!.args.includes('-q'));
  const w = loginReadCommand('win32')!.args.join(' ');
  assert.match(w, /Get-WinEvent -LogName 'OpenSSH\/Operational' -FilterXPath .*timediff\(@SystemTime\) <= 3900000/);
  assert.doesNotMatch(w, /FilterHashtable/);
});

test('portal side: config validation, unused, message, tailnet addresses', async () => {
  assert.equal(portalSshConfigError({ unused: ['ffbox', 'm3'] }), undefined);
  assert.match(portalSshConfigError({ mode: 'enforce' }) ?? '', /no setting "mode"/);
  assert.match(portalSshConfigError({ unused: ['a b'] }) ?? '', /machine ids/);
  assert.equal(portalSshUnused(undefined, 'FFBox'), true);
  assert.equal(portalSshUnused(undefined, 'beast'), false);
  assert.equal(portalSshUnused(undefined, 'lothlaptop', true), true);
  assert.equal(portalSshUnused({ unused: [] }, 'ffbox'), false);
  assert.deepEqual(portalSshMessage(`ssh-ed25519 ${BLOB} fff-portal@fff-portal\n`, PORTAL, false), { type: 'portal_ssh', blob: BLOB, addrs: PORTAL, mode: 'warn' });
  assert.deepEqual(portalSshMessage(undefined, [], true), { type: 'portal_ssh', addrs: [], mode: 'warn', unused: true });
  const addrs = await tailnetAddresses(async () => ({ code: 0, stdout: '100.124.172.97\nfd7a:115c:a1e0::9f01:ac61\n' }));
  assert.deepEqual(addrs, ['100.124.172.97', 'fd7a:115c:a1e0::9f01:ac61']);
  assert.deepEqual(await tailnetAddresses(async () => ({ code: 1, stdout: '' })), []);
});
