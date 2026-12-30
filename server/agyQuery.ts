/**
 * w8912: an agent session on Google's Antigravity CLI (`agy`) instead of Claude Code, behind the same `query()` shape the
 * portal's sessions use (server/sessions.ts runQuery). It speaks the Agent Client Protocol (ACP, https://agentclientprotocol.com)
 * to `agy acp` over stdio: JSON-RPC lines, a session per conversation (session/new, or session/resume with the id the portal
 * kept), session/prompt per message, session/update notifications while a turn runs, session/cancel to interrupt, and
 * session/request_permission for the portal's permission answer (canUseTool) and its PreToolUse guards.
 *
 * Measured on agy 1.5.23 (LothDesktop, 2026-12-08): `initialize` answers loadSession, sessionCapabilities resume/close/load/
 * list/fork, `_meta.antigravity.systemPrompt.append`, and authMethods oauth-personal (a Google sign-in) among others; an
 * unauthenticated session/new answers -32000 "Authentication required".
 *
 * The sign-in comes from the vault (kind `antigravity`, server/agyAccounts.ts) as FF_AGY_BUNDLE in the session's env: it is
 * restored into a private folder for this process alone and never passed on to agy's tools. The portal's in-process MCP
 * servers (createSdkMcpServer) are reached through agyMcpRelay.mjs, a stdio relay agy starts, joined to them over a loopback
 * socket with a one-time key.
 */
import { fencedFiles, fencedFilesSync, fencedRead } from './fencedFiles.ts';
import type { HookCallbackMatcher, McpServerConfig, Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { opsAgyTool } from './opsAgyProxy.ts';
import { restoreBundle } from './agyAccounts.ts';
import { guardStdin } from './childStdin.ts';
import { execFileOffThread, spawnOffThread } from './spawnThread.ts';
import { shimNode } from './agentNode.ts';
import { allowedServers, pluginsOffByMarketplace } from './sessionTools.ts';
import { listUsd, OUTPUT_TOKENS_PER_CHAR } from '../shared/spend.ts';

/** The env variable that carries the vault's sign-in into a session (and marks it as an agy session). */
export const AGY_BUNDLE_ENV = 'FF_AGY_BUNDLE';
/** The env variable naming the agy to run (the machine's pinned install, server/sharedCaches.ts pinnedAgy). */
export const AGY_PATH_ENV = 'FF_AGY_PATH';
/**
 * w8996: a folder of the portal's own that keeps one coordinator's agy home (its conversations, under .gemini) across processes,
 * so session/resume finds the conversation after a stop or a restart. Without it the home is a temp folder this process removes.
 */
export const AGY_HOME_ENV = 'FF_AGY_HOME';
/** The model id the portal's spend record files an agy session's turns under (agy's own default, Gemini 4 Neon). */
export const AGY_DEFAULT_MODEL = 'gemini-4-neon';

/** Variables never handed to agy or its tools: the sign-in itself and every Claude credential. */
const WITHHELD = /^(FF_AGY_BUNDLE|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_.*TOKEN.*)$/;

/** The files a vault sign-in restores into a home (their paths under it), or none for a value that is no bundle. */
function bundleFiles(value: string | undefined): string[] {
  try {
    return Object.keys((JSON.parse(value ?? '') as { files?: Record<string, string> }).files ?? {});
  } catch {
    return [];
  }
}

/**
 * w8996: the portal's `/compact [focus]` (server/sessions.ts compact) on agy, which has no compaction over ACP: the agent writes
 * a summary of the conversation in a turn the chat never shows, a new agy session starts with it, and the stream answers as
 * Claude Code does (a new init with the new session's id, a compact_boundary, the turn's result).
 */
export const COMPACT_ASK =
  'The portal is compacting this conversation. Write a summary of it for yourself to continue from in a new conversation: who you work for and what they asked, each open request and its state, decisions and promises made, check-ins and waits you set, names, ids and numbers that matter, and what you were about to do next. Write only the summary; call no tools.';
export const COMPACT_SEED = 'This conversation continues an earlier one that the portal compacted. The summary you wrote of it:\n\n';
export const COMPACT_SEED_END = '\n\nReply with only the word OK.';

export function isAgyEnv(env: Record<string, string | undefined> | undefined): boolean {
  return !!env?.[AGY_BUNDLE_ENV];
}

/**
 * w9154: marks a `spawnClaudeCodeProcess` wrapper (macOS `fenceSpawner`, Linux `writeLockSpawner`) that runs any command
 * inside the OS worker fence, so `agyQuery` spawns `agy acp` through it too. Claude-only spawners (`agentSpawner`,
 * `opsSpawner`, `tokenPipeSpawner`, Windows `lowTranscriptSpawner`) do not carry this mark: they speak Claude Code's
 * protocol or launch `claude` over a socket, while Windows `agy` is fenced by its Low-integrity copy (`FF_AGY_PATH`, w9149).
 */
export const FENCED_COMMAND_SPAWNER = Symbol.for('ff.fencedCommandSpawner');

/**
 * w10806: marks `opsSpawner` (the `fff-ops` sandbox behind `fff-ops.socket`) so `agyQuery` never spawns `agy` beside it, as
 * the portal's own OS user. w11734: the mark may carry the way agy itself starts in there (OpsAgyStart); without one, or
 * with anything else in its place, `agyQuery` refuses the run.
 */
export const OPS_SANDBOX_SPAWNER = Symbol.for('ff.opsSandboxSpawner');

export function markFencedSpawner<T extends (...args: never[]) => unknown>(fn: T): T {
  return Object.assign(fn, { [FENCED_COMMAND_SPAWNER]: true });
}

export function isFencedSpawner(fn: unknown): boolean {
  return typeof fn === 'function' && !!(fn as { [FENCED_COMMAND_SPAWNER]?: boolean })[FENCED_COMMAND_SPAWNER];
}

const OPS_SANDBOX_AGY = Symbol.for('ff.opsSandboxAgy');

/**
 * Starts `agy acp` inside the fff-ops sandbox (server/opsWorker.ts). It takes the sign-in and keeps it in the portal
 * (opsAgyProxy.ts); `relay` is the MCP relay as the sandbox has it, for the portal's port.
 */
export type OpsAgyStart = (o: { bundle: string; signal: AbortSignal }) => Promise<{ proc: ChildProcess; relay: (port: number) => { command: string; args: string[] } }>;

export function markOpsSpawner<T extends (...args: never[]) => unknown>(fn: T, agy?: OpsAgyStart): T {
  return Object.assign(fn, { [OPS_SANDBOX_SPAWNER]: true, [OPS_SANDBOX_AGY]: agy });
}

const opsAgyStartOf = (fn: unknown): OpsAgyStart | undefined => (isOpsSpawner(fn) ? (fn as { [OPS_SANDBOX_AGY]?: OpsAgyStart })[OPS_SANDBOX_AGY] : undefined);

export function isOpsSpawner(fn: unknown): boolean {
  return typeof fn === 'function' && !!(fn as { [OPS_SANDBOX_SPAWNER]?: boolean })[OPS_SANDBOX_SPAWNER];
}

type Json = Record<string, unknown>;

/** One JSON-RPC peer over a child's stdio, newline-delimited (ACP's stdio transport). */
class Rpc {
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buf = '';
  onNotify: (method: string, params: Json) => void = () => {};
  onRequest: (method: string, params: Json) => Promise<unknown> = async (m) => {
    throw Object.assign(new Error(`method not found: ${m}`), { code: -32601 });
  };
  private proc: ChildProcess;
  /** Why no answer can come any more: a request made after it fails at once instead of waiting for ever. */
  private dead?: Error;
  constructor(proc: ChildProcess) {
    this.proc = proc;
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (s: string) => {
      this.buf += s;
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this.take(line);
      }
    });
  }
  private take(line: string) {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      return; // agy's own log lines, if any reach stdout
    }
    if (typeof m.method === 'string') {
      const params = (m.params ?? {}) as Json;
      if (m.id === undefined || m.id === null) return this.onNotify(m.method, params);
      this.onRequest(m.method, params).then(
        (result) => this.write({ jsonrpc: '2.0', id: m.id, result: result ?? null }),
        (e: Error & { code?: number }) => this.write({ jsonrpc: '2.0', id: m.id, error: { code: e.code ?? -32603, message: e.message } }),
      );
      return;
    }
    const p = this.pending.get(m.id as number);
    if (!p) return;
    this.pending.delete(m.id as number);
    const err = m.error as { code?: number; message?: string } | undefined;
    if (err) p.reject(Object.assign(new Error(err.message ?? 'agy error'), { code: err.code }));
    else p.resolve(m.result);
  }
  private write(o: Json) {
    if (this.proc.stdin?.writable) this.proc.stdin.write(JSON.stringify(o) + '\n');
  }
  request<T = Json>(method: string, params: Json): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method: string, params: Json) {
    this.write({ jsonrpc: '2.0', method, params });
  }
  failAll(e: Error) {
    this.dead ??= e;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }
}

/** An MCP transport over one relay connection: newline-delimited JSON-RPC, as MCP's stdio transport frames it. */
class SocketTransport {
  onclose?: () => void;
  onerror?: (e: Error) => void;
  onmessage?: (m: unknown) => void;
  private buf = '';
  private sock: net.Socket;
  constructor(sock: net.Socket, rest: string) {
    this.sock = sock;
    this.buf = rest;
  }
  async start() {
    this.sock.setEncoding('utf8');
    this.sock.on('data', (s: string) => this.feed(s));
    this.sock.on('close', () => this.onclose?.());
    this.sock.on('error', (e) => this.onerror?.(e));
    if (this.buf) queueMicrotask(() => this.feed(''));
  }
  private feed(s: string) {
    this.buf += s;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      try {
        this.onmessage?.(JSON.parse(line));
      } catch (e) {
        this.onerror?.(e as Error);
      }
    }
  }
  async send(m: unknown) {
    if (!this.sock.destroyed) this.sock.write(JSON.stringify(m) + '\n');
  }
  async close() {
    this.sock.destroy();
  }
}

type SdkServer = { type: 'sdk'; name: string; instance: { connect(t: unknown): Promise<void>; close?(): Promise<void> } };

/** The relay agy runs for each in-process MCP server; beside this file (and in the app folder a machine runs). */
export function relayScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'agyMcpRelay.mjs');
}

