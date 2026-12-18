/**
 * w7032: how the installer's elevated half gets its steps, and what it checks before it runs them.
 *
 * The non-elevated installer (worker.ts elevatedSteps) writes the steps JSON to %TEMP%, a folder any process of the
 * same account can write. Before w7032 the elevated half (`worker.ts elevated --steps <file>`) ran whatever that file
 * held when it read it, so a process of the same account could swap it between the write and the read.
 *
 * Now the caller puts the SHA-256 of the exact bytes it wrote on the elevated command line (`--sha256`), which no
 * process of the account can change once the UAC prompt has started it. The elevated half reads the file ONCE into
 * memory, hashes those bytes and parses those same bytes: a swapped or edited file is refused, and nothing re-reads
 * the file after the check (no window between the check and the use). A size cap keeps a huge planted file out.
 *
 * Every step's fields are also checked (checkSteps): the script each runs is this code's own firewall.ps1 or
 * devdrive.ps1, the firewall paths are under the worker root given on the command line, the key file is the shared
 * administrators_authorized_keys, a SID looks like a SID, and only the parameters those scripts take appear. Since
 * w7035 the installer passes `--check enforce`, which refuses before any step runs; a command line with no --check (an
 * installer from before w7035) only warns.
 *
 * Recovery that needs nobody at the machine, in the environment of the (non-elevated) caller, set over the portal's ssh:
 * FFW_ELEVATED_HASH=warn puts `--hash warn` on the elevated command line (the hash check only warns), and
 * FFW_ELEVATED_CHECK=warn puts `--check warn` there (the field check only warns, as before w7035).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** What needs administrator rights on Windows, done in ONE elevated step (one UAC prompt). worker.ts re-exports it. */
export type ElevatedStep = { kind: 'firewall'; args: string[] } | { kind: 'defender'; args: string[] } | { kind: 'authorize-key'; file: string; line: string; strict?: true } | { kind: 'revoke-key'; file: string; blob: string } | { kind: 'dev-drive'; args: string[] } | { kind: 'read-log-task'; action: 'add' | 'remove'; sid?: string } | { kind: 'baseline-runner'; action: 'add' | 'remove'; machine?: string };

/** The largest steps file the elevated half reads (a real one is a few KB: the firewall step's paths). */
export const MAX_STEPS_BYTES = 64 * 1024;

/**
 * The steps file's bytes, read once through one handle and at most MAX_STEPS_BYTES + 1 of them (w7034 review: a huge
 * file must not be pulled into the elevated half's memory before the cap refuses it). The extra byte lets
 * stepsFromBytes see that it was over.
 */
export function readStepsFile(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const want = Math.min(fs.fstatSync(fd).size, MAX_STEPS_BYTES) + 1;
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, null);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

export const sha256Hex = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex');

export type CheckMode = 'enforce' | 'warn';
export const checkMode = (v: string | undefined, fallback: CheckMode): CheckMode => (v === 'warn' || v === 'enforce' ? v : fallback);

/**
 * The steps from the bytes the elevated half read once, checked against the hash from its command line.
 * `hash` 'enforce' (the default) throws on a malformed or wrong hash (an absent one only warns: an installer from before w7032); 'warn' returns the problem in `warnings` and goes on.
 */
export function stepsFromBytes(bytes: Buffer, expected: string | undefined, hash: CheckMode = 'enforce'): { steps: ElevatedStep[]; warnings: string[] } {
  const warnings: string[] = [];
  const refuse = (why: string) => {
    if (hash === 'enforce') throw new Error(`refused the steps file: ${why}`);
    warnings.push(`WARNING: the steps file (w7032, hash check warn-only by FFW_ELEVATED_HASH=warn): ${why}`);
  };
  if (bytes.length > MAX_STEPS_BYTES) throw new Error(`refused the steps file: over the ${MAX_STEPS_BYTES} bytes a real one stays under`);
  // w7034 review: an installer from before w7032 still in memory (an update's old process launching the new worker.ts)
  // sends no --sha256 at all and cannot send --hash warn. It ran unchecked before w7032 too, and no process of the
  // account can take the hash off a newer caller's elevated command line, so an absent hash only warns. One that is
  // there but malformed is refused like a mismatch.
  if (expected === undefined || expected === '') warnings.push('WARNING: the steps file (w7032): no SHA-256 on the command line (--sha256): an installer from before w7032 launched this; its file ran unchecked');
  else if (!/^[0-9a-f]{64}$/.test(expected)) refuse('the SHA-256 on the command line (--sha256) is not 64 hex digits');
  else if (sha256Hex(bytes) !== expected) refuse('its SHA-256 is not the one the installer wrote (it was replaced or edited after the write)');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    throw new Error(`refused the steps file: not JSON (${(e as Error).message})`);
  }
  if (!Array.isArray(parsed)) throw new Error('refused the steps file: not a list of steps');
  return { steps: parsed as ElevatedStep[], warnings };
}

