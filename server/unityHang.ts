import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Hang and crash detection for Unity editors (docs/unity-lifecycle.md), shared by the server (sandbox editors
 * on the host) and the machine daemon (the editor of a Mac's clone). The verdict is a pure function of what
 * was observed; the callers measure and act.
 *
 * Signals:
 *   - the process: gone without a stop we asked for, or a crash reporter for its project -> crashed;
 *   - Windows' "not responding" for its main window (IsHungAppWindow);
 *   - the MCP-for-Unity bridge: a JSON {"type":"ping"} command, which the editor answers from its main
 *     thread (EditorApplication.update), so a frozen editor cannot (the bare framed "ping" is answered by
 *     the socket thread and proves nothing);
 *   - the editor log growing: imports, compiles, test runs and builds all log as they go.
 * A long import or compile keeps the log growing (or the bridge reports reloading), so it never counts as
 * hung; only an editor that is silent on every channel for long does.
 */

export interface HangThresholds {
  /** Window not responding AND log silent this long: hung. */
  notRespondingSeconds: number;
  /** Bridge not answering AND log silent this long (not reloading): hung. */
  bridgeSilentMinutes: number;
  /** Bridge says reloading AND log silent this long: stuck in a domain reload. */
  reloadingMinutes: number;
  /** Starting (bridge never up yet) AND log silent this long: stuck starting. */
  startupStallMinutes: number;
}

export const DEFAULT_HANG: HangThresholds = { notRespondingSeconds: 180, bridgeSilentMinutes: 10, reloadingMinutes: 45, startupStallMinutes: 15 };

export interface EditorObservation {
  /** The editor's process is alive. */
  alive: boolean;
  /** We asked it to stop (or it was never ours to watch). */
  expectedExit?: boolean;
  /** A crash reporter (UnityBugReporter / crash handler window) for this project is open. */
  crashReporter?: boolean;
  /** 'starting': not yet up (the bridge never answered since launch); 'running': it has been up. */
  phase: 'starting' | 'running';
  /** A modal dialog the watchdog handles or reports; a dialog is not a hang. */
  dialog?: boolean;
  /** Since when (ms) the main window is "not responding", if it is. */
  notRespondingSince?: number;
  /** Since when (ms) the bridge has not answered a ping, if it does not. */
  bridgeFailingSince?: number;
  /** The bridge's status file says it is reloading (domain reload, compile). */
  reloading?: boolean;
  /** Last time (ms) the editor log grew. */
  logGrewAt: number;
}

export type Verdict = { kind: 'ok' } | { kind: 'crashed'; why: string } | { kind: 'hung'; why: string };

export function editorVerdict(o: EditorObservation, now: number, t: HangThresholds = DEFAULT_HANG): Verdict {
  if (!o.alive) return o.expectedExit ? { kind: 'ok' } : { kind: 'crashed', why: 'the editor process is gone' };
  if (o.crashReporter) return { kind: 'crashed', why: "Unity's crash reporter is open for this project" };
  if (o.dialog) return { kind: 'ok' }; // the dialog watchdog's business
  const quiet = now - o.logGrewAt;
  const min = 60_000;
  const secs = (ms: number) => (ms >= 2 * min ? `${Math.round(ms / min)} min` : `${Math.round(ms / 1000)} s`);
  if (o.phase === 'starting') {
    if (quiet >= t.startupStallMinutes * min) return { kind: 'hung', why: `no startup progress for ${secs(quiet)} (the log stopped growing)` };
    return { kind: 'ok' };
  }
  if (o.notRespondingSince !== undefined) {
    const nr = now - o.notRespondingSince;
    if (nr >= t.notRespondingSeconds * 1000 && quiet >= t.notRespondingSeconds * 1000) return { kind: 'hung', why: `Windows reports it not responding for ${secs(nr)}, and its log has been silent for ${secs(quiet)}` };
  }
  if (o.bridgeFailingSince !== undefined) {
    const bf = now - o.bridgeFailingSince;
    if (o.reloading) {
      if (bf >= t.reloadingMinutes * min && quiet >= t.bridgeSilentMinutes * min) return { kind: 'hung', why: `stuck reloading for ${secs(bf)} with a silent log (${secs(quiet)})` };
    } else if (bf >= t.bridgeSilentMinutes * min && quiet >= t.bridgeSilentMinutes * min) {
      return { kind: 'hung', why: `the Unity MCP bridge has not answered for ${secs(bf)} and its log has been silent for ${secs(quiet)}` };
    }
  }
  return { kind: 'ok' };
}

/** At most `max` automatic restarts within `windowMinutes`; returns whether one more is allowed now. */
export function restartAllowed(recent: { at: string; auto?: boolean }[], now: number, max: number, windowMinutes: number): boolean {
  return recent.filter((r) => r.auto !== false && now - Date.parse(r.at) < windowMinutes * 60_000).length < max;
}

// ---------------------------------------------------------------- the MCP-for-Unity bridge

export const normProject = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').replace(/\/Assets$/i, '').toLowerCase();

/**
 * The folders editors write their bridge status in: ~/.unity-mcp, and (w5540) the root's `home\.unity-mcp` once the daemon
 * starts fenced editors there (addMcpStatusDir). A Low-integrity editor cannot write ~/.unity-mcp on C:, so it is given
 * UNITY_MCP_STATUS_DIR in the root; the daemon reads both.
 */
const statusDirs: string[] = [path.join(os.homedir(), '.unity-mcp')];
export const mcpStatusDirs = (): string[] => [...statusDirs];
export function addMcpStatusDir(dir: string) {
  if (!statusDirs.some((d) => path.resolve(d).toLowerCase() === path.resolve(dir).toLowerCase())) statusDirs.push(dir);
}

/**
 * w7451 (review w7444 of #1816): a status file's text and mtime, read only when it is a plain file of at most 1 MB, else
 * undefined. Workers can write the status folders (the shared `<root>/home/.unity-mcp`, on macOS ~/.unity-mcp, and each slot's
 * own `home/editors/<sandbox>/.unity-mcp`), and the daemon reads them on its loop: a FIFO planted under a status file's name
 * held a plain readFileSync until something wrote to it (w7444 measured 8 s, cut by an alarm). Opened non-blocking (a pipe
 * opens at once and is then refused by its type) and not through a link at the name (O_NOFOLLOW, macOS and Linux; Windows
 * has neither flag, and no FIFO can be made in a folder there). The checks are on the open file.
 */
const STATUS_OPEN = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
const STATUS_MAX_BYTES = 1 << 20;
/**
 * w5616 (review w7453 of #1820, P3): an open file's text, read in chunks up to `max` + 1 bytes, else undefined when it holds more
 * than `max`. The size check at fstat alone let a file a worker keeps appending to after it be read to its end.
 */
const STATUS_CHUNK = 64 * 1024;
export function readCappedSync(fd: number, max: number): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const buf = Buffer.alloc(Math.min(STATUS_CHUNK, max + 1 - total));
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    chunks.push(buf.subarray(0, n));
    total += n;
    if (total > max) return undefined;
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** readCappedSync off the loop. */
export async function readCappedAsync(fh: fs.promises.FileHandle, max: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const buf = Buffer.alloc(Math.min(STATUS_CHUNK, max + 1 - total));
    const { bytesRead: n } = await fh.read(buf, 0, buf.length, null);
    if (n === 0) break;
    chunks.push(buf.subarray(0, n));
    total += n;
    if (total > max) return undefined;
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function readStatusText(file: string): { text: string; mtimeMs: number } | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, STATUS_OPEN);
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > STATUS_MAX_BYTES) return undefined;
    const text = readCappedSync(fd, STATUS_MAX_BYTES);
    return text === undefined ? undefined : { text: text.replace(/^﻿/, ''), mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** readStatusText off the loop (w6639's readStatusFilesAsync): the same checks, with fs.promises. */
export async function readStatusTextAsync(file: string): Promise<{ text: string; mtimeMs: number } | undefined> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(file, STATUS_OPEN);
  } catch {
    return undefined;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > STATUS_MAX_BYTES) return undefined;
    const text = await readCappedAsync(fh, STATUS_MAX_BYTES);
    return text === undefined ? undefined : { text: text.replace(/^﻿/, ''), mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * w7451 (review w7444 of #1816): the sandbox whose own editor home holds status folder `dir` (`<root>/home/editors/<sandbox>/.unity-mcp`,
 * w5616), else undefined. That folder stays writable to its sandbox's worker under the per-slot fence, and the newest status
 * file wins (bridgeInfo, McpScopes.sync), so a file there naming another sandbox's project could take that sandbox's bridge.
 */
export function statusDirSandbox(dir: string): string | undefined {
  const d = path.resolve(dir);
  if (path.basename(d) !== '.unity-mcp') return undefined;
  const home = path.dirname(d);
  const editors = path.dirname(home);
  if (path.basename(editors) !== 'editors' || path.basename(path.dirname(editors)) !== 'home') return undefined;
  return path.basename(home);
}

/**
 * Whether a status file in `dir` may speak for `projectPath`: always outside a sandbox's own editor home; inside one, only for
 * a project whose folder is named as that sandbox (a sandbox's project is `<sandboxRoot>/<sandbox>`, and the ids are unique on
 * a machine, so no other sandbox's project can match). Compared as normProject does (case and slashes).
 */
export function statusTrusted(dir: string, projectPath: string): boolean {
  const sandbox = statusDirSandbox(dir);
  if (sandbox === undefined) return true;
  const p = normProject(projectPath);
  return p.slice(p.lastIndexOf('/') + 1) === sandbox.toLowerCase();
}

/**
 * The bridge's port and reloading flag for a project, from the status folders (unity-mcp-status-*, unity-mcp-port-*).
 * Several folders (w5540): the one holding the project's newest status file answers, so a fenced editor's live file in
 * the root wins over what an unfenced one left in ~/.unity-mcp.
 */
export function bridgeInfo(project: string, dir: string | string[] = mcpStatusDirs()): { port?: number; reloading?: boolean } {
  if (Array.isArray(dir)) {
    if (dir.length === 1) return bridgeInfo(project, dir[0]);
    let best: { at: number; info: { port?: number; reloading?: boolean } } | undefined;
    for (const d of dir) {
      const info = bridgeInfo(project, d);
      if (info.port === undefined && info.reloading === undefined) continue;
      const at = newestStatus(project, d);
      if (!best || at > best.at) best = { at, info };
    }
    return best?.info ?? {};
  }
  const want = normProject(project);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return {};
  }
  const out: { port?: number; reloading?: boolean } = {};
  for (const n of names) {
    if (!/^unity-mcp-(status|port)-.+\.json$/.test(n)) continue;
    try {
      const read = readStatusText(path.join(dir, n));
      if (!read) continue; // not a plain file (w7451), or being written
      const j = JSON.parse(read.text) as { project_path?: string; unity_port?: number; reloading?: boolean };
      if (!j.project_path || normProject(j.project_path) !== want || !statusTrusted(dir, j.project_path)) continue;
      if (n.startsWith('unity-mcp-status-')) {
        out.reloading = !!j.reloading;
        out.port = out.port ?? j.unity_port;
      } else out.port = j.unity_port ?? out.port;
    } catch {
      // being written; next look
    }
  }
  return out;
}

/**
 * The bridge of the editor that runs now is up (w1829): a port is known and a status file of the project was written at
 * or after `since` (when this editor process was launched or first seen). The port file is written once and outlives
 * every editor (BEAST's slot5 kept one from three days before), so it alone made a booting editor look up at once: its
 * bench boot ticket went 12 s into a 199 s first import, which then ran beside another worker's timed run. The bridge
 * writes the status file when it starts and again every ~5 s, never during the boot. No `since`: the port alone (an
 * editor the daemon found running when it started).
 */
export function bridgeUpSince(project: string, since: number | undefined, dir: string | string[] = mcpStatusDirs()): boolean {
  if (Array.isArray(dir)) return dir.some((d) => bridgeUpSince(project, since, d));
  if (!bridgeInfo(project, dir).port) return false;
  if (since === undefined) return true;
  const want = normProject(project);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const n of names) {
    if (!/^unity-mcp-status-.+\.json$/.test(n)) continue;
    try {
      const read = readStatusText(path.join(dir, n));
      if (!read || read.mtimeMs < since) continue;
      const j = JSON.parse(read.text) as { project_path?: string };
      if (j.project_path && normProject(j.project_path) === want && statusTrusted(dir, j.project_path)) return true;
    } catch {
      // being written; next look
    }
  }
  return false;
}