/**
 * w9161: the Node binary agy starts `agyMcpRelay.mjs` with. On Windows, sandbox `agy` runs at Low integrity (w9149),
 * while the daemon and agentHost run on `<root>\daemon\node-v...\node.exe`, which `noReadUpTargets` closes to Low reads
 * whenever `appDir` is not `<root>\daemon` (LothDesktop: `V:\ffw\daemon` vs `D:\work\ffw\daemon`, w6672). Using
 * `shimNode(env.FF_WORKER_ROOT)` picks `<root>\tools\node\node.exe` (readable at Low) on Windows and falls back to
 * `process.execPath` elsewhere.
 */
export function relayNode(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync,
  execPath: string = process.execPath,
): string {
  return shimNode(env.FF_WORKER_ROOT, platform, exists, execPath);
}

/** ACP mcpServers for the session's MCP servers: stdio and http ones as they are, in-process ones through the relay. */
export async function bridgeMcp(servers: Record<string, McpServerConfig> | undefined, node = process.execPath, relay = (port: number) => ({ command: node, args: [relayScript(), String(port)] })): Promise<{ list: Json[]; close: () => void }> {
  const list: Json[] = [];
  const sdk = new Map<string, SdkServer>();
  for (const [name, cfg] of Object.entries(servers ?? {})) {
    const c = cfg as Json & { type?: string };
    if (c.type === 'sdk' && 'instance' in c) sdk.set(name, c as unknown as SdkServer);
    else if (c.type === 'http' || c.type === 'sse')
      list.push({ type: c.type, name, url: c.url, headers: Object.entries((c.headers ?? {}) as Record<string, string>).map(([n, value]) => ({ name: n, value })) });
    else if (!c.type || c.type === 'stdio')
      list.push({ name, command: c.command, args: (c.args ?? []) as string[], env: Object.entries((c.env ?? {}) as Record<string, string>).map(([n, value]) => ({ name: n, value })) });
  }
  if (!sdk.size) return { list, close: () => {} };
  const keys = new Map<string, string>();
  for (const name of sdk.keys()) keys.set(crypto.randomBytes(18).toString('hex'), name);
  const live = new Map<string, SocketTransport>();
  const server = net.createServer((sock) => {
    let head = '';
    const first = (s: Buffer) => {
      head += s.toString('utf8');
      const i = head.indexOf('\n');
      if (i < 0) {
        if (head.length > 200) sock.destroy();
        return;
      }
      sock.off('data', first);
      const name = keys.get(head.slice(0, i).trim());
      if (!name) return sock.destroy();
      const t = new SocketTransport(sock, head.slice(i + 1));
      void (async () => {
        // agy may start a server's relay again (a restarted session): the newest connection serves it
        const before = live.get(name);
        live.set(name, t);
        const inst = sdk.get(name)!.instance;
        if (before) await inst.close?.().catch(() => {});
        await inst.connect(t).catch(() => sock.destroy());
      })();
    };
    sock.on('data', first);
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  for (const [key, name] of keys) list.push({ name, ...relay(port), env: [{ name: 'FF_MCP_RELAY_KEY', value: key }] });
  return {
    list,
    close: () => {
      server.close();
      for (const t of live.values()) void t.close();
    },
  };
}

/** The environment agy (and so every tool it runs) gets: the session's, without the sign-in or any Claude credential. */
export function agyRunEnv(env: Record<string, string | undefined>, home: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !WITHHELD.test(k)) out[k] = v;
  // HOME stays the run's own (git's and gh's settings live there); agy is pointed at the sign-in with --gemini-dir (agyArgs)
  out.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  out.AGY_CLI_HIDE_LOGO = '1';
  void home;
  void platform;
  return out;
}

/**
 * `agy acp`'s arguments: its .gemini folder is the restored sign-in's (measured 1.5.23: --gemini-dir takes the place of
 * ~/.gemini, and nothing was written to HOME). Never --app-data-dir: it names a folder INSIDE --gemini-dir (default
 * "antigravity-cli", where the token file is), not ~/.config/antigravity. w8946: a sign-in made on the hub holds
 * .config/antigravity, agyArgs passed that as an absolute --app-data-dir, and agy on biscuit refused to start ("language
 * server failed to start: must not be absolute"); measured on 1.5.23 on Windows, an absolute one makes it mkdir
 * "<gemini-dir>\\V:", a relative one or none starts.
 */
export function agyArgs(home: string): string[] {
  return ['acp', '--gemini-dir', path.join(home, '.gemini')];
}

/**
 * The tool name the portal's guards and canUseTool see for an agy tool call: Claude Code's for the same kind of act. An MCP
 * tool is Claude Code's `mcp__<server>__<tool>`: agy titles it "Run mcp_<server>_<tool>" (w8946, seen on the Neon planning
 * worker 25592f94: "Run mcp_machine_read_work"), and `servers` (the session's MCP server names) says where the server's
 * name ends when it or the tool holds an underscore.
 */
export function toolNameOf(call: Json, servers: readonly string[] = []): string {
  // w11681: a shell call that carries a command runs it, whatever its title says; callReadings has both names judged.
  if (call.kind === 'execute' && commandsOf(call).length) return 'Bash';
  const mcp = mcpNameOf(call, servers);
  if (mcp) return mcp;
  switch (call.kind) {
    case 'execute':
      return 'Bash';
    case 'edit':
      return 'Edit';
    case 'delete':
      return 'Edit';
    case 'read':
      return 'Read';
    case 'search':
      return 'Grep';
    case 'fetch':
      return 'WebFetch';
    default:
      return titleOf(call) || String(call.kind ?? 'tool');
  }
}

const titleOf = (call: Json) => String(call.title ?? call.name ?? '');

/** The MCP tool a call names, in its raw input or its title. */
function mcpNameOf(call: Json, servers: readonly string[]): string | undefined {
  const mcp = mcpCallOf(call);
  if (mcp) return `mcp__${mcp.server}__${mcp.tool}`;
  const title = titleOf(call);
  const bare = title.trim().replace(/^Run\s+(?=mcp_)/, '');
  if (/^mcp__[\w-]+__[\w-]+$/.test(bare)) return bare;
  const one = /^mcp_([\w-]+)$/.exec(bare)?.[1];
  if (one) {
    const server = [...servers].sort((a, b) => b.length - a.length).find((s) => one.startsWith(`${s}_`));
    if (server) return `mcp__${server}__${one.slice(server.length + 1)}`;
    const m = /^([a-z0-9-]+)_(.+)$/i.exec(one);
    if (m) return `mcp__${m[1]}__${m[2]}`;
  }
  return undefined;
}

/** Whether a Claude Code permission rule ("Read", "mcp__machine", "mcp__machine__*", "mcp__machine__read_work") names a tool. */
function ruleNames(rule: string, name: string): boolean {
  if (rule === name) return true;
  const server = /^(mcp__[\w-]+?)(?:__\*)?$/.exec(rule)?.[1];
  return !!server && !server.slice(5).includes('__') && name.startsWith(`${server}__`);
}

/**
 * w8946: what the session's own permission settings answer for a tool before anyone is asked, as Claude Code applies them:
 * a disallowed tool is refused; bypassPermissions (every worker), a tool in allowedTools, or an edit under acceptEdits is
 * allowed; anything else goes to canUseTool. Without this every Neon worker asked a person to read its own request.
 */
export function permissionRule(name: string, o: Pick<Options, 'permissionMode' | 'allowedTools' | 'disallowedTools'> | undefined): 'allow' | 'deny' | undefined {
  if ((o?.disallowedTools ?? []).some((r) => ruleNames(r, name))) return 'deny';
  if (o?.permissionMode === 'bypassPermissions') return 'allow';
  if ((o?.allowedTools ?? []).some((r) => ruleNames(r, name))) return 'allow';
  if (o?.permissionMode === 'acceptEdits' && (name === 'Edit' || name === 'Write' || name === 'NotebookEdit')) return 'allow';
  return undefined;
}

/**
 * w8998: agy 1.5.23 on the portal asks for an MCP call as a shell-like call whose raw input names it:
 * { ServerName: "sandboxes", ToolName: "list_work", Arguments: {...}, command: "MCP Tool list_work" } (measured live
 * 2026-12-10, the coordinator 2d51f7d4). Read by its title alone it was "Bash" and a coordinator's own portal tool was refused.
 */
function mcpCallOf(call: Json): { server: string; tool: string; args: Record<string, unknown> } | undefined {
  const raw = rawInputOf(call);
  const server = raw.ServerName ?? raw.serverName;
  const tool = raw.ToolName ?? raw.toolName;
  if (typeof server !== 'string' || typeof tool !== 'string' || !/^[\w-]+$/.test(server) || !/^[\w-]+$/.test(tool)) return undefined;
  const args = raw.Arguments ?? raw.arguments;
  return { server, tool, args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {} };
}

const rawInputOf = (call: Json): Record<string, unknown> => (call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}) as Record<string, unknown>;

const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim();

/** The values of a call's fields named so, whatever their case (`Cwd`, `cwd`, `working_directory`), in the names' order. */
const fieldsOf = (raw: Record<string, unknown>, names: readonly string[]): unknown[] =>
  names.flatMap((n) => Object.entries(raw).filter(([k]) => k.toLowerCase().replace(/[_-]/g, '') === n).map(([, v]) => v));

