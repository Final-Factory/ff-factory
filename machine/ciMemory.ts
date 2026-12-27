// w10817: a running CI job comes first for memory too, on a machine whose CI shares little RAM with workers' builds.
//
// biscuit, 2026-12-23: `ci first` (ciFirst.ts) gives a CI job the CPU and the disk before the workers, but nothing gave it
// the memory. A bench ticket ended at 23:22:57Z and three sessions' paused builds went on; 11 s later ffu's build gate
// admitted main's `check (Linux)` with 16 jobs at 15.4 GB available; at 23:32:31Z 3.5 GB was left and at 23:34:17Z the
// kernel killed a 3.6 GB compile. Slot builds do not go through that gate, so the daemon holds them: while a CI job runs
// and little memory is left, this stands in as BenchQuiet's holder, which pauses the other sessions' compiles with all its
// safeguards (the 15-minute cap, quiet.json, resume on a daemon's stop).
//
// w10898: that alone paused every build at once and let every build go on at once. On 2026-12-24 the paused compiles held
// 6.4 to 10 GB themselves, which kept biscuit below the 12 GB they waited for, so they stood still about two thirds of the
// time and CI's own tests waited beside them. So while a CI job runs, builds queue: one goes on only when there is memory for
// it beside the CI job and the builds already running, the oldest first, and the rest are held before they grow.

import fs from 'node:fs';
import path from 'node:path';

import { writeFresh } from '../server/fsLink.ts';
import { ciMemoryDefaultOf, ciMemoryMarks, type CiMemorySettings } from '../shared/ciMemorySetting.ts';
import type { QuietBuild, QuietHolder } from './benchQuiet.ts';
import { PAUSE_CAP_MS } from './benchQuiet.ts';

/** The marks as the portal last sent them (machine_settings ciMemoryGB, shared/ciMemorySetting.ts); beside ffu-slot-count.json. */
export const ciMemoryFile = (root: string) => path.join(root, 'ci-memory.json');

/** Keep the marks for a restarted daemon too. Throws when it cannot. */
export function writeCiMemory(root: string, marks: string): void {
  writeFresh(ciMemoryFile(root), `${JSON.stringify({ marks })}\n`, true);
}

/** The marks this computer uses: the kept ones, else its default. "8/12" or "off". */
export function liveCiMemory(root: string | undefined, id: string): string {
  try {
    const { marks } = JSON.parse(fs.readFileSync(ciMemoryFile(root!), 'utf8')) as { marks?: unknown };
    if (ciMemoryMarks(marks) !== undefined) return marks as string;
  } catch {
    // none kept yet, or a broken one
  }
  return ciMemoryDefaultOf(id);
}

/** Compiles and links only: a live ffu server, a client or a running test keeps going. */
export const COMPILE_TOOL_RE = /^(cargo|cargo-clippy|rustc|clippy-driver|rustdoc|link|lld|ld|ld\.lld|ld64\.lld|rust-lld|lld-link|cc)$/;

const GB = 1024 ** 3;

/**
 * w11439: the free memory figure CiMemory queues worker builds against. On Windows, allocation failures happen at the
 * commit ceiling (CommitLimit), not physical RAM (os.freemem), so use free commit charge when available (matching
 * ffu's build_gate.py); fall back to mem.availGB off Windows or when the commit read is unavailable.
 */
export function ciMemoryAvailGB(
  platform: NodeJS.Platform,
  mem: { availGB: number } | undefined,
  commit: { committedBytes: number; limitBytes: number } | undefined,
): number | undefined {
  if (platform === 'win32' && commit && commit.limitBytes > 0) {
    return Math.max(0, (commit.limitBytes - commit.committedBytes) / GB);
  }
  return mem?.availGB;
}

export interface CiMemoryDeps {
  /** The marks now, or none (off): read at every look, so a change holds at once. */
  settings: () => CiMemorySettings | null | undefined;
  /** CI jobs running here; undefined: not known, which pauses nothing. */
  ciJobs: () => number | undefined;
  availGB: () => number | undefined;
  now: () => number;
}

/** A build that already holds most of its room still needs this much to go on (GB): its next crate, or a link. */
export const RESUME_ROOM_GB = 2;
/** A session keeps its place this long with no cargo running: `cargo clippy; cargo test` is one build, not two. */
export const PLACE_KEPT_MS = 60_000;

interface Place {
  running: boolean;
  /** When it was last made to wait; unset while it runs. */
  waitsSince?: number;
  /** What it may grow to (GB): the room it was let go with, kept for it until it holds it. Unset, one build's room. */
  upTo?: number;
  /** It waited out the cap and went without room; one such build at a time. */
  overdue?: boolean;
  /** When it last ran a compiler. */
  seenAt: number;
}

const gb = (n: number) => `${Math.max(0, n).toFixed(1)} GB`;

