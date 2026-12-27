/**
 * The large files of this computer that the portal's 30-day rule covers (w11680, docs/retention.md, server/computerFiles.ts):
 * copies of attachments in the workers' `Inbox` folders, and the nightly lab's saves in `<worker root>/nightly-history/fixtures`.
 *
 * Listing changes nothing. A removal takes one file the portal names by place, folder and name: the path is made here, never sent, and
 * the file must still be the one that was listed. Only regular files inside the worker install folder, never a link, never the main
 * clone, never drive C:. Anything that cannot be told keeps the file.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ComputerFile, ComputerFileOrder, ComputerFilesAnswer } from '../shared/computerFiles.ts';
import { INBOX_DIR } from '../shared/attachments.ts';
import { fixturesDir, onDriveC, sha256Of } from './labFixtures.ts';

export const INBOX_COPY = /^att_[a-z0-9]{12}-[^/\\:\u0000-\u001f\u007f]+$/;
export const FIXTURE_FILE = /^[a-z0-9][a-z0-9._-]*$/i;

const DAY = 86_400_000;
/** The clone must have fetched this lately for "no test names it" to mean anything. */
const FETCHED_MS = 2 * DAY;
/** An order older than this is not carried out: the portal gives up on it after 120 s (server/machines.ts) and may have changed its mind. */
const ORDER_MS = 90_000;
/** Branches whose tests run on a schedule or before a release. */
const TEST_BRANCH = /^refs\/remotes\/origin\/(?:master|main|develop|(?:release|pre|hotfix|urgent).*)$/;
const TEST_PATHS = ['scripts', '.github'];

export interface ComputerFilesDeps {
  /** The worker install folder. */
  root?: string;
  /** Sandboxes and light folders of this daemon. */
  folders(): { id: string; path: string }[];
  /** The main clone of the game, read for the names its tests use; nothing in it is ever removed. */
  repoPath?: string;
  /** Read-only git in that clone. Resolves with git's exit code; rejects when git could not run. */
  git(args: string[]): Promise<{ code: number; out: string; err: string }>;
  log(line: string): void;
  now?: () => number;
  /** Whether a folder is on Windows' drive C: (a test's own temp folder may be). */
  onDriveC?: (p: string) => boolean;
  /** A clock that only runs on, for an order's age. */
  ticks?: () => number;
}

const inside = (parent: string, child: string) => {
  const r = path.relative(parent, child);
  return r !== '' && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r);
};
/** As FETCH_HEAD writes an address: without a login, a closing slash or `.git`. */
const plainUrl = (u: string) => u.trim().replace(/^([a-z+]+:\/\/)[^/@]*@/i, '$1').replace(/\/+$/, '').replace(/\.git$/, '');
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
const said = (e: unknown) => (e as Error).message;

export class ComputerFiles {
  private readonly d: ComputerFilesDeps;
  private busy: Promise<unknown> = Promise.resolve();
  private readonly hashes = new Map<string, string>();

  constructor(d: ComputerFilesDeps) {
    this.d = d;
  }

  /** One at a time: what is there, or one removal. */
  answer(o: { fixtures?: boolean; remove?: ComputerFileOrder }): Promise<ComputerFilesAnswer> {
    const ticks = this.d.ticks ?? (() => performance.now());
    const came = ticks();
    // The other clock too: the first one can stand still while the computer sleeps.
    const cameAt = Date.now();
    const next = this.busy.then(async (): Promise<ComputerFilesAnswer> => {
      if (o.remove) return { files: [], unread: [], removed: await this.remove(o.remove, () => ticks() - came > ORDER_MS || Math.abs(Date.now() - cameAt) > ORDER_MS) };
      return this.list(!!o.fixtures);
    });
    this.busy = next.catch(() => {});
    return next;
  }

