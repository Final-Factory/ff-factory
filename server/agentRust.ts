import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchBytes } from './agentGit.ts';
import { labelsProblem, renameHeld, rmInside, stamped, LEFTOVER_MS, tidyLeftovers, tree, versionProblem, type AgentUvGhDeps, type AgentUvGhResult } from './agentUvGh.ts';
import { PINNED_RUST, PINNED_RUSTUP, rustToolchainFolder, type RustTarget } from './rustPin.ts';

/**
 * The rustup and Rust toolchain on a Windows worker root (w7004, docs/worker-install.md "The agent tools"): `<root>\tools\rust`
 * holds bin\rustup.exe and rustup\ (RUSTUP_HOME, with toolchains\<toolchain>-<triple>\bin\rustc.exe and cargo.exe), the pins in
 * rustPin.ts, stamped in `<root>\tools\rust.json`. Placed as agentUvGh.ts places the uv and gh, and for the same reasons
 * (Medium, a stage of this run's own, a whole-tree stamp, labels read and never set): `worker.ts tools` puts it there at
 * Medium, and only the daemon and `worker.ts tools` write it (MEDIUM_TOOLS in machine/lowIntegrity.ts).
 *
 * The one difference is what is in the stage: the checked rustup-init.exe is put at bin\rustup.exe and never run in its own
 * installer mode (that writes an Uninstall entry in HKCU, outside the root); `rustup toolchain install` and `rustup default`
 * run from it with a RUSTUP_HOME and CARGO_HOME inside the stage, and the stage's cargo, downloads and tmp folders go before
 * it is stamped. Warn-only: nothing is put on a PATH; the baseline probe reports its rustc and cargo once its stamp checks
 * (pinnedRustReady). A failure only says WARNING and returns undefined, so the install goes on as it was (lothsahn's lockout
 * rule). It writes only under the root; on C: it runs the rustup it unpacked and Windows' own icacls (to read labels).
 */

export interface AgentRustDeps extends Pick<AgentUvGhDeps, 'say' | 'platform' | 'download' | 'now' | 'arch' | 'sha256' | 'retryMs'> {
  exec: (cmd: string, args: string[], o?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>;
}

const LABEL = 'Agent Rust';
const NAME = 'rust';

export const agentRustDir = (root: string) => path.join(root, 'tools', NAME);
export const agentRustStamp = (root: string) => path.join(root, 'tools', `${NAME}.json`);

const targetOf = (platform: string, arch: string) => `${platform}-${arch}` as RustTarget;

/** `<root>\tools\rust\rustup\toolchains\1.94.0-x86_64-pc-windows-msvc\bin`, or undefined when there is no pinned build for the arch. */
export function agentRustToolchainBin(root: string, arch: string = process.arch): string | undefined {
  const target = targetOf('win32', arch);
  return PINNED_RUSTUP.assets[target] ? path.join(agentRustDir(root), 'rustup', 'toolchains', rustToolchainFolder(target), 'bin') : undefined;
}

/** The programs a copy must hold, relative to its folder: each is in the whole-tree stamp. */
function exesOf(target: RustTarget): string[] {
  const bin = path.join('rustup', 'toolchains', rustToolchainFolder(target), 'bin');
  return [path.join('bin', PINNED_RUSTUP.fileWin.replace('-init', '')), path.join(bin, 'rustc.exe'), path.join(bin, 'cargo.exe')];
}

type Stamp = { version: string; archive: string; tree?: true; files: Record<string, string> };

/** The environment `rustup` runs in: its home and cargo home in the stage, and no toolchain override or download
 * source (RUSTUP_DIST_SERVER, RUSTUP_UPDATE_ROOT) from the computer's: the toolchain comes from static.rust-lang.org. */
function rustupEnv(stage: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(RUSTUP_HOME|CARGO_HOME|RUSTUP_TOOLCHAIN|RUSTUP_DIST_SERVER|RUSTUP_UPDATE_ROOT)$/i.test(k)) env[k] = v;
  env.RUSTUP_HOME = path.join(stage, 'rustup');
  env.CARGO_HOME = path.join(stage, 'cargo');
  return env;
}

