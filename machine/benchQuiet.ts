// w7737: an exclusive timing turn holds other agents' build tools back.
//
// An exclusive bench turn already closes editors, asks players to quit, ends batch Unity (benchTurn.ts) and pauses idle CI
// runner listeners (benchRunners.ts). Nothing held back the Rust tool chain other agents run themselves: during w7664's
// turn on LothDesktop (ticket t00001293, 2026-12-02 14:35:53-14:38:09Z) other sessions ran cargo fmt, clippy and tests, a
// cargo build.sh and a release ffu-server beside the timing (w7719). A guard on commands cannot catch them (a build inside
// `bash build.sh` passes any guard), so this looks at the processes themselves.
//
// While a timed exclusive ticket is granted here, it lists the build tools (cargo, rustc, clippy-driver, rustdoc, rustfmt,
// the linkers, build scripts, every ffu* binary) that another agent session started: FF_SESSION_ID set and not the holder's.
// It never picks:
// - the holder's own session, or anything below the holder's process (ownerPid);
// - a process with no FF session (a person's own work), or one started for a person (FF_FOR_PERSON);
// - a CI job's process (below a Runner.Worker on every OS; also GITHUB_ACTIONS / RUNNER_TRACKING_ID, read on Windows only):
//   runners have their own pause;
// - the daemon's timed run (FF_TIMED_RUN) or a Unity MCP server (FF_UNITY_MCP);
// - the agent host, claude, node, the daemon, Unity, shells, python or git, whose names are not build tools;
// - ffu-mcp and ffu-slot, an agent's own tool bridge and slot tool.
//
// Stage 1 (this file, daemon.json benchQuiet "warn", the default) only logs what it would suspend, once per change of the
// set, so a person sees on the busy machines what enforcing would hold (lothsahn's lockout rule: warn-only first, enforce
// in a separate change after their go).

import path from 'node:path';
import { descendsFrom } from './benchTurn.ts';
import { runnerCensus } from './benchRunners.ts';
import type { ProcEnv } from './leftovers.ts';
import type { Proc } from './unity.ts';

export type BenchQuietMode = 'off' | 'warn';

/** The build tools an exclusive turn holds back, by image name (no extension, lower case). */
export const BUILD_TOOL_RE = /^(cargo|cargo-clippy|cargo-fmt|rustc|clippy-driver|rustdoc|rustfmt|link|lld|ld|ld\.lld|ld64\.lld|rust-lld|lld-link|cc|build-script-[\w-]+|ffu[\w-]*)$/;
/** ffu* binaries that are an agent's own tooling, not a build or a run. */
export const NEVER_IMAGES = new Set(['ffu-mcp', 'ffu-slot']);

/** The program a process runs, lower case and without .exe: Windows' image name, else the first word of its command line. */
export function imageOf(p: Pick<Proc, 'cmd' | 'name'>): string {
  let first = p.name;
  if (!first) {
    const cmd = p.cmd.trim();
    first = cmd.startsWith('"') ? cmd.slice(1, cmd.indexOf('"', 1) > 0 ? cmd.indexOf('"', 1) : undefined) : cmd.split(/\s+/)[0] ?? '';
  }
  return path.basename(first.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
}

export const isBuildTool = (p: Pick<Proc, 'cmd' | 'name'>) => {
  const img = imageOf(p);
  return BUILD_TOOL_RE.test(img) && !NEVER_IMAGES.has(img);
};

export interface QuietHolder {
  ticket: string;
  session?: string;
  ownerPid?: number;
}

export interface QuietPick {
  pid: number;
  image: string;
  session: string;
}

/** The build-tool processes `tick` would hold under holder `h`: other agent sessions' only (see the file's head). */
/**
 * The build tools whose environment is worth reading: neither below the holder's process nor below a CI job (w7749 F1: a
 * turn whose only build tools are the holder's own reads no environment).
 */
export function quietCandidates(procs: Proc[], h: QuietHolder): Proc[] {
  const jobs = runnerCensus(procs).workers.map((w) => w.pid);
  return procs.filter((p) => isBuildTool(p) && !descendsFrom(p.pid, h.ownerPid, procs) && !jobs.some((w) => descendsFrom(p.pid, w, procs)));
}

export function quietPicks(procs: Proc[], envs: Map<number, ProcEnv>, h: QuietHolder): QuietPick[] {
  const out: QuietPick[] = [];
  for (const p of quietCandidates(procs, h)) {
    const e = envs.get(p.pid);
    if (!e?.session || e.person || e.ci || e.run || e.mcp) continue;
    if (h.session && e.session === h.session) continue;
    out.push({ pid: p.pid, image: imageOf(p), session: e.session });
  }
  return out.sort((a, b) => a.pid - b.pid);
}

export interface BenchQuietDeps {
  mode: BenchQuietMode;
  /** The granted exclusive timing ticket here, if any (daemon.timedHolderHere: a person's play hold is no timing). */
  holder(): QuietHolder | undefined;
  procs(): Promise<Proc[]>;
  /** FF_SESSION_ID and the other FF variables of these pids, with the CI flag (leftovers.ts readEnvs). */
  envOf(pids: number[]): Promise<Map<number, ProcEnv>>;
  log(line: string): void;
}

export class BenchQuiet {
  private said = '';
  private busy = false;
  /** w7749 F1: environments read this ticket, by pid and command line (a process's environment does not change). */
  private envs = new Map<string, ProcEnv | null>();
  private envTicket = '';
  private readonly d: BenchQuietDeps;
  constructor(d: BenchQuietDeps) {
    this.d = d;
  }

  async tick(): Promise<void> {
    if (this.d.mode === 'off' || this.busy) return;
    const h = this.d.holder();
    if (!h) {
      this.said = '';
      this.envs.clear();
      this.envTicket = '';
      return;
    }
    this.busy = true;
    try {
      const procs = await this.d.procs();
      if (this.envTicket !== h.ticket) {
        this.envTicket = h.ticket;
        this.envs.clear();
      }
      const cands = quietCandidates(procs, h);
      const keyOf = (p: Proc) => `${p.pid} ${p.cmd}`;
      const unread = cands.filter((p) => !this.envs.has(keyOf(p)));
      if (unread.length) {
        const got = await this.d.envOf(unread.map((p) => p.pid));
        for (const p of unread) this.envs.set(keyOf(p), got.get(p.pid) ?? null);
      }
      const live = new Set(cands.map(keyOf));
      for (const k of this.envs.keys()) if (!live.has(k)) this.envs.delete(k);
      const envs = new Map<number, ProcEnv>();
      for (const p of cands) {
        const e = this.envs.get(keyOf(p));
        if (e) envs.set(p.pid, e);
      }
      const picks = cands.length ? quietPicks(procs, envs, h) : [];
      const key = `${h.ticket}:${picks.map((p) => p.pid).join(',')}`;
      if (key === this.said) return;
      const first = !this.said.startsWith(`${h.ticket}:`);
      this.said = key;
      if (!picks.length) {
        if (!first) this.d.log(`bench quiet: ${h.ticket}: no other session's build tool runs now (warn-only, w7737)`);
        return;
      }
      const list = picks.map((p) => `${p.image} ${p.pid} (session ${p.session.slice(0, 8)})`).join(', ');
      this.d.log(`bench quiet: ${h.ticket}: would suspend ${picks.length} build tool process(es) of other sessions (warn-only, w7737): ${list}`);
    } catch (e) {
      this.d.log(`bench quiet: ${h.ticket}: reading the processes failed: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }
}
