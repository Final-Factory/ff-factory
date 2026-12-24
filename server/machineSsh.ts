import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The portal's ssh to its machines, set up by the worker installer (w568, docs/worker-install.md "The portal's ssh"):
 * adding a machine is running its installer there, with nothing done by hand on the portal's host or in its VM.
 *
 * - The portal's key: the installer fetches the line to authorize (GET /machine/ssh, with the machine's own credential,
 *   never from anywhere unauthenticated) and adds it to the machine's authorized_keys.
 * - The machine's host keys: the installer reads them from the machine's own sshd (a loopback ssh-keyscan) and sends
 *   them with its ssh user and the name the portal reaches it by (POST /machine/ssh). The portal keeps them in its data
 *   (the machine's record in state.json: moved by a migration, kept by the backups, so a rebuilt VM keeps them) and
 *   writes them, pinned, into its own account's ~/.ssh/known_hosts2, which ssh reads by default beside known_hosts
 *   (measured: OpenSSH 9.6 and 9.7, `ssh -G` userknownhostsfile). That file is the portal's alone, rewritten from its
 *   records; known_hosts stays the person's (and deploy/vm/guest/fff-machine-ssh's, for machines from before the installer).
 *
 * Why ssh at all for an installed machine: its daemon is updated by re-running the installer there, never over ssh, but
 * `machine_daemon start|stop|restart` and remove_machine's unload still reach the machine over ssh (server/machines.ts
 * controlDaemon, removeMachine), and start is the only way back for a daemon that is not running.
 */

/** One ssh host key as `<type> <base64>`: the types OpenSSH's sshd offers. */
export const HOST_KEY_RE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]{32,2048}={0,3}$/;
/** An ssh user: plain characters only (it becomes part of the ssh destination, user@host). */
export const SSH_USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
/** The name the portal reaches the machine by: a hostname (its tailnet MagicDNS name) or an address. */
export const SSH_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

export interface MachineSsh {
  /** The account the daemon runs as there, which the portal's key is authorized for. */
  user: string;
  /** The name the portal reaches it by (lower case). */
  host: string;
  /** Its sshd's host keys, `<type> <base64>`, pinned in the portal's known_hosts2. */
  hostKeys: string[];
  /** When the installer registered them. */
  at: string;
}

/**
 * Why `host` is no ssh target for a machine reached over ssh (w8916), or undefined: `host` or `user@host` in the characters a
 * name, an address or an ssh config alias has, never starting with a dash (ssh would read that as an option).
 */
export function sshTargetProblem(host: unknown): string | undefined {
  if (typeof host !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:@\[\]-]{0,319}$/.test(host) || !/^(?:[^@]+@)?[A-Za-z0-9_\[][^@]*$/.test(host))
    return 'host: the name the portal reaches this machine by over ssh, "host" or "user@host" (letters, digits, ".", "_", "-", ":"), not starting with a dash';
  return undefined;
}

/** A registration's body (POST /machine/ssh), checked: what to keep, or why it is refused. */
export function parseSshRegistration(body: unknown, now = new Date()): MachineSsh | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const user = typeof b.user === 'string' ? b.user.trim() : '';
  const host = typeof b.host === 'string' ? b.host.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!SSH_USER_RE.test(user)) return { error: 'user: the ssh user name (letters, digits, ".", "_", "-")' };
  if (!SSH_HOST_RE.test(host)) return { error: 'host: the name the portal reaches this machine by (a hostname or address)' };
  if (!Array.isArray(b.hostKeys) || !b.hostKeys.length || b.hostKeys.length > 8) return { error: 'hostKeys: one to eight "<type> <base64>" host keys' };
  const keys = [...new Set(b.hostKeys.map((k) => (typeof k === 'string' ? k.trim().split(/\s+/).slice(0, 2).join(' ') : '')))];
  const bad = keys.find((k) => !HOST_KEY_RE.test(k));
  if (bad !== undefined) return { error: `hostKeys: not an ssh host key: ${JSON.stringify(bad.slice(0, 60))}` };
  return { user, host, hostKeys: keys, at: now.toISOString() };
}

/** The header that marks known_hosts2 as the portal's (it is rewritten, and removed, only when it carries it). */
export const KNOWN_HOSTS_MARK = '# FF Factory: the machines\' host keys, pinned by their worker installers (server/machineSsh.ts).';

