/**
 * 10-minute machine usage-stats history (w9691): shared schema, sanitization, and compact log-line formatter.
 *
 * Stored both locally on each machine (`<appDir>/logs/usage-history.jsonl`, readable by Low-integrity sandbox workers)
 * and in the portal's data folder (`<dataDir>/usage-history/<machine>/usage-history.jsonl`) so orchestrators and
 * workers can correlate machine load with GitHub Actions job timestamps.
 */

export const USAGE_HISTORY_FILE = 'usage-history.jsonl';
export const USAGE_HISTORY_EVERY_MS = 10 * 60_000;
export const USAGE_HISTORY_KEEP_DAYS = 14;
/** 4 MB active file + up to 4 MB `.1` backup keeps ~14 days of 10-min samples (~2,016 rows) within a few MB per machine. */
export const USAGE_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
export const USAGE_HISTORY_CMD_MAX = 120;
export const USAGE_HISTORY_TOP_N = 5;

export interface UsageDisk {
  drive: string;
  totalBytes?: number;
  freeBytes?: number;
  readBps?: number;
  writeBps?: number;
  busyPct?: number;
  /** w11756: time with no request outstanding, and the requests waiting at the sample (Windows only). */
  idlePct?: number;
  queue?: number;
}

export interface UsageThermal {
  zone: string;
  tempC?: number;
  passivePct?: number;
  throttle?: number;
  speedLimitPct?: number;
}

export interface UsageProc {
  pid: number;
  name: string;
  cpuPct: number;
  rssMiB: number;
  cmd: string;
}

/** w11756: what one process read and wrote per second in the 2 s after the disks were read (Windows only). Files, cached or not, and pipes. */
export interface UsageProcIo {
  pid: number;
  name: string;
  readBps: number;
  writeBps: number;
  readsPerSec: number;
  writesPerSec: number;
}

export interface UsageRunner {
  name: string;
  pid: number;
  parked?: boolean;
  jobId?: string;
  jobName?: string;
}

export interface UsageGpu {
  name: string;
  utilPct: number;
  memUsedMiB: number;
  memTotalMiB: number;
  unified?: boolean;
}

export interface UsageAgents {
  active: number;
  midTurn: number;
  sessions?: string[];
}

export interface UsageUnity {
  used: number;
  limit: number;
  interactive: number;
  batch: number;
  starting: number;
  outside: number;
  players: number;
}

/** w9235: what the machine daemon itself cost since the sample before (machine/daemonMeter.ts). */
export interface UsageDaemon {
  secs: number;
  /** All its threads, in percent of one core; the programs it starts are not in it. */
  cpuPct: number;
  readsPerSec: number;
  writesPerSec: number;
  /** I/O operations that are neither read nor write, such as opening or asking about a file (Windows only). */
  otherPerSec?: number;
  /** Programs it started, and the names it started most. */
  started: number;
  top?: { name: string; count: number }[];
  /** w10912: the Windows process listings (WMI) it ran, and the code that asked for most of them. */
  listings?: number;
  listedBy?: { name: string; count: number }[];
  /** How long its main loop was busy, in percent of the time, and the functions that kept it busy; other threads are not in it. */
  loop?: { busyPct: number; by: { name: string; pct: number }[] };
  /** The computer was paused for the whole window, or only by its end. */
  paused?: 'whole' | 'part';
}

export interface UsageSample {
  at: string;
  /** w11514: why nothing was measured at this time (a timed turn holds the machine): the numbers are then 0 and mean nothing. */
  skipped?: string;
  cpuPct: number;
  loadAvg?: [number, number, number];
  memTotalBytes: number;
  memUsedBytes: number;
  memFreeBytes: number;
  memPressure?: 'normal' | 'warn' | 'critical';
  commitUsedBytes?: number;
  commitLimitBytes?: number;
  gpu?: UsageGpu;
  disks?: UsageDisk[];
  thermal?: UsageThermal[];
  topCpu?: UsageProc[];
  topRam?: UsageProc[];
  topIo?: UsageProcIo[];
  runners?: UsageRunner[];
  agents?: UsageAgents;
  unity?: UsageUnity;
  daemon?: UsageDaemon;
  /** Visible Windows Terminal windows (`CASCADIA_HOSTING_WINDOW_CLASS`, w9686). */
  visibleTerminals?: number;
  /** Visible classic Windows console windows (`ConsoleWindowClass`). */
  visibleConsoles?: number;
  /** Total `OpenConsole.exe` processes on Windows (w11317). */
  openConsoleProcs?: number;
  /** Total `conhost.exe` processes on Windows (w11317). */
  conhostProcs?: number;
}

const cleanStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : undefined;
};

const fin = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  if (v < min || v > max) return undefined;
  return v;
};

const int = (v: unknown, min = 0, max = 1_000_000_000): number | undefined => {
  const n = fin(v, min, max);
  return n !== undefined ? Math.round(n) : undefined;
};

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function sanitizeDisk(raw: unknown): UsageDisk | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const drive = cleanStr(o.drive, 64);
  if (!drive) return undefined;
  const totalBytes = fin(o.totalBytes, 0);
  const freeBytes = fin(o.freeBytes, 0);
  const readBps = fin(o.readBps, 0);
  const writeBps = fin(o.writeBps, 0);
  const busyPct = fin(o.busyPct, 0, 1000);
  const idlePct = fin(o.idlePct, 0, 1000);
  const queue = int(o.queue, 0);
  return {
    drive,
    ...(totalBytes !== undefined ? { totalBytes: Math.round(totalBytes) } : {}),
    ...(freeBytes !== undefined ? { freeBytes: Math.round(freeBytes) } : {}),
    ...(readBps !== undefined ? { readBps: Math.round(readBps) } : {}),
    ...(writeBps !== undefined ? { writeBps: Math.round(writeBps) } : {}),
    ...(busyPct !== undefined ? { busyPct: Math.min(100, round1(busyPct)) } : {}),
    ...(idlePct !== undefined ? { idlePct: Math.min(100, round1(idlePct)) } : {}),
    ...(queue !== undefined ? { queue } : {}),
  };
}

function sanitizeThermal(raw: unknown): UsageThermal | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const zone = cleanStr(o.zone, 48);
  if (!zone) return undefined;
  const tempC = fin(o.tempC, -50, 200);
  const passivePct = fin(o.passivePct, 0, 100);
  const throttle = fin(o.throttle, 0);
  const speedLimitPct = fin(o.speedLimitPct, 0, 100);
  if (tempC === undefined && passivePct === undefined && throttle === undefined && speedLimitPct === undefined) return undefined;
  return {
    zone,
    ...(tempC !== undefined ? { tempC: round1(tempC) } : {}),
    ...(passivePct !== undefined ? { passivePct: round1(passivePct) } : {}),
    ...(throttle !== undefined ? { throttle: Math.round(throttle) } : {}),
    ...(speedLimitPct !== undefined ? { speedLimitPct: Math.round(speedLimitPct) } : {}),
  };
}

function sanitizeProc(raw: unknown): UsageProc | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const pid = int(o.pid, 0, 10_000_000);
  const name = cleanStr(o.name, 48);
  const cpuPct = fin(o.cpuPct, 0, 100_000);
  const rssMiB = fin(o.rssMiB, 0, 10_000_000);
  if (pid === undefined || !name || cpuPct === undefined || rssMiB === undefined) return undefined;
  const cmd = cleanStr(o.cmd, USAGE_HISTORY_CMD_MAX) ?? name;
  return { pid, name, cpuPct: round1(cpuPct), rssMiB: Math.round(rssMiB), cmd };
}

function sanitizeProcIo(raw: unknown): UsageProcIo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const pid = int(o.pid, 1, 10_000_000);
  const name = cleanStr(o.name, 48);
  const [readBps, writeBps, readsPerSec, writesPerSec] = [o.readBps, o.writeBps, o.readsPerSec, o.writesPerSec].map((v) => fin(v, 0));
  if (pid === undefined || !name || readBps === undefined || writeBps === undefined || readsPerSec === undefined || writesPerSec === undefined) return undefined;
  return { pid, name, readBps: Math.round(readBps), writeBps: Math.round(writeBps), readsPerSec: Math.round(readsPerSec), writesPerSec: Math.round(writesPerSec) };
}

