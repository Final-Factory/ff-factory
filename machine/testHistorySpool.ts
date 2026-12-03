// The local side of the per-test history (w4922, docs/test-history.md): the game repo's editor recorder
// (Assets/Editor/TestHistoryRecorder.cs) writes one JSON file per test run to the machine's spool, <root>/test-history/
// (FF_WORKER_ROOT, which every editor and worker shell FF Factory starts has), or, without that variable, to the project's
// own Library/FFTestHistory/. This sends each file to the portal as a `test_history` message and deletes it once the portal
// answers that it kept it (`test_history_ack` ok), so every local run reaches the database with no step of anyone's. A
// file the portal refused (unreadable) is deleted too; one never answered (an older portal, a dropped link) is sent again
// after RESEND_MS.
//
// A run writes <name>.running.json when it starts and replaces it with <name>.json when it ends. A running file whose
// recorder stopped writing STALE_MS ago (the editor crashed, was killed, or a batch run died) is sent as it is, and the
// portal records the run as incomplete with the results it had. A running file is also announced once at first sight
// (`test_history_started`), so the portal tags the run with the workers in its sandbox as it starts: its record may come
// after they have left.
import fs from 'node:fs';
import path from 'node:path';
import { gitExecFile } from '../server/safeGit.ts';

export const SPOOL_DIR = path.join('Library', 'FFTestHistory');
/** The machine-wide spool under the worker root: a run in any project (a temp worktree too) lands here. */
export const ROOT_SPOOL_DIR = 'test-history';
/** A sandbox's folder name: the same rule as procsBroker.ts procsMailbox and shellGroups.ts shellGroupsSlotDir. */
const SANDBOX = /^[A-Za-z0-9][\w.-]{0,63}$/;
const validSandbox = (s: string | undefined): s is string => !!s && SANDBOX.test(s) && !s.includes('..');
/** What the game's editor recorder reads for its own spool folder (Assets/Editor/TestHistoryRecorder.cs ResolveSpoolDir). */
export const TEST_HISTORY_DIR_VARIABLE = 'FF_TEST_HISTORY_DIR';

/**
 * w5616: a sandbox's own spool folder `<root>/test-history/<sandbox>`, so the per-slot write fence can give each slot one
 * folder of its own in the machine's spool; undefined for a name that is no valid sandbox id. The daemon makes it
 * (ownDir.ts) and gives it to the sandbox's agent and editor as FF_TEST_HISTORY_DIR.
 */
export const testHistorySlotDir = (root: string, sandbox: string | undefined): string | undefined => (validSandbox(sandbox) ? path.join(root, ROOT_SPOOL_DIR, sandbox) : undefined);

/** FF_TEST_HISTORY_DIR for a sandbox's processes; {} without a worker root or for a name that is no valid sandbox id. */
export function testHistoryEnv(root: string | undefined, sandbox: string | undefined): Record<string, string> {
  const dir = root ? testHistorySlotDir(root, sandbox) : undefined;
  return dir ? { [TEST_HISTORY_DIR_VARIABLE]: dir } : {};
}

/** Files sent per look: a backlog drains over a few looks and never fills the link at once. */
const PER_LOOK = 4;
const RESEND_MS = 30 * 60_000;
/** A running file untouched this long is a run that died: the recorder rewrites it at least once a minute while tests finish. */
export const STALE_MS = 2 * 60 * 60_000;
/** The portal takes 16 MB a message; a file past this is a broken one (the whole suite is about 3 MB). */
export const MAX_RECORD_BYTES = 12 * 1024 * 1024;
const NAME = /^[0-9TZ]{18,20}-[0-9a-f]{8}(\.running)?\.json$/;

/**
 * How long a running record whose owner (cargo) is gone is left unwritten before it is sent (w7904): a margin for the
 * slow filesystem; a runner that ends after its cargo writes a record of its own (machine/ffuTestRunner.ts, pidAlive).
 */