const wordsText = (v: unknown): string => (Array.isArray(v) ? v.map((w) => (/^[^\s"']+$/.test(String(w)) ? String(w) : String(w).includes("'") ? `"${String(w).replace(/"/g, '\\"')}"` : `'${String(w)}'`)).join(' ') : typeof v === 'string' ? v : '');

/**
 * w11681: the commands a call carries, agy's own field first, each once. A live shell call has `CommandLine`,
 * `WaitMsBeforeAsync` and `toolSummary` (Gemini workers' transcripts, 2026-12-21 to 27). `command` and `cmd` do not count
 * in an MCP call that is no shell call, for a tool may have an argument of that name, and not where they
 * only label an MCP call ("MCP Tool list_work", w8998).
 */
function commandsOf(call: Json): string[] {
  const raw = rawInputOf(call);
  const title = titleOf(call);
  const named = mcpCallOf(call);
  const mcp = !!named || /^(?:run\s+)?mcp_|^mcp tool\s/i.test(title.trim());
  const label = (v: unknown) => mcp && typeof v === 'string' && (v === title || /^(?:(?:run|mcp tool)\s+)?[\w-]+$/i.test(v.trim()) || (!!named && /^(?:[a-z]+(?: tool)?:?\s+)?(?:[\w-]+[/.])?[\w-]+$/i.test(v.trim()) && v.trim().endsWith(named.tool)));
  const shellLike = call.kind === 'execute' || !mcp;
  const shell = shellLike ? fieldsOf(raw, ['cmd', 'command']).filter((v) => !label(v)) : [];
  const args = shellLike ? fieldsOf(raw, ['args', 'arguments']).filter(Array.isArray).map(wordsText).join(' ') : '';
  const all = [...fieldsOf(raw, ['commandline']), ...shell].map(wordsText).filter((c) => c.trim());
  return [...new Set(all.map((c) => (args ? `${c} ${args}` : c)))];
}

/** The tool input the portal sees: agy's raw input (an MCP call's own arguments), with a shell command also under `command` as Claude Code's Bash has it. */
export function toolInputOf(call: Json): Record<string, unknown> {
  const raw = rawInputOf(call);
  const command = call.kind === 'execute' ? commandsOf(call)[0] : undefined;
  if (command) return { ...raw, command };
  const mcp = mcpCallOf(call);
  if (mcp) return mcp.args;
  if (call.kind === 'execute' && typeof call.title === 'string') return { ...raw, command: call.title };
  return call.kind === 'read' || call.kind === 'edit' || call.kind === 'delete' ? { ...raw, ...fileFieldsOf(raw) } : raw;
}

/**
 * w11734: a file tool's fields as Claude Code names them. agy 1.5.30 has `Path`, `Content`, `Target` and `Replacement`
 * (measured), and the guards read `file_path`: without it they judged an empty path.
 */
function fileFieldsOf(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, theirs] of [['file_path', ['path', 'filepath', 'absolutepath', 'targetfile']], ['content', ['content']], ['old_string', ['target']], ['new_string', ['replacement']]] as const) {
    const v = raw[name] ?? fieldsOf(raw, theirs).find((x) => typeof x === 'string');
    if (v !== undefined) out[name] = v;
  }
  if (out.new_string === undefined && Array.isArray(raw.Edits)) {
    const reps = (raw.Edits as unknown[]).map((e) => (e && typeof e === 'object' ? (e as Record<string, unknown>).Replacement : undefined)).filter((x): x is string => typeof x === 'string');
    if (reps.length) out.new_string = reps.join('\n');
  }
  return out;
}

/**
 * w11751: agy's settings for a session whose every tool call the guards must judge: by default it asks before no read
 * (docs/agy-runtime.md). An ask rule wins over any allow rule. deploy/vm/guest/fff-ops-launch writes the same for the ops worker.
 */
export const AGY_ASK_ALL = { permissions: { ask: ['read_file(*)', 'write_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)'] }, toolPermission: 'request-review' };

/** w11751: the folders agy takes settings, hooks, skills and MCP servers from in its working folder. Claude runs a standing agent without its folder's (settingSources). */
const AGY_FOLDER_CONFIG = ['.agents', '.agent', '.gemini', '.antigravity'];

/** w11751: why a standing agent's call is refused before its guards look at it, or undefined. */
export function standingCallProblem(r: { name: string; input: Record<string, unknown>; cwd: string }, cwd: string, servers: readonly string[]): string | undefined {
  if (r.name.startsWith('mcp__')) return servers.some((s) => r.name.startsWith(`mcp__${s}__`)) ? undefined : `${r.name} is not among this session's tools`;
  if (r.name === 'Bash') return path.relative(cwd, r.cwd) ? `run it in your own folder (${cwd}); name other places by their whole path (git -C <folder>)` : undefined;
  if (!['Read', 'Write', 'Edit'].includes(r.name)) return undefined; // the session's tool list judges the rest
  const file = String(r.input.file_path ?? '');
  if (!/^(\/|[a-z]:[\\/])/i.test(file) || /(^|[\\/])\.\.([\\/]|$)/.test(file)) return `${r.name}: name the file by its whole path, with no ".." in it`;
  if (r.name !== 'Read' && file.split(/[\\/]/).some((seg) => AGY_FOLDER_CONFIG.includes(seg.toLowerCase().replace(/[. ]+$/, '')))) return `${file} is in a folder the Antigravity CLI takes settings from; a standing agent does not write those`;
  return undefined;
}

/** Whether agy sent a command to the background: a daemon, or one it stops waiting for within seconds (it waits 0.5 to 10 s). */
function backgrounded(raw: Record<string, unknown>): boolean {
  const wait = fieldsOf(raw, ['waitmsbeforeasync'])[0];
  return fieldsOf(raw, ['isdaemon']).some((v) => v === true || v === 'true') || (wait !== undefined && !(Number(wait) >= 5000));
}

/**
 * w11734: why the operations worker's run must end over a tool call agy reports, or undefined. agy asks before most tools,
 * and the guards judge what it asks. So a tool that never asks, input typed into a running command, or a guarded call that
 * ran though nobody was asked, means the guards were passed by.
 */
export function opsCallProblem(call: Json, allowed: ReadonlySet<string>): string | undefined {
  const name = typeof call.name === 'string' && call.name ? call.name : '';
  const mcp = !!mcpNameOf(call, []) || /^mcp tool\s/i.test(titleOf(call));
  if (name ? !opsAgyTool(name) && !mcp : call.sessionUpdate === 'tool_call' && !mcp && !['execute', 'read', 'edit', 'delete'].includes(String(call.kind))) return `it called ${(name || titleOf(call) || 'a tool with no name').slice(0, 80)}, which is not among its tools`;
  if (name === 'manage_task') return fieldsOf(rawInputOf(call), ['action']).some((a) => !/^(list|status|kill)$/i.test(String(a).trim())) ? 'it typed into a running command' : undefined;
  if (call.status === 'completed' && !allowed.has(String(call.toolCallId))) return `${(name || titleOf(call)).slice(0, 80)} ran without asking first`;
  return undefined;
}

/**
 * w11681: each way a call may run, for the rules and the guards to judge: the MCP tool it names, and every command it carries,
 * in the session's folder and in the one it names. The first is the call as toolNameOf and toolInputOf show it; a call whose
 * fields agree has no other.
 */
export function callReadings(call: Json, cwd: string, servers: readonly string[] = []): { name: string; input: Record<string, unknown>; cwd: string }[] {
  const name = toolNameOf(call, servers);
  const input = toolInputOf(call);
  const commands = commandsOf(call);
  const folders = fieldsOf(rawInputOf(call), ['cwd', 'workingdirectory', 'workdir', 'directory', 'dir'])
    .filter((d): d is string => typeof d === 'string' && !!d.trim())
    .map((d) => path.resolve(cwd, d));
  const shell = commands.length ? [...new Set([cwd, ...folders])].flatMap((dir) => commands.map((command) => ({ name: 'Bash', input: { ...rawInputOf(call), command }, cwd: dir }))) : [];
  const mcp = mcpNameOf(call, servers);
  const named = mcp && name !== mcp ? [{ name: mcp, input: mcpCallOf(call)?.args ?? rawInputOf(call), cwd }] : [];
  return [...(name === 'Bash' && shell.length ? [] : [{ name, input, cwd }]), ...shell, ...named];
}

function blocksText(content: unknown): string {
  const list = Array.isArray(content) ? content : content ? [content] : [];
  const out: string[] = [];
  for (const b of list as (Json | string)[]) {
    if (typeof b === 'string') out.push(b);
    else if (b.type === 'text' && typeof b.text === 'string') out.push(b.text);
    else if (b.type === 'content') out.push(blocksText(b.content));
    else if (b.type === 'diff') out.push(`edited ${String(b.path ?? '')}`);
  }
  return out.join('\n');
}

/**
 * w9509: text for a tool_call_update's tool_result. When agy aborts sibling calls in a parallel batch after a
 * permission refusal (cff1b819: three Read calls under ffu-sandboxes/slot2/ right after a refused Bash call),
 * their tool_call_update carries status "failed" with no content or rawOutput. Never emit an empty tool error:
 * extract any error/message/reason field, else name the earlier refusal in this turn, else note agy gave no text.
 */
export function toolResultText(u: Json, lastRefusal?: string): string {
  const fromBlocks = blocksText(u.content);
  if (fromBlocks.trim()) return fromBlocks;
  if (u.rawOutput !== undefined && u.rawOutput !== null) {
    const raw = typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput);
    if (raw.trim() && (u.status !== 'failed' || raw.trim() !== '{}')) return raw;
  }
  if (u.status === 'failed') {
    const err = u.error;
    const fromErr =
      typeof err === 'string'
        ? err
        : err && typeof err === 'object' && typeof (err as Json).message === 'string'
          ? String((err as Json).message)
          : typeof u.message === 'string'
            ? u.message
            : typeof u.reason === 'string'
              ? u.reason
              : '';
    if (fromErr.trim()) return fromErr;
    if (lastRefusal?.trim()) {
      return `tool cancelled by agy after an earlier permission refusal in this turn (${lastRefusal.replace(/\s+/g, ' ').trim().slice(0, 200)})`;
    }
    return 'tool failed (agy returned no error text)';
  }
  return fromBlocks;
}

/**
 * w11728: how often one turn is nudged on after agy ended it with no final text. In a row with no progress between: 2, since
 * the first other way a worker tries is often refused by another guard (1dd07484 on 2026-12-27: w2015, then w3784 23 s
 * later), while a third refusal with nothing done between is a loop. In the whole turn: 10, since a nudge is one more
 * prompt over the whole context and real work met 2 refusals in 50 model calls (07a22575 that day), so 10 is a worker that
 * works against the guards, whatever succeeds between. Past either the turn fails with the refusal, for the ledger.
 */
export const NUDGES_IN_A_ROW = 2;
export const NUDGES_PER_TURN = 10;

/**
 * w9509: nudge sent when agy ends a turn ok with no final reply (typically after a PreToolUse guard
 * returned reject_once over ACP, which carries no reason field and causes agy to abort the turn immediately).
 * Passing the guard's refusal reason(s) lets the model see why the tool was refused and continue cleanly.
 */
export function emptyTurnNudge(refusals: readonly string[]): string {
  if (refusals.length) {
    const why = [...new Set(refusals.map((r) => r.replace(/\s+/g, ' ').trim()).filter(Boolean))]
      .slice(-2)
      .map((r) => r.slice(0, 300))
      .join('; ');
    return `Your previous turn ended with no final reply because a tool call was refused by FF Factory's guard (${why}). Continue your work without that refused call (use another approach that respects the guard), and finish with your report.`;
  }
  return 'Your previous turn ended with no final reply. Continue your work if anything remains, or write your final report now.';
}

/**
 * w11676: the shell agy runs a command in where that is not the one the tool's name says. toolNameOf calls every shell call
 * Bash, but on Windows agy's shell is PowerShell, whose paths and `Set-Location -Path` the repo guard misread by Bash's rules.
 */
export function agyShell(name: string, platform: NodeJS.Platform = process.platform): 'PowerShell' | undefined {
  return name === 'Bash' && platform === 'win32' ? 'PowerShell' : undefined;
}

/** The PreToolUse hooks the session's options carry (the portal's guards), run as Claude Code would before a tool. */
async function preToolUse(options: Options | undefined, name: string, input: Record<string, unknown>, ids: { sessionId: string; toolUseID: string; cwd: string; shell?: 'PowerShell' }, signal: AbortSignal): Promise<{ deny?: string; allow?: boolean }> {
  const matchers = (options?.hooks?.PreToolUse ?? []) as HookCallbackMatcher[];
  let allow = false;
  for (const m of matchers) {
    if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test(name)) continue;
    for (const h of m.hooks) {
      const r = (await h({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, session_id: ids.sessionId, transcript_path: '', cwd: ids.cwd, tool_use_id: ids.toolUseID, ...(ids.shell ? { shell: ids.shell } : {}) } as never, ids.toolUseID, { signal })) as Json | undefined;
      const spec = r?.hookSpecificOutput as Json | undefined;
      if (spec?.permissionDecision === 'deny') return { deny: String(spec.permissionDecisionReason ?? 'refused by a guard') };
      if (r?.decision === 'block') return { deny: String(r.reason ?? 'refused by a guard') };
      if (spec?.permissionDecision === 'allow') allow = true;
    }
  }
  return allow ? { allow: true } : {};
}

/** Ends a process and its children, off the main thread (w11167: taskkill's start held one portal for up to 48 s). */
async function killTree(p: ChildProcess): Promise<void> {
  if (p.exitCode !== null) return;
  if (p.pid === undefined) {
    // w11864: still starting on the spawn thread; queue the kill behind the spawn so it ends as soon as it starts.
    p.kill('SIGKILL');
    return;
  }
  if (process.platform !== 'win32') return void p.kill('SIGKILL');
  await new Promise<void>((r) => execFileOffThread('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }, () => r()));
}

/** The same on the main thread, for the process's exit. */
function killTreeNow(p: ChildProcess) {
  if (p.exitCode !== null) return;
  if (p.pid === undefined) {
    p.kill('SIGKILL');
    return;
  }
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else p.kill('SIGKILL');
}

/** Sessions' clean-ups begun and not finished, by home: the next session in a kept home waits for its last one's, and the process's
 * exit (the portal's stop aborts its sessions and exits at once) does what is left. */
const cleanups = new Map<string, { done: Promise<void>; now: () => void }>();
let exitHooked = false;
/** Tests: the clean-ups not finished yet. */
export const agyCleanups = cleanups;

export interface AgyQueryDeps {
  /** Tests: start this instead of the agy the env names. */
  spawn?: (cmd: string, args: string[], o: { cwd: string; env: Record<string, string> }) => ChildProcess;
  /** Where the private sign-in folders go (default the OS temp folder). */
  tmpDir?: string;
  /** Tests: the system agy runs on. */
  platform?: NodeJS.Platform;
  /** Tests: override the Node binary passed to bridgeMcp for agyMcpRelay.mjs. */
  relayNode?: string;
  /** Tests: how long a failed write waits for agy's exit before agy counts as still running (childStdin.ts). */
  stdinGraceMs?: number;
}

/**
 * w8912: the Claude Code plugin marketplaces this run has (`<CLAUDE_CONFIG_DIR or HOME/.claude>/plugins/marketplaces/<name>`)
 * that also ship an Antigravity plugin list (`.agents/plugins.json`, e.g. bryding/wingman-agents). Reads only.
 */
export async function marketplacePluginLists(env: Record<string, string | undefined>): Promise<string[]> {
  const claudeDir = env.CLAUDE_CONFIG_DIR || (env.HOME || env.USERPROFILE ? path.join((env.HOME || env.USERPROFILE)!, '.claude') : '');
  if (!claudeDir) return [];
  const dir = path.join(claudeDir, 'plugins', 'marketplaces');
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).sort();
  } catch {
    return [];
  }
  const files = names.map((n) => path.join(dir, n, '.agents', 'plugins.json'));
  const there = await Promise.all(files.map((f) => fs.promises.access(f).then(() => true, () => false)));
  return files.filter((_, i) => there[i]);
}

/**
 * w8912: agy's global plugin list in the session's own --gemini-dir (`<gemini-dir>/config/plugins.json`) inherits every
 * marketplace's list, so the skills a person's Claude plugins carry reach the session on agy too. Paths use forward slashes.
 * w11747: `off` (by marketplace) are the plugins this session starts without on Claude; agy's own `exclude` keeps them out here,
 * and a kept home's list is brought up to date with it.
 */
export async function writePluginBridge(geminiDir: string, lists: string[], off: Record<string, string[]> = {}): Promise<string | undefined> {
  if (!lists.length) return undefined;
  const file = path.join(geminiDir, 'config', 'plugins.json');
  type Inherit = { path: string; exclude?: string[] };
  let cur: { inherits?: Inherit[]; entries?: unknown[] } = {};
  try {
    cur = JSON.parse(await fencedRead(file)); // what is read here is written back where the run can read it
  } catch {
    /* none yet */
  }
  const ours = lists.map((l): Inherit => {
    const p = l.replace(/\\/g, '/');
    const exclude = off[p.split('/').at(-3) ?? '']; // <marketplace>/.agents/plugins.json
    return { path: p, ...(exclude?.length ? { exclude } : {}) };
  });
  const have = new Set(ours.map((i) => i.path));
  const inherits = [...(cur.inherits ?? []).filter((i) => !have.has(i.path)), ...ours];
  const data = JSON.stringify({ ...cur, inherits }, null, 2);
  if (await fencedFiles([{ op: 'file', path: file, data, mode: 0o600 }], 60_000)) return file;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, data, { mode: 0o600 });
  return file;
}

