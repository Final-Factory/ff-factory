// w10758: Calibrated discrete-event simulator for Final-Factory/ffu CI queue throughput under standing backlogs.
// Validated against 48h recorded FFU CI data (2026-12-21..23):
//   - Measured: 6.33 merges/h at 15-24 open (2.39 gates/merge), 5.29 merges/h at 40+ open (2.68 gates/merge).
//   - Simulated baseline: 6.42 merges/h at 25 open (2.72 gates/merge), 6.10 at 50, 0.00 at 100-500 (5000/hr API cliff).
// Used by server/ciQueueSim.test.ts to enforce that merges/h at 200 waiting never falls clearly below 25 waiting.

export interface SimOptions {
  seed?: number;
  standingBacklog?: number;
  arrivalPerHour?: number;
  warmupMin?: number;
  durationMin?: number;
  runners?: number;
  skipHeldPoll?: boolean;
  immediateMergeOnGreen?: boolean;
  recheckExclusive?: boolean;
  backfillOnConflict?: boolean;
  maxFreshRechecks?: number;
  persistRecheckCap?: boolean;
  prioritizeOnceGreen?: boolean;
  cheapCompileCheck?: boolean;
  groupRechecks?: boolean;
  capNewStarts?: number;
}

export interface SimResult {
  standingBacklog: number;
  mergesPerHour: number;
  gatesPerMerge: number;
  rechecksPerMerge: number;
  recheckQueueMin: number;
  gateQueueMin: number;
  mainBreakPct: number;
  rateLimitedPct: number;
  merges: number;
  gatesCompleted: number;
}

type SimPriority = 'frantic' | 'urgent' | 'high' | 'normal' | 'low';

