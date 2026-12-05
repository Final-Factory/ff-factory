/**
 * The ffu repo's build gate under the per-slot fence (w5616). `tools/ci-runners/build_gate.py` in Final-Factory/ffu
 * admits every ffu build and heavy test step of a machine to its free memory, through one folder,
 * `<root>/ffu-sandboxes/build-gate`: flocks on `admit.lock` and `slot-N.lock`, and a claim file per admitted step.
 * With the fence on, a sandbox worker may not write there, so since ffu #1572 a worker (FF_SANDBOX_ID) keeps its claims
 * in `build-gate/claims/<its id>` (its own: slotFence.ts slotWriteSet) and opens the lock files read-only (an flock needs
 * no write; measured on m5 under Seatbelt). The lock files and the claims folders must then be there already:
 * `ensureBuildGateFiles` makes them, as the daemon, for the enforcing fence to call before it starts fenced workers.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';

/** ffuSlots.ts FFU_SLOTS_DIR (not imported: that module starts git and the spawn thread). */
const FFU_SANDBOXES = 'ffu-sandboxes';
export const BUILD_GATE_CHILD = 'build-gate';
export const BUILD_GATE_CLAIMS_CHILD = 'claims';
/** build_gate.py's FFU_BUILD_SLOTS default. */
export const BUILD_GATE_SLOTS = 2;
/** slotFence.ts SLOT_WRITE_ID's rule (not imported: slotFence.ts imports this module), and build_gate.py's SANDBOX_ID. */
const GATE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const buildGateDir = (root: string): string => path.join(path.resolve(root), FFU_SANDBOXES, BUILD_GATE_CHILD);

/** A sandbox's own claims folder, or undefined for a name that is no sandbox id (never the shared `claims` folder). */
export const buildGateClaimsDir = (root: string, sandbox: string): string | undefined => (GATE_ID.test(sandbox) ? path.join(buildGateDir(root), BUILD_GATE_CLAIMS_CHILD, sandbox) : undefined);

export interface BuildGateFiles {
  /** What it made this time. */
  made: string[];
  /** What it left alone, with why (a link, a non-folder, a non-file under a lock's name, a bad id). */
  skipped: string[];
}

/**
 * Make, as the daemon, what a fenced worker's gate needs and may not make: `build-gate`, `build-gate/claims`, each
 * sandbox's `claims/<id>` and the lock files `admit.lock` and `slot-1.lock` .. `slot-<slots>.lock`. Never through a link:
 * each folder is checked with lstat before it is made, then the claims folder's real path is compared, and a lock file
 * is made new: on POSIX with O_EXCL, which never follows a link; on Windows, where O_EXCL follows a junction or a file link
 * to a missing target and makes that target (measured in CI, w8299, w8312), under a random name and hard-linked to its own
 * (a hard link creates nothing through a name that is taken, dangling link or junction included: EEXIST, measured in CI for
 * w8312). Either way a link planted at a lock's name is left alone and reported. Makes nothing that is there already.
 */
export function ensureBuildGateFiles(root: string, sandboxes: readonly string[], slots: number = BUILD_GATE_SLOTS): BuildGateFiles {
  const out: BuildGateFiles = { made: [], skipped: [] };
  const gate = buildGateDir(root);
  const claims = path.join(gate, BUILD_GATE_CLAIMS_CHILD);
  const folder = (d: string): boolean => {
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(d);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (!st) {
      fs.mkdirSync(d);
      out.made.push(d);
      return true;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      out.skipped.push(`${d}: a link or no folder`);
      return false;
    }
    return true;
  };
  for (const d of [path.dirname(gate), gate, claims]) if (!folder(d)) return out;
  const real = fs.realpathSync(claims);
  const expected = path.join(fs.realpathSync(path.resolve(root)), FFU_SANDBOXES, BUILD_GATE_CHILD, BUILD_GATE_CLAIMS_CHILD);
  if (path.relative(expected, real) !== '') {
    out.skipped.push(`${claims}: behind a link (it is ${real})`);
    return out;
  }
  const locks = ['admit', ...Array.from({ length: Math.max(0, Math.floor(slots)) }, (_, i) => `slot-${i + 1}`)];
  for (const name of locks) {
    const f = path.join(gate, `${name}.lock`);
    const excl = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
    // w8312: on Windows the temp has 24 random hex characters, so nothing can be planted at its name before it is made
    const own = process.platform === 'win32' ? `${f}.${randomBytes(12).toString('hex')}.new` : undefined;
    let made = false;
    try {
      if (own === undefined) fs.closeSync(fs.openSync(f, excl, 0o644));
      else {
        fs.closeSync(fs.openSync(own, excl, 0o644));
        made = true;
        fs.linkSync(own, f);
      }
      out.made.push(f);
    } catch (e) {
      if ((own !== undefined && !made) || (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // isLink: a dangling junction on a ReFS Dev Drive answers lstat with ENOENT (fsLink.ts)
      const st = fs.lstatSync(f, { throwIfNoEntry: false });
      if (isLink(f) || !st?.isFile()) out.skipped.push(`${f}: a link or no file`);
    } finally {
      if (made && own !== undefined) {
        try {
          fs.rmSync(own, { force: true });
        } catch {
          // held a moment (a scanner): a stray .new beside the lock, never a failed gate
        }
      }
    }
  }
  for (const s of sandboxes) {
    const d = buildGateClaimsDir(root, s);
    if (!d) out.skipped.push(`${JSON.stringify(s)}: no sandbox id`);
    else folder(d);
  }
  return out;
}