function sanitizeRunner(raw: unknown): UsageRunner | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const name = cleanStr(o.name, 64);
  const pid = int(o.pid, 1, 10_000_000);
  if (!name || pid === undefined) return undefined;
  const jobId = cleanStr(o.jobId, 64);
  const jobName = cleanStr(o.jobName, 80);
  return {
    name,
    pid,
    ...(o.parked ? { parked: true } : {}),
    ...(jobId ? { jobId } : {}),
    ...(jobName ? { jobName } : {}),
  };
}

function sanitizeDaemon(raw: unknown): UsageDaemon | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const secs = int(o.secs, 1);
  const cpuPct = fin(o.cpuPct, 0, 100_000);
  const readsPerSec = fin(o.readsPerSec, 0);
  const writesPerSec = fin(o.writesPerSec, 0);
  const otherPerSec = fin(o.otherPerSec, 0);
  const started = int(o.started, 0);
  if (secs === undefined || cpuPct === undefined || readsPerSec === undefined || writesPerSec === undefined || started === undefined) return undefined;
  const tally = (raw: unknown) => (Array.isArray(raw) ? raw : []).slice(0, USAGE_HISTORY_TOP_N).flatMap((t) => {
    const name = cleanStr(t?.name, 48);
    const count = int(t?.count, 1);
    return name && count !== undefined ? [{ name, count }] : [];
  });
  const top = tally(o.top);
  const listings = int(o.listings, 1);
  const listedBy = tally(o.listedBy);
  const rawLoop = (o.loop && typeof o.loop === 'object' ? o.loop : {}) as Record<string, unknown>;
  const busyPct = fin(rawLoop.busyPct, 0, 1000);
  const by = (Array.isArray(rawLoop.by) ? rawLoop.by : []).slice(0, USAGE_HISTORY_TOP_N).flatMap((t) => {
    const name = cleanStr(t?.name, 96);
    const pct = fin(t?.pct, 0, 1000);
    return name && pct !== undefined ? [{ name, pct: round1(pct) }] : [];
  });
  return {
    secs,
    cpuPct: round1(cpuPct),
    readsPerSec: round1(readsPerSec),
    writesPerSec: round1(writesPerSec),
    ...(otherPerSec !== undefined ? { otherPerSec: round1(otherPerSec) } : {}),
    started,
    ...(top.length ? { top } : {}),
    ...(listings !== undefined ? { listings, ...(listedBy.length ? { listedBy } : {}) } : {}),
    ...(busyPct !== undefined ? { loop: { busyPct: round1(busyPct), by } } : {}),
    ...(o.paused === 'whole' || o.paused === 'part' ? { paused: o.paused } : {}),
  };
}

/** w11514: the line a sampling time leaves when it measures nothing, so a gap in the history says why. */
export const skippedUsageSample = (at: string, skipped: string): UsageSample => ({ at, skipped, cpuPct: 0, memTotalBytes: 0, memUsedBytes: 0, memFreeBytes: 0 });

