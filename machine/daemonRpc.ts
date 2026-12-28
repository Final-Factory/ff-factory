// w5545 (item 9 of the w5451 rogue-worker audit, for lothsahn): Unity slot requests and bench tickets go only through the
// daemon's own calls, keyed to the calling session, never through files a worker writes (docs/unity-lifecycle.md,
// "Asking the daemon"). This is the channel: an HTTP server on 127.0.0.1 (a port the OS picks, named in
// <appDir>/rpc.json), each call carrying the token the daemon gave its agent in FF_DAEMON_TOKEN. The token names the
// session and its sandbox and is signed with a key only the daemon writes (<root>/secrets/daemon-rpc.key), so a worker
// can act as itself and no one else: the session, the sandbox and so the priority (priorities.json, keyed by session)
// come from the token, never from the body.
//
// Limits, said plainly: a process of the same OS user that reads the key file or another agent's environment
// (/proc/<pid>/environ) can make any token. The fences (landlock, low integrity, seatbelt) keep workers from writing the
// daemon's folder and secrets, not from reading them; the harness's read guard keeps an agent's own commands off the
// secrets folder. What this closes is the open mailbox: any file a worker dropped in <root>/unity-slots or
// <root>/tmp/bench.queue was a request or a ticket with whatever holder, session and priority it named.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { loopRun } from '../server/loopWatch.ts';
import type { Handling } from './handling.ts';
import { inProject, projectNow, type ProjectRun } from '../server/projectRun.ts';

/** Who called: the session the token was made for, and the sandbox it ran in (none for a standing agent or the daemon's own). */
export interface Caller {
  session: string;
  sandbox?: string;
}

/** What rpc.json says: where the server listens, and the bench lock the daemon keeps (workers read it from here). */
export interface RpcInfo {
  v: 1;
  port: number;
  pid: number;
  at: string;
  /** The bench lock dir under the daemon's folder (machine/benchLock.ts benchLockDir); its queue is beside it. */
  benchLock?: string;
}

/**
 * Where rpc.json goes: `<appDir>/rpc/rpc.json`, a folder workers are given back to read under the read fence (w5546). A
 * folder, not the file, so the daemon's write by rename stays readable to runs that outlive a daemon restart (a Landlock
 * grant is by inode; on Windows a new file takes its folder's label).
 */
export const rpcInfoFile = (appDir: string) => path.join(appDir, 'rpc', 'rpc.json');
/** w5545's first place for it, still written for agents started by a daemon from before w5546 (their FF_DAEMON_RPC names it). */
export const legacyRpcInfoFile = (appDir: string) => path.join(appDir, 'rpc.json');
export const rpcKeyFile = (root: string) => path.join(root, 'secrets', 'daemon-rpc.key');

/** The env names a client reads. */
export const RPC_ENV = 'FF_DAEMON_RPC';
export const TOKEN_ENV = 'FF_DAEMON_TOKEN';

/** The clash check's and the game review's channel to the portal. */
export const CLASH_OP = 'pr/clash';

/**
 * The signing key: made once (32 random bytes, owner-only) and kept, so tokens in running agents outlive a daemon restart. One
 * that is there and cannot be read throws (w11567): a new one in its place would shut every running agent out for good.
 */
export function loadRpcKey(file: string, read: (f: string) => Buffer = (f) => fs.readFileSync(f)): Buffer {
  try {
    const k = read(file);
    if (k.length >= 32) return k;
    // Cut short as it was first written: it never signed anything.
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const k = randomBytes(32);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, k, { mode: 0o600 });
  fs.renameSync(tmp, file); // sync-ok: once, at the first start on a computer
  return k;
}

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (key: Buffer, body: string) => createHmac('sha256', key).update(`ff-daemon-rpc.v1.${body}`).digest('base64url');
const SESSION = /^[A-Za-z0-9:_.-]{1,80}$/;

/** A token for a session: `v1.<base64url {s, b}>.<hmac>`. */
export function makeToken(key: Buffer, c: Caller): string {
  if (!SESSION.test(c.session) || (c.sandbox !== undefined && !SESSION.test(c.sandbox))) throw new Error(`no token for session "${c.session}"`);
  const body = b64(JSON.stringify({ s: c.session, ...(c.sandbox ? { b: c.sandbox } : {}) }));
  return `v1.${body}.${sign(key, body)}`;
}