/**
 * w8946: the ACP session config option and value that carry a reasoning effort (low, medium, high, xhigh, max) to agy:
 * the option of category "thought_level" (else one whose id or name says thought, thinking, effort or reasoning) and its
 * value of the same name; xhigh and max take the highest level offered and low the lowest when there is no exact one.
 * Undefined when agy offers no such option. https://agentclientprotocol.com/protocol/session-config-options
 */
export function thoughtLevelFor(configOptions: unknown, effort: string): { configId: string; value: string } | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  type Opt = { id?: unknown; name?: unknown; category?: unknown; options?: unknown };
  const word = (o: Opt) => `${String(o.id ?? '')} ${String(o.name ?? '')}`;
  const opts = configOptions as Opt[];
  const opt = opts.find((o) => o?.category === 'thought_level') ?? opts.find((o) => /thought|thinking|effort|reasoning/i.test(word(o)));
  if (!opt || typeof opt.id !== 'string') return undefined;
  // values come flat ([{ value, name }]) or in groups ([{ group, options: [...] }])
  const flat: { value: string; name: string }[] = [];
  for (const v of Array.isArray(opt.options) ? (opt.options as { value?: unknown; name?: unknown; options?: unknown }[]) : []) {
    if (Array.isArray(v?.options)) for (const w of v.options as { value?: unknown; name?: unknown }[]) { if (typeof w?.value === 'string') flat.push({ value: w.value, name: String(w.name ?? w.value) }); }
    else if (typeof v?.value === 'string') flat.push({ value: v.value, name: String(v.name ?? v.value) });
  }
  if (!flat.length) return undefined;
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z]/g, '');
  const want = norm(effort);
  const exact = flat.find((v) => norm(v.value) === want || norm(v.name) === want);
  if (exact) return { configId: opt.id, value: exact.value };
  if (want === 'xhigh' || want === 'max') return { configId: opt.id, value: flat[flat.length - 1].value };
  if (want === 'low' || want === 'minimal') return { configId: opt.id, value: flat[0].value };
  return undefined;
}

/**
 * w9497: agy's own words when its session has no model to run a turn on. It sends them as the turn's text and ends the turn
 * as if it went well (stopReason end_turn): worker 19e7a812 on beast/agent17, 2026-12-17 01:00Z, gemini-4-neon, agy said
 * "⚠ failed to construct executor: plan model not specified; you must specify a valid model" and the ledger filed that as
 * the worker's report.
 */
export const AGY_NO_MODEL = /failed to construct executor|plan model not specified/i;

/**
 * w9497: the session config option (category `model`, ACP session config options) and its value for a model id, for when
 * `session/set_model` is refused: the value of that id, or the option whose name is that id. Undefined when agy offers none.
 */
export function modelOptionFor(configOptions: unknown, modelId: string): { configId: string; value: string } | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  type Opt = { id?: unknown; category?: unknown; options?: unknown };
  const opt = (configOptions as Opt[]).find((o) => o?.category === 'model' && typeof o.id === 'string');
  if (!opt) return undefined;
  const flat: { value: string; name: string }[] = [];
  for (const v of Array.isArray(opt.options) ? (opt.options as { value?: unknown; name?: unknown; options?: unknown }[]) : []) {
    if (Array.isArray(v?.options)) for (const w of v.options as { value?: unknown; name?: unknown }[]) { if (typeof w?.value === 'string') flat.push({ value: w.value, name: String(w.name ?? w.value) }); }
    else if (typeof v?.value === 'string') flat.push({ value: v.value, name: String(v.name ?? v.value) });
  }
  const want = modelId.toLowerCase();
  const hit = flat.find((v) => v.value.toLowerCase() === want) ?? flat.find((v) => v.name.toLowerCase().replace(/\s+/g, '-') === want);
  return hit ? { configId: opt.id as string, value: hit.value } : undefined;
}