export interface CheckContext {
  platform: NodeJS.Platform;
  /** The worker root from the elevated command line (`--root`); the firewall step's paths must be under it. */
  root?: string;
  /** This code's own scripts: a step runs only these. */
  firewallScript: string;
  defenderScript?: string;
  devDriveScript: string;
  /** The shared admin key file (portalSsh.ts authorizedKeysFile(win32, _, true)). */
  adminKeysFile: string;
}

/**
 * A Windows SID: S-1-5-21-… (a local or domain account), S-1-12-1-… (an Entra ID account, w7034 review), or a
 * well-known one such as S-1-5-18. Digits and dashes only, so nothing else can ride in the value.
 */
export const SID_RE = /^S-1-\d{1,3}(-\d{1,10}){1,15}$/;
const SSH_KEY_TYPE = '(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\\.com|sk-ecdsa-sha2-nistp256@openssh\\.com)';
/** server/machineSsh.ts authorizedKeyLine: an optional from="<address>", the fixed options, the key, an optional comment. */
const KEY_LINE_RE = new RegExp(`^(from="[0-9A-Fa-f.:/,*]{1,200}",)?no-agent-forwarding,no-port-forwarding,no-X11-forwarding ${SSH_KEY_TYPE} [A-Za-z0-9+/]{16,4096}={0,3}( [!-~]{1,200})?$`);
const KEY_BLOB_RE = /^[A-Za-z0-9+/]{16,4096}={0,3}$/;
/**
 * An account as whoami prints it: DOMAIN\\name, a bare name, or a UPN (ben@contoso.com, an Entra ID account), in any
 * script (w7034 review: non-ASCII names). Windows forbids " / \\ [ ] : ; | = , + * ? < > in a user name; so does this,
 * and control characters, so the value cannot carry another parameter or a second line.
 */
const ACCOUNT_PART = '[^"/\\\\\\[\\]:;|=,+*?<>\\p{Cc}]';
const ACCOUNT_RE = new RegExp(`^${ACCOUNT_PART}{1,256}(\\\\${ACCOUNT_PART}{1,256})?$`, 'u');
/** A firewall group suffix (--firewall-suffix, -GroupSuffix). worker.ts firewallSuffixFlag refuses anything else when the option is read. */
export const SUFFIX_RE = /^[A-Za-z0-9 ._()-]{1,64}$/;

/** firewall.ps1's parameters (worker.ts firewallArgs) and what each value must be. */
const FIREWALL_PARAMS: Record<string, 'path' | 'paths' | 'int' | 'switch' | 'unity' | 'suffix'> = {
  '-Root': 'path',
  '-Pairs': 'int',
  '-AgentNode': 'path',
  '-AgentNodeAnyAddress': 'switch',
  '-StaleUnder': 'path',
  '-FfuServer': 'paths',
  '-Remove': 'switch',
  // w8483: delete only the Windows-prompt rules on programs that are gone (worker.ts prompt-rules --remove-gone).
  '-RemoveGone': 'switch',
  '-UnityExe': 'unity',
  '-GroupSuffix': 'suffix',
};
/** devdrive.ps1's param() block. */
const DEVDRIVE_PARAMS: Record<string, 'action' | 'local' | 'int' | 'letter' | 'letters' | 'account' | 'sid' | 'switch' | 'daemonjson'> = {
  '-Action': 'action',
  '-Root': 'local',
  '-MaxGB': 'int',
  '-Letter': 'letter',
  '-User': 'account',
  '-UserSid': 'sid',
  '-Skip': 'letters',
  '-NoTasks': 'switch',
  '-WorkerRoot': 'local',
  '-DaemonConfig': 'daemonjson',
};
/** defender.ps1's param() block (w9743): strictly scoped to the worker Dev Drive letter (never C:) and optional worker root subfolder. */
const DEFENDER_PARAMS: Record<string, 'action' | 'devletter' | 'workerroot' | 'switch'> = {
  '-Action': 'action',
  '-Letter': 'devletter',
  '-WorkerRoot': 'workerroot',
  // w9801: the root's own volume is the ReFS drive (BEAST's F:\ffw): exclude the worker root only, never the whole drive.
  '-RootOnly': 'switch',
};
const PS_PREFIX = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'];
const PS_PREFIX_DEVDRIVE = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];

/**
 * What is wrong with the steps, one sentence each; empty when every field is in range. Pure: the tests run it on every
 * OS with Windows paths.
 */