/** The caller a token names, or undefined when it is not one this key signed. */
export function readToken(key: Buffer, token: string | undefined): Caller | undefined {
  const m = /^v1\.([A-Za-z0-9_-]{1,400})\.([A-Za-z0-9_-]{43})$/.exec(token ?? '');
  if (!m) return undefined;
  const want = Buffer.from(sign(key, m[1]));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
  try {
    const j = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) as { s?: unknown; b?: unknown };
    if (typeof j.s !== 'string' || !SESSION.test(j.s)) return undefined;
    return { session: j.s, ...(typeof j.b === 'string' && SESSION.test(j.b) ? { sandbox: j.b } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * The key of each project this daemon serves (w11567, step 3e): a token is signed with its own project's and says by that whose it
 * is, so one project's worker cannot make another's, whatever session it names. A project whose key cannot be read has none: its
 * agents get no token and none of theirs is taken, and the others' go on.
 */
export class RpcKeys {
  private readonly keys = new Map<ProjectRun, Buffer>();

  /** Reads (or makes) `p`'s key. Throws, and `p` has none, when it cannot be read or is another project's. */
  load(p: ProjectRun, file: string, read?: (f: string) => Buffer): void {
    this.keys.delete(p);
    const key = loadRpcKey(file, read);
    if ([...this.keys.values()].some((k) => k.equals(key))) throw new Error(`${file} holds another project's key`);
    this.keys.set(p, key);
  }

  get any(): boolean {
    return this.keys.size > 0;
  }

  /** A token of the project whose work this is; undefined when it has no key. */
  token(c: Caller): string | undefined {
    const key = this.keys.get(projectNow());
    return key && makeToken(key, c);
  }

  read(token: string | undefined): { caller: Caller; project: ProjectRun } | undefined {
    for (const [project, key] of this.keys) {
      const caller = readToken(key, token);
      if (caller) return { caller, project };
    }
    return undefined;
  }
}

/** A refusal the caller hears as is (HTTP 400 or 403). */
export class RpcRefused extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * One call's handler. `signal` aborts when the caller hangs up before the answer is sent (review w7747 A: a worker's tool
 * timeout, Ctrl-C or a stopped session), so a long call (ffu/slot take --wait) can stop the work it does for nobody.
 */
export type RpcHandler = (caller: Caller, body: Record<string, unknown>, signal?: AbortSignal) => unknown;

export interface DaemonRpcOptions {
  /** The daemon's keys; one key alone is the process's own project's. */
  key: RpcKeys | Buffer;
  /** Where rpc.json goes (the daemon's folder). */
  infoFile: string;
  /** The same written here too (w5546: legacyRpcInfoFile), for agents that still name it. */
  alsoInfoFile?: string;
  handlers: Record<string, RpcHandler>;
  benchLock?: string;
  log?: (line: string) => void;
  /** Keeps on disk whose call is being handled (machine/handling.ts, w11567). */
  handling?: Pick<Handling, 'run'>;
  /** Tests: a fixed port. */
  port?: number;
  /** w8920: a larger body limit for named ops (eval/run carries an eval's arm texts); every other op keeps MAX_BODY. */
  bodyLimits?: Record<string, number>;
}

const MAX_BODY = 16 * 1024;

/** The daemon's side: one server, one route per op (`POST /v1/<op>`), JSON both ways. */
export class DaemonRpc {
  private server?: http.Server;
  private readonly o: DaemonRpcOptions;
  port = 0;

  constructor(o: DaemonRpcOptions) {
    this.o = o;
  }

  start(): Promise<number> {
    const server = http.createServer((req, res) => void this.serve(req, res));
    this.server = server;
    server.unref();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.o.port ?? 0, '127.0.0.1', () => {
        const a = server.address();
        this.port = typeof a === 'object' && a ? a.port : 0;
        const info: RpcInfo = { v: 1, port: this.port, pid: process.pid, at: new Date().toISOString(), ...(this.o.benchLock ? { benchLock: this.o.benchLock } : {}) };
        for (const f of [this.o.infoFile, ...(this.o.alsoInfoFile ? [this.o.alsoInfoFile] : [])]) {
          fs.mkdirSync(path.dirname(f), { recursive: true });
          const tmp = `${f}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(info, null, 1));
          fs.renameSync(tmp, f);
        }
        this.o.log?.(`daemon rpc: listening on 127.0.0.1:${this.port} (${this.o.infoFile}), ops ${Object.keys(this.o.handlers).sort().join(', ')}`);
        resolve(this.port);
      });
    });
  }

  close() {
    this.server?.close();
    this.server = undefined;
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const m = /^\/v1\/([a-z]+\/[a-z]+)$/.exec(req.url ?? '');
    const handler = m ? this.o.handlers[m[1]] : undefined;
    if (req.method !== 'POST' || !handler) return answer(404, { ok: false, error: `no such call: ${req.method} ${req.url}` });
    const auth = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''));
    const by = this.o.key instanceof RpcKeys ? this.o.key.read(auth?.[1]) : { caller: readToken(this.o.key, auth?.[1]), project: projectNow() };
    const caller = by?.caller;
    if (!by || !caller) return answer(403, { ok: false, error: `no valid ${TOKEN_ENV}: only FF Factory's own agents and the processes they start may ask` });
    let raw = '';
    try {
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > (this.o.bodyLimits?.[m![1]] ?? MAX_BODY)) return answer(413, { ok: false, error: 'body too large' });
      }
      const body = raw ? (JSON.parse(raw) as unknown) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) return answer(400, { ok: false, error: 'the body is a JSON object' });
      // The response closes before it is finished only when the caller hung up (Node's req 'close' fires once the body is read).
      const gone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) gone.abort();
      });
      const what = `rpc ${m![1]}`;
      const handle = () => handler(caller, body as Record<string, unknown>, gone.signal);
      const out = await loopRun(what, () => inProject(by.project, () => (this.o.handling ? this.o.handling.run(what, handle) : handle())));
      answer(200, { ok: true, ...(out && typeof out === 'object' ? out : {}) });
    } catch (e) {
      const err = e as Error;
      if (e instanceof RpcRefused) return answer(e.status, { ok: false, error: err.message });
      this.o.log?.(`daemon rpc: ${m![1]} for ${caller.session} failed: ${err.stack ?? err.message}`);
      answer(500, { ok: false, error: err.message });
    }
  }
}

