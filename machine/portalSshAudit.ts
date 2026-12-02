/**
 * w7722, warn only: how the portal's ssh key is authorized on this machine, and which of its logins a stricter entry
 * would refuse. Nothing here changes a file, an account or sshd; it reads and reports (lothsahn's lockout rule: "warn-only
 * first: log what would be refused, and refuse nothing"). docs/portal-ssh-key.md has the design and the enforce stage.
 *
 * What it reads, as the daemon's own account (never elevated):
 * - the authorized_keys file the installer wrote the portal's key to (root.json's `authorized-key` entry) and the
 *   account's own ~/.ssh/authorized_keys: every line carrying the portal's key, with its options. Windows'
 *   administrators_authorized_keys is Administrators' and SYSTEM's only, so an unelevated daemon reports it unreadable;
 * - sshd's own record of the logins of the last 65 minutes: macOS's unified log, Linux's journal, Windows'
 *   OpenSSH/Operational event log. A login by the portal's key (its SHA256 fingerprint) from an address the portal's
 *   `from=` does not cover is one an enforced entry would refuse;
 * - whether the account can act as an administrator: Windows' Administrators group, a Mac's admin group, Linux's sudo
 *   or wheel group, and, for an admin account only, whether `sudo -n -l` answers without a password (a rule that needs
 *   none; `-l` lists and runs nothing).
 *
 * A key or a fingerprint is never printed: a line is named by its file and line number and its options only.
 */
import crypto from 'node:crypto';

/** The options a strict entry carries besides from= (server/machineSsh.ts AUTHORIZED_OPTIONS). */
export const STRICT_OPTIONS = ['no-agent-forwarding', 'no-port-forwarding', 'no-X11-forwarding'] as const;

const KEY_TYPE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;

