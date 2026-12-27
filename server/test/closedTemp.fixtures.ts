/** A daemon over a folder of the test, for the checks before a closed worker's temp folder goes (w11677, w11679). */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { Daemon } from '../../machine/daemon.ts';
import { ClosedSince } from '../../machine/closedSince.ts';
import { SharedRootPeers } from '../../machine/sharedRoot.ts';
import { runCleanup, type CleanupGuard, type CleanupItem } from '../cleanup.ts';
import { sweepGitBashStray } from '../gitBashPath.ts';
import { planInstallLeftovers } from '../installLeftovers.ts';
import { removeTree } from '../renameAway.ts';
import type { SessionSweeper } from '../sessionSweep.ts';

export const MIN = 60_000;
export const A = '04aee803';
export const B = '9f5a37ab';
export const C = 'c0ffee11';
export const PROCS: { list: never[] } = { list: [] };
export interface Inner {
  ws?: unknown;
  welcomedLink?: unknown;
  welcomed: boolean;
  portalSessions: Set<string>;
  owners?: Record<string, unknown>;
  mayReturn?: Set<string>;
  resumable: Set<string>;
  wakes: Map<string, number>;
  entries: Map<string, unknown>;
  sending: Map<string, Promise<void>>;
  closedSince: ClosedSince;
  doneSince: ClosedSince;
  lightSince: ClosedSince;
  sweeper: SessionSweeper;
  cleanupSettings: { staleOutput?: object };
  noteClosed(): void;
  tempIds: Set<string>;
  lookTempIds(): Promise<void>;
  sessionClosed(id: string): boolean;
  closedLatelyDirs(): string[];
  closedSessionDirs(): string[];
  finishedSessionDirs(): string[];
  cleanupGuard(): CleanupGuard;
  cleanupBusyNow(): (it: CleanupItem) => Promise<string | undefined>;
  onMessage(m: unknown): void;
  ensureBashTmp(): Promise<void>;
  procPlaces: () => Promise<{ pid: number; cwd?: string; exe?: string }[] | undefined>;
  freshProcs?: () => Promise<{ pid: number; ppid: number; cmd: string }[]>;
}

// What a daemon still wrote as its own test ended.
const roots: string[] = [];
after(() => roots.forEach((r) => removeTree(r)));

/** A real daemon over an open link, told of A and B, both stopped with their requests closed; `pass` moves its closed clock. `programs`: where programs run from is really read. */
export function place(t: TestContext, programs = false) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ff-wait-'));
  roots.push(root);
  const temp = path.join(root, 'tmp');
  const app = path.join(root, 'daemon');
  for (const d of [temp, app]) fs.mkdirSync(d);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11194-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: temp, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(async () => {
    await d.shutdown();
    removeTree(root);
  });
  const i = d as unknown as Inner;
  i.ws = { readyState: 1, bufferedAmount: 0, send: () => undefined, close: () => undefined, terminate: () => undefined, on: () => undefined, once: () => undefined, removeAllListeners: () => undefined };
  i.welcomedLink = i.ws;
  i.portalSessions = new Set([A, B]);
  i.owners = {};
  i.mayReturn = new Set();
  i.welcomed = true;
  i.ensureBashTmp = async () => undefined;
  i.freshProcs = async () => []; // `ps` is refused in some workers' sandboxes
  if (!programs) i.procPlaces = async () => []; // each real look starts a PowerShell on Windows
  i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { ...i.cleanupSettings.staleOutput, mode: 'on' } };
  let now = Date.now();
  i.closedSince = new ClosedSince(() => now);
  i.doneSince = new ClosedSince(() => now);
  i.lightSince = new ClosedSince(() => now);
  const pass = (min: number) => {
    for (let n = 0; n < min; n++) {
      now += MIN;
      i.noteClosed();
    }
  };
  /** With a file that a program makes again, so that nothing but what a test adds keeps it. */
  const folder = (id: string) => {
    const dir = path.join(temp, `ffa-${id}`);
    const cache = path.join(dir, 'node-compile-cache');
    fs.mkdirSync(cache, { recursive: true });
    i.tempIds.add(id); // lookTempIds's, read each half minute
    fs.writeFileSync(path.join(cache, 'a'), 'x');
    age(dir);
    return dir;
  };
  const plan = () => planInstallLeftovers({ root, sandboxes: [], tempRoots: [temp], guard: i.cleanupGuard(), procs: PROCS.list, self: [process.pid], closed: i.closedSessionDirs(), closedLately: i.closedLatelyDirs(), finished: i.finishedSessionDirs(), scope: 'cargo-cap' });
  return { i, folder, pass, plan, temp };
}
export const item = (dir: string, more: Partial<CleanupItem> = {}): CleanupItem => ({ path: dir, rule: 'closed-session-temp', why: 'test', ...more });
export const there = (p: string) => fs.existsSync(p);
export type P = ReturnType<typeof place>;
export const go = async (p: P, dir: string, busy = p.i.cleanupBusyNow()) => runCleanup([item(dir)], p.i.cleanupGuard(), busy);
/** The other project's daemon, by its facts file only. */
export function peer(p: P) {
  const file = path.join(path.dirname(p.temp), 'peer-facts.json');
  const facts = (o: object = {}) => ({ at: new Date().toISOString(), project: 'legal', pid: process.pid, connected: true, live: [], sessions: [C], folders: [], made: [], resumable: [], owners: {}, ownersAt: new Date().toISOString(), wakes: [], mayReturn: [], known: [C], partKnown: [], context: { at: Date.now(), open: [], closed: [] }, pool: [], ...o });
  const write = (o: object = {}) => fs.writeFileSync(file, JSON.stringify(facts(o)));
  write();
  const peers = new SharedRootPeers(() => [{ file }]);
  (p.i as unknown as { rootPeers: SharedRootPeers }).rootPeers = peers;
  return { file, write, peers };
}

