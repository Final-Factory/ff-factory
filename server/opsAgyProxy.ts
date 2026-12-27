/**
 * w11734: how `agy` inside the operations worker's sandbox (fff-ops@.service) reaches Google without ever holding the
 * person's Antigravity sign-in. Claude Code gets its token on a file descriptor its tools do not inherit; `agy` reads its
 * sign-in from a file, which every shell command it runs (the same account, fff-ops) could read. So the file it gets holds
 * placeholders, and this proxy, in the portal's own process on 127.0.0.1, puts the real tokens in on the way out:
 *
 *   agy (fff-ops) --CONNECT, a key of this run--> this proxy (fff) --TLS--> Google
 *
 * - The unit's network rules stay as they are (IPAddressDeny=any): loopback was open already, Google is not.
 * - Only the hosts and paths below are answered; every other is refused with 403 and named once in the log.
 * - TLS ends here, on a certificate made for this run and kept in memory; only this run's agy is told to trust it.
 * - A request passes only with this run's placeholder in it, and an answer that holds a new token is given a placeholder.
 * - Nothing here logs a header, a body, a query or a token.
 *
 * It lives as long as the run's process: closed with it, the key and the placeholders are worth nothing.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gunzip = promisify(zlib.gunzip) as (raw: Buffer, o: zlib.ZlibOptions) => Promise<Buffer>;

// ---------------------------------------------------------------- a certificate for this run (DER, X.509 v3, P-256)

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
};
const seq = (...p: Buffer[]) => der(0x30, ...p);
const oid = (dotted: string): Buffer => {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const bytes = [n & 0x7f];
    for (let v = n >> 7; v; v >>= 7) bytes.unshift((v & 0x7f) | 0x80);
    out.push(...bytes);
  }
  return der(0x06, Buffer.from(out));
};
const name = (cn: string) => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));
const time = (ms: number) => der(0x17, Buffer.from(`${new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));
const TRUE = der(0x01, Buffer.from([0xff]));
const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [TRUE] : []), der(0x04, value));
const pem = (b: Buffer) => `-----BEGIN CERTIFICATE-----\n${b.toString('base64').replace(/(.{64})(?=.)/g, '$1\n')}\n-----END CERTIFICATE-----\n`;

function certificate(o: { subject: string; issuer: string; publicKey: crypto.KeyObject; signer: crypto.KeyObject; hosts?: readonly string[]; days: number }): string {
  const alg = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const extensions = o.hosts
    ? [
        extension('2.5.29.19', true, seq()),
        extension('2.5.29.15', true, der(0x03, Buffer.from([7, 0x80]))), // digitalSignature
        extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
        extension('2.5.29.17', false, seq(...o.hosts.map((h) => der(0x82, Buffer.from(h))))),
      ]
    : [extension('2.5.29.19', true, seq(TRUE)), extension('2.5.29.15', true, der(0x03, Buffer.from([1, 0x06])))]; // keyCertSign, cRLSign
  const now = Date.now();
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    alg,
    name(o.issuer),
    seq(time(now - 3600_000), time(now + o.days * 86400_000)),
    name(o.subject),
    o.publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(...extensions)),
  );
  return pem(seq(tbs, alg, der(0x03, Buffer.from([0]), crypto.sign('sha256', tbs, o.signer))));
}

/** A certificate authority of this run and a server certificate for the hosts; both keys stay in this process. */
export function runCertificates(hosts: readonly string[], days = 2): { ca: string; cert: string; key: string } {
  // sync-ok: two P-256 keys in memory, well under a millisecond each, once per run
  const pair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const root = pair();
  const leaf = pair();
  const issuer = 'FF Factory operations worker (this run)';
  return {
    ca: certificate({ subject: issuer, issuer, publicKey: root.publicKey, signer: root.privateKey, days }),
    cert: certificate({ subject: hosts[0], issuer, publicKey: leaf.publicKey, signer: root.privateKey, hosts, days }),
    key: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

// ---------------------------------------------------------------- the sign-in, with placeholders for its tokens

/** The one file of an Antigravity sign-in agy needs to run (server/agyAccounts.ts keeps the whole set). */
export const AGY_TOKEN_FILE = '.gemini/antigravity-cli/antigravity-oauth-token';

export interface SwappedSignIn {
  /** The token file's text for the sandbox: the same JSON, every token in it a placeholder. */
  file: string;
  /** Placeholder to real, by kind. Stays in the portal. */
  access: Map<string, string>;
  refresh: Map<string, string>;
}

const placeholder = (kind: string) => `ffops-${kind}-${crypto.randomBytes(24).toString('hex')}`;

/**
 * The vault's Antigravity bundle as the sandbox may have it. Every text in the token file is replaced but the ones known
 * to hold no secret, so a field a later agy adds never crosses unseen; a file that is not that JSON is refused, and the
 * worker then runs on Claude or not at all.
 */
export function swapSignIn(bundle: string): SwappedSignIn {
  let files: Record<string, unknown> | undefined;
  try {
    files = (JSON.parse(bundle) as { files?: Record<string, unknown> }).files;
  } catch {
    /* refused below, with no word of what it held */
  }
  const raw = files?.[AGY_TOKEN_FILE];
  let json: unknown;
  try {
    json = typeof raw === 'string' ? JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) : undefined;
  } catch {
    json = undefined;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error("the vault's Antigravity sign-in holds no token file this portal can read, so agy cannot have it in the operations worker's sandbox (sign in again, docs/vault.md section 16)");
  const access = new Map<string, string>();
  const refresh = new Map<string, string>();
  const plain = /^(token_type|expiry|expires_in|expiry_date|auth_method|scope)$/;
  const walk = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    if (typeof v !== 'string' || !v || plain.test(key)) return v;
    if (key === 'access_token' || key === 'refresh_token') {
      const kind = key === 'access_token' ? 'access' : 'refresh';
      const p = placeholder(kind);
      (kind === 'access' ? access : refresh).set(p, v);
      return p;
    }
    return '';
  };
  const file = JSON.stringify(walk(json, ''));
  if (!refresh.size && !access.size) throw new Error("the vault's Antigravity sign-in holds no access or refresh token (sign in again, docs/vault.md section 16)");
  return { file, access, refresh };
}

// ---------------------------------------------------------------- the proxy

type Kind = 'api' | 'token' | 'userinfo';

/**
 * What agy may reach: the model API (https://antigravity.google/docs/business/networking.md), the token refresh, and who it
 * is signed in as. Not its updater, its telemetry or its web tools.
 */
export const AGY_HOSTS: Readonly<Record<string, Kind>> = {
  'cloudcode-pa.googleapis.com': 'api',
  'daily-cloudcode-pa.googleapis.com': 'api',
  'aicode.googleapis.com': 'api',
  'oauth2.googleapis.com': 'token',
  'www.googleapis.com': 'userinfo',
};

/** Whether a request to a host of that kind is one agy needs. */
export function allowedRequest(kind: Kind, method: string, url: string): boolean {
  const p = url.split('?')[0];
  if (/%|\\|\/\.\.?(\/|$)|\/\//.test(p)) return false;
  if (kind === 'token') return method === 'POST' && p === '/token';
  if (kind === 'userinfo') return method === 'GET' && /^\/oauth2\/v\d+\/userinfo$/.test(p);
  return (method === 'POST' || method === 'GET') && /^\/v1internal(:|\/)[\w:/.-]+$/.test(p);
}

/**
 * agy's own tools the operations worker has: those that ask before they run (deploy/vm/guest/fff-ops-launch writes the
 * settings that make them), so the PreToolUse guards judge every call. `manage_task` never asks, but without `send_input`
 * it only lists and stops this run's own background commands. agy's others never ask (measured on 1.5.30: schedule,
 * send_message, generate_image, search_web, list_resources, read_resource), so the model is not offered them, and a call
 * to one all the same ends the run (agyQuery.ts).
 */
export const OPS_AGY_TOOLS: ReadonlySet<string> = new Set(['read_file', 'run_command', 'write_file', 'edit_file', 'manage_task']);

/** Whether the operations worker on agy may be offered, or call, a tool of this name. MCP tools ask too. */
export const opsAgyTool = (name: string): boolean => OPS_AGY_TOOLS.has(name) || name === 'call_mcp_tool' || /^mcp_[\w-]+$/.test(name);

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

/** A model request with only the tools above offered in it; throws when it is not one it can read. */
export function trimTools(body: Buffer): Buffer {
  const j = JSON.parse(body.toString('utf8')) as unknown;
  if (!isFields(j) || !isFields(j.request)) throw new Error('not a model request');
  const { tools } = j.request;
  if (tools === undefined) return body;
  if (!Array.isArray(tools)) throw new Error('not a tool list');
  const kept: Fields[] = [];
  for (const t of tools as unknown[]) {
    // Google's built-in tools (search, code execution, URL context) are keys of their own: only declarations are carried over.
    const list = isFields(t) ? (t.functionDeclarations ?? []) : undefined;
    if (!Array.isArray(list)) throw new Error('not a tool list');
    const mine = (list as unknown[]).filter((d): d is Fields => isFields(d) && typeof d.name === 'string' && opsAgyTool(d.name)).map((d) => (d.name === 'manage_task' ? listAndStop(d) : d));
    if (mine.length) kept.push({ functionDeclarations: mine });
  }
  const request: Fields = { ...j.request, tools: kept };
  if (!kept.length) delete request.tools;
  return Buffer.from(JSON.stringify({ ...j, request }));
}

/** `manage_task` as declared, without the action that types into a running command. */
function listAndStop(d: Fields): Fields {
  const params = isFields(d.parameters) ? d.parameters : {};
  const props = { ...(isFields(params.properties) ? params.properties : {}) };
  delete props.Input;
  if (isFields(props.Action) && Array.isArray(props.Action.enum)) props.Action = { ...props.Action, enum: props.Action.enum.filter((a) => a !== 'send_input') };
  return { ...d, parameters: { ...params, properties: props } };
}

const TOKEN_BODY_MAX = 64 * 1024;
const MODEL_BODY_MAX = 64 * 1024 * 1024;
const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'authorization', 'content-length', 'accept-encoding']);