/** The mtime of the project's newest status file in `dir`, 0 when it has none (bridgeInfo across folders). */
function newestStatus(project: string, dir: string): number {
  const want = normProject(project);
  let at = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const n of names) {
    if (!/^unity-mcp-status-.+\.json$/.test(n)) continue;
    try {
      const read = readStatusText(path.join(dir, n));
      if (!read) continue;
      const j = JSON.parse(read.text) as { project_path?: string };
      if (j.project_path && normProject(j.project_path) === want && statusTrusted(dir, j.project_path)) at = Math.max(at, read.mtimeMs);
    } catch {
      // being written; next look
    }
  }
  return at;
}

/**
 * Ping the editor's main thread through the bridge: connect, read the WELCOME line, send a framed
 * {"type":"ping"} (8-byte big-endian length, then UTF-8), expect "pong". Resolves true or false, never throws.
 */
export function bridgePing(port: number, timeoutMs = 8000, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let buf = Buffer.alloc(0);
    let welcomed = false;
    const sock = net.connect({ port, host });
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on('error', () => finish(false));
    sock.on('close', () => finish(false));
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!welcomed) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        if (!buf.subarray(0, nl).toString('ascii').startsWith('WELCOME UNITY-MCP')) return finish(false);
        welcomed = true;
        buf = buf.subarray(nl + 1);
        const payload = Buffer.from(JSON.stringify({ type: 'ping', params: {} }), 'utf8');
        const header = Buffer.alloc(8);
        header.writeBigUInt64BE(BigInt(payload.length));
        sock.write(Buffer.concat([header, payload]));
      }
      if (buf.length >= 8) {
        const len = Number(buf.readBigUInt64BE(0));
        if (buf.length >= 8 + len) finish(buf.subarray(8, 8 + len).toString('utf8').includes('pong'));
      }
    });
  });
}