export const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'w', GIT_AUTHOR_EMAIL: 'w@w.invalid', GIT_COMMITTER_NAME: 'w', GIT_COMMITTER_EMAIL: 'w@w.invalid' };
export const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...a], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export function repo(p: P, dir: string, ...clone: string[]) {
  const root = path.dirname(p.temp);
  const origin = path.join(root, 'origin.git');
  if (!there(origin)) {
    g(root, 'init', '-q', '--bare', origin); g(origin, 'config', 'uploadpack.allowFilter', 'true');
    const s = path.join(root, 'seed'); g(root, 'clone', '-q', origin, s);
    for (const n of ['1', '2', '3']) { fs.writeFileSync(path.join(s, 'f'), n); fs.writeFileSync(path.join(s, '.gitignore'), 'secret/\n'); g(s, 'add', '.'); g(s, 'commit', '-qm', n); }
    g(s, 'push', '-q', 'origin', 'HEAD:main');
  }
  const w = path.join(dir, 'clone');
  g(dir, 'clone', '-q', ...clone, `file://${origin}`, w);
  return w;
}
function setBack(d: string) {
  const when = new Date(Date.now() - 600 * MIN);
  for (const e of fs.readdirSync(d, { withFileTypes: true })) { const x = path.join(d, e.name); if (e.isDirectory()) setBack(x); else if (!e.isSymbolicLink()) fs.utimesSync(x, when, when); }
  fs.utimesSync(d, when, when);
}
/** What in `d` was written in the last 5 hours, by its path there. */
export function lately(d: string): string[] {
  const at = Date.now() - 300 * MIN;
  return ['', ...(fs.readdirSync(d, { recursive: true }) as string[])].filter((n) => (fs.lstatSync(path.join(d, n), { throwIfNoEntry: false })?.mtimeMs ?? 0) > at).map((n) => n || '.');
}
/**
 * Sets the times in `d` back, again until they hold: on Windows a folder gets a new time when a lock file git deleted really goes, or a
 * handle on a file closes, after git has returned (w11720, seen once on CI: a clone just made read as written lately).
 */
export function age(d: string, quietMs = process.platform === 'win32' ? 100 : 10) {
  for (let n = 0; ; n++) {
    setBack(d);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, quietMs);
    const late = lately(d);
    if (!late.length) return;
    assert.ok(n < 50, `written while its times were set back: ${late.slice(0, 5).join(', ')}`);
  }
}

export const posix = { skip: process.platform === 'win32' ? 'folder modes do not stop a rename there' : false };
/** Asks as the daemon does, after `then` once the folder has its renamed copy's name. */
export const afterRename = (p: P, then: (moved: string) => void) => {
  const real = p.i.cleanupBusyNow();
  return async (it: CleanupItem) => { if (it.movedTo) then(it.movedTo); return real(it); };
};
export const removal = (p: P) => p.i as unknown as { removeSessionTemp(id: string, temp: string, erase: boolean, by: string): Promise<void>; folderUser(at: string): Promise<string | undefined>; removalRetryMs: number; removalUserMs: number };
export const commit = (w: string) => { fs.writeFileSync(path.join(w, 'n'), 'n'); g(w, 'add', 'n'); g(w, 'commit', '-qm', 'mine'); };