/** known_hosts2's text for these machines (empty when none registered keys). */
export function knownHostsText(machines: { id: string; ssh?: MachineSsh }[]): string {
  const lines = machines.filter((m) => m.ssh?.hostKeys.length).sort((a, b) => a.id.localeCompare(b.id)).flatMap((m) => m.ssh!.hostKeys.map((k) => `${m.ssh!.host} ${k} ${m.id}`));
  if (!lines.length) return '';
  return `${KNOWN_HOSTS_MARK}\n# Rewritten from the portal's machine records (state.json) on each change; an edit here does not last.\n${lines.join('\n')}\n`;
}

/**
 * Write the portal account's ~/.ssh/known_hosts2 from its machines' records: 0600 in a 0700 folder. A file there
 * without the portal's header is someone else's and is left alone. Returns what happened, for the log.
 */
export function writeKnownHosts(machines: { id: string; ssh?: MachineSsh }[], home = os.homedir()): 'written' | 'unchanged' | 'removed' | 'not ours' | 'none' {
  const file = path.join(home, '.ssh', 'known_hosts2');
  const text = knownHostsText(machines);
  let have: string | undefined;
  try {
    have = fs.readFileSync(file, 'utf8');
  } catch {
    have = undefined;
  }
  if (have !== undefined && !have.startsWith(KNOWN_HOSTS_MARK)) return 'not ours';
  if (!text) {
    if (have === undefined) return 'none';
    fs.rmSync(file, { force: true });
    return 'removed';
  }
  if (have === text) return 'unchanged';
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return 'written';
}

/** The options a machine authorizes the portal's key with: only from the portal, and nothing forwarded. */
export const AUTHORIZED_OPTIONS = 'no-agent-forwarding,no-port-forwarding,no-X11-forwarding';

/**
 * The portal's public key and the authorized_keys line for it (GET /machine/ssh): the portal account's
 * ~/.ssh/id_ed25519.pub (the guest install makes it in the VM), restricted with from="<address>" when the portal knows
 * its own tailnet address. Undefined fields: no key here.
 */
export function authorizedKeyLine(publicKey: string, from?: string): string {
  const key = publicKey.trim().split(/\s+/).slice(0, 3).join(' ');
  return `${from ? `from="${from}",` : ''}${AUTHORIZED_OPTIONS} ${key}`;
}