/** Validate and bound a usage sample from a daemon or JSONL file; returns undefined on malformed input. */
export function sanitizeUsageSample(raw: unknown): UsageSample | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.at !== 'string' || Number.isNaN(Date.parse(o.at))) return undefined;
  const skipped = cleanStr(o.skipped, 200);
  if (skipped) return skippedUsageSample(new Date(Date.parse(o.at)).toISOString(), skipped);
  const cpuPct = fin(o.cpuPct, 0, 100);
  const memTotalBytes = fin(o.memTotalBytes, 0);
  const memUsedBytes = fin(o.memUsedBytes, 0);
  const memFreeBytes = fin(o.memFreeBytes, 0);
  if (cpuPct === undefined || memTotalBytes === undefined || memUsedBytes === undefined || memFreeBytes === undefined) return undefined;

  let loadAvg: [number, number, number] | undefined;
  if (Array.isArray(o.loadAvg) && o.loadAvg.length === 3 && o.loadAvg.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < 10_000)) {
    loadAvg = [round2(o.loadAvg[0]), round2(o.loadAvg[1]), round2(o.loadAvg[2])];
  }

  const memPressure = o.memPressure === 'normal' || o.memPressure === 'warn' || o.memPressure === 'critical' ? o.memPressure : undefined;
  const commitUsedBytes = fin(o.commitUsedBytes, 0);
  const commitLimitBytes = fin(o.commitLimitBytes, 0);

  let gpu: UsageGpu | undefined;
  if (o.gpu && typeof o.gpu === 'object') {
    const g = o.gpu as Record<string, unknown>;
    const name = cleanStr(g.name, 64);
    const utilPct = fin(g.utilPct, 0, 100);
    const memUsedMiB = fin(g.memUsedMiB, 0, 10_000_000);
    const memTotalMiB = fin(g.memTotalMiB, 0, 10_000_000);
    if (name && utilPct !== undefined && memUsedMiB !== undefined && memTotalMiB !== undefined) {
      gpu = { name, utilPct: Math.round(utilPct), memUsedMiB: Math.round(memUsedMiB), memTotalMiB: Math.round(memTotalMiB), ...(g.unified ? { unified: true } : {}) };
    }
  }

  const disks = Array.isArray(o.disks) ? o.disks.map(sanitizeDisk).filter((x): x is UsageDisk => !!x).slice(0, 16) : undefined;
  const thermal = Array.isArray(o.thermal) ? o.thermal.map(sanitizeThermal).filter((x): x is UsageThermal => !!x).slice(0, 12) : undefined;
  const topCpu = Array.isArray(o.topCpu) ? o.topCpu.map(sanitizeProc).filter((x): x is UsageProc => !!x).slice(0, USAGE_HISTORY_TOP_N) : undefined;
  const topRam = Array.isArray(o.topRam) ? o.topRam.map(sanitizeProc).filter((x): x is UsageProc => !!x).slice(0, USAGE_HISTORY_TOP_N) : undefined;
  const topIo = Array.isArray(o.topIo) ? o.topIo.map(sanitizeProcIo).filter((x): x is UsageProcIo => !!x).slice(0, USAGE_HISTORY_TOP_N) : undefined;
  const runners = Array.isArray(o.runners) ? o.runners.map(sanitizeRunner).filter((x): x is UsageRunner => !!x).slice(0, 16) : undefined;

  let agents: UsageAgents | undefined;
  if (o.agents && typeof o.agents === 'object') {
    const a = o.agents as Record<string, unknown>;
    const active = int(a.active, 0, 10_000);
    const midTurn = int(a.midTurn, 0, 10_000);
    if (active !== undefined && midTurn !== undefined) {
      const sessions = Array.isArray(a.sessions) ? a.sessions.map((s) => cleanStr(s, 48)).filter((x): x is string => !!x).slice(0, 24) : undefined;
      agents = { active, midTurn, ...(sessions?.length ? { sessions } : {}) };
    }
  }

  let unity: UsageUnity | undefined;
  if (o.unity && typeof o.unity === 'object') {
    const u = o.unity as Record<string, unknown>;
    const used = int(u.used, 0, 1000);
    const limit = int(u.limit, 0, 1000);
    if (used !== undefined && limit !== undefined) {
      unity = {
        used,
        limit,
        interactive: int(u.interactive, 0, 1000) ?? 0,
        batch: int(u.batch, 0, 1000) ?? 0,
        starting: int(u.starting, 0, 1000) ?? 0,
        outside: int(u.outside, 0, 1000) ?? 0,
        players: int(u.players, 0, 1000) ?? 0,
      };
    }
  }

  const daemon = sanitizeDaemon(o.daemon);
  const visibleTerminals = int(o.visibleTerminals, 0, 10_000);
  const visibleConsoles = int(o.visibleConsoles, 0, 10_000);
  const openConsoleProcs = int(o.openConsoleProcs, 0, 100_000);
  const conhostProcs = int(o.conhostProcs, 0, 100_000);

  return {
    at: new Date(Date.parse(o.at)).toISOString(),
    cpuPct: Math.round(cpuPct),
    ...(loadAvg ? { loadAvg } : {}),
    memTotalBytes: Math.round(memTotalBytes),
    memUsedBytes: Math.round(memUsedBytes),
    memFreeBytes: Math.round(memFreeBytes),
    ...(memPressure ? { memPressure } : {}),
    ...(commitUsedBytes !== undefined && commitLimitBytes !== undefined ? { commitUsedBytes: Math.round(commitUsedBytes), commitLimitBytes: Math.round(commitLimitBytes) } : {}),
    ...(gpu ? { gpu } : {}),
    ...(disks?.length ? { disks } : {}),
    ...(thermal?.length ? { thermal } : {}),
    ...(topCpu?.length ? { topCpu } : {}),
    ...(topRam?.length ? { topRam } : {}),
    ...(topIo?.length ? { topIo } : {}),
    ...(runners?.length ? { runners } : {}),
    ...(agents ? { agents } : {}),
    ...(unity ? { unity } : {}),
    ...(daemon ? { daemon } : {}),
    ...(visibleTerminals !== undefined ? { visibleTerminals } : {}),
    ...(visibleConsoles !== undefined ? { visibleConsoles } : {}),
    ...(openConsoleProcs !== undefined ? { openConsoleProcs } : {}),
    ...(conhostProcs !== undefined ? { conhostProcs } : {}),
  };
}