export function checkSteps(steps: unknown[], c: CheckContext): string[] {
  const p = c.platform === 'win32' ? path.win32 : path.posix;
  const fold = (s: string) => (c.platform === 'win32' ? s.toLowerCase() : s);
  const same = (a: string, b: string) => fold(p.normalize(a)) === fold(p.normalize(b));
  // An absolute, normalized path with no `..` and (Windows) on a drive letter, not a share or a device path.
  const plain = (v: string) => typeof v === 'string' && v.length < 1024 && !/[\0\r\n"]/.test(v) && p.isAbsolute(v) && !v.split(/[\\/]/).includes('..') && (c.platform !== 'win32' || /^[A-Za-z]:\\/.test(v));
  const under = (v: string) => {
    if (!plain(v) || !c.root) return false;
    const rel = p.relative(fold(p.normalize(c.root)), fold(p.normalize(v)));
    return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
  };
  const out: string[] = [];
  if (!Array.isArray(steps)) return ['the steps are not a list'];
  const params = (n: number, args: string[], spec: Record<string, string>, value: (kind: string, flag: string, v: string) => string | undefined) => {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      const kind = spec[flag];
      if (!kind) {
        // What follows an unknown parameter cannot be read as parameters: one problem, and stop.
        out.push(`step ${n}: ${JSON.stringify(flag).slice(0, 80)} is not a parameter its script takes`);
        break;
      }
      if (kind === 'switch') continue;
      const v = args[++i];
      if (typeof v !== 'string') {
        out.push(`step ${n}: ${flag} has no value`);
        continue;
      }
      const why = value(kind, flag, v);
      if (why) out.push(`step ${n}: ${flag} ${JSON.stringify(v).slice(0, 120)} ${why}`);
    }
  };
  const prefixed = (n: number, args: unknown, prefix: string[], script: string): string[] | undefined => {
    if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
      out.push(`step ${n}: its args are not a list of strings`);
      return undefined;
    }
    const a = args as string[];
    if (prefix.some((x, i) => a[i] !== x) || typeof a[prefix.length] !== 'string' || !same(a[prefix.length], script)) {
      out.push(`step ${n}: it does not run this code's own ${p.basename(script)} (${JSON.stringify(a.slice(0, prefix.length + 1)).slice(0, 200)})`);
      return undefined;
    }
    return a.slice(prefix.length + 1);
  };
  steps.forEach((s, i) => {
    const n = i + 1;
    if (!s || typeof s !== 'object') return void out.push(`step ${n}: not an object`);
    const st = s as Record<string, unknown>;
    // action and sid are the read log task's alone (w7075 finding 4); its branch refuses the others' fields
    const extra = Object.keys(st).filter((k) => !['kind', 'args', 'file', 'line', 'blob', ...(st.kind === 'read-log-task' ? ['action', 'sid'] : []), ...(st.kind === 'baseline-runner' ? ['action', 'machine'] : []), ...(st.kind === 'authorize-key' ? ['strict'] : [])].includes(k));
    if (extra.length) out.push(`step ${n}: unknown field(s) ${extra.join(', ')}`);
    if (st.kind === 'firewall') {
      if (!c.root) out.push(`step ${n}: a firewall step needs the worker root on the command line (--root)`);
      const rest = prefixed(n, st.args, PS_PREFIX, c.firewallScript);
      if (!rest) return;
      params(n, rest, FIREWALL_PARAMS, (kind, _flag, v) => {
        if (kind === 'path') return under(v) ? undefined : `is not under the worker root ${c.root ?? '(none given)'}`;
        if (kind === 'paths') return v.split(';').every(under) ? undefined : `has a path not under the worker root ${c.root ?? '(none given)'}`;
        if (kind === 'int') return /^\d{1,3}$/.test(v) ? undefined : 'is not a small whole number';
        if (kind === 'unity') return v.split(';').every((x) => plain(x) && /[\\/]Unity\.exe$/i.test(x)) ? undefined : 'is not a list of absolute paths to Unity.exe';
        return SUFFIX_RE.test(v) ? undefined : 'is not a short group suffix';
      });
    } else if (st.kind === 'defender') {
      const script = c.defenderScript ?? p.join(p.dirname(c.firewallScript), 'defender.ps1');
      const rest = prefixed(n, st.args, PS_PREFIX_DEVDRIVE, script);
      if (!rest) return;
      params(n, rest, DEFENDER_PARAMS, (kind, _flag, v) => {
        if (kind === 'action') return ['ensure', 'status', 'remove'].includes(v) ? undefined : 'is not ensure, status or remove';
        if (kind === 'devletter') return /^[A-Za-z]$/.test(v) && v.toUpperCase() !== 'C' ? undefined : 'is not a non-C drive letter';
        // WorkerRoot: absolute local path under c.root (when provided), never a drive root (e.g. C:\ or D:\), never under \Users\.
        if (!plain(v)) return 'is not an absolute local path';
        if (/^[A-Za-z]:\\?$/.test(v)) return 'must not be a drive root';
        if (/^[A-Za-z]:\\users(\\|$)/i.test(v)) return 'must not be under Users';
        if (c.root && !under(v)) return `is not under the worker root ${c.root}`;
        return undefined;
      });
      // w9801: -RootOnly excludes the worker root alone, so it needs one, on the drive it names.
      if (rest.includes('-RootOnly')) {
        const wr = rest[rest.indexOf('-WorkerRoot') + 1];
        const letter = rest[rest.indexOf('-Letter') + 1];
        if (!rest.includes('-WorkerRoot') || typeof wr !== 'string') out.push(`step ${n}: -RootOnly needs -WorkerRoot`);
        else if (typeof letter === 'string' && !wr.toUpperCase().startsWith(`${letter.toUpperCase()}:\\`)) out.push(`step ${n}: -RootOnly's -WorkerRoot ${JSON.stringify(wr).slice(0, 120)} is not on ${letter}:`);
      }
    } else if (st.kind === 'dev-drive') {
      const rest = prefixed(n, st.args, PS_PREFIX_DEVDRIVE, c.devDriveScript);
      if (!rest) return;
      params(n, rest, DEVDRIVE_PARAMS, (kind, _flag, v) => {
        if (kind === 'action') return ['ensure', 'status', 'remove'].includes(v) ? undefined : 'is not ensure, status or remove';
        if (kind === 'local') return plain(v) ? undefined : 'is not an absolute local path';
        if (kind === 'daemonjson') return plain(v) && /[\\/]daemon\.json$/i.test(v) ? undefined : 'is not a daemon.json';
        if (kind === 'int') return /^\d{1,6}$/.test(v) ? undefined : 'is not a whole number';
        if (kind === 'letter') return /^[A-Za-z]$/.test(v) ? undefined : 'is not a drive letter';
        if (kind === 'letters') return /^[A-Za-z](,[A-Za-z])*$/.test(v) ? undefined : 'is not a list of drive letters';
        if (kind === 'sid') return SID_RE.test(v) ? undefined : 'is not a SID';
        return ACCOUNT_RE.test(v) ? undefined : 'is not an account name';
      });
    } else if (st.kind === 'authorize-key' || st.kind === 'revoke-key') {
      if (typeof st.file !== 'string' || !same(st.file, c.adminKeysFile)) out.push(`step ${n}: the key file ${JSON.stringify(st.file).slice(0, 200)} is not ${c.adminKeysFile}`);
      if (st.kind === 'authorize-key' && (typeof st.line !== 'string' || !KEY_LINE_RE.test(st.line))) out.push(`step ${n}: the key line is not one portal key line (server/machineSsh.ts authorizedKeyLine)`);
      // w7957: an enforce machine's key step is strict (portalSsh.ts withStrictKey); the flag is true or absent.
      if (st.kind === 'authorize-key' && st.strict !== undefined && st.strict !== true) out.push(`step ${n}: strict is not true (w7957)`);
      if (st.kind === 'revoke-key' && (typeof st.blob !== 'string' || !KEY_BLOB_RE.test(st.blob))) out.push(`step ${n}: the key to remove is not one base64 key blob`);
    } else if (st.kind === 'read-log-task') {
      // w6599: the read log's SYSTEM task; it builds machine/winReadLog.cs from this code's own checkout, so only these two fields
      if (st.action !== 'add' && st.action !== 'remove') out.push(`step ${n}: the read log task's action is not add or remove`);
      if (st.action === 'add' && (typeof st.sid !== 'string' || !SID_RE.test(st.sid))) out.push(`step ${n}: the read log task's account is not a SID`);
      if (st.action === 'remove' && st.sid !== undefined) out.push(`step ${n}: a read log task removal takes no account`);
      if (st.args !== undefined || st.file !== undefined || st.line !== undefined || st.blob !== undefined) out.push(`step ${n}: a read log task step takes only action and sid`);
    } else if (st.kind === 'baseline-runner') {
      // w7248: the baseline runner's SYSTEM task; its runner is the one beside this code (the checked copy), so only these two fields
      if (st.action !== 'add' && st.action !== 'remove') out.push(`step ${n}: the baseline runner's action is not add or remove`);
      if (st.action === 'add' && (typeof st.machine !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(st.machine))) out.push(`step ${n}: the baseline runner's machine is not a machine name`);
      if (st.action === 'remove' && st.machine !== undefined) out.push(`step ${n}: a baseline runner removal takes no machine`);
      if (st.args !== undefined || st.file !== undefined || st.line !== undefined || st.blob !== undefined) out.push(`step ${n}: a baseline runner step takes only action and machine`);
    } else out.push(`step ${n}: unknown kind ${JSON.stringify(st.kind).slice(0, 80)}`);
  });
  return out;
}