/**
 * The program of the toolchain at `dir` that is running, if one is: Windows refuses to open a running program for writing
 * (EBUSY, measured on BEAST; Linux says ETXTBSY), though it lets the folder it runs from be renamed. So a swap under a build
 * succeeds and takes rustc's own files from under it (w11165). Every toolchain in it is asked, whatever its version: at a
 * new pin the installed copy holds the old one. Nothing is written.
 */
function runningIn(dir: string): string | undefined {
  const list = (p: string): string[] => {
    try {
      return fs.readdirSync(p);
    } catch {
      return []; // not there, so nothing runs from it
    }
  };
  const toolchains = path.join(dir, 'rustup', 'toolchains');
  for (const bin of [path.join(dir, 'bin'), ...list(toolchains).map((t) => path.join(toolchains, t, 'bin'))]) {
    for (const n of list(bin).filter((f) => /\.exe$/i.test(f))) {
      try {
        fs.closeSync(fs.openSync(path.join(bin, n), 'r+'));
      } catch (e) {
        if (['EBUSY', 'ETXTBSY'].includes((e as NodeJS.ErrnoException).code ?? '')) return n;
      }
    }
  }
  return undefined;
}

/**
 * With no copy at `dir` (a run that stopped between putting the old one aside and the new one in, or whose put-back failed),
 * the newest copy put aside an hour ago or more goes back, before the tidy would remove it: with no network it is the only one
 * there is (w11165, as agentPython.ts). A younger one may belong to a run still in flight. Answers that copy, and whether it is back: one
 * still held after the tries is not, and must outlive this run.
 */
async function putBack(tools: string, dir: string, now: number, retryMs?: number): Promise<{ name: string; back: boolean } | undefined> {
  if (fs.existsSync(dir)) return undefined;
  let old: string | undefined;
  try {
    old = fs
      .readdirSync(tools)
      .flatMap((e) => /^rust\.old-(\d+)$/.exec(e)?.[1] ?? [])
      .filter((t) => Math.abs(now - Number(t)) >= LEFTOVER_MS)
      .sort((a, b) => Number(b) - Number(a))[0];
  } catch {
    return undefined; // no tools folder yet
  }
  if (!old) return undefined;
  const name = `${NAME}.old-${old}`;
  try {
    await renameHeld(path.join(tools, name), dir, retryMs);
    return { name, back: true };
  } catch {
    return { name, back: false };
  }
}

