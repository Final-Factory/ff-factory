import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { isLoopback, plainAddress } from './clientAddress.ts';
import type { MachineSsh } from './machineSsh.ts';
import { run } from './proc.ts';

/**
 * Whose ssh host a registration may name (w10946; POST /machine/ssh, server/machineSsh.ts). A machine's credential proves
 * which record is speaking, not that the host it names is that computer: so a computer registers only the name or address of
 * the tailnet device its request came from, never a host another record holds, and host keys that differ from the pinned
 * ones wait for an owner (server/machines.ts decideSsh). Registering again what is already pinned needs nobody.
 */

/** The tailnet device behind an address: every name the portal may reach it by, and its addresses. */
export interface SshDevice {
  names: string[];
  addresses: string[];
}

/** What the portal found out by itself about a registration: never anything the request's body said. */
export interface SshEvidence {
  /** The request's own client address (server/clientAddress.ts). */
  from: string;
  /** `tailscale whois` of it; undefined when it did not answer. */
  device?: SshDevice;
  /** What the registered name resolves to on the portal; empty when it does not resolve. */
  resolved: string[];
}

export type SshDecision =
  /** The host and keys the record has already (a scan may find fewer key types: the pins stay). */
  | { kind: 'unchanged' }
  | { kind: 'accept' }
  /** Its own host, with a host key that is not pinned: an owner confirms it. */
  | { kind: 'confirm' }
  | { kind: 'refused'; why: string };

type SshRecord = { id: string; host: string; ssh?: MachineSsh };

const plainName = (s: string) => s.trim().toLowerCase().replace(/\.$/, '');
const plainAddr = (s: string) => plainAddress(s.replace(/\/\d+$/, '')).toLowerCase();

/** The name in a record's ssh host: "user@m3" and "m3" are both m3. */
export const bareHost = (host: string) => plainName(host.slice(host.lastIndexOf('@') + 1));

/**
 * `tailscale whois --json` (tailcfg.Node: Name, ComputedName, Addresses). The short name counts only for a device of our own
 * tailnet: Tailscale's ComputedName of one shared in from another tailnet is its whole name, dots included.
 */
export function parseSshDevice(text: string): SshDevice | undefined {
  let node: Record<string, unknown> | undefined;
  try {
    node = (JSON.parse(text) as { Node?: Record<string, unknown> } | null)?.Node;
  } catch {
    return undefined;
  }
  if (!node || typeof node !== 'object') return undefined;
  const full = typeof node.Name === 'string' ? plainName(node.Name) : '';
  const computed = typeof node.ComputedName === 'string' ? plainName(node.ComputedName) : '';
  const own = !!computed && !computed.includes('.');
  const names = [...new Set([full, ...(own ? [computed, full.split('.')[0]] : [])])].filter(Boolean);
  const addresses = Array.isArray(node.Addresses) ? node.Addresses.filter((a): a is string => typeof a === 'string').map(plainAddr) : [];
  return names.length ? { names, addresses } : undefined;
}

/** An ssh host key's fingerprint, as `ssh-keygen -lf` prints it. */
export function keyFingerprint(key: string): string {
  const [type, blob] = key.split(' ');
  return `${type} SHA256:${createHash('sha256').update(Buffer.from(blob ?? '', 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/** Names one exact change, so a confirmation counts only for what the owner was shown. */
export const sshChangeId = (s: Pick<MachineSsh, 'user' | 'host' | 'hostKeys'>) =>
  createHash('sha256')
    .update(JSON.stringify([s.user, s.host, [...s.hostKeys].sort()]))
    .digest('hex');

/** Whether `ssh` says nothing the record does not have: its host, and only keys pinned for it. */
export const sshUnchanged = (m: SshRecord, ssh: MachineSsh) => m.ssh?.host === ssh.host && ssh.hostKeys.every((k) => m.ssh!.hostKeys.includes(k));

/** The other record that holds one of these names or addresses, if any. */
export const sshHolder = (records: readonly SshRecord[], id: string, hosts: readonly string[]) =>
  records.find((o) => o.id !== id && ((o.ssh && hosts.includes(plainName(o.ssh.host))) || hosts.includes(bareHost(o.host))));

export const heldText = (host: string, holder: string) =>
  `${host} is the ssh host of machine ${holder}: a computer registers only its own. If this computer replaces ${holder}, an owner removes ${holder} in FF Factory first`;

/** Why `host` is not shown to be the computer the request came from, or undefined when it is. */
function notOwnHost(host: string, e: SshEvidence): string | undefined {
  const from = plainAddr(e.from);
  if (!from || isLoopback(from) || !net.isIP(from)) return `the portal cannot tell which computer this is (it came from ${from || 'an unknown address'}): register over the tailnet`;
  const mine = [from, ...(e.device?.addresses ?? [])];
  const device = e.device ? ` (${e.device.names[0]}, ${from})` : ` (${from})`;
  if (net.isIP(host)) return mine.includes(host) ? undefined : `${host} is not an address of this computer${device}`;
  if (e.resolved.length) {
    if (e.resolved.map(plainAddr).some((a) => mine.includes(a))) return undefined;
    return `${host} leads the portal to another computer than this one${device}: register this computer's own tailnet name (--ssh-host / -SshHost)`;
  }
  if (!e.device) return `the portal could not check now that ${host} is this computer${device}: run the installer again later`;
  return e.device.names.includes(host) ? undefined : `${host} is not this computer${device}: register its own tailnet name (--ssh-host / -SshHost)`;
}

/** What a registration of `m`'s ssh comes to. `records`: every machine. */
export function decideSshRegistration(records: readonly SshRecord[], m: SshRecord, ssh: MachineSsh, e: SshEvidence): SshDecision {
  if (sshUnchanged(m, ssh)) return { kind: 'unchanged' };
  const claimed = sshHolder(records, m.id, [ssh.host]);
  if (claimed) return { kind: 'refused', why: heldText(ssh.host, claimed.id) };
  const why = notOwnHost(ssh.host, e);
  if (why) return { kind: 'refused', why };
  // Its own computer, by another of its names or addresses than the one the other record holds.
  const other = sshHolder(records, m.id, [plainAddr(e.from), ...(e.device?.names ?? []), ...(e.device?.addresses ?? [])]);
  if (other) return { kind: 'refused', why: heldText(ssh.host, other.id) };
  if (m.ssh && ssh.hostKeys.some((k) => !m.ssh!.hostKeys.includes(k))) return { kind: 'confirm' };
  return { kind: 'accept' };
}

/** The tailnet device behind `address`, as this computer's Tailscale knows it. */
export async function sshDeviceOf(address: string): Promise<SshDevice | undefined> {
  if (!net.isIP(address) || isLoopback(address)) return undefined;
  const r = await run('tailscale', ['whois', '--json', address], { timeoutMs: 5000 }).catch(() => undefined);
  return r?.code === 0 ? parseSshDevice(r.stdout) : undefined;
}

/** Where `host` leads from here, by the same resolver ssh uses; empty when it does not resolve within 5 s. */
export async function sshResolve(host: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string[]>((r) => (timer = setTimeout(r, 5000, [])));
  const found = dns
    .lookup(host, { all: true })
    .then((a) => a.map((x) => x.address))
    .catch(() => []);
  return await Promise.race([found, late]).finally(() => clearTimeout(timer));
}
