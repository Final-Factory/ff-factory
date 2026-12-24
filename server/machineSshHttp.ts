import type http from 'node:http';
import { clientAddress } from './clientAddress.ts';
import { authorizedKeyLine, parseSshRegistration, type MachineSsh } from './machineSsh.ts';

/**
 * /machine/ssh (w568, server/machineSsh.ts): a worker installer setting up the portal's ssh, with its machine's own
 * credential and nothing else. GET: the line that authorizes the portal's key there. POST: its ssh user, the name the
 * portal reaches it by and its host keys, pinned here; the answer says whether the portal's ssh gets in.
 */
export interface MachineSshDeps {
  /** The machine a bearer credential belongs to (MachineManager.authenticate), if it has a record. */
  machineOf(authorization: string | undefined): string | undefined;
  publicKey(): string | undefined;
  tailnetAddress(): Promise<string | undefined>;
  /**
   * w7957: machine `id`'s mode (app config portalSsh.machines), whether the portal never uses its ssh, and every tailnet
   * address the portal has (the last good ones when it cannot read them now). Absent: warn for every machine.
   */
  strict?(id: string): Promise<{ mode: 'warn' | 'enforce'; unused: boolean; addrs: string[] }>;
  /** `from`: the request's client address. `refused`: nothing was registered, and why (w10946, server/machineSshOwn.ts). */
  register(id: string, ssh: MachineSsh, from: string): Promise<{ host: string; reachable: boolean; detail: string } | { refused: string }>;
  /** Whether the portal's ssh gets in now, with what is registered (GET ?check=1, w1592: the join bootstrap's summary). */
  check?(id: string): Promise<{ host: string; reachable: boolean; detail: string }>;
  /** Why it acts on nothing (a dry-run portal), or undefined. */
  refused?(): string | undefined;
}

const MAX_BODY = 64 * 1024;

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

async function body(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error('too large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export async function machineSshHttp(d: MachineSshDeps, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const id = d.machineOf(req.headers.authorization);
  if (!id) return send(res, 401, { error: 'a valid machine token is required' });
  if (req.method === 'GET' && d.check && new URL(req.url ?? '/', 'http://x').searchParams.get('check') === '1') return send(res, 200, await d.check(id));
  if (req.method === 'GET') {
    const publicKey = d.publicKey();
    if (!publicKey) return send(res, 404, { error: "the portal has no ssh key (~/.ssh/id_ed25519.pub of the portal's account)" });
    const s = await d.strict?.(id);
    if (s?.mode === 'enforce') {
      // w7957: from= every address (IPv4 and IPv6); none known: no from=, and the installer keeps the line it has.
      const from = s.addrs.length ? s.addrs.join(',') : undefined;
      return send(res, 200, { publicKey, from: from ?? null, authorizedKey: authorizedKeyLine(publicKey, from), mode: 'enforce', ...(s.unused ? { unused: true } : {}) });
    }
    // Warn (the default): the line as before w7957, the portal's IPv4 from `tailscale ip -4` now.
    const from = await d.tailnetAddress();
    return send(res, 200, { publicKey, from: from ?? null, authorizedKey: authorizedKeyLine(publicKey, from), mode: 'warn', ...(s?.unused ? { unused: true } : {}) });
  }
  if (req.method === 'POST') {
    let raw: unknown;
    try {
      raw = await body(req);
    } catch {
      return send(res, 400, { error: 'a JSON body of at most 64 KB' });
    }
    const reg = parseSshRegistration(raw);
    if ('error' in reg) return send(res, 400, reg);
    const why = d.refused?.();
    if (why) return send(res, 409, { error: why });
    const r = await d.register(id, reg, clientAddress(req));
    return 'refused' in r ? send(res, 409, { error: r.refused }) : send(res, 200, r);
  }
  return send(res, 405, { error: 'GET or POST /machine/ssh' });
}