/** Put the pinned rustup and Rust toolchain at `<root>\tools\rust`, unless they are there already. Windows only; never throws. */
export async function ensureAgentRust(root: string, d: AgentRustDeps): Promise<AgentUvGhResult | undefined> {
  if (d.platform !== 'win32') return undefined;
  const dir = agentRustDir(root);
  const stampFile = agentRustStamp(root);
  const target = targetOf(d.platform, d.arch ?? process.arch);
  const asset = PINNED_RUSTUP.assets[target];
  if (!asset) {
    d.say(`${LABEL}: no pinned rustup ${PINNED_RUSTUP.version} build for ${target}; none is placed.`);
    return undefined;
  }
  const want = d.sha256 ?? asset.sha256;
  const tools = path.dirname(dir);
  const run = (d.now ?? Date.now)();
  const version = PINNED_RUST.toolchain;
  // This run's own stage (as agentUvGh.ts): two installs at once on one root never remove each other's. It becomes the folder.
  let stage = path.join(tools, `${NAME}-${version}.part-${run}`);
  // The new copy's stamp, written before the swap and renamed into place after it (tidyLeftovers knows the name).
  const stamp = path.join(tools, `${NAME}-${version}.stamp.part-${run}`);
  let old: string | undefined;
  let swapped = false;
  try {
    const aside = await putBack(tools, dir, run, d.retryMs);
    if (aside?.back) d.say(`${LABEL}: put ${aside.name} back at ${dir} (an update had stopped halfway).`);
    else if (aside) d.say(`${LABEL}: ${aside.name} is held and could not go back to ${dir}; it is kept, and a fresh copy is tried.`);
    // One that could not go back may be the only copy there is: the tidy waits for a run that finds a copy in place.
    const held = aside && !aside.back ? [] : tidyLeftovers(tools, NAME, run);
    if (held.length) d.say(`${LABEL}: ${held.join(', ')} in ${tools} ${held.length === 1 ? 'is' : 'are'} still held and stay${held.length === 1 ? 's' : ''} for a later run (w9567).`);
    let st = stamped({ exes: exesOf(target), pin: { version } }, dir, stampFile, want);
    // Its bytes are the pinned ones, but who could write them is in its labels, which only a fresh copy resets.
    if (st.ok) {
      const bad = await labelsProblem(dir, d);
      if (bad) st = { ok: false, why: bad };
    }
    if (st.ok) {
      d.say(`${LABEL}: rustup ${PINNED_RUSTUP.version} with Rust ${version} at ${dir} (current).`);
      return { dir, status: 'current' };
    }
    // Never swapped under a build: asked before the 600 MB download, and again right before the swap.
    const busy = () => {
      const exe = runningIn(dir);
      if (exe) d.say(`${LABEL}: the rust at ${dir} has ${st.why}, but its ${exe} is running; it stays until the next rollout (w11165).`);
      return !!exe;
    };
    if (busy()) return undefined;
    if (st.why !== 'none there') d.say(`${LABEL}: the rust at ${dir} has ${st.why}; it is replaced from a fresh download.`);
    fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
    const bytes = await (d.download ?? fetchBytes)(`${PINNED_RUSTUP.base}/${asset.triple}/${PINNED_RUSTUP.fileWin}`);
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sum !== want) throw new Error(`${PINNED_RUSTUP.fileWin} has SHA-256 ${sum}, not the pinned ${want}`);
    const rustup = path.join(stage, exesOf(target)[0]!);
    fs.writeFileSync(rustup, bytes);
    // Only the copy this run unpacked is run, in its own folder, never the installed one (w5717).
    const env = rustupEnv(stage);
    const install = ['toolchain', 'install', version, '--profile', PINNED_RUST.profile, ...PINNED_RUST.components.flatMap((c) => ['-c', c]), '--no-self-update'];
    for (const args of [install, ['default', version]]) {
      const r = await d.exec(rustup, args, { env, timeoutMs: 20 * 60_000 });
      if (r.code !== 0) throw new Error(`rustup ${args.slice(0, 2).join(' ')} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-300)}`);
    }
    for (const p of [path.join(stage, 'cargo'), path.join(stage, 'rustup', 'downloads'), path.join(stage, 'rustup', 'tmp')]) fs.rmSync(p, { recursive: true, force: true });
    const missing = exesOf(target).find((e) => !fs.existsSync(path.join(stage, e)));
    if (missing) throw new Error(`the installed toolchain holds no ${missing}`);
    for (const exe of ['rustc', 'cargo']) {
      const says = (out: string) => {
        const line = out.trim().split(/\r?\n/)[0]!;
        return line.startsWith(`${exe} ${version}`) ? `${exe} ${version}` : line;
      };
      const wrong = await versionProblem(path.join(stage, 'rustup', 'toolchains', rustToolchainFolder(target), 'bin', `${exe}.exe`), `the installed ${exe}`, `${exe} ${version}`, says, d);
      if (wrong) throw new Error(wrong);
    }
    // A scanner may still hold files of the stage, which refuses its rename: that is waited out here, while the installed copy
    // is still in its place, not with the folder missing under the agents (w11165).
    const ready = path.join(tools, `${NAME}-${version}.ready.part-${run}`);
    await renameHeld(stage, ready, d.retryMs);
    stage = ready;
    // Hashed before the swap: a read that fails after it would leave the new copy without its stamp and the old one gone.
    fs.writeFileSync(stamp, `${JSON.stringify({ version, archive: want, tree: true, files: tree(stage).files } satisfies Stamp)}\n`);
    const discard = () => {
      for (const p of [stage, stamp]) {
        try {
          rmInside(tools, p);
        } catch {
          // left for the next run's tidy
        }
      }
      return undefined;
    };
    if (fs.existsSync(dir)) {
      old = path.join(tools, `${NAME}.old-${run}`);
      const aside = old;
      // Each try asks first whether a build runs from it: one may start while a held folder is waited for.
      for (let i = 0; ; i++) {
        if (busy()) {
          old = undefined;
          return discard();
        }
        try {
          fs.renameSync(dir, aside);
          break;
        } catch (e) {
          if (i < 5) {
            await new Promise((res) => setTimeout(res, (d.retryMs ?? 1000) * (i + 1)));
            continue;
          }
          old = undefined;
          d.say(`${LABEL}: the rust at ${dir} is in use (${(e as NodeJS.ErrnoException).code}); it stays until the next rollout.`);
          return discard();
        }
      }
      // One that started between the question and the rename gets its toolchain back at once.
      const started = runningIn(aside);
      if (started) {
        await renameHeld(aside, dir, d.retryMs);
        old = undefined;
        d.say(`${LABEL}: ${started} started from the rust at ${dir} as it was put aside; it is back and stays until the next rollout (w11165).`);
        return discard();
      }
    }
    await renameHeld(stage, dir, d.retryMs, old ? 3 : 6);
    swapped = true;
    await renameHeld(stamp, stampFile, d.retryMs);
    // w9567 (as w8273 in agentUvGh.ts): the new copy is in place and stamped. On Windows a running cargo.exe or rustc.exe
    // from the copy put aside lets its folder be renamed but not its binary removed (EPERM), so a removal that fails here
    // is no failure of the install: the copy stays aside, and tidyLeftovers removes it on a later run once nothing holds it.
    if (old) {
      try {
        rmInside(tools, old);
      } catch (e) {
        d.say(`${LABEL}: the copy put aside at ${old} is still held (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); a later run removes it once nothing holds it.`);
      }
    }
    d.say(`${LABEL}: rustup ${PINNED_RUSTUP.version} with Rust ${version} placed at ${dir} (on no PATH; the baseline reports its rustc and cargo, w7004).`);
    return { dir, status: 'installed' };
  } catch (e) {
    // Nothing here may throw (as ensureAgentUv): what cannot be removed stays for tidyLeftovers.
    const remove = (p: string) => {
      try {
        rmInside(tools, p);
      } catch {
        // left for the next run's tidy
      }
    };
    // The copy put aside comes back when the new one did not get its place or its stamp: a machine keeps the tool it had, with
    // the stamp it had. Only a new copy a build already runs from stays, and the next run replaces it.
    if (old) {
      try {
        if (swapped && !runningIn(dir)) await renameHeld(dir, stage, d.retryMs);
        if (!fs.existsSync(dir)) await renameHeld(old, dir, d.retryMs);
      } catch {
        // left aside: a later run puts it back when none is there. Until then the new copy, checked but unstamped, serves.
        try {
          if (swapped && !fs.existsSync(dir)) await renameHeld(stage, dir, d.retryMs);
        } catch {
          // neither can take the place: the next run places one
        }
      }
    }
    remove(stage);
    remove(stamp);
    d.say(`WARNING: ${LABEL}: could not put rustup ${PINNED_RUSTUP.version} with Rust ${version} at ${dir}: ${(e as Error).message}`);
    return undefined;
  }
}

/**
 * Whether the rust at `<root>\tools\rust` is the pinned one right now, for the baseline probe to run its rustc and cargo: the
 * stamp check `ensureAgentRust` starts from (agentUvGh.ts stamped, with the digest it would compute; `arch` is process.arch by
 * default), and no more: not the label check, which runs `icacls`. Hashes every file of the copy (about 600 MB), so the daemon
 * asks at most once a minute (machine/daemon.ts pinnedRustDecision). Never throws.
 */
export function pinnedRustReady(root: string, arch: string = process.arch): { ok: boolean; why: string } {
  const target = targetOf('win32', arch);
  const asset = PINNED_RUSTUP.assets[target];
  if (!asset) return { ok: false, why: `no pinned rustup ${PINNED_RUSTUP.version} build for ${target}` };
  try {
    return stamped({ exes: exesOf(target), pin: { version: PINNED_RUST.toolchain } }, agentRustDir(root), agentRustStamp(root), asset.sha256);
  } catch (e) {
    return { ok: false, why: `its stamp could not be checked (${(e as Error).message})` };
  }
}