/** ssh's fingerprint of a public key's base64 (`ssh-keygen -lf`'s SHA256 form). */
export function fingerprintOf(blob: string): string {
  return `SHA256:${crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/** An authorized_keys line split into its options (in order, quotes kept off) and its key's base64, or undefined. */
export function parseAuthorizedLine(line: string): { options: { name: string; value?: string }[]; blob: string } | undefined {
  const t = line.trim();
  if (!t || t.startsWith('#')) return undefined;
  // The options field ends at the first space outside double quotes (sshd(8), AUTHORIZED_KEYS FILE FORMAT).
  const words: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of t) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && /\s/.test(ch)) {
      if (cur) words.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) words.push(cur);
  const at = words.findIndex((w) => KEY_TYPE.test(w));
  if (at < 0 || at > 1 || !words[at + 1]) return undefined;
  const optText = at === 1 ? words[0]! : '';
  const options: { name: string; value?: string }[] = [];
  let part = '';
  quoted = false;
  for (const ch of `${optText},`) {
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      if (part) {
        const eq = part.indexOf('=');
        options.push(eq < 0 ? { name: part.toLowerCase() } : { name: part.slice(0, eq).toLowerCase(), value: part.slice(eq + 1).replace(/^"|"$/g, '') });
      }
      part = '';
      continue;
    }
    part += ch;
  }
  return { options, blob: words[at + 1]! };
}

const v4 = (a: string) => (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a) && a.split('.').every((x) => Number(x) <= 255) ? a.split('.').reduce((n, x) => n * 256 + Number(x), 0) : undefined);

/** An IPv6 address as a 128-bit number, so long and short forms compare equal; undefined when it is not one. */
export function v6(a: string): bigint | undefined {
  if (!a.includes(':')) return undefined;
  const parts = a.split('::');
  if (parts.length > 2) return undefined;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (parts.length === 2 ? fill < 1 : head.length !== 8) return undefined;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

/** An address as sshd compares it: an IPv4-mapped IPv6 address is its IPv4, a zone and brackets are dropped. */
export const plainAddress = (a: string) => a.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1').toLowerCase();

/** Whether two addresses are the same address (IPv6 in any of its written forms). */
export function sameAddress(a: string, b: string): boolean {
  const x = plainAddress(a);
  const y = plainAddress(b);
  if (x === y) return true;
  const p = v6(x);
  const q = v6(y);
  return p !== undefined && p === q;
}

/**
 * Whether `addr` matches a from= pattern list as sshd's match_hostname/addr_match_list does: comma separated, `*` and `?`
 * wildcards, IPv4 and IPv6 CIDR, `!` negation (a negated match refuses). Host names are not resolved here, so a name
 * pattern matches only literally.
 */
export function fromAllows(patterns: string, addr: string): boolean {
  const a = plainAddress(addr);
  let ok = false;
  for (const raw of patterns.split(',')) {
    const neg = raw.startsWith('!');
    const p = (neg ? raw.slice(1) : raw).trim().toLowerCase();
    if (!p) continue;
    let hit: boolean;
    const cidr = /^([^/]+)\/(\d{1,3})$/.exec(p);
    if (cidr) {
      const bits = Number(cidr[2]);
      const b4 = v4(cidr[1]!);
      const n4 = v4(a);
      const b6 = v6(cidr[1]!);
      const n6 = v6(a);
      if (b4 !== undefined) hit = n4 !== undefined && bits <= 32 && (bits === 0 || Math.floor(n4 / 2 ** (32 - bits)) === Math.floor(b4 / 2 ** (32 - bits)));
      else if (b6 !== undefined) hit = n6 !== undefined && bits <= 128 && n6 >> BigInt(128 - bits) === b6 >> BigInt(128 - bits);
      else hit = false;
    } else if (!/[*?]/.test(p)) {
      hit = sameAddress(p, a);
    } else {
      const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
      hit = re.test(a);
    }
    if (hit && neg) return false;
    if (hit) ok = true;
  }
  return ok;
}

export interface KeyLineAudit {
  file: string;
  /** 1-based line number in the file. */
  line: number;
  /** from= as written, or undefined when the line has none. */
  from?: string;
  /** The strict options it lacks (STRICT_OPTIONS). */
  missing: string[];
  /** Options other than from=, restrict and the strict ones (e.g. command=, permitopen=), by name only. */
  other: string[];
}

/** Every line of `text` (file `file`) that authorizes the key with base64 `blob`. */
export function auditKeyFile(file: string, text: string, blob: string): KeyLineAudit[] {
  const out: KeyLineAudit[] = [];
  text.split(/\r?\n/).forEach((l, i) => {
    const p = parseAuthorizedLine(l);
    if (!p || p.blob !== blob) return;
    const names = new Set(p.options.map((o) => o.name));
    // `restrict` turns every forwarding off by itself (sshd(8)).
    const missing = names.has('restrict') ? [] : STRICT_OPTIONS.filter((o) => !names.has(o.toLowerCase()));
    const other = p.options.map((o) => o.name).filter((n) => n !== 'from' && n !== 'restrict' && !STRICT_OPTIONS.some((s) => s.toLowerCase() === n));
    const from = p.options.find((o) => o.name === 'from')?.value;
    out.push({ file, line: i + 1, ...(from !== undefined ? { from } : {}), missing, other });
  });
  return out;
}

export interface SshdLogin {
  user: string;
  addr: string;
  fingerprint: string;
}

/** sshd's "Accepted publickey for <user> from <addr> port <n> ssh2: <TYPE> SHA256:<fp>" lines in `text`. */
export function parseSshdLogins(text: string): SshdLogin[] {
  const out: SshdLogin[] = [];
  for (const m of text.matchAll(/Accepted publickey for (\S+) from (\S+) port \d+ ssh2: \S+ (SHA256:[A-Za-z0-9+/]+)/g)) out.push({ user: m[1]!, addr: plainAddress(m[2]!), fingerprint: m[3]! });
  return out;
}

/**
 * How many of sshd's own records the reader returned, leaving out the readers' headers (journalctl's "-- No entries --",
 * log show's "Filtering the log data ..." and column titles). Zero is a quiet hour, or a reader that sees nothing: the
 * audit then says it saw no logins to check, never "ok".
 */
export function recordCount(text: string): number {
  return text.split(/\r?\n/).filter((l) => l.trim() && !/^(-- |Filtering the log data|Timestamp\s)/.test(l.trim())).length;
}

export interface PortalSshAuditInput {
  /** The portal key's base64 (root.json's authorized-key note, or the portal's own). */
  blob: string;
  /** The portal's tailnet addresses, as the portal says them (IPv4 and IPv6). */
  portalAddrs: string[];
  /** The key files read: path to text, or to the reason it could not be read. */
  files: { file: string; text?: string; unread?: string }[];
  /** sshd's login record for the window, or why it could not be read. */
  logins: { text?: string; unread?: string; source: string };
  /** Whether the account is an administrator (undefined: not read), and whether sudo answers without a password. */
  admin?: boolean;
  sudoNoPassword?: boolean;
  /** The portal does not use this machine's ssh (its config's `unused` list, or a machine that joined without ssh). */
  unused?: boolean;
}

export interface PortalSshAudit {
  /** Lines carrying the key, per file, with their findings. */
  lines: KeyLineAudit[];
  /** Files that could not be read, with why. */
  unread: string[];
  /** Logins by the portal's key: from the portal, and from elsewhere (what an enforced from= would refuse). */
  loginsOk: number;
  wouldRefuse: { addr: string; user: string; count: number }[];
  loginsUnread?: string;
  /** sshd records the login reader returned (recordCount); undefined when it could not read. */
  records?: number;
  /** What enforce would change, and what the audit could not tell, one short phrase each: the summary's warnings. */
  warnings: string[];
}

/** The audit's verdict from what was read. Pure: the daemon reads, this judges. */
export function auditPortalSsh(i: PortalSshAuditInput): PortalSshAudit {
  const fp = fingerprintOf(i.blob);
  const lines = i.files.flatMap((f) => (f.text === undefined ? [] : auditKeyFile(f.file, f.text, i.blob)));
  const unread = i.files.filter((f) => f.text === undefined).map((f) => `${f.file} (${f.unread ?? 'unread'})`);
  const portal = i.portalAddrs.map(plainAddress).filter(Boolean);
  const warnings: string[] = [];
  const where = (l: KeyLineAudit) => `${l.file}:${l.line}`;
  // What the audit could not tell comes first: an unread file or log is never judged fine (w7729 B1).
  for (const u of unread) warnings.push(`cannot tell: ${u} is unread, so a key line there is not judged`);
  if (i.logins.text === undefined) warnings.push(`cannot tell: logins unread (${i.logins.source}: ${i.logins.unread ?? 'unread'}), so what an enforced from= would refuse is not known`);
  if (!portal.length) warnings.push(`cannot tell: the portal's own addresses are unknown, so from= and the logins are not judged against them`);
  // No key line in files that were all read, on a machine whose ssh the portal uses: the key is elsewhere or missing (B2).
  if (!lines.length && !unread.length && !i.unused) warnings.push(`no line authorizes the portal's key in the files read (${i.files.map((f) => f.file).join(', ')}): it is in a file this audit does not read, or the portal's ssh does not work here`);
  if (i.unused && lines.length) warnings.push(`would remove: the portal does not use this machine's ssh, yet ${lines.length} line(s) authorize its key (${lines.map(where).join(', ')})`);
  if (lines.length > 1) warnings.push(`would keep one line: ${lines.length} lines authorize the key (${lines.map(where).join(', ')})`);
  for (const l of lines) {
    if (l.from === undefined) warnings.push(`would add from=: ${where(l)} has none, so the key works from any address`);
    else if (portal.length && !portal.some((a) => fromAllows(l.from!, a))) warnings.push(`would rewrite from=: ${where(l)} allows "${l.from}", which is none of the portal's addresses (${portal.join(', ')})`);
    // A from= wide enough to let in an address off the tailnet (TEST-NET-3, RFC 5737) is narrowed to the portal's.
    else if (fromAllows(l.from, '203.0.113.7') || fromAllows(l.from, '2001:db8::7')) warnings.push(`would narrow from=: ${where(l)} allows "${l.from}", which lets in addresses outside the tailnet`);
    if (l.missing.length) warnings.push(`would add ${l.missing.join(', ')} to ${where(l)}`);
    if (l.other.length) warnings.push(`${where(l)} also carries ${l.other.join(', ')} (kept)`);
  }
  let loginsOk = 0;
  const refused = new Map<string, { addr: string; user: string; count: number }>();
  if (i.logins.text !== undefined && portal.length) {
    for (const g of parseSshdLogins(i.logins.text).filter((x) => x.fingerprint === fp)) {
      // What an enforced entry refuses: an address none of the portal's from= patterns cover. The patterns enforce writes
      // are the portal's addresses themselves, so the check is against those.
      if (portal.some((a) => sameAddress(a, g.addr))) loginsOk++;
      else {
        const k = `${g.addr} ${g.user}`;
        const r = refused.get(k) ?? { addr: g.addr, user: g.user, count: 0 };
        r.count++;
        refused.set(k, r);
      }
    }
  }
  const wouldRefuse = [...refused.values()];
  for (const r of wouldRefuse) warnings.push(`would refuse ${r.count} login(s) by the portal's key as ${r.user} from ${r.addr}, not the portal's address`);
  if (i.unused && loginsOk) warnings.push(`the portal logged in ${loginsOk} time(s) though its config lists this machine as unused: removing the key would break that`);
  if (i.sudoNoPassword) warnings.push('the account has a sudo rule that needs no password (sudo -n -l answered): if it covers every command, the key is root here');
  const records = i.logins.text === undefined ? undefined : recordCount(i.logins.text);
  return { lines, unread, loginsOk, wouldRefuse, ...(i.logins.unread !== undefined ? { loginsUnread: `${i.logins.source}: ${i.logins.unread}` } : {}), ...(records !== undefined ? { records } : {}), warnings };
}

/**
 * One line for the daemon's log and the portal's: what was read, and what enforce would change. It ends in ". ok" only
 * when every file and the login record were read, a key line was found, sshd's record held something and nothing would
 * change; a clean read of an empty record ends "no logins seen to check".
 */
export function auditLine(a: PortalSshAudit, extra: { admin?: boolean; unused?: boolean } = {}): string {
  const parts = [
    a.lines.length ? `${a.lines.length} key line(s)` : 'no key line',
    a.records === undefined ? '' : `logins in 65 min: ${a.loginsOk} from the portal, ${a.wouldRefuse.reduce((n, r) => n + r.count, 0)} from elsewhere (${a.records} sshd record(s) read)`,
    extra.admin === undefined ? '' : `account: ${extra.admin ? 'administrator' : 'not an administrator'}`,
    extra.unused ? 'portal: unused here' : '',
  ].filter(Boolean);
  const end = a.warnings.length ? `. WARNING (nothing refused): ${a.warnings.join('; ')}` : a.records === 0 ? '. no logins seen to check (a quiet hour, or a reader that sees none)' : '. ok';
  return `${parts.join('; ')}${end}`;
}