const fmtGiB = (b: number) => `${(b / 2 ** 30).toFixed(1)}G`;
const fmtMiBs = (bps: number) => `${(bps / 2 ** 20).toFixed(1)}M/s`;

/** Format one usage sample as a compact, readable single line for portal_logs and system_status. */
export function formatUsageSampleLine(machine: string, s: UsageSample): string {
  if (s.skipped) return `${s.at.replace(/\.\d{3}Z$/, 'Z')} ${machine}: not sampled: ${s.skipped}`;
  const parts: string[] = [
    `CPU ${s.cpuPct}%${s.loadAvg ? ` (load ${s.loadAvg.join('/')})` : ''}`,
    `RAM ${fmtGiB(s.memUsedBytes)}/${fmtGiB(s.memTotalBytes)} (${fmtGiB(s.memFreeBytes)} free${s.memPressure ? `, ${s.memPressure}` : ''})`,
  ];
  if (s.commitUsedBytes !== undefined && s.commitLimitBytes !== undefined) {
    parts.push(`commit ${fmtGiB(s.commitUsedBytes)}/${fmtGiB(s.commitLimitBytes)}`);
  }
  if (s.gpu) {
    parts.push(
      s.gpu.unified
        ? `GPU ${s.gpu.utilPct}% ${(s.gpu.memUsedMiB / 1024).toFixed(1)}G`
        : `GPU ${s.gpu.utilPct}% ${s.gpu.memUsedMiB}/${s.gpu.memTotalMiB}MiB`,
    );
  }
  if (s.disks?.length) {
    const ds = s.disks.map((d) => {
      const free = d.freeBytes !== undefined ? `${Math.round(d.freeBytes / 2 ** 30)}G free` : '';
      const io =
        d.readBps !== undefined || d.writeBps !== undefined || d.busyPct !== undefined
          ? `${d.busyPct !== undefined ? `${Math.round(d.busyPct)}% ` : ''}r=${fmtMiBs(d.readBps ?? 0)} w=${fmtMiBs(d.writeBps ?? 0)}${d.idlePct !== undefined ? ` idle=${Math.round(d.idlePct)}%` : ''}${d.queue !== undefined ? ` q=${d.queue}` : ''}`
          : '';
      return `${d.drive}[${[free, io].filter(Boolean).join(', ')}]`;
    });
    parts.push(`disk ${ds.join(' ')}`);
  }
  // before the long parts: portal_logs cuts a line at 1,000 characters
  if (s.topIo?.length) {
    parts.push(`topIo[${s.topIo.map((p) => `${p.name}(${p.pid}) r=${fmtMiBs(p.readBps)} w=${fmtMiBs(p.writeBps)} ${p.readsPerSec + p.writesPerSec}ops/s`).join(', ')}]`);
  }
  if (s.thermal?.length) {
    const th = s.thermal.map((t) => {
      const bits: string[] = [];
      if (t.tempC !== undefined) bits.push(`${t.tempC}C`);
      if (t.passivePct !== undefined) bits.push(`passive=${t.passivePct}%`);
      if (t.throttle !== undefined && t.throttle > 0) bits.push(`thr=${t.throttle}`);
      if (t.speedLimitPct !== undefined && t.speedLimitPct < 100) bits.push(`limit=${t.speedLimitPct}%`);
      return `${t.zone}:${bits.join(',') || 'ok'}`;
    });
    parts.push(`therm ${th.join(' ')}`);
  }
  if (
    s.visibleTerminals !== undefined ||
    s.visibleConsoles !== undefined ||
    s.openConsoleProcs !== undefined ||
    s.conhostProcs !== undefined
  ) {
    const tp: string[] = [];
    if (s.visibleTerminals !== undefined || s.visibleConsoles !== undefined) {
      tp.push(`wt=${s.visibleTerminals ?? 0}`);
      if (s.visibleConsoles) tp.push(`con=${s.visibleConsoles}`);
    }
    if (s.openConsoleProcs !== undefined) tp.push(`oc=${s.openConsoleProcs}`);
    if (s.conhostProcs !== undefined) tp.push(`ch=${s.conhostProcs}`);
    parts.push(`terms ${tp.join(' ')}`);
  }
  if (s.agents) {
    parts.push(`agents ${s.agents.midTurn}/${s.agents.active}`);
  }
  if (s.unity && (s.unity.used > 0 || s.unity.outside > 0 || s.unity.players > 0)) {
    parts.push(`unity ${s.unity.used}/${s.unity.limit}${s.unity.players ? `+${s.unity.players}p` : ''}`);
  }
  if (s.runners?.length) {
    const rs = s.runners.map((r) => {
      const id = r.jobId ? `#${r.jobId}` : '';
      const name = r.jobName ? `(${r.jobName})` : '';
      const p = r.parked ? '[parked]' : '';
      return `${r.name}${id}${name}${p}`;
    });
    parts.push(`ci ${rs.join(', ')}`);
  }
  if (s.daemon) {
    const d = s.daemon;
    const other = d.otherPerSec !== undefined ? ` other=${d.otherPerSec}/s` : '';
    const named = (l?: { name: string; count: number }[]) => (l?.length ? ` (${l.map((t) => `${t.name} ${t.count}`).join(', ')})` : '');
    const listed = d.listings ? `, ${d.listings} process listings${named(d.listedBy)}` : '';
    const loop = d.loop ? `, main loop ${d.loop.busyPct}% busy${d.loop.by.length ? ` (${d.loop.by.map((b) => `${b.name} ${b.pct}%`).join(', ')})` : ''}` : '';
    const paused = d.paused === 'whole' ? ', paused throughout' : d.paused === 'part' ? ', paused for part of it' : '';
    parts.push(`daemon ${d.cpuPct}% of a core r=${d.readsPerSec}/s w=${d.writesPerSec}/s${other} started ${d.started}${named(d.top)}${listed}${loop} in ${d.secs}s${paused}`);
  }
  if (s.topCpu?.length) {
    parts.push(`topCpu[${s.topCpu.slice(0, 3).map((p) => `${p.name}(${p.pid}) ${p.cpuPct}%`).join(', ')}]`);
  }
  if (s.topRam?.length) {
    parts.push(`topRam[${s.topRam.slice(0, 3).map((p) => `${p.name}(${p.pid}) ${p.rssMiB}M`).join(', ')}]`);
  }
  return `${s.at.replace(/\.\d{3}Z$/, 'Z')} ${machine}: ${parts.join('; ')}`;
}