export interface OpsAgyProxy {
  /** `http://ops:<key>@127.0.0.1:<port>`: this run's agy only. */
  url: string;
  /** The certificate this run's agy must trust. */
  ca: string;
  /** The token file with placeholders. */
  tokenFile: string;
  close(): void;
}

export interface OpsAgyProxyDeps {
  /** Tests: where a host really is. */
  upstream?: (host: string) => { host: string; port: number; ca?: string };
  log?: (line: string) => void;
}

/** Starts the proxy for one run of the operations worker on agy. */
export async function startOpsAgyProxy(bundle: string, deps: OpsAgyProxyDeps = {}): Promise<OpsAgyProxy> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const signIn = swapSignIn(bundle);
  const { access, refresh } = signIn;
  const certs = runCertificates(Object.keys(AGY_HOSTS));
  const secureContext = tls.createSecureContext({ cert: certs.cert, key: certs.key });
  const key = crypto.randomBytes(24).toString('hex');
  const wanted = crypto.createHash('sha256').update(`Basic ${Buffer.from(`ops:${key}`).toString('base64')}`).digest();
  const sockets = new Set<net.Socket>();
  const said = new Set<string>();
  const refuseOnce = (what: string) => {
    if (said.has(what) || said.size > 50) return;
    said.add(what);
    log(`ops-worker (agy): not let through the sandbox's proxy: ${what}`);
  };
  const track = (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
  };
  const agent = new https.Agent({ keepAlive: true, maxSockets: 32 });
  const hostOf = new WeakMap<object, string>();

  const refuse = (res: http.ServerResponse, code: number, why: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(code, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: { code, message: `FF Factory: ${why}`, status: 'PERMISSION_DENIED' } }));
  };

  /** The real token for the request's Authorization header, if it holds one of this run's placeholders and nothing else. */
  const bearer = (req: http.IncomingMessage) => access.get(/^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '');

  const send = (host: string, req: http.IncomingMessage, headers: http.OutgoingHttpHeaders, onAnswer: (a: http.IncomingMessage) => void, res: http.ServerResponse) => {
    const to = deps.upstream?.(host) ?? { host, port: 443, ca: undefined };
    const out = https.request({ agent, host: to.host, port: to.port, servername: host, ...(to.ca ? { ca: to.ca } : {}), method: req.method, path: req.url, headers: { ...headers, host } }, onAnswer);
    out.on('error', (e: NodeJS.ErrnoException) => {
      refuseOnce(`${host} did not answer (${e.code ?? 'error'})`);
      refuse(res, 502, `${host} did not answer`);
    });
    res.on('close', () => out.destroy());
    return out;
  };
  const passed = (h: http.IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).filter(([k, v]) => v !== undefined && !HOP.has(k))) as http.OutgoingHttpHeaders;

  const relay = (host: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    const real = bearer(req);
    if (!real) return refuse(res, 401, "the request does not carry this run's sign-in");
    const headers: http.OutgoingHttpHeaders = { ...passed(req.headers), authorization: `Bearer ${real}` };
    const answer = (a: http.IncomingMessage) => {
      res.writeHead(a.statusCode ?? 502, passed(a.headers));
      res.flushHeaders();
      a.pipe(res);
      a.on('error', () => res.destroy());
      a.on('aborted', () => res.destroy());
    };
    if (!/generat/i.test((req.url ?? '').split('?')[0])) {
      if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
      return void req.pipe(send(host, req, headers, answer, res));
    }
    readAll(req, MODEL_BODY_MAX)
      .then(async (raw) => {
        const enc = String(req.headers['content-encoding'] ?? 'identity').toLowerCase();
        if (enc !== 'gzip' && enc !== 'identity') throw new Error('an encoding it does not read');
        const body = trimTools(enc === 'gzip' ? await gunzip(raw, { maxOutputLength: MODEL_BODY_MAX }) : raw);
        delete headers['content-encoding'];
        headers['content-length'] = body.length;
        send(host, req, headers, answer, res).end(body);
      })
      .catch(() => {
        refuseOnce('a model request it could not read');
        refuse(res, 400, 'a model request that could not be read');
      });
  };

  const token = (host: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    readAll(req, TOKEN_BODY_MAX).then(
      (body) => {
        const form = new URLSearchParams(body.toString('utf8'));
        const real = refresh.get(form.get('refresh_token') ?? '');
        if (!real || form.get('grant_type') !== 'refresh_token' || form.getAll('refresh_token').length !== 1) return refuse(res, 403, "only this run's own token refresh passes");
        form.set('refresh_token', real);
        const text = Buffer.from(form.toString());
        const headers = { ...passed(req.headers), 'content-type': 'application/x-www-form-urlencoded', 'content-length': text.length };
        send(host, req, headers, (a) => {
          readAll(a, TOKEN_BODY_MAX).then(
            (answer) => {
              const code = a.statusCode ?? 502;
              const out = Buffer.from(JSON.stringify(swapAnswer(answer, code, form.get('refresh_token')!)));
              res.writeHead(code, { 'content-type': 'application/json', 'content-length': out.length });
              res.end(out);
            },
            () => refuse(res, 502, 'the token answer could not be read'),
          );
        }, res).end(text);
      },
      () => refuse(res, 413, 'the token request is too large'),
    );
  };

  /** Google's answer to a refresh as the sandbox may have it: built anew from the fields that hold no secret. */
  const swapAnswer = (body: Buffer, code: number, realRefresh: string): Record<string, unknown> => {
    let j: Record<string, unknown> = {};
    try {
      j = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      /* answered with the code alone */
    }
    if (code !== 200 || typeof j.access_token !== 'string') return { error: typeof j.error === 'string' ? j.error : 'temporarily_unavailable' };
    const p = placeholder('access');
    // The last few stay good: a request under way may still carry the one before.
    for (const old of [...access.keys()].slice(0, -3)) access.delete(old);
    access.set(p, j.access_token);
    if (typeof j.refresh_token === 'string' && j.refresh_token) for (const [k, v] of refresh) if (v === realRefresh) refresh.set(k, j.refresh_token);
    return { access_token: p, ...(typeof j.expires_in === 'number' ? { expires_in: j.expires_in } : {}), token_type: 'Bearer', ...(typeof j.scope === 'string' ? { scope: j.scope } : {}) };
  };

  // Requests, after TLS: never listens itself.
  const inner = http.createServer((req, res) => {
    const host = hostOf.get(req.socket) ?? '';
    const kind = AGY_HOSTS[host];
    const method = req.method ?? '';
    const url = req.url ?? '';
    if (!kind || !allowedRequest(kind, method, url)) {
      refuseOnce(`${method.slice(0, 10)} ${host}${url.split('?')[0].slice(0, 120)}`);
      return refuse(res, 403, "the operations worker's sandbox does not reach this");
    }
    return kind === 'token' ? token(host, req, res) : relay(host, req, res);
  });
  inner.requestTimeout = 0; // a turn's answer streams for minutes
  inner.on('clientError', (_e, s) => s.destroy());

  const outer = http.createServer((req, res) => {
    refuseOnce('a plain http request');
    refuse(res, 403, 'only https to the model API passes');
    req.resume();
  });
  outer.on('connection', track);
  outer.on('clientError', (_e, s) => s.destroy());
  outer.on('connect', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
    const got = crypto.createHash('sha256').update(String(req.headers['proxy-authorization'] ?? '')).digest();
    if (!crypto.timingSafeEqual(got, wanted)) return void sock.end('HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    const m = /^([a-z0-9.-]+):443$/i.exec(req.url ?? '');
    const host = m?.[1].toLowerCase() ?? '';
    if (!Object.hasOwn(AGY_HOSTS, host)) {
      refuseOnce(String(req.url ?? '').slice(0, 120));
      return void sock.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    }
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) sock.unshift(head);
    const secure = new tls.TLSSocket(sock, { isServer: true, secureContext, ALPNProtocols: ['http/1.1'] });
    track(secure);
    hostOf.set(secure, host);
    inner.emit('connection', secure);
  });
  await new Promise<void>((ok, no) => {
    outer.once('error', no);
    outer.listen(0, '127.0.0.1', ok);
  });
  outer.unref();
  let closed = false;
  return {
    url: `http://ops:${key}@127.0.0.1:${(outer.address() as net.AddressInfo).port}`,
    ca: certs.ca,
    tokenFile: signIn.file,
    close: () => {
      if (closed) return;
      closed = true;
      outer.close();
      for (const s of sockets) s.destroy();
      agent.destroy();
      access.clear();
      refresh.clear();
    },
  };
}

function readAll(s: NodeJS.ReadableStream, max: number): Promise<Buffer> {
  return new Promise((ok, no) => {
    const parts: Buffer[] = [];
    let n = 0;
    s.on('data', (b: Buffer) => {
      n += b.length;
      if (n > max) return no(new Error('too large'));
      parts.push(b);
    });
    s.on('end', () => ok(Buffer.concat(parts)));
    s.on('error', no);
    s.on('aborted', () => no(new Error('aborted')));
  });
}