export function portalPublicKey(home = os.homedir()): string | undefined {
  try {
    const text = fs.readFileSync(path.join(home, '.ssh', 'id_ed25519.pub'), 'utf8').trim();
    return /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( |$)/.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The portal's own tailnet IPv4 (`tailscale ip -4`), the address its ssh comes from; undefined without Tailscale. */
export async function tailnetAddress(run: (cmd: string, args: string[], o: { timeoutMs: number }) => Promise<{ code: number | null; stdout: string }>): Promise<string | undefined> {
  const r = await run('tailscale', ['ip', '-4'], { timeoutMs: 5000 }).catch(() => undefined);
  const ip = r?.code === 0 ? r.stdout.trim().split(/\s+/)[0] : undefined;
  return ip && /^100\.(\d{1,3}\.){2}\d{1,3}$/.test(ip) ? ip : undefined;
}

/** The portal's own tailnet addresses, IPv4 and IPv6 (`tailscale ip`): every address its ssh may come from. */
export async function tailnetAddresses(run: (cmd: string, args: string[], o: { timeoutMs: number }) => Promise<{ code: number | null; stdout: string }>): Promise<string[]> {
  const r = await run('tailscale', ['ip'], { timeoutMs: 5000 }).catch(() => undefined);
  if (r?.code !== 0) return [];
  return r.stdout
    .split(/\s+/)
    .filter((a) => /^100\.(\d{1,3}\.){2}\d{1,3}$/.test(a) || /^fd7a:115c:a1e0:[0-9a-f:]+$/i.test(a));
}

/**
 * w7722: the portal's ssh setting (app config `portalSsh`): which machines' ssh it never uses, so their audit says the key
 * would be removed there. Unset: FFBox only, the portal VM's own host, which the VM's firewall keeps it from reaching
 * (docs/portal-on-ffbox-host.md, "the VM cannot reach its host"). w7957: `machines` sets a machine's mode, "warn" (the
 * default: the installer writes the line as before w7957 and the audit only reports) or "enforce" (the installer and
 * updater write the strict line, every tailnet address the portal has, remove duplicates, the dead user-file line on a
 * Windows administrator, and the key itself where the machine is unused). lothsahn's lockout rule: one machine at a
 * time, LothDesktop first, each with his go; `{"machines":{"<id>":"warn"}}` is the way back.
 */
export type PortalSshMode = 'warn' | 'enforce';
export interface PortalSshConfig {
  unused?: string[];
  machines?: Record<string, PortalSshMode>;
}
export const DEFAULT_PORTAL_SSH_UNUSED = ['ffbox'];

/** Whether `v` is a valid portalSsh setting; a string is the reason it is not. */
export function portalSshConfigError(v: unknown): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'portalSsh must be an object: { "unused": ["<machine id>", ...], "machines": { "<machine id>": "warn" | "enforce" } }';
  const keys = Object.keys(v);
  const bad = keys.find((k) => k !== 'unused' && k !== 'machines');
  if (bad) return `portalSsh has no setting "${bad}" (only "unused" and "machines")`;
  const u = (v as PortalSshConfig).unused;
  if (u !== undefined && (!Array.isArray(u) || u.some((x) => typeof x !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(x)))) return 'portalSsh.unused must be a list of machine ids';
  const m = (v as PortalSshConfig).machines as unknown;
  if (m !== undefined) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return 'portalSsh.machines must be an object: { "<machine id>": "warn" | "enforce" }';
    for (const [id, mode] of Object.entries(m)) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) return `portalSsh.machines: "${id.slice(0, 64)}" is not a machine id`;
      if (mode !== 'warn' && mode !== 'enforce') return `portalSsh.machines.${id}: "${String(mode).slice(0, 20)}" is not warn or enforce`;
    }
  }
  return undefined;
}

/** Whether the portal never uses machine `id`'s ssh: listed unused, or it joined without ssh (w4674 noSsh). */
export function portalSshUnused(c: PortalSshConfig | undefined, id: string, noSsh?: boolean): boolean {
  const list = (c?.unused ?? DEFAULT_PORTAL_SSH_UNUSED).map((x) => x.toLowerCase());
  return !!noSsh || list.includes(id.toLowerCase());
}

/** w7957: machine `id`'s mode; warn unless the setting names it enforce (ids match in any case). */
export function portalSshMode(c: PortalSshConfig | undefined, id: string): PortalSshMode {
  const hit = Object.entries(c?.machines ?? {}).find(([k]) => k.toLowerCase() === id.toLowerCase());
  return hit?.[1] === 'enforce' ? 'enforce' : 'warn';
}

/**
 * w7957: the portal's tailnet addresses now, or the last good ones when `tailscale ip` cannot say (a failed read must
 * never drop from=: the brief's "keep the last good address"). Kept in `<dataDir>/portal-ssh-addrs.json`; empty only
 * when the portal has never read them.
 */
export async function portalAddresses(read: () => Promise<string[]>, file: string): Promise<string[]> {
  const now = await read().catch(() => [] as string[]);
  let last: string[] = [];
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { addrs?: unknown };
    if (Array.isArray(j.addrs)) last = j.addrs.filter((a): a is string => typeof a === 'string');
  } catch {
    // none yet
  }
  if (!now.length) return last;
  if (now.join(',') !== last.join(',')) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ addrs: now, at: new Date().toISOString() })}\n`);
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // the answer still holds now's addresses
    }
  }
  return now;
}

/** The ToDaemon portal_ssh message for a machine: the key's base64 (public), the addresses, warn mode, unused. */
export function portalSshMessage(publicKey: string | undefined, addrs: string[], unused: boolean, mode: PortalSshMode = 'warn'): { type: 'portal_ssh'; blob?: string; addrs: string[]; mode: PortalSshMode; unused?: boolean } {
  const blob = publicKey?.trim().split(/\s+/)[1];
  return { type: 'portal_ssh', ...(blob ? { blob } : {}), addrs, mode, ...(unused ? { unused: true } : {}) };
}
