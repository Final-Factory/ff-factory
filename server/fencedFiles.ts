/**
 * File work this process does for a project's fenced run, in a folder the run can write (w11555; docs/multi-project.md 3.2).
 *
 * The daemon and the agent hosts stand outside the worker fence. A link check before such a write leaves an instant in which the
 * run can put a link there, and only Linux lets Node work from an open folder (/proc/self/fd): macOS and Windows have such calls,
 * Node offers none of them. So the work is done by a small node inside the fence, through the launcher that starts git there
 * (safeGit.ts setGitLauncher): a link then leads only to where the run could write anyway. Without a launcher (every daemon but a
 * project's light child) each function answers false or undefined and its caller works as it always did.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { filesGuarded } from './fenceGuard.ts';
import { launchedProgram, workersReach } from './safeGit.ts';

export type FencedOp =
  /** Make a folder and those above it. */
  | { op: 'dir'; path: string; mode?: number }
  /** Write a file, its folder made first. `keep`: one that is there stays as it is; else it is replaced. */
  | { op: 'file'; path: string; data: string | Buffer; keep?: boolean; mode?: number; dirMode?: number }
  | { op: 'move'; path: string; to: string }
  | { op: 'remove'; path: string }
  /** One file or link. */
  | { op: 'unlink'; path: string };

const FAIL = `const fail = (e) => { process.stderr.write(String(e.code || '') + ' ' + e.message + '\\n'); process.exitCode = 1; };`;
const READ_WORK = `${FAIL} try { process.stdout.write(require('node:fs').readFileSync(process.argv[1])); } catch (e) { fail(e); }`;
const NODE_WORK = `${FAIL} const fs = require('node:fs'), path = require('node:path');
const put = (p, mode, data) => fs.writeFileSync(p, data, { flag: 'wx', mode: mode ?? 0o666 });
const work = (o) => {
  if (o.op === 'dir') return void fs.mkdirSync(o.path, { recursive: true, mode: o.mode ?? 0o777 });
  if (o.op === 'move') return fs.renameSync(o.path, o.to);
  if (o.op === 'unlink') return fs.unlinkSync(o.path);
  if (o.op === 'remove') return fs.rmSync(o.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(path.dirname(o.path), { recursive: true, mode: o.dirMode ?? 0o777 });
  if (!o.keep) fs.rmSync(o.path, { force: true });
  try { put(o.path, o.mode, Buffer.from(o.data, 'base64')); } catch (e) { if (!o.keep || e.code !== 'EEXIST') throw e; }
};
const copyTo = process.argv[1];
try {
  if (copyTo) {
    fs.rmSync(copyTo, { force: true });
    require('node:stream').pipeline(process.stdin, fs.createWriteStream(copyTo, { flags: 'wx' }), (e) => { if (e) fail(e); });
  } else for (const o of JSON.parse(fs.readFileSync(0, 'utf8'))) work(o);
} catch (e) { fail(e); }`;

const node = (args: string[] = []) => launchedProgram(process.execPath, ['-e', NODE_WORK, '--', ...args]);
const input = (ops: FencedOp[]) => JSON.stringify(ops.map((o) => (o.op === 'file' ? { ...o, data: Buffer.from(o.data as string).toString('base64') } : o)));

const failed = (what: string, stderr: string, status: number | null, error?: Error): Error => {
  const line = stderr.trim().split('\n').pop() ?? '';
  const code = /^(E[A-Z]+) /.exec(line)?.[1];
  return Object.assign(new Error(`${what} inside the worker fence failed: ${error?.message ?? (line || `exit ${status}`)} (w11555)`), code ? { code } : {});
};

/** Do `ops` in order inside the fence. False: this process has no launcher and the caller does them itself. Throws when they could not all be done. */
export function fencedFilesSync(ops: FencedOp[]): boolean {
  const p = node();
  if (!p) return false;
  const r = spawnSync(p.cmd, p.args, { env: p.env, input: input(ops), encoding: 'utf8', timeout: 60_000, windowsHide: true });
  if (r.error || r.status !== 0) throw failed('file work', r.stderr ?? '', r.status, r.error);
  return true;
}

/** What it printed, or undefined without a launcher. `timeout` (ms) ends one that hangs. */
function run(what: string, p: ReturnType<typeof node>, stdin: 'pipe' | 'ignore' | number, data?: string, timeout?: number): Promise<string | undefined> {
  if (!p) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const c = spawn(p.cmd, p.args, { env: p.env, stdio: [stdin, 'pipe', 'pipe'], windowsHide: true, timeout });
    let out = '';
    let err = '';
    c.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
    c.stderr!.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-4000)));
    c.on('error', (e) => reject(failed(what, '', null, e)));
    c.on('close', (code) => (code === 0 ? resolve(out) : reject(failed(what, err, code))));
    c.stdin?.on('error', () => undefined); // it ended early: its exit says why
    c.stdin?.end(data);
  });
}

/** A text file of the run's, read inside the fence when there is a launcher: a link there shows only what the run may read. Throws as readFile does. */
export async function fencedRead(file: string): Promise<string> {
  const p = launchedProgram(process.execPath, ['-e', READ_WORK, '--', file]);
  return (await run('a read', p, 'ignore', undefined, 60_000)) ?? fs.promises.readFile(file, 'utf8');
}

/** fencedFilesSync off the event loop. */
export const fencedFiles = async (ops: FencedOp[], timeout?: number): Promise<boolean> => (await run('file work', node(), 'pipe', input(ops), timeout)) !== undefined;

/** Copy `from`, which the fence may not let the run read, to a new file at `to`: this process opens it and the fenced one writes. */
export async function fencedCopy(from: string, to: string): Promise<boolean> {
  if (!launchedProgram('', [])) return false;
  const h = await fs.promises.open(from, 'r');
  try {
    return (await run('a copy', node([to]), h.fd)) !== undefined;
  } finally {
    await h.close();
  }
}

/** Rename, inside the fence where a run can write: a folder above `from` or `to` may be its link by now. The guard's one node does it where it is on, 100 ms cheaper. */
export async function safeRename(from: string, to: string): Promise<void> {
  if (filesGuarded() || !workersReach(from) || !(await fencedFiles([{ op: 'move', path: from, to }]))) await fs.promises.rename(from, to);
}

/** Delete one file or a link, never what is in a folder; inside the fence where a run can write. */
export async function safeUnlink(p: string): Promise<void> {
  if (filesGuarded() || !workersReach(p) || !(await fencedFiles([{ op: 'unlink', path: p }]))) await fs.promises.unlink(p);
}