  private async list(fixtures: boolean): Promise<ComputerFilesAnswer> {
    const files: ComputerFile[] = [];
    const unread: string[] = [];
    const look = async (place: ComputerFile['place'], folder: string, what: string) => {
      try {
        const dir = await this.dir(place, folder);
        if (!dir) return;
        for (const name of (await fsp.readdir(dir)).sort()) {
          if (!(place === 'inbox' ? INBOX_COPY : FIXTURE_FILE).test(name)) continue;
          try {
            const f = await this.look(place, folder, dir, name);
            if (!f) continue;
            if (place === 'fixture') f.sha256 = await this.contentOf(path.join(dir, name), f);
            files.push(f);
          } catch (e) {
            if (code(e) !== 'ENOENT') unread.push(`${what}/${name}: ${said(e)}`);
          }
        }
      } catch (e) {
        unread.push(`${what}: ${said(e)}`);
      }
    };
    for (const f of this.d.folders()) await look('inbox', f.id, `${f.id}/${INBOX_DIR}`);
    if (fixtures) {
      await look('fixture', '', 'lab fixtures');
      const saves = files.filter((f) => f.place === 'fixture');
      if (saves.length) {
        try {
          const refs = await this.testRefs();
          for (const f of saves) f.named = await this.named(f.name, refs);
        } catch (e) {
          unread.push(`which fixtures the tests name: ${said(e)}`);
        }
      }
    }
    return { files, unread };
  }

  /** The folder of a place, as it really is; undefined when there is none. Throws when it is not one this rule may touch. */
  private async dir(place: ComputerFile['place'], folder: string): Promise<string | undefined> {
    if (!this.d.root) throw new Error('this computer has no worker install folder');
    const root = await fsp.realpath(this.d.root);
    let dir: string;
    if (place === 'fixture') dir = fixturesDir(this.d.root);
    else {
      const at = this.d.folders().filter((f) => f.id === folder);
      if (at.length !== 1) throw new Error(`${folder} is not one folder of this computer`);
      dir = path.join(at[0].path, INBOX_DIR);
    }
    let real: string;
    try {
      if (!(await fsp.lstat(dir)).isDirectory()) throw new Error('it is not a plain folder');
      real = await fsp.realpath(dir);
    } catch (e) {
      if (code(e) === 'ENOENT') return undefined;
      throw e;
    }
    // A junction or a link that lstat did not show: the folder is really somewhere else.
    if (real.toLowerCase() !== path.join(await fsp.realpath(path.dirname(dir)), path.basename(dir)).toLowerCase()) throw new Error('it is a link to another folder');
    if ((this.d.onDriveC ?? onDriveC)(real)) throw new Error('it is on drive C:');
    if (!inside(root, real)) throw new Error('it is outside the worker install folder');
    if (this.d.repoPath) {
      const repo = await fsp.realpath(this.d.repoPath).catch((e) => {
        if (code(e) === 'ENOENT') return undefined;
        throw e;
      });
      if (repo && (repo === real || inside(repo, real))) throw new Error('it is in the main clone');
    }
    return real;
  }

  private async look(place: ComputerFile['place'], folder: string, dir: string, name: string): Promise<ComputerFile | undefined> {
    const st = await fsp.lstat(path.join(dir, name));
    if (!st.isFile()) return undefined;
    return { place, folder, name, bytes: st.size, // A save moved here keeps its dates but not its ctime. Not for copies: a computer's fence renews theirs.
      changedMs: Math.max(st.mtimeMs, st.birthtimeMs || 0, place === 'fixture' ? st.ctimeMs : 0), ...(st.nlink > 1 ? { linked: true as const } : {}) };
  }

  private async contentOf(file: string, f: ComputerFile): Promise<string> {
    const key = `${file}\0${f.bytes}\0${f.changedMs}`;
    const had = this.hashes.get(key);
    if (had) return had;
    const sha = await sha256Of(file);
    this.hashes.set(key, sha);
    return sha;
  }