// ---------------------------------------------------------------- the client (unity-slot, and the game repo's scripts mirror it)

/** Whether this process can ask the daemon (its agent gave it a token and the daemon's rpc.json). */
export function rpcAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env[RPC_ENV] || !env[TOKEN_ENV]) return false;
  refuseBareTestRun(env);
  return true;
}

/**
 * w11783: a test run without scripts/testEnv.ts still holds its worker's own daemon address and token, and what it starts
 * files real requests with that daemon (a Unity slot on m3 stood for hours). node's test runner sets NODE_TEST_CONTEXT in
 * every test file and so in what that starts; the guard sets FF_TEST_ENV_CLEAN once it has taken the address away, so an
 * address seen after it is one a test made itself.
 */
export const bareTestRun = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !!(env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT) && !(env.FF_TEST_ENV_CLEAN || process.env.FF_TEST_ENV_CLEAN);

/** Throws in such a run. A plain Error, never RpcUnavailable: "no daemon" makes unity-slot run its command with no slot. */
function refuseBareTestRun(env: NodeJS.ProcessEnv): void {
  if (bareTestRun(env))
    throw new Error("a test run without scripts/testEnv.ts asks no FF Factory daemon (w11783): in ff-factory use `npm test`, or `node --import ./scripts/testEnv.ts --test <files>`; elsewhere clear FF_DAEMON_RPC and FF_DAEMON_TOKEN for the run");
}

export function readRpcInfo(env: NodeJS.ProcessEnv = process.env): RpcInfo | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(env[RPC_ENV] ?? '', 'utf8')) as RpcInfo;
    return j && j.v === 1 && Number.isInteger(j.port) && j.port > 0 ? j : undefined;
  } catch {
    return undefined;
  }
}