/**
 * w9226: one model call's real token usage decoded from agy's `conversations/<sessionId>.db` (`gen_metadata.data` protobuf).
 * Measured live on agy 1.5.23: outer field 1 -> field 4 holds usage varints: f2 = uncached input tokens, f5 = cache read
 * input tokens, f3 = total output tokens (f9 thinking + f10 response); outer field 1 -> f19 = model id, f21 = display label.
 */
export interface AgyGenCallUsage {
  idx: number;
  model?: string;
  modelLabel?: string;
  inputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  responseTokens: number;
}

function readVarint(buf: Uint8Array, pos: number): { val: number; pos: number } | undefined {
  let val = 0;
  let mult = 1;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return { val, pos };
    mult *= 128;
    if (mult > 2 ** 53) {
      // skip remaining varint bytes safely for 64-bit values we do not use
      while (pos < buf.length && (buf[pos++] & 0x80) !== 0) {}
      return { val: 0, pos };
    }
  }
  return undefined;
}

function walkProto(buf: Uint8Array, onField: (field: number, wire: number, val: number | Uint8Array) => void): boolean {
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return false;
    pos = tag.pos;
    const field = Math.floor(tag.val / 8);
    const wire = tag.val & 7;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return false;
      pos = v.pos;
      onField(field, wire, v.val);
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return false;
      pos += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len || pos + len.val > buf.length) return false;
      const slice = buf.subarray(len.pos, len.pos + len.val);
      pos = len.pos + len.val;
      onField(field, wire, slice);
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return false;
      pos += 4;
    } else {
      return false;
    }
  }
  return true;
}

/** Decode one `gen_metadata.data` blob from agy's conversation SQLite DB (w9226). Returns undefined on malformed blobs. */
export function decodeGenMetadataRow(idx: number, buf: Uint8Array): AgyGenCallUsage | undefined {
  let inner: Uint8Array | undefined;
  if (!walkProto(buf, (f, w, v) => { if (f === 1 && w === 2 && v instanceof Uint8Array && !inner) inner = v; })) return undefined;
  if (!inner) return undefined;
  let usageBuf: Uint8Array | undefined;
  let model: string | undefined;
  let modelLabel: string | undefined;
  const dec = new TextDecoder('utf-8', { fatal: false });
  if (!walkProto(inner, (f, w, v) => {
    if (f === 4 && w === 2 && v instanceof Uint8Array && !usageBuf) usageBuf = v;
    else if (f === 19 && w === 2 && v instanceof Uint8Array && !model) model = dec.decode(v);
    else if (f === 21 && w === 2 && v instanceof Uint8Array && !modelLabel) modelLabel = dec.decode(v);
  })) return undefined;
  if (!usageBuf) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let thoughtTokens = 0;
  let responseTokens = 0;
  if (!walkProto(usageBuf, (f, w, v) => {
    if (w !== 0 || typeof v !== 'number') return;
    if (f === 2) inputTokens = v;
    else if (f === 3) outputTokens = v;
    else if (f === 5) cacheReadInputTokens = v;
    else if (f === 9) thoughtTokens = v;
    else if (f === 10) responseTokens = v;
  })) return undefined;
  if (inputTokens === 0 && outputTokens === 0 && cacheReadInputTokens === 0) return undefined;
  return { idx, ...(model ? { model } : {}), ...(modelLabel ? { modelLabel } : {}), inputTokens, cacheReadInputTokens, outputTokens, thoughtTokens, responseTokens };
}