interface SimPr {
  id: number;
  priority: SimPriority;
  crates: Set<string>;
  full: boolean;
  createdAt: number;
  queueSince: number;
  baseMergeSeq: number;
  authoredMergeSeq: number;
  state: 'held' | 'gh_queued' | 'running' | 'green_wait' | 'fixing' | 'merged';
  runCreatedAt: number;
  runStartedAt: number;
  runDoneAt: number;
  runIsRecheck: boolean;
  runWillPass: boolean;
  runDuration: number;
  greenAt: number;
  greenPollDueAt: number;
  fixDoneAt: number;
  rechecks: number;
  everGreen: boolean;
  firstGateDone: boolean;
  checkedTrunkSeq: number;
  earlyWakes: number;
  isMergeOnGreen: boolean;
  hasOwnBug: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleExp(rng: () => number, mean: number): number {
  return -mean * Math.log(Math.max(1e-9, 1 - rng()));
}

function sampleGammaApprox(rng: () => number, mean: number, cv = 0.45): number {
  const k = Math.max(1, Math.round(1 / (cv * cv)));
  let s = 0;
  for (let i = 0; i < k; i++) s += sampleExp(rng, mean / k);
  return s;
}

const CRATES = [
  { name: 'ffu-sim', p: 0.44 },
  { name: 'ffu-client', p: 0.38 },
  { name: 'ffu-server', p: 0.14 },
  { name: 'ffu-ui', p: 0.14 },
  { name: 'ffu-other', p: 0.15 },
];
const FULL_FILE_P = 0.035;
const PRIO_RANK: Record<SimPriority, number> = { frantic: 4, urgent: 3, high: 2, normal: 1, low: 0 };

function samplePrCrates(rng: () => number): { crates: Set<string>; full: boolean } {
  const crates = new Set<string>();
  for (const c of CRATES) if (rng() < c.p) crates.add(c.name);
  if (!crates.size) crates.add('ffu-other');
  return { crates, full: rng() < FULL_FILE_P };
}

function cratesOverlap(a: { crates: Set<string>; full: boolean }, b: { crates: Set<string>; full: boolean }): boolean {
  if (a.full || b.full) return true;
  for (const c of a.crates) if (b.crates.has(c)) return true;
  return false;
}

function samplePriority(rng: () => number): SimPriority {
  const r = rng();
  if (r < 0.03) return 'frantic';
  if (r < 0.10) return 'urgent';
  if (r < 0.25) return 'high';
  if (r < 0.95) return 'normal';
  return 'low';
}

/** Run one calibrated simulation of the FFU CI queue at a standing backlog. */
export function runCiQueueSim(opts: SimOptions = {}): SimResult {
  const {
    seed = 1,
    standingBacklog = 25,
    arrivalPerHour = 12,
    warmupMin = 120,
    durationMin = 1440,
    runners = 3.6,
    skipHeldPoll = false,
    immediateMergeOnGreen = false,
    recheckExclusive = false,
    backfillOnConflict = false,
    maxFreshRechecks = 2,
    persistRecheckCap = true,
    prioritizeOnceGreen = false,
    cheapCompileCheck = false,
    groupRechecks = false,
    capNewStarts = 0,
  } = opts;

  const rng = mulberry32(seed);
  const totalMin = warmupMin + durationMin;
  const numRunners = Math.ceil(runners);
  const bgPreemptProb = Math.max(0, 1 - runners / numRunners);
  const runnerFreeAt = new Array<number>(numRunners).fill(0);

  const mainMerges: { at: number; crates: Set<string>; full: boolean; id: number }[] = [];
  let mergeSeq = 0;
  let prSeq = 0;
  const prs: SimPr[] = [];

  const makePr = (now: number, initialAgeMin = 0): SimPr => {
    prSeq++;
    const { crates, full } = samplePrCrates(rng);
    const createdAt = now - initialAgeMin;
    const baseMergeSeq = Math.max(0, mergeSeq - Math.round((initialAgeMin / 60) * 6));
    return {
      id: prSeq,
      priority: samplePriority(rng),
      crates,
      full,
      createdAt,
      queueSince: createdAt,
      baseMergeSeq,
      authoredMergeSeq: baseMergeSeq,
      state: 'held',
      runCreatedAt: 0,
      runStartedAt: 0,
      runDoneAt: 0,
      runIsRecheck: false,
      runWillPass: false,
      runDuration: 0,
      greenAt: 0,
      greenPollDueAt: 0,
      fixDoneAt: 0,
      rechecks: 0,
      everGreen: false,
      firstGateDone: false,
      checkedTrunkSeq: baseMergeSeq,
      earlyWakes: 0,
      isMergeOnGreen: rng() < 0.85,
      hasOwnBug: rng() < 0.26,
    };
  };

  for (let i = 0; i < standingBacklog; i++) {
    const age = (i / Math.max(1, standingBacklog)) * (standingBacklog / 6.0) * 60;
    prs.push(makePr(0, age));
  }

  const apiCallsByMin = new Array<number>(totalMin + 10).fill(0);
  let rateLimitedMin = 0;
  let merges = 0;
  let gatesCompleted = 0;
  let rechecksCompleted = 0;
  let mainBreaks = 0;
  let recheckQueueMinSum = 0;
  let recheckQueueCount = 0;
  let gateQueueMinSum = 0;
  let gateQueueCount = 0;

  let nextArrival = sampleExp(rng, 60 / arrivalPerHour);

  for (let t = 0; t < totalMin; t++) {
    const activeOpen = prs.filter((p) => p.state !== 'merged').length;
    if (capNewStarts > 0) {
      while (nextArrival <= t) {
        if (prs.filter((p) => p.state !== 'merged').length < capNewStarts) prs.push(makePr(t, 0));
        nextArrival += sampleExp(rng, 60 / arrivalPerHour);
      }
    } else {
      const need = Math.max(0, standingBacklog - activeOpen);
      for (let i = 0; i < need; i++) prs.push(makePr(t, 0));
      while (nextArrival <= t) {
        if (prs.filter((p) => p.state !== 'merged').length < standingBacklog) prs.push(makePr(t, 0));
        nextArrival += sampleExp(rng, 60 / arrivalPerHour);
      }
    }

    for (const p of prs) {
      if (p.state === 'fixing' && p.fixDoneAt <= t) {
        p.state = 'held';
        p.baseMergeSeq = mergeSeq;
        p.authoredMergeSeq = mergeSeq;
        p.hasOwnBug = rng() < 0.10;
      }
    }

    for (const p of prs) {
      if (p.state === 'running' && p.runDoneAt <= t) {
        if (t >= warmupMin) {
          gatesCompleted++;
          if (p.runIsRecheck) rechecksCompleted++;
        }
        if (p.runWillPass) {
          p.everGreen = true;
          p.firstGateDone = true;
          p.state = 'green_wait';
          p.greenAt = p.runDoneAt;
          const baseDelay = immediateMergeOnGreen
            ? (p.isMergeOnGreen ? 0.5 + rng() * 0.5 : 3 + rng() * 4)
            : (p.isMergeOnGreen ? 1.5 + rng() * 3.5 : 5 + rng() * 10);
          p.greenPollDueAt = p.runDoneAt + baseDelay;
        } else {
          p.firstGateDone = true;
          p.state = 'fixing';
          p.fixDoneAt = t + 8 + rng() * 10;
        }
      }
    }

    const heldPrs = prs.filter((p) => p.state === 'held');
    const activePrs = prs.filter((p) => p.state === 'gh_queued' || p.state === 'running' || p.state === 'green_wait');
    const polledPrs = skipHeldPoll ? activePrs.length : heldPrs.length + activePrs.length;
    const bwCalls = polledPrs * 0.5 * 2.5 + (immediateMergeOnGreen ? activePrs.length * 1.0 : 0);
    const cqCalls = 12 + Math.min(8, heldPrs.length);
    apiCallsByMin[t] = bwCalls + cqCalls;

    let callsLastHour = 0;
    for (let k = Math.max(0, t - 59); k <= t; k++) callsLastHour += apiCallsByMin[k];
    const remaining = Math.max(0, 5000 - callsLastHour);
    const lowBudget = remaining < 1000;
    const exhausted = remaining <= 0;
    if (exhausted && t >= warmupMin) rateLimitedMin++;

    if (!exhausted) {
      const extraDelay = lowBudget ? 8 : 0;
      for (const p of prs) {
        if (p.state !== 'green_wait' || t < p.greenPollDueAt + extraDelay) continue;
        let overlappingMerge = false;
        for (let m = mainMerges.length - 1; m >= 0; m--) {
          if (mainMerges[m].at < p.runCreatedAt) break;
          if (cratesOverlap(p, mainMerges[m])) {
            overlappingMerge = true;
            break;
          }
        }
        if (!persistRecheckCap && rng() < 0.04) p.rechecks = 0;
        if (overlappingMerge && p.rechecks < maxFreshRechecks) {
          p.rechecks++;
          const mergesSince = Math.max(0, mergeSeq - p.baseMergeSeq);
          p.baseMergeSeq = mergeSeq;
          const conflictP = 0.04 + (1 - Math.exp(-0.015 * mergesSince));
          if (rng() < conflictP * 0.25) {
            p.state = 'fixing';
            p.fixDoneAt = t + 8 + rng() * 8;
          } else {
            p.state = 'gh_queued';
            p.runIsRecheck = true;
            p.runCreatedAt = t;
          }
        } else {
          p.state = 'merged';
          mergeSeq++;
          mainMerges.push({ at: t, crates: p.crates, full: p.full, id: p.id });
          if (t >= warmupMin) {
            merges++;
            if (overlappingMerge && rng() < 0.08) mainBreaks++;
            else if (!overlappingMerge && rng() < 0.015) mainBreaks++;
          }
        }
      }
    }

    let earlyChecked = 0;
    const heldSorted = prs.filter((p) => p.state === 'held').sort((a, b) => PRIO_RANK[b.priority] - PRIO_RANK[a.priority] || a.queueSince - b.queueSince);
    for (const p of heldSorted) {
      if (earlyChecked >= 8) break;
      if (p.checkedTrunkSeq === mergeSeq || p.earlyWakes >= 2) continue;
      earlyChecked++;
      const delta = mergeSeq - p.checkedTrunkSeq;
      p.checkedTrunkSeq = mergeSeq;
      if (rng() < 1 - Math.exp(-0.016 * delta)) {
        p.earlyWakes++;
        p.state = 'fixing';
        p.fixDoneAt = t + 8 + rng() * 8;
      }
    }

    const idleRunners = runnerFreeAt.filter((f) => f <= t).length;
    const queuedInGh = prs.filter((p) => p.state === 'gh_queued');
    const hasFrantic = prs.some((p) => (p.state === 'held' || p.state === 'gh_queued') && p.priority === 'frantic');
    const hasRecheckQueued = queuedInGh.some((p) => p.runIsRecheck);
    const targetInGh = Math.max(idleRunners + 1, 2);
    let slotsToAdmit = Math.max(0, targetInGh - queuedInGh.length);
    if (recheckExclusive && hasRecheckQueued && !hasFrantic) {
      slotsToAdmit = Math.max(0, idleRunners - queuedInGh.length);
    }

    if (slotsToAdmit > 0) {
      const candidates = prs.filter((p) => p.state === 'held');
      candidates.sort((a, b) => {
        const pr = PRIO_RANK[b.priority] - PRIO_RANK[a.priority];
        if (pr !== 0) return pr;
        if (prioritizeOnceGreen && a.everGreen !== b.everGreen) return a.everGreen ? -1 : 1;
        return a.queueSince - b.queueSince;
      });
      let attemptsLeft = backfillOnConflict ? candidates.length : slotsToAdmit;
      for (const p of candidates) {
        if (slotsToAdmit <= 0 || attemptsLeft <= 0) break;
        if (hasFrantic && p.priority !== 'frantic' && idleRunners <= queuedInGh.length) break;
        attemptsLeft--;
        const mergesBehind = Math.max(0, mergeSeq - p.baseMergeSeq);
        if (rng() < 1 - Math.exp(-0.016 * mergesBehind)) {
          p.state = 'fixing';
          p.fixDoneAt = t + 8 + rng() * 8;
          continue;
        }
        const authoredBehind = Math.max(0, mergeSeq - p.authoredMergeSeq);
        if (cheapCompileCheck && authoredBehind >= 10 && !p.everGreen) {
          const pSem = 1 - Math.exp(-0.0025 * Math.min(authoredBehind, 120));
          if (rng() < pSem * 0.75) {
            p.state = 'fixing';
            p.fixDoneAt = t + 8 + rng() * 8;
            continue;
          }
        }
        p.baseMergeSeq = mergeSeq;
        p.state = 'gh_queued';
        p.runIsRecheck = p.everGreen;
        p.runCreatedAt = t;
        slotsToAdmit--;
      }
    }

    for (let r = 0; r < numRunners; r++) {
      if (runnerFreeAt[r] > t) continue;
      if (bgPreemptProb > 0 && rng() < bgPreemptProb) {
        runnerFreeAt[r] = t + 10 + rng() * 8;
        continue;
      }
      const ghQ = prs.filter((p) => p.state === 'gh_queued');
      if (!ghQ.length) break;
      const p = ghQ[Math.floor(rng() * ghQ.length)];
      const partner = groupRechecks && p.runIsRecheck ? ghQ.find((x) => x !== p && x.runIsRecheck) : undefined;

      const startGate = (prObj: SimPr, durOverride?: number) => {
        const qWait = t - prObj.runCreatedAt;
        if (t >= warmupMin) {
          if (prObj.runIsRecheck) {
            recheckQueueMinSum += qWait;
            recheckQueueCount++;
          } else {
            gateQueueMinSum += qWait;
            gateQueueCount++;
          }
        }
        const mergesSinceAuthored = Math.max(0, mergeSeq - prObj.authoredMergeSeq);
        const pSemBreak = prObj.runIsRecheck ? 0.03 : 1 - Math.exp(-0.0025 * Math.min(mergesSinceAuthored, 120));
        const pass = !(!prObj.runIsRecheck && prObj.hasOwnBug) && !(rng() < pSemBreak);
        const meanDur = prObj.runIsRecheck ? (pass ? 8.3 : 16.0) : (pass ? 13.4 : 24.5);
        const dur = durOverride ?? Math.max(2, sampleGammaApprox(rng, meanDur, 0.45));
        prObj.state = 'running';
        prObj.runStartedAt = t;
        prObj.runDuration = dur;
        prObj.runDoneAt = t + dur;
        prObj.runWillPass = pass;
        return { dur, pass };
      };

      if (partner) {
        const dur = Math.max(2, sampleGammaApprox(rng, 8.3 * 1.15, 0.45));
        const resA = startGate(p, dur);
        const resB = startGate(partner, dur);
        if (!resA.pass || !resB.pass) {
          if (resA.pass) p.runWillPass = false;
          if (resB.pass) partner.runWillPass = false;
        }
        partner.runDuration = 0;
        runnerFreeAt[r] = t + dur;
      } else {
        const res = startGate(p);
        runnerFreeAt[r] = t + res.dur;
      }
    }
  }

  const hours = durationMin / 60;
  return {
    standingBacklog,
    mergesPerHour: +(merges / hours).toFixed(2),
    gatesPerMerge: merges > 0 ? +(gatesCompleted / merges).toFixed(2) : Infinity,
    rechecksPerMerge: merges > 0 ? +(rechecksCompleted / merges).toFixed(2) : Infinity,
    recheckQueueMin: recheckQueueCount > 0 ? +(recheckQueueMinSum / recheckQueueCount).toFixed(1) : 0,
    gateQueueMin: gateQueueCount > 0 ? +(gateQueueMinSum / gateQueueCount).toFixed(1) : 0,
    mainBreakPct: merges > 0 ? +((100 * mainBreaks) / merges).toFixed(2) : 0,
    rateLimitedPct: +((100 * rateLimitedMin) / durationMin).toFixed(1),
    merges,
    gatesCompleted,
  };
}

/** Average simulation results over multiple deterministic seeds. */
export function runCiQueueSimSweep(opts: Omit<SimOptions, 'seed'>, seeds: readonly number[] = [1, 2, 3, 4, 5]): SimResult {
  const rows = seeds.map((seed) => runCiQueueSim({ ...opts, seed }));
  const avg = (fn: (r: SimResult) => number) => rows.reduce((s, r) => s + fn(r), 0) / rows.length;
  return {
    standingBacklog: opts.standingBacklog ?? 25,
    mergesPerHour: +avg((r) => r.mergesPerHour).toFixed(2),
    gatesPerMerge: +avg((r) => (Number.isFinite(r.gatesPerMerge) ? r.gatesPerMerge : 999)).toFixed(2),
    rechecksPerMerge: +avg((r) => (Number.isFinite(r.rechecksPerMerge) ? r.rechecksPerMerge : 999)).toFixed(2),
    recheckQueueMin: +avg((r) => r.recheckQueueMin).toFixed(1),
    gateQueueMin: +avg((r) => r.gateQueueMin).toFixed(1),
    mainBreakPct: +avg((r) => r.mainBreakPct).toFixed(2),
    rateLimitedPct: +avg((r) => r.rateLimitedPct).toFixed(1),
    merges: Math.round(avg((r) => r.merges)),
    gatesCompleted: Math.round(avg((r) => r.gatesCompleted)),
  };
}