export class RpcUnavailable extends Error {}

/** One call. Throws RpcUnavailable when the daemon cannot be reached, RpcRefused (with its words) when it says no. */
export async function rpcCall<T = Record<string, unknown>>(op: string, body: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = process.env, timeoutMs = 15_000): Promise<T> {
  refuseBareTestRun(env);
  const info = readRpcInfo(env);
  if (!info) throw new RpcUnavailable(`no daemon rpc (${env[RPC_ENV] || `${RPC_ENV} unset`} missing or unreadable)`);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${info.port}/v1/${op}`, { method: 'POST', headers: { authorization: `Bearer ${env[TOKEN_ENV] ?? ''}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
  } catch (e) {
    throw new RpcUnavailable(`the daemon did not answer on 127.0.0.1:${info.port}: ${(e as Error).message}`);
  } finally {
    clearTimeout(t);
  }
  let j: { ok?: boolean; error?: string } & Record<string, unknown>;
  try {
    j = (await res.json()) as typeof j;
  } catch {
    throw new RpcUnavailable(`the daemon answered ${res.status} with no JSON`);
  }
  if (!j.ok) throw new RpcRefused(j.error ?? `refused (${res.status})`, res.status);
  return j as T;
}

/** rpcCallLong's answer did not come within its time: the daemon may still be working on it, so the caller must not do it again itself. */
export class RpcTimedOut extends Error {}
/** w10397: the link broke before the answer came: the daemon stopped (an update restarts it), so nothing there works on it any more. */
export class RpcDropped extends RpcTimedOut {}

/**
 * w5616: one call whose answer may take longer than fetch waits (undici's headersTimeout drops an answer after 300 s), such as
 * `ffu-slot take --wait`, run by the daemon (machine/ffuSlots.ts). node:http with no timeout of its own but `timeoutMs`.
 * Throws RpcUnavailable when the daemon cannot be reached (nothing was asked of it), RpcTimedOut when it was asked and did
 * not answer in time or answered no JSON (it may have acted), RpcRefused when it says no.
 */
export function rpcCallLong<T = Record<string, unknown>>(op: string, body: Record<string, unknown>, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<T> {
  if (bareTestRun(env)) return Promise.resolve().then(() => refuseBareTestRun(env)) as Promise<never>;
  const info = readRpcInfo(env);
  if (!info) return Promise.reject(new RpcUnavailable(`no daemon rpc (${env[RPC_ENV] || `${RPC_ENV} unset`} missing or unreadable)`));
  const data = JSON.stringify(body);
  return new Promise<T>((resolve, reject) => {
    let sent = false;
    const req = http.request(
      { host: '127.0.0.1', port: info.port, path: `/v1/${op}`, method: 'POST', headers: { authorization: `Bearer ${env[TOKEN_ENV] ?? ''}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (raw += c));
        res.on('error', (e) => {
          clearTimeout(t);
          reject(new RpcDropped(`the daemon's answer broke off: ${e.message}`));
        });
        res.on('end', () => {
          clearTimeout(t);
          let j: { ok?: boolean; error?: string } & Record<string, unknown>;
          try {
            j = JSON.parse(raw) as typeof j;
          } catch {
            // Review w7747 D: the daemon was asked and may have acted, so the caller must not run it again itself.
            return reject(new RpcTimedOut(`the daemon answered ${res.statusCode} with no JSON`));
          }
          if (!j.ok) return reject(new RpcRefused(j.error ?? `refused (${res.statusCode})`, res.statusCode ?? 500));
          resolve(j as T);
        });
      },
    );
    const t = setTimeout(() => {
      req.destroy();
      reject(new RpcTimedOut(`the daemon did not answer ${op} within ${Math.round(timeoutMs / 60_000)} min`));
    }, timeoutMs);
    req.on('socket', (s) => s.on('connect', () => (sent = true)));
    req.on('error', (e) => {
      clearTimeout(t);
      reject(sent ? new RpcDropped(`the daemon dropped ${op} before answering: ${e.message}`) : new RpcUnavailable(`the daemon did not answer on 127.0.0.1:${info.port}: ${e.message}`));
    });
    req.end(data);
  });
}