  /** The branches whose test scripts may name a fixture. Throws when the clone cannot answer for what runs now. */
  private async testRefs(): Promise<string[]> {
    if (!this.d.repoPath) throw new Error('this computer has no clone of the game');
    const git = async (args: string[]) => {
      const r = await this.d.git(args);
      if (r.code !== 0 || r.err.trim()) throw new Error(`git ${args[0]} ended with ${r.code}: ${r.err.trim().slice(0, 200)}`);
      return r.out.trim();
    };
    const fetched = path.resolve(this.d.repoPath, await git(['rev-parse', '--git-path', 'FETCH_HEAD']));
    const age = (this.d.now ?? Date.now)() - (await fsp.stat(fetched)).mtimeMs;
    if (!(age >= 0 && age <= FETCHED_MS)) throw new Error(`the clone was last fetched ${Math.round(age / DAY)} days ago`);
    // A fetch that failed leaves the file new and empty; one from another folder or remote says nothing of origin's master.
    const origin = plainUrl(await git(['remote', 'get-url', 'origin']));
    const from = (await fsp.readFile(fetched, 'utf8')).split('\n').map((l) => /\tbranch 'master' of (.+)$/.exec(l)?.[1]);
    if (!from.some((u) => u !== undefined && plainUrl(u) === origin)) throw new Error("the clone's last fetch did not bring master");
    const refs = (await git(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).split('\n').filter((r) => TEST_BRANCH.test(r));
    if (!refs.includes('refs/remotes/origin/master')) throw new Error('the clone has no origin/master');
    if ((await git(['cat-file', '-t', 'refs/remotes/origin/master:scripts/nightly'])) !== 'tree') throw new Error('origin/master has no scripts/nightly');
    return refs;
  }

  /** Whether a test script names it, with or without its extension. */
  private async named(name: string, refs: string[]): Promise<boolean> {
    const stem = name.replace(/\.[a-z0-9]+$/i, '') || name;
    const r = await this.d.git(['grep', '-q', '-a', '-i', '-F', '-e', stem, ...refs, '--', ...TEST_PATHS]);
    if (r.code === 0) return true;
    // It ends with 1 for "none" also when it could not read some of the files, and says so only in words.
    if (r.code !== 1 || r.err.trim()) throw new Error(`git grep ended with ${r.code}: ${r.err.trim().slice(0, 200)}`);
    return false;
  }

  private async remove(o: ComputerFileOrder, late: () => boolean): Promise<{ freed: number } | { kept: string }> {
    const kept = (why: string) => {
      this.d.log(`large files: kept ${o.place} ${o.folder} ${o.name}: ${why}`);
      return { kept: why };
    };
    try {
      if (o.place !== 'inbox' && o.place !== 'fixture') return kept('not a place of this rule');
      if (typeof o.name !== 'string' || !(o.place === 'inbox' ? INBOX_COPY : FIXTURE_FILE).test(o.name)) return kept('not a file name of this rule');
      if (o.place === 'fixture' && !o.sha256) return kept('its content was not named');
      const dir = await this.dir(o.place, o.folder);
      if (!dir) return kept('its folder is gone');
      const file = path.join(dir, o.name);
      const same = async () => {
        const f = await this.look(o.place, o.folder, dir, o.name);
        return f && f.bytes === o.bytes && f.changedMs === o.changedMs ? f : undefined;
      };
      if (!(await same())) return kept('it is not the file that was listed');
      if (o.place === 'fixture' && (await this.named(o.name, await this.testRefs()))) return kept('a scheduled test names it');
      if (o.sha256 && (await sha256Of(file)) !== o.sha256) return kept('its content is not what the portal has');
      // Read again after the hash, which can take seconds.
      if ((await this.dir(o.place, o.folder)) !== dir) return kept('its folder moved');
      const f = await same();
      if (!f) return kept('it changed just now');
      if (late()) return kept('the order came too long ago');
      await fsp.unlink(file);
      const freed = f.linked ? 0 : f.bytes;
      this.d.log(`large files: removed ${file} (${f.bytes} bytes, last changed ${new Date(f.changedMs).toISOString()})`);
      return { freed };
    } catch (e) {
      return kept(said(e));
    }
  }
}