export const OWNER_GRACE_MS = 10_000;

/** Whether a process runs (signal 0 tests it; EPERM: it runs, as another user's). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * w7904: the cargo run that owns a running record (ffu slots' runner, machine/ffuTestRunner.ts: `owner.pid`, cargo's pid)
 * has exited, so the record is whole; false for a record no process owns (the game's recorder) or whose owner runs.
 */
export function ownerGone(full: string, alive: (pid: number) => boolean = pidAlive): boolean {
  // Only the file's start: the runner writes owner first, and a game recorder's running file can be megabytes.
  let fd: number | undefined;
  try {
    fd = fs.openSync(full, 'r');
    const buf = Buffer.alloc(128);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /^\{"owner":\{"pid":(\d{1,10})\}/.exec(buf.subarray(0, n).toString('utf8'));
    const pid = m ? Number(m[1]) : 0;
    return pid > 0 && !alive(pid);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface SpoolPlace {
  id: string;
  path: string;
}

export interface SpoolSend {
  (msg: { type: 'test_history'; sandbox: string; file: string; record: string } | { type: 'test_history_started'; sandbox: string; file: string }): boolean;
}

/** Path for comparing: forward slashes, no trailing slash, lower case on Windows. */
const norm = (p: string) => {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

/** The sandbox whose folder holds the project a record names, or '' (a temp worktree, another project). */
export function sandboxOfProject(project: string | undefined, places: readonly SpoolPlace[]): string {
  if (!project) return '';
  const p = norm(project);
  for (const pl of places) {
    const root = norm(pl.path);
    if (p === root || p.startsWith(`${root}/`)) return pl.id;
  }
  return '';
}

/** git in cwd through server/safeGit.ts's fence; '' when it fails. */
const fencedGit = (cwd: string, args: string[]) =>
  new Promise<string>((resolve) => gitExecFile(args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (e, out) => resolve(e ? '' : out.trim())));

/**
 * w7904: the fingerprint of the checkout an ffu cargo run's record names (`checkout`): its head, base (merge base with
 * origin/main), branch and each path that differs from the base with its blob hash, read by the daemon with fenced git
 * (the runner in the slot runs no git). {} for a folder that is no checkout.
 */
export async function checkoutFingerprint(cwd: string, git: (cwd: string, args: string[]) => Promise<string> = fencedGit): Promise<Record<string, unknown>> {
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return {};
  const [head, base, branch] = await Promise.all([git(top, ['rev-parse', 'HEAD']), git(top, ['merge-base', 'HEAD', 'origin/main']), git(top, ['rev-parse', '--abbrev-ref', 'HEAD'])]);
  const out: Record<string, unknown> = { project: top, head, base, branch };
  if (!base) return out;
  const [diff, others] = await Promise.all([git(top, ['diff', '--name-only', base]), git(top, ['ls-files', '--others', '--exclude-standard'])]);
  const paths = [...new Set([...diff.split('\n'), ...others.split('\n')])].filter(Boolean).sort();
  if (paths.length > 2000) return { ...out, changesTruncated: true };
  const there = paths.filter((p) => {
    try {
      return fs.statSync(path.join(top, p)).isFile();
    } catch {
      return false;
    }
  });
  const hashes = there.length ? (await git(top, ['hash-object', '--', ...there])).split('\n') : [];
  const got = new Map(there.map((p, i) => [p, hashes[i] ?? '']));
  out.changes = Object.fromEntries(paths.map((p) => [p, got.get(p) || 'deleted']));
  return out;
}

export class TestHistorySpool {
  /** Sent and not yet answered: "<sandbox>/<file>" → when, and the file's full path. */
  private readonly sent = new Map<string, { at: number; full: string }>();
  /** Running files announced to the portal, by full path. */
  private readonly announced = new Set<string>();
  private readonly places: () => SpoolPlace[];
  private readonly root: string | undefined;
  private readonly send: SpoolSend;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  private readonly alive: (pid: number) => boolean;
  private readonly fingerprint: (cwd: string) => Promise<Record<string, unknown>>;
  /** Finished records whose checkout's fingerprint is being read, by full path (w7904). */
  private readonly filling = new Set<string>();

  constructor(o: { places: () => SpoolPlace[]; root?: string; send: SpoolSend; log?: (line: string) => void; now?: () => number; alive?: (pid: number) => boolean; fingerprint?: (cwd: string) => Promise<Record<string, unknown>> }) {
    this.alive = o.alive ?? pidAlive;
    this.fingerprint = o.fingerprint ?? ((cwd) => checkoutFingerprint(cwd));
    this.places = o.places;
    this.root = o.root;
    this.send = o.send;
    this.log = o.log ?? (() => {});
    this.now = o.now ?? Date.now;
  }

  /**
   * w7904: a finished ffu record that names its `checkout` but has no fingerprint yet: read it off the event loop and write it
   * into the file (which a later tick sends); true while that is under way. A fingerprint that fails still drops `checkout`,
   * so the record goes, unlabelled by its changes.
   */
  private fillCheckout(full: string, record: string): boolean {
    if (this.filling.has(full)) return true;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(record) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (typeof rec.checkout !== 'string') return false;
    const cwd = rec.checkout;
    this.filling.add(full);
    const write = (fp: Record<string, unknown>) => {
      try {
        if (!fs.existsSync(full)) return;
        const { checkout: _, ...rest } = rec;
        const part = `${full}.${process.pid}.part`;
        fs.writeFileSync(part, JSON.stringify({ ...rest, ...fp }));
        fs.renameSync(part, full);
      } catch (e) {
        this.log(`test history: ${full}: ${(e as Error).message}`);
      }
    };
    this.fingerprint(cwd)
      .then(write, (e: Error) => (this.log(`test history: ${full}: no fingerprint of ${cwd}: ${e.message}`), write({})))
      .finally(() => this.filling.delete(full));
    return true;
  }

  private key(sandbox: string, file: string) {
    return `${sandbox}/${file}`;
  }

  /**
   * The folders to look in: the machine's spool first, then each sandbox's own folder in it (w5616: `test-history/<sandbox>`,
   * the sandbox is the folder's name; a link there is skipped), then each sandbox's Library spool.
   */
  private dirs(places: readonly SpoolPlace[]): { dir: string; sandbox?: string }[] {
    const top = this.root ? path.join(this.root, ROOT_SPOOL_DIR) : undefined;
    const own: { dir: string; sandbox: string }[] = [];
    // w5616 (review P3-2 on #1813): a record in test-history/<sandbox> is tagged with the folder's sandbox, not the one
    // sandboxOf finds from its project path, on purpose: the folder is the slot's own (the fence's write set), so its
    // name is the surer tag; a temp-worktree run or a moved agent's run is tagged with the sandbox whose folder it used.
    if (top) {
      try {
        for (const e of fs.readdirSync(top, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) if (e.isDirectory() && validSandbox(e.name)) own.push({ dir: path.join(top, e.name), sandbox: e.name });
      } catch {
        // no spool yet
      }
    }
    return [...(top ? [{ dir: top }] : []), ...own, ...places.map((p) => ({ dir: path.join(p.path, SPOOL_DIR), sandbox: p.id }))];
  }

  /** Send the oldest unsent files, a few in all. Answers how many it sent. */
  tick(): number {
    let budget = PER_LOOK;
    const now = this.now();
    const places = this.places();
    for (const d of this.dirs(places)) {
      if (budget <= 0) break;
      let names: string[];
      try {
        names = fs.readdirSync(d.dir).filter((n) => NAME.test(n)).sort();
      } catch {
        continue;
      }
      for (let file of names) {
        if (budget <= 0) break;
        let full = path.join(d.dir, file);
        try {
          let st = fs.statSync(full);
          // w7904: an ffu cargo run's record is whole once cargo exited: it becomes the finished file (same key), sent now.
          // OWNER_GRACE_MS past the last write; the runner itself writes apart once cargo is gone
          if (file.endsWith('.running.json') && now - st.mtimeMs > OWNER_GRACE_MS && ownerGone(full, this.alive)) {
            const done = full.replace(/\.running\.json$/, '.json');
            fs.renameSync(full, done);
            this.announced.delete(full);
            full = done;
            file = path.basename(done);
            st = fs.statSync(full);
          }
          if (file.endsWith('.running.json') && now - st.mtimeMs < STALE_MS) {
            if (!this.announced.has(full) && this.send({ type: 'test_history_started', sandbox: d.sandbox ?? this.sandboxOf(full, places), file })) this.announced.add(full);
            continue;
          }
          if (st.size > MAX_RECORD_BYTES) {
            this.log(`test history: ${full} is ${st.size} bytes, past ${MAX_RECORD_BYTES}: deleted unsent`);
            fs.rmSync(full, { force: true });
            continue;
          }
          const record = fs.readFileSync(full, 'utf8');
          if (this.fillCheckout(full, record)) continue;
          let sandbox = d.sandbox;
          if (sandbox === undefined) {
            let project: string | undefined;
            try {
              project = (JSON.parse(record) as { project?: unknown }).project as string | undefined;
            } catch {
              // the portal refuses it, and the file goes
            }
            sandbox = sandboxOfProject(typeof project === 'string' ? project : undefined, places);
          }
          const k = this.key(sandbox, file);
          const had = this.sent.get(k);
          if (had && now - had.at < RESEND_MS) continue;
          if (!this.send({ type: 'test_history', sandbox, file, record })) return PER_LOOK - budget;
          this.sent.set(k, { at: now, full });
          budget--;
        } catch (e) {
          this.log(`test history: ${full}: ${(e as Error).message}`);
        }
      }
    }
    if (this.announced.size > 2000) this.announced.clear();
    if (this.sent.size > 2000) for (const [k, s] of this.sent) if (now - s.at > RESEND_MS) this.sent.delete(k);
    return PER_LOOK - budget;
  }

  /** The sandbox a machine-spool file's project is in, from its record ('' when unreadable). */
  private sandboxOf(full: string, places: readonly SpoolPlace[]): string {
    try {
      const project = (JSON.parse(fs.readFileSync(full, 'utf8')) as { project?: unknown }).project;
      return sandboxOfProject(typeof project === 'string' ? project : undefined, places);
    } catch {
      return '';
    }
  }

  /** The portal's answer: kept (or refused for good), so the file goes. */
  ack(sandbox: string, file: string, ok: boolean, error?: string) {
    if (!NAME.test(file)) return;
    const k = this.key(sandbox, file);
    const s = this.sent.get(k);
    this.sent.delete(k);
    if (!ok) this.log(`test history: the portal refused ${sandbox}/${file}: ${error ?? '?'}`);
    // An answer to a file this daemon did not send since it started: it can only be in the sandbox's Library spool, its own
    // folder in the machine's spool (w5616) or the machine's spool.
    const place = this.places().find((x) => x.id === sandbox);
    const full =
      s?.full ??
      [
        place ? path.join(place.path, SPOOL_DIR, file) : undefined,
        this.root && validSandbox(sandbox) ? path.join(this.root, ROOT_SPOOL_DIR, sandbox, file) : undefined,
        this.root ? path.join(this.root, ROOT_SPOOL_DIR, file) : undefined,
      ].find((f) => f && fs.existsSync(f));
    if (!full) return;
    try {
      fs.rmSync(full, { force: true });
    } catch (e) {
      this.log(`test history: could not delete ${full}: ${(e as Error).message}`);
    }
  }
}