/**
 * Run a C# snippet in the editor through its MCP bridge (w1398, the live view's dev tier: machine/live.ts): connect,
 * read the WELCOME line, send a framed {"type":"execute_code"} and resolve the editor's answer text, or an error text.
 * Never throws. The editor compiles the snippet first (about a second). `safetyChecks` false lets the snippet call what the
 * bridge refuses by default, such as EditorApplication.Exit (w1746's save and quit, machine/liveIdle.ts).
 */
export function bridgeExecute(port: number, code: string, timeoutMs = 45_000, host = '127.0.0.1', safetyChecks = true): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    let buf = Buffer.alloc(0);
    let welcomed = false;
    const sock = net.connect({ port, host });
    const finish = (text: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(text);
    };
    const timer = setTimeout(() => finish('the editor did not answer in time (compiling, or its main thread is busy)'), timeoutMs);
    sock.on('error', (e) => finish(`no bridge: ${e.message}`));
    sock.on('close', () => finish('the bridge closed the connection'));
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!welcomed) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        if (!buf.subarray(0, nl).toString('ascii').startsWith('WELCOME UNITY-MCP')) return finish('not a Unity MCP bridge');
        welcomed = true;
        buf = buf.subarray(nl + 1);
        const payload = Buffer.from(JSON.stringify({ type: 'execute_code', params: { action: 'execute', code, safety_checks: safetyChecks } }), 'utf8');
        const header = Buffer.alloc(8);
        header.writeBigUInt64BE(BigInt(payload.length));
        sock.write(Buffer.concat([header, payload]));
      }
      if (buf.length >= 8) {
        const len = Number(buf.readBigUInt64BE(0));
        if (buf.length < 8 + len) return;
        const text = buf.subarray(8, 8 + len).toString('utf8');
        try {
          const j = JSON.parse(text) as { status?: string; result?: { success?: boolean; data?: { result?: unknown }; message?: string; error?: string }; error?: string };
          const r = j.result;
          finish(r?.success ? String(r.data?.result ?? '') : `error: ${r?.error ?? r?.message ?? j.error ?? text.slice(0, 200)}`);
        } catch {
          finish(text.slice(0, 200));
        }
      }
    });
  });
}