/** BenchQuiet's holder while a CI job runs: which sessions' builds may compile beside it, in the order they came. */
export class CiMemory {
  private readonly d: CiMemoryDeps;
  private ticket?: string;
  /** By session, in the order their builds were first seen: the queue. */
  private places = new Map<string, Place>();
  /** Whether a look was taken since a CI job began: what already compiled then goes on (nothing running is interrupted). */
  private looked = false;
  /** This ticket held a build (so a later quiet moment ends it, and with it the cap's marks). */
  private held = false;
  private holding = false;

  constructor(d: CiMemoryDeps) {
    this.d = d;
  }

  holder(): QuietHolder | undefined {
    const s = this.d.settings();
    const avail = s && this.d.ciJobs() ? this.d.availGB() : undefined;
    if (!s || avail === undefined) {
      this.ticket = undefined;
      this.held = this.holding = false;
      // jobs or memory not known for a moment keeps the queue: nobody in it becomes a build that was here first
      if (!s || this.d.ciJobs() === 0) {
        this.places.clear();
        this.looked = false;
      }
      return undefined;
    }
    if (this.held && !this.holding && avail >= s.resumeAtAvailGB) this.ticket = undefined;
    if (!this.ticket) {
      this.ticket = `ci-memory-${new Date(this.d.now()).toISOString().slice(11, 19)}Z`;
      this.held = false;
    }
    return {
      ticket: this.ticket,
      only: COMPILE_TOOL_RE,
      why: 'a CI job runs and there is no memory for them beside it',
      over: 'the CI job ended',
      fresh: avail >= s.resumeAtAvailGB,
      hold: (builds) => this.hold(builds, s, avail),
    };
  }

  /** The sessions that wait now, each with its reason in plain words. */
  private hold(builds: QuietBuild[], s: CiMemorySettings, avail: number): Map<string, string> {
    const t = this.d.now();
    const live = new Map(builds.map((b) => [b.session, b]));
    for (const [id, p] of this.places) if (!live.get(id)?.compiling && t - p.seenAt >= PLACE_KEPT_MS) this.places.delete(id);
    for (const b of builds) {
      const p = this.places.get(b.session);
      if (p) p.seenAt = b.compiling ? t : p.seenAt;
      // a cargo that has started no compiler yet holds little, and may hold cargo's package lock, which CI's cargo needs too
      else if (b.compiling) this.places.set(b.session, { running: !this.looked, seenAt: t, ...(this.looked ? { waitsSince: t } : {}) });
    }
    this.looked = true;

    const oneBuild = s.resumeAtAvailGB - s.pauseBelowAvailGB;
    const needOf = (b: QuietBuild) => Math.max(RESUME_ROOM_GB, oneBuild - b.heldGB);
    const short = avail < s.pauseBelowAvailGB;
    const compiling = [...this.places].flatMap(([id, place]) => (live.get(id)?.compiling ? [{ b: live.get(id)!, place }] : []));
    if (short) {
      for (const place of this.places.values()) place.running = place.overdue = false;
      for (const { place } of compiling) place.waitsSince ??= t;
    } else {
      // what the running builds may still take is spoken for
      let room = avail - s.pauseBelowAvailGB;
      for (const { b, place } of compiling) if (place.running) room -= Math.max(0, (place.upTo ?? oneBuild) - b.heldGB);
      let open = true;
      let overdue = compiling.some(({ place }) => place.running && place.overdue);
      for (const { b, place } of compiling) {
        if (place.running) continue;
        const need = needOf(b);
        // strictly in order, so a small build never passes a large one for ever; one that waited out the cap goes regardless,
        // but alone: several without room would take what the CI job is about to need
        const served = !overdue && place.waitsSince !== undefined && t - place.waitsSince >= PAUSE_CAP_MS;
        const fits = open && room >= need;
        if (!fits && !served) {
          open = false;
          place.waitsSince ??= t;
          continue;
        }
        place.running = true;
        place.waitsSince = undefined;
        place.upTo = b.heldGB + need;
        place.overdue = !fits;
        overdue ||= !fits;
        room -= need;
      }
    }

    // its number counts what comes first: the running builds' growth, and the builds ahead in line
    let mark = s.pauseBelowAvailGB;
    for (const { b, place } of compiling) if (place.running) mark += Math.max(0, (place.upTo ?? oneBuild) - b.heldGB);
    const out = new Map<string, string>();
    for (const { b, place } of compiling) {
      if (place.running) continue;
      mark += needOf(b);
      const ahead = out.size ? `, ${out.size} build${out.size > 1 ? 's' : ''} ahead of it` : ', next in line';
      out.set(b.session, `waits for memory beside a CI job (${gb(avail)} free, it starts when ${gb(mark)} is there${ahead})`);
    }
    this.holding = out.size > 0;
    this.held ||= this.holding;
    return out;
  }
}