/** Read the highest `idx` already present in `gen_metadata` (for session/resume, so prior turns are not re-counted). */
export function readAgyGenMaxIdx(dbPath: string): number {
  if (!fs.existsSync(dbPath)) return -1;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM gen_metadata').get() as { m?: number } | undefined;
    return typeof row?.m === 'number' ? row.m : -1;
  } catch {
    return -1;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Read all new `gen_metadata` rows (`idx > afterIdx`) from agy's conversation SQLite DB (w9226). Never throws. */
export function readAgyGenMetadata(dbPath: string, afterIdx: number): { lastIdx: number; calls: AgyGenCallUsage[] } | undefined {
  if (!fs.existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').all(afterIdx) as { idx: number; data: Uint8Array }[];
    if (!rows.length) return { lastIdx: afterIdx, calls: [] };
    const calls: AgyGenCallUsage[] = [];
    let lastIdx = afterIdx;
    for (const r of rows) {
      if (typeof r.idx === 'number' && r.idx > lastIdx) lastIdx = r.idx;
      if (r.data instanceof Uint8Array) {
        const parsed = decodeGenMetadataRow(r.idx, r.data);
        if (parsed) calls.push(parsed);
      }
    }
    return { lastIdx, calls };
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** w11751: AGY_ASK_ALL as the session's own settings; throws where it cannot be written, so no session starts without it. */
async function writeAskAll(geminiDir: string): Promise<void> {
  const file = path.join(geminiDir, 'antigravity-cli', 'settings.json');
  const data = JSON.stringify(AGY_ASK_ALL);
  if (await fencedFiles([{ op: 'file', path: file, data, mode: 0o600 }], 60_000)) return;
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(file, data, { mode: 0o600 });
}

/** A `query()` that runs the session on agy over ACP. */
export function agyQuery(deps: AgyQueryDeps = {}) {
  return ({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
    const abort = options?.abortController ?? new AbortController();
    const env = { ...(process.env as Record<string, string | undefined>), ...(options?.env ?? {}) };
    const bundle = env[AGY_BUNDLE_ENV];
    const cwd = options?.cwd ?? process.cwd();
    // w11747: the session's MCP allowlist holds here too.
    const allowed = allowedServers(options?.mcpServers, options?.settings);
    if (allowed.leftOut.length) console.warn(`agy: MCP servers left out of this session: ${allowed.leftOut.join(', ')} (w11747)`);
    const servers = Object.keys(allowed.servers ?? {});
    const runTmp = options?.env?.TMPDIR || options?.env?.TEMP;
    // w11734: the operations worker's agy has its home inside the fff-ops sandbox; nothing of the run is written here.
    const ops = isOpsSpawner(options?.spawnClaudeCodeProcess);
    // w11751: a standing agent's (server/standing.ts names it in the spec's env, never the portal's own): the same strictness, on its machine.
    const standing = !ops && !!options?.env?.FF_STANDING_AGENT;
    const strict = ops || standing;
    const kept = ops ? undefined : env[AGY_HOME_ENV];
    if (kept) fs.mkdirSync(kept, { recursive: true, mode: 0o700 });
    const home = ops ? '' : kept ? path.resolve(kept) : fs.mkdtempSync(path.join(deps.tmpDir ?? runTmp ?? os.tmpdir(), 'ffagy-'));
    let proc: ChildProcess | undefined;
    let rpc: Rpc | undefined;
    let mcpClose = () => {};
    let sessionId = options?.resume ?? '';
    // w8946: a model the run names (a worker started on gemini-*, docs/agy-runtime.md "One worker on agy") wins over the
    // person's Gemini pick in Settings, which is for runs that name none.
    const picked = (options?.model && /^gemini/.test(options.model) ? options.model : undefined) || env.FF_AGY_MODEL;
    let model = picked ?? AGY_DEFAULT_MODEL;
    let msgId = 0;
    let context = { used: 0, size: 1_000_000 };
    let costUSD = 0;
    let turn: { cancelled: boolean } | undefined;
    // w9226: cumulative per-model token totals across turns of this agyQuery session (measured from conversations/<id>.db
    // gen_metadata when readable, else estimated from per-step ACP usage_update sums and written characters).
    type ModelAccum = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number; contextWindow: number };
    const cumByModel: Record<string, ModelAccum> = {};
    let lastGenIdx = -1;
    let turnStepCtxSum = 0;
    let turnSteps = 0;
    let turnOutChars = 0;
    let stepSeenSinceUpdate = false;
    let turnUsage: Json | undefined;
    const convDbPath = () => (sessionId && home ? path.join(home, '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`) : '');
    const resetTurnTracking = () => {
      turnStepCtxSum = 0;
      turnSteps = 0;
      turnOutChars = 0;
      stepSeenSinceUpdate = false;
      turnUsage = undefined;
    };
    const recordStepFallback = () => {
      if (stepSeenSinceUpdate) {
        turnSteps++;
        if (context.used > 0) turnStepCtxSum += context.used;
        stepSeenSinceUpdate = false;
      }
    };
    const collectTurnUsage = (): {
      modelUsage: Record<string, ModelAccum>;
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
      calls: number;
      source: 'measured' | 'estimated';
      totalCostUsd: number;
    } => {
      // w11826: agy on a Google subscription reports $0; calculate API-equivalent USD from measured/estimated tokens at
      // official Gemini API list rates (shared/spend.ts listUsd), equivalent to Claude Code's list-price reporting.
      const priceAccum = (m: string, acc: ModelAccum) => {
        if (costUSD > 0) return;
        acc.costUSD = listUsd(m, { in: acc.inputTokens, out: acc.outputTokens, cr: acc.cacheReadInputTokens, cw: acc.cacheCreationInputTokens });
      };
      const sumCost = () => (costUSD > 0 ? costUSD : Object.values(cumByModel).reduce((a, x) => a + x.costUSD, 0));
      const db = convDbPath();
      const got = db ? readAgyGenMetadata(db, lastGenIdx) : undefined;
      if (got && got.calls.length > 0) {
        lastGenIdx = got.lastIdx;
        let turnIn = 0;
        let turnOut = 0;
        let turnCr = 0;
        for (const c of got.calls) {
          const m = c.model || model;
          const acc = (cumByModel[m] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: context.size });
          acc.inputTokens += c.inputTokens;
          acc.outputTokens += c.outputTokens;
          acc.cacheReadInputTokens += c.cacheReadInputTokens;
          acc.contextWindow = context.size;
          priceAccum(m, acc);
          turnIn += c.inputTokens;
          turnOut += c.outputTokens;
          turnCr += c.cacheReadInputTokens;
        }
        if (costUSD > 0) {
          const acc = (cumByModel[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: context.size });
          acc.costUSD = costUSD;
        }
        return {
          modelUsage: structuredClone(cumByModel),
          usage: { input_tokens: turnIn, output_tokens: turnOut, cache_read_input_tokens: turnCr, cache_creation_input_tokens: 0 },
          calls: got.calls.length,
          source: 'measured',
          totalCostUsd: sumCost(),
        };
      }
      // w11734: agy's own count for the turn, where its db is out of reach (the operations worker's sandbox).
      if (turnUsage) {
        const n = (k: string) => (typeof turnUsage![k] === 'number' ? (turnUsage![k] as number) : 0);
        const cached = n('cachedReadTokens');
        const input = Math.max(0, n('inputTokens') - cached);
        const output = n('outputTokens') + n('thoughtTokens');
        const acc = (cumByModel[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: context.size });
        acc.inputTokens += input;
        acc.outputTokens += output;
        acc.cacheReadInputTokens += cached;
        if (costUSD > 0) acc.costUSD = costUSD;
        else priceAccum(model, acc);
        acc.contextWindow = context.size;
        return { modelUsage: structuredClone(cumByModel), usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 }, calls: Math.max(1, turnSteps), source: 'measured', totalCostUsd: sumCost() };
      }
      // Fallback when gen_metadata DB is absent/unreadable: sum per-step context and estimate output from written characters.
      recordStepFallback();
      const estCr = turnStepCtxSum > 0 ? turnStepCtxSum : context.used;
      const estOut = Math.round(turnOutChars * OUTPUT_TOKENS_PER_CHAR);
      const calls = Math.max(1, turnSteps);
      const acc = (cumByModel[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: context.size });
      acc.cacheReadInputTokens += estCr;
      acc.outputTokens += estOut;
      if (costUSD > 0) acc.costUSD = costUSD;
      else priceAccum(model, acc);
      acc.contextWindow = context.size;
      return {
        modelUsage: structuredClone(cumByModel),
        usage: { input_tokens: 0, output_tokens: estOut, cache_read_input_tokens: estCr, cache_creation_input_tokens: 0 },
        calls,
        source: 'estimated',
        totalCostUsd: sumCost(),
      };
    };
    // w8996: the coordinator's conversations stay for its next process; the sign-in's own files do not (each start restores them)
    const leftovers = ops ? () => [] as string[] : kept ? () => bundleFiles(bundle).map((rel) => path.join(home, ...rel.split('/'))) : () => [home];
    const rmOpts = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };
    /** The sign-in being written into the home: removed only once it is whole, so nothing of it is written after. */
    let restoring: Promise<void> | undefined;
    let cleaning: Promise<void> | undefined;
    const cleanup = (): Promise<void> => {
      mcpClose(); // again at the end: one made while the first clean-up ran
      if (cleaning) return cleaning;
      if (ops) return (cleaning = Promise.resolve(void proc?.kill('SIGTERM'))); // its socket's next run waits for its end (opsSpawner)
      const before = cleanups.get(home);
      const mine = {
        done: (async () => {
          if (proc) await killTree(proc);
          await restoring?.catch(() => {});
          await before?.done;
          // a busy file on Windows: the temp sweep takes it
          for (const f of leftovers()) await (async () => (!kept && (await fencedFiles([{ op: 'remove', path: f }], 60_000))) || fs.promises.rm(f, rmOpts))().catch(() => {});
        })().finally(() => {
          if (cleanups.get(home) === mine) cleanups.delete(home);
        }),
        now: () => {
          before?.now(); // its process may still run
          if (proc) killTreeNow(proc);
          for (const f of leftovers()) {
            try {
              if (kept || !fencedFilesSync([{ op: 'remove', path: f }])) fs.rmSync(f, rmOpts);
            } catch {
              /* as above */
            }
          }
        },
      };
      cleanups.set(home, mine);
      if (!exitHooked) {
        exitHooked = true;
        // First, as when it ran at the abort: the last saves (settleSync) may wait minutes for a slow disk.
        process.prependListener('exit', () => {
          for (const c of cleanups.values()) c.now();
        });
      }
      return (cleaning = mine.done);
    };
    abort.signal.addEventListener('abort', () => void cleanup(), { once: true });

    // What the stream yields, in order: SDK messages, then the end of the current turn (or the process's).
    type Item = { msg: SDKMessage } | { end: Json } | { error: Error };
    const items: Item[] = [];
    let wake: (() => void) | undefined;
    // w8996: while the portal's /compact runs its summary turns, nothing of them reaches the chat
    let quiet = false;
    const push = (i: Item) => {
      if (quiet && 'msg' in i) return;
      items.push(i);
      wake?.();
    };
    const take = async (): Promise<Item> => {
      while (!items.length) await new Promise<void>((r) => (wake = r));
      wake = undefined;
      return items.shift()!;
    };
    const base = () => ({ parent_tool_use_id: null, session_id: sessionId, uuid: `g${++msgId}` });
    const usage = () => ({ input_tokens: 0, cache_read_input_tokens: context.used, cache_creation_input_tokens: 0, output_tokens: 0 });
    let text = '';
    let thought = '';
    const flush = () => {
      const content: Json[] = [];
      if (thought) content.push({ type: 'thinking', thinking: thought, signature: '' });
      if (text) content.push({ type: 'text', text });
      thought = '';
      const said = text;
      text = '';
      if (content.length) push({ msg: { type: 'assistant', ...base(), message: { id: `m${msgId}`, role: 'assistant', model, content, usage: usage() } } as never });
      return said;
    };
    let lastSaid = '';
    let turnRefusals: string[] = [];
    let refusedSinceText = false;
    // Since the last nudge (w11728): a tool call that succeeded, and text.
    let toolOkSinceNudge = false;
    let textSinceNudge = false;
    const refusedCalls = new Set<string>();
    const allowedCalls = new Set<string>();
    const toolsSeen = new Set<string>();
    const done = new Set<string>();

    /** Ends a run that passed its guards or its budget by. */
    const endRun = (problem: string) => {
      console.log(ops ? `ops-worker: ENDED on agy: ${problem} (w11734)` : `standing agent ${options?.env?.FF_STANDING_AGENT}: ENDED on agy: ${problem} (w11751)`);
      push({ error: new Error(`FF Factory ended ${ops ? "the operations worker's" : "this standing agent's"} agy: ${problem}`) });
      void cleanup();
    };

    const onUpdate = (u: Json) => {
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          const t = blocksText(u.content);
          if (!t) return;
          if (t.trim()) {
            refusedSinceText = false;
            textSinceNudge = true;
          }
          turnOutChars += t.length;
          stepSeenSinceUpdate = true;
          if (thought) {
            const keep = text;
            text = '';
            flush();
            text = keep;
          }
          text += t;
          push({ msg: { type: 'stream_event', ...base(), event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } } as never });
          return;
        }
        case 'agent_thought_chunk': {
          const th = blocksText(u.content);
          if (th) {
            turnOutChars += th.length;
            stepSeenSinceUpdate = true;
            thought += th;
          }
          return;
        }
        case 'tool_call':
        case 'tool_call_update': {
          const id = String(u.toolCallId);
          const problem = strict ? opsCallProblem(u, allowedCalls) : undefined;
          if (problem) return endRun(problem);
          if (!toolsSeen.has(id) && (u.sessionUpdate === 'tool_call' || u.title || u.kind)) {
            toolsSeen.add(id);
            const inp = toolInputOf(u);
            try { turnOutChars += Math.min(20_000, JSON.stringify(inp).length); } catch { /* ignore */ }
            stepSeenSinceUpdate = true;
            const said = flush();
            if (said) lastSaid = said;
            push({ msg: { type: 'assistant', ...base(), message: { id: `m${msgId}`, role: 'assistant', model, content: [{ type: 'tool_use', id, name: toolNameOf(u, servers), input: inp }], usage: usage() } } as never });
          }
          if ((u.status === 'completed' || u.status === 'failed') && !done.has(id)) {
            done.add(id);
            if (u.status === 'completed' && !refusedCalls.has(id)) toolOkSinceNudge = true;
            const out = toolResultText(u, turnRefusals[turnRefusals.length - 1]);
            push({ msg: { type: 'user', ...base(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out.slice(0, 200_000), is_error: u.status === 'failed' }] } } as never });
          }
          return;
        }
        case 'usage_update': {
          if (typeof u.used === 'number') {
            context.used = u.used;
            turnSteps++;
            turnStepCtxSum += u.used;
            stepSeenSinceUpdate = false;
          }
          if (typeof u.size === 'number' && u.size > 0) context.size = u.size;
          const counted = ((u._meta as Json | undefined)?.antigravity as Json | undefined)?.turnUsage;
          if (counted && typeof counted === 'object') turnUsage = counted as Json;
          const cost = u.cost as { amount?: number; currency?: string } | null | undefined;
          if (cost && typeof cost.amount === 'number' && (!cost.currency || cost.currency === 'USD')) costUSD = cost.amount;
          const cap = standing ? options?.maxBudgetUsd : undefined; // Claude Code holds it itself; agy has no such option
          if (cap !== undefined && costUSD >= cap) endRun(`it reached the run's budget ($${costUSD.toFixed(2)} of $${cap.toFixed(2)})`);
          return;
        }
        default:
          return; // plans, modes, commands: nothing the portal shows yet
      }
    };

    const onPermission = async (p: Json) => {
      const call = (p.toolCall ?? {}) as Json;
      const options_ = (p.options ?? []) as { optionId: string; kind: string }[];
      const pick = (kinds: string[]) => options_.find((o) => kinds.includes(o.kind))?.optionId;
      if (turn?.cancelled || abort.signal.aborted) return { outcome: { outcome: 'cancelled' } };
      const name = toolNameOf(call, servers);
      const input = toolInputOf(call);
      const toolUseID = String(call.toolCallId ?? `p${++msgId}`);
      const readings = callReadings(call, cwd, servers);
      // w11734: the operations worker's guard judges where a file is and whether a command outlives its turn.
      if (ops) for (const r of readings) if (r.name === 'Bash') r.input = { ...r.input, run_in_background: backgrounded(rawInputOf(call)) };
      const unplaced = ops && !mcpNameOf(call, servers) ? readings.find((r) => ['Read', 'Edit'].includes(r.name) && !/^\/(?!.*(?:^|\/)\.\.(?:\/|$))/.test(String(r.input.file_path ?? ''))) : undefined;
      if (readings.length > 1) console.log(`agy ${sessionId}: a call's fields (${Object.keys(rawInputOf(call)).join(', ').slice(0, 200)}) name more than one tool, command or folder; each was judged (w11681)`);
      const judge = async (): Promise<{ deny?: string; allow?: boolean }> => {
        let allAllow = readings.length > 0;
        for (const r of readings) {
          const answer = await preToolUse(options, r.name, r.input, { sessionId, toolUseID, cwd: r.cwd, shell: agyShell(r.name, deps.platform) }, abort.signal);
          if (answer.deny) return { deny: answer.deny };
          if (!answer.allow) allAllow = false;
        }
        return allAllow ? { allow: true } : {};
      };
      // w8996: a session limited to some built-in tools (options.tools, a coordinator's Read/Glob/Grep/Write/Edit) gets no other
      // of agy's: no shell, no web. MCP tools are the allowed and disallowed rules' and the hooks' to judge.
      const outside = readings.find((r) => Array.isArray(options?.tools) && !r.name.startsWith('mcp__') && !(options.tools as string[]).includes(r.name))?.name;
      const refused = standing ? readings.map((r) => standingCallProblem(r, cwd, servers)).find(Boolean) : undefined;
      const hook = refused ? { deny: refused } : unplaced ? { deny: `${unplaced.name}: name the file by its whole path, with no ".." in it` } : outside ? { deny: `${outside} is not among this session's tools` } : await judge();
      const rules = readings.map((r) => permissionRule(r.name, options));
      // w11850: honor PreToolUse permissionDecision: 'allow' (e.g. memoryGuard inside an orchestrator's own memory folder in a
      // person-started turn) without prompting canUseTool, while a hook deny or disallowedTools still wins.
      const rule = hook.deny ? undefined : rules.includes('deny') ? 'deny' : hook.allow || rules.every((r) => r === 'allow') ? 'allow' : undefined;
      let decision: PermissionResult = hook.deny
        ? { behavior: 'deny', message: hook.deny }
        : rule === 'deny'
          ? { behavior: 'deny', message: `${name} is not available in this session` }
          : { behavior: 'allow', updatedInput: input };
      if (!hook.deny && !rule && options?.canUseTool) decision = (await options.canUseTool(name, input, { signal: abort.signal, toolUseID } as never)) ?? { behavior: 'deny', message: 'no answer' };
      if (decision.behavior === 'allow') {
        // w11850: a hook-allowed call (such as memoryGuard, which depends on personTurn()) must never take allow_always,
        // or agy would bypass the hook on a later non-person turn.
        const id = pick(strict || hook.allow ? ['allow_once'] : ['allow_once', 'allow_always']); // an "always" would answer the next call in the guards' place
        if (id) allowedCalls.add(toolUseID);
        return id ? { outcome: { outcome: 'selected', optionId: id } } : { outcome: { outcome: 'cancelled' } };
      }
      // ACP carries no reason with a refusal: the agent learns it was refused, and the portal's words reach it as a tool result
      const refusalReason = decision.message || 'refused';
      turnRefusals.push(refusalReason);
      refusedCalls.add(toolUseID);
      refusedSinceText = true;
      push({ msg: { type: 'user', ...base(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseID, content: refusalReason, is_error: true }] } } as never });
      const id = pick(['reject_once', 'reject_always']);
      return id ? { outcome: { outcome: 'selected', optionId: id } } : { outcome: { outcome: 'cancelled' } };
    };

    async function start(): Promise<void> {
      if (!bundle) throw new Error('no Antigravity sign-in for this session (the vault holds none for it)');
      const stopped = () => {
        if (abort.signal.aborted) throw new Error('it was stopped');
      };
      let relay: ((port: number) => { command: string; args: string[] }) | undefined;
      if (ops) {
        // w10806, w11734: the operations worker's agy starts only inside the fff-ops sandbox, never as this process's user.
        const inSandbox = opsAgyStartOf(options?.spawnClaudeCodeProcess);
        if (!inSandbox) throw new Error('agyQuery refuses to run ops-worker: this opsSpawner has no way to start agy inside the fff-ops sandbox, and it cannot be bypassed');
        const made = await inSandbox({ bundle, signal: abort.signal });
        proc = made.proc;
        relay = made.relay;
        if (abort.signal.aborted) proc.kill('SIGTERM');
        stopped();
      } else {
        // A kept home's last session may still be removing its sign-in.
        await cleanups.get(home)?.done;
        stopped();
        await (restoring = (async () => {
          await restoreBundle(home, bundle);
          await writePluginBridge(path.join(home, '.gemini'), await marketplacePluginLists(env), pluginsOffByMarketplace(options?.settings));
          if (standing) {
            const there = await Promise.all(AGY_FOLDER_CONFIG.map((d) => fs.promises.lstat(path.join(cwd, d)).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT')));
            const own = AGY_FOLDER_CONFIG.find((_d, i) => there[i]);
            if (own) throw new Error(`${path.join(cwd, own)} is there: the Antigravity CLI would take settings and hooks from it, so a standing agent does not start beside it. Remove it`);
            await writeAskAll(path.join(home, '.gemini'));
          }
        })());
        stopped(); // nothing is awaited from here to the spawn: a stop finds the process, or there is none
        const agy = env[AGY_PATH_ENV] || 'agy';
        const runEnv = agyRunEnv(env, home);
        const args = agyArgs(home);
        // w9154: on Linux and macOS, sandbox workers carry the OS-fenced launcher (`writeLockSpawner` / `fenceSpawner`) in
        // `options.spawnClaudeCodeProcess`; run `agy acp` through it so Gemini workers stay inside the same per-slot fence
        // as Claude workers. Claude-only spawners (hub sockets, Windows transcript labels) are not marked and stay bypassed.
        const fenced = !deps.spawn && isFencedSpawner(options?.spawnClaudeCodeProcess) ? options!.spawnClaudeCodeProcess! : undefined;
        proc = deps.spawn
          ? deps.spawn(agy, args, { cwd, env: runEnv })
          : fenced
            ? (fenced({ command: agy, args, cwd, env: runEnv, signal: abort.signal }) as unknown as ChildProcess)
            : (spawnOffThread(agy, args, { cwd, env: runEnv, windowsHide: true }) as unknown as ChildProcess);
      }
      const r = new Rpc(proc);
      rpc = r;
      let errTail = '';
      proc.stderr?.on('data', (b: Buffer) => (errTail = (errTail + b.toString('utf8')).slice(-600)));
      proc.on('exit', (code) => {
        const e = new Error(`agy exited with code ${code}${errTail ? `: ${errTail.trim().split('\n').slice(-2).join(' ')}` : ''}`);
        r.failAll(e);
        push({ error: e });
      });
      proc.on('error', (e) => {
        r.failAll(e);
        push({ error: e });
      });
      // w11767: agy often ends (a refused turn, a stop) while a reply to it is being written; its exit is reported above.
      guardStdin(proc, (cause) => {
        const e = new Error(`agy still runs but takes no more input: ${cause.message}`, { cause });
        r.failAll(e);
        push({ error: e });
      }, deps.stdinGraceMs);
      r.onNotify = (method, params) => {
        if (method === 'session/update' && (!sessionId || params.sessionId === sessionId)) onUpdate((params.update ?? {}) as Json);
      };
      r.onRequest = async (method, params) => {
        if (method === 'session/request_permission') return onPermission(params);
        throw Object.assign(new Error(`not offered: ${method}`), { code: -32601 });
      };
      await r.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const mcp = await (relay ? bridgeMcp(allowed.servers, undefined, relay) : bridgeMcp(allowed.servers, deps.relayNode ?? relayNode(env)));
      mcpClose = mcp.close;
      const sp_ = options?.systemPrompt;
      const append = typeof sp_ === 'string' ? sp_ : sp_ && typeof sp_ === 'object' && 'append' in sp_ ? String(sp_.append ?? '') : '';
      common = {
        cwd,
        mcpServers: mcp.list,
        ...(options?.additionalDirectories?.length ? { additionalDirectories: options.additionalDirectories } : {}),
        ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}),
      };
      if (sessionId) {
        try {
          offered = (await r.request<{ configOptions?: unknown }>('session/resume', { sessionId, ...common }))?.configOptions;
          lastGenIdx = readAgyGenMaxIdx(convDbPath());
        } catch {
          sessionId = '';
        }
      }
      if (!sessionId) await newSession();
      else await tune();
    }

    let common: Json = {};
    let offered: unknown;
    async function newSession(): Promise<void> {
      const made = await rpc!.request<{ sessionId: string; configOptions?: unknown }>('session/new', common);
      sessionId = String(made.sessionId);
      offered = made.configOptions;
      lastGenIdx = -1;
      await tune();
    }

    // w9497: the model is always set, the default included (agy left alone has run a turn with no model: "plan model not
    // specified"), and a refusal is said on stderr instead of dropped; when agy refuses session/set_model, its session config
    // option of category model takes the same id. False when neither took it.
    async function applyModel(): Promise<boolean> {
      const r = rpc!;
      try {
        await r.request('session/set_model', { sessionId, modelId: model });
        return true;
      } catch (e) {
        const opt = modelOptionFor(offered, model);
        if (opt) {
          try {
            await r.request('session/set_config_option', { sessionId, configId: opt.configId, value: opt.value });
            options?.stderr?.(`agy: session/set_model ${model} failed (${String(e)}); set through config option ${opt.configId} instead (w9497)
`);
            return true;
          } catch (e2) {
            e = e2;
          }
        }
        options?.stderr?.(`agy: setting model ${model} failed: ${String(e)} (w9497)
`);
        return false;
      }
    }

    async function tune(): Promise<void> {
      const r = rpc!;
      await applyModel();
      // w8946: the run's reasoning effort (low…max) as agy's thought level, an ACP session config option.
      const effort = (options as { effort?: string } | undefined)?.effort;
      if (effort) {
        const set = thoughtLevelFor(offered, effort);
        if (set) await r.request('session/set_config_option', { sessionId, configId: set.configId, value: set.value }).catch((e: unknown) => options?.stderr?.(`agy: setting thought level ${set.value} failed: ${String(e)}
`));
        options?.stderr?.(set ? `agy: thought level ${set.value} (effort ${effort})
` : `agy: no thought level option offered; effort ${effort} not applied
`);
      }
    }

    async function* stream(): AsyncGenerator<SDKMessage, void> {
      await start();
      yield { type: 'system', subtype: 'init', session_id: sessionId, model, cwd, tools: [], mcp_servers: [], uuid: 'init' } as never;
      if (typeof prompt === 'string') return;
      try {
        for await (const m of prompt) {
          if (abort.signal.aborted) return;
          const content = m.message.content;
          const blocks: Json[] = [];
          for (const b of typeof content === 'string' ? [{ type: 'text', text: content }] : (content as unknown as Json[])) {
            if (b.type === 'text') blocks.push({ type: 'text', text: b.text });
            else if (b.type === 'image') {
              const src = b.source as { type?: string; data?: string; media_type?: string };
              if (src?.type === 'base64') blocks.push({ type: 'image', data: src.data, mimeType: src.media_type });
            }
          }
          const asked = blocks.length === 1 && blocks[0].type === 'text' ? /^\/compact(?:\s+([\s\S]*))?$/.exec(String(blocks[0].text).trim()) : null;
          if (asked) {
            yield* compact(asked[1]?.trim() ?? '', m.uuid);
            continue;
          }
          const t0 = Date.now();
          const mine = { cancelled: false };
          turn = mine;
          lastSaid = '';
          turnRefusals = [];
          refusedSinceText = false;
          resetTurnTracking();
          yield { type: 'system', subtype: 'session_state_changed', state: 'running', session_id: sessionId, ...(m.uuid ? { user_message_uuid: m.uuid } : {}), uuid: `s${++msgId}` } as never;
          const sendPrompt = (promptBlocks: Json[] = blocks) =>
            rpc!.request('session/prompt', { sessionId, prompt: promptBlocks }).then(
              (r) => push({ end: r as Json }),
              (e: Error) => push({ error: e }),
            );
          sendPrompt();
          let noModelRetried = false;
          let nudges = 0;
          let nudgesInRow = 0;
          let nudgedRefusals = 0; // how many of turnRefusals the nudges so far have told
          let nudgedFor: string | undefined; // the last refusal a nudge was for
          toolOkSinceNudge = false;
          textSinceNudge = false;
          for (;;) {
            const it = await take();
            if ('msg' in it) {
              yield it.msg;
              continue;
            }
            if ('error' in it) {
              if (abort.signal.aborted) return;
              throw it.error;
            }
            const said = flush();
            if (said) lastSaid = said;
            while (items.length && 'msg' in items[0]) yield (items.shift() as { msg: SDKMessage }).msg;
            const stop = String(it.end.stopReason ?? 'end_turn');
            if (stop === 'cancelled' || mine.cancelled) break; // the portal ended this turn itself (interrupt)
            let ok = stop === 'end_turn' || stop === 'max_turn_requests';
            // w9497: agy ran no turn, for want of a model, but ended it as a success. Set the model again and send the message
            // once more; a second time fails the run (the session goes to error, so the dispatcher hears a failed start and a
            // coordinator answers on Claude, agents.ts agyFellBack) instead of filing agy's warning as a finished turn.
            if (ok && AGY_NO_MODEL.test(said)) {
              if (!noModelRetried) {
                noModelRetried = true;
                const set = await applyModel();
                options?.stderr?.(`agy: the turn ran without a model ("${said.trim().slice(0, 200)}"); model ${model} ${set ? 'set again' : 'could not be set'}, sending the message once more (w9497)\n`);
                sendPrompt();
                continue;
              }
              throw new Error(`agy (the Antigravity CLI) could not start a turn on ${model}: ${said.trim().slice(0, 300)} (twice, the model set before each; w9497)`);
            }
            // w9509: agy aborts a turn with stopReason end_turn and no final text after a permission refusal (cc3fe005,
            // cff1b819). Nudge it with the guard's refusal reason(s), again after progress (w11728: a tool call that succeeded,
            // or text, though not words before the very same refusal), within NUDGES_IN_A_ROW and NUDGES_PER_TURN; past them
            // report the turn as failed (error_during_execution) with the last refusal instead of silently ok.
            let emptyFailure = '';
            const silentEmpty = ok && (!lastSaid.trim() || (refusedSinceText && !said.trim()));
            if (silentEmpty) {
              const newRefusals = turnRefusals.slice(nudgedRefusals);
              const refusal = newRefusals[newRefusals.length - 1];
              if (toolOkSinceNudge || (textSinceNudge && refusal !== nudgedFor)) nudgesInRow = 0;
              if (nudgesInRow < NUDGES_IN_A_ROW && nudges < NUDGES_PER_TURN) {
                nudges++;
                nudgesInRow++;
                nudgedRefusals = turnRefusals.length;
                nudgedFor = refusal ?? nudgedFor;
                toolOkSinceNudge = false;
                textSinceNudge = false;
                const nudge = emptyTurnNudge(newRefusals);
                options?.stderr?.(`agy: turn ended ok with no final text${newRefusals.length ? ' after a tool refusal' : ''}; nudge ${nudges} of this turn (w9509, w11728)\n`);
                refusedSinceText = false;
                lastSaid = '';
                sendPrompt([{ type: 'text', text: nudge }]);
                continue;
              }
              ok = false;
              const lastRefusal = turnRefusals[turnRefusals.length - 1]?.replace(/\s+/g, ' ').trim().slice(0, 300);
              const after = `after ${nudges} nudges`;
              emptyFailure = lastRefusal
                ? `(agy ended the turn with no final text ${after}; last guard refusal: ${lastRefusal})`
                : `(agy ended the turn with no final text ${after})`;
              options?.stderr?.(`agy: ${emptyFailure} (w9509)\n`);
            }
            const tu = collectTurnUsage();
            yield {
              type: 'result',
              subtype: ok ? 'success' : 'error_during_execution',
              is_error: !ok,
              result: ok ? lastSaid : emptyFailure || `${lastSaid}${lastSaid ? '\n\n' : ''}(agy stopped: ${stop})`,
              ...(emptyFailure ? { _agyStop: emptyFailure } : {}),
              total_cost_usd: tu.totalCostUsd,
              modelUsage: tu.modelUsage,
              usage: tu.usage,
              _agyUsageSource: tu.source,
              _agyCalls: tu.calls,
              _agyCtxEnd: context.used,
              num_turns: tu.calls,
              duration_ms: Date.now() - t0,
              user_message_uuids: m.uuid ? [m.uuid] : [],
              session_id: sessionId,
              uuid: `x${++msgId}`,
            } as never;
            yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sessionId, uuid: `s${++msgId}` } as never;
            break;
          }
          turn = undefined;
        }
      } finally {
        await cleanup();
      }
    }

    /** One turn the chat never sees (quiet): its reply's text. */
    async function hidden(text: string, mine: { cancelled: boolean }): Promise<string> {
      lastSaid = '';
      rpc!.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }).then(
        (r) => push({ end: r as Json }),
        (e: Error) => push({ error: e }),
      );
      for (;;) {
        const it = await take();
        if ('msg' in it) continue;
        if ('error' in it) throw it.error;
        const said = flush() || lastSaid;
        const stop = String(it.end.stopReason ?? 'end_turn');
        if (stop === 'cancelled' || mine.cancelled) throw new Error('it was stopped');
        if (stop !== 'end_turn' && stop !== 'max_turn_requests') throw new Error(`agy stopped: ${stop}`);
        return said;
      }
    }

    async function* compact(focus: string, uuid: string | undefined): AsyncGenerator<SDKMessage, void> {
      const t0 = Date.now();
      const mine = { cancelled: false };
      turn = mine;
      const pre = context.used;
      const before = sessionId;
      yield { type: 'system', subtype: 'session_state_changed', state: 'running', session_id: sessionId, uuid: `s${++msgId}` } as never;
      let failed = '';
      let written = '';
      quiet = true;
      resetTurnTracking();
      try {
        const summary = (await hidden(`${COMPACT_ASK}${focus ? `\n\nFocus the summary on: ${focus}` : ''}`, mine)).trim();
        if (!summary) throw new Error('agy wrote no summary');
        written = summary;
        // collect usage from the pre-compaction summary call before switching to the new session DB
        collectTurnUsage();
        resetTurnTracking();
        await newSession();
        context.used = 0;
        await hidden(`${COMPACT_SEED}${summary}${COMPACT_SEED_END}`, mine);
      } catch (e) {
        failed = (e as Error)?.message ?? String(e);
        if (sessionId !== before) sessionId = before; // the old conversation stays the one the portal resumes
      } finally {
        quiet = false;
        thought = '';
        text = '';
      }
      turn = undefined;
      if (abort.signal.aborted) return;
      if (failed) yield { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: failed, session_id: sessionId, uuid: `s${++msgId}` } as never;
      else {
        yield { type: 'system', subtype: 'init', session_id: sessionId, model, cwd, tools: [], mcp_servers: [], uuid: `i${++msgId}` } as never;
        yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: pre, post_tokens: context.used, duration_ms: Date.now() - t0, summary: written }, session_id: sessionId, uuid: `c${++msgId}` } as never;
      }
      const ctu = collectTurnUsage();
      yield {
        type: 'result',
        subtype: failed ? 'error_during_execution' : 'success',
        is_error: !!failed,
        result: failed ? `(agy compaction failed: ${failed})` : '',
        total_cost_usd: ctu.totalCostUsd,
        modelUsage: ctu.modelUsage,
        usage: ctu.usage,
        _agyUsageSource: ctu.source,
        _agyCalls: ctu.calls,
        _agyCtxEnd: context.used,
        num_turns: ctu.calls,
        duration_ms: Date.now() - t0,
        user_message_uuids: uuid ? [uuid] : [],
        session_id: sessionId,
        uuid: `x${++msgId}`,
      } as never;
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sessionId, uuid: `s${++msgId}` } as never;
    }

    const gen = stream();
    const q = Object.assign(gen, {
      async interrupt() {
        if (turn) turn.cancelled = true;
        if (rpc && sessionId) rpc.notify('session/cancel', { sessionId });
      },
      async setPermissionMode() {},
      async getContextUsage() {
        return { categories: [], totalTokens: context.used, maxTokens: context.size, settings: {} };
      },
      async setModel(m?: string) {
        if (m && /^gemini/.test(m) && rpc && sessionId) {
          model = m;
          await applyModel();
        }
      },
      close() {
        abort.abort();
      },
    });
    return q as unknown as Query;
  };
}
