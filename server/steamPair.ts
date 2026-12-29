/**
 * The nightly Steam lobby test that FF Factory runs itself (w11661, lothsahn, 2026-12-28: "Can you have the portal
 * orchestrate starting two workers so we don't have workers talking to each other?"; report r461, docs/intake.md "The
 * nightly Steam lobby test"). After the night's report it starts one worker on each of two computers together, with fixed
 * briefs written here; each says "ready", FF Factory says "go" to both, each gives a fixed outcome and a checksum file, and
 * FF Factory compares the files itself. No worker reaches another worker or another computer.
 *
 * The rules are pure functions; SteamPairs walks one night through them, once a minute. Off unless config
 * intake.nightly.steamPair says otherwise.
 */
import { randomBytes } from 'node:crypto';
import type { NightlyNight, NightSteamPair, PairPlayer, SteamPairOutcome, SteamPairSide } from '../shared/types.ts';

/** The scenario, as the game repo names it (scripts/nightly/scenarios). */
export const STEAM_PAIR_SCENARIO = 'MP-W3087-steam-lobby-pair';
/** The computer each side runs on: two Steam accounts, both Windows (r461). */
export const STEAM_PAIR_MACHINES: Record<SteamPairSide, string> = { host: 'lothdesktop', client: 'beast' };
const LABEL: Record<SteamPairSide, string> = { host: 'LothDesktop', client: 'BEAST' };
export const STEAM_PAIR_SIDES: readonly SteamPairSide[] = ['host', 'client'];
/** How long the night waits for both computers to have room. */
export const STEAM_PAIR_WAIT_MS = 3 * 3_600_000;
/** Start to both sides ready: fetching and unpacking the player, checking Steam. */
export const STEAM_PAIR_PREPARE_MS = 20 * 60_000;
/** Go to both results: 10 minutes to find the lobby, the scenario's own 15, and a margin. */
export const STEAM_PAIR_RUN_MS = 35 * 60_000;
/** Once one side has ended badly, how long the other side's result is waited for. */
export const STEAM_PAIR_GRACE_MS = 5 * 60_000;
/** The heartbeats the scenario runs: fewer compared is no pass. */
export const STEAM_PAIR_HEARTBEATS = 960;
/** Nights in a row without a pass or a fail before its person is told. */
export const STEAM_PAIR_QUIET_NIGHTS = 3;
/** The lobby password's variable in both workers' environment; masked by name everywhere (shared/secretShapes.ts SECRET_ENV). */
export const STEAM_PAIR_PASSWORD_ENV = 'FF_STEAM_PAIR_PASSWORD';

export const STEAM_PAIR_OUTCOMES: readonly SteamPairOutcome[] = ['clean', 'steam-not-connected', 'build-failed', 'lobby-not-created', 'lobby-not-found', 'lobby-not-joined', 'no-client', 'desync', 'player-died', 'timed-out', 'stopped'];
/** The outcomes only one side can have. */
const ONLY: Partial<Record<SteamPairOutcome, SteamPairSide>> = { 'lobby-not-created': 'host', 'no-client': 'host', 'lobby-not-found': 'client', 'lobby-not-joined': 'client' };

export const STEAM_PAIR_MAX_SUMS_BYTES = 2 * 1024 * 1024;
const MAX_SUM_LINES = 20_000;
const SUM_LINE = /^(\d{1,6}) (\d{1,9}) ([0-9a-f]{8,64})$/;

const ACTIVE = new Set<NightSteamPair['state']>(['waiting', 'starting', 'preparing', 'running']);
export const steamPairActive = (p: NightSteamPair | undefined): p is NightSteamPair => !!p && ACTIVE.has(p.state);
/** A pass or a fail; every other end says the test gave no answer. */
const judged = (p: NightSteamPair) => p.state === 'passed' || p.state === 'failed';

/** A checksum file ("epoch heartbeat checksum" a line) as a map, or undefined when it is not wholly one. */
export function parseChecksums(text: string): Map<string, string> | undefined {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length || lines.length > MAX_SUM_LINES) return undefined;
  const out = new Map<string, string>();
  for (const line of lines) {
    const m = SUM_LINE.exec(line);
    if (!m) return undefined;
    const key = `${Number(m[1])} ${Number(m[2])}`;
    if (out.has(key) && out.get(key) !== m[3]) return undefined;
    out.set(key, m[3]);
  }
  return out;
}

/** What two checksum files say of each other: how many heartbeats both hold, and the first that differs. */
export function compareChecksums(a: Map<string, string>, b: Map<string, string>): { shared: number; first?: { epoch: number; heartbeat: number } } {
  let shared = 0;
  let first: { epoch: number; heartbeat: number } | undefined;
  for (const [key, sum] of a) {
    const other = b.get(key);
    if (other === undefined) continue;
    shared++;
    if (other === sum) continue;
    const [epoch, heartbeat] = key.split(' ').map(Number);
    if (!first || epoch < first.epoch || (epoch === first.epoch && heartbeat < first.heartbeat)) first = { epoch, heartbeat };
  }
  return { shared, ...(first ? { first } : {}) };
}

const SAID: Record<SteamPairOutcome, string> = {
  clean: 'finished cleanly',
  'steam-not-connected': 'found Steam not connected',
  'build-failed': 'could not get the player to start',
  'lobby-not-created': 'could not create the lobby',
  'lobby-not-found': 'could not find the lobby',
  'lobby-not-joined': 'found the lobby and could not join it',
  'no-client': 'saw no client join',
  desync: 'saw a desync',
  'player-died': 'lost its game',
  'timed-out': 'ran out of time',
  stopped: 'was stopped',
};

export type SteamPairVerdict = Pick<NightSteamPair, 'state' | 'reason'> & { shared?: number };

/**
 * The night's verdict once both sides ended or time is up. Only a difference, a desync, or a client that could not join a
 * lobby whose host was up is a failure of the game; everything else a run did not reach is "did not finish". `steamDown`:
 * what the portal itself reads of either computer's Steam now.
 */
export function steamPairVerdict(results: NightSteamPair['results'], sums: Partial<Record<SteamPairSide, Map<string, string>>>, steamDown?: string): SteamPairVerdict {
  const host = results?.host?.outcome;
  const client = results?.client?.outcome;
  const cmp = sums.host && sums.client ? compareChecksums(sums.host, sums.client) : undefined;
  if (cmp?.first) return { state: 'failed', reason: `first difference at heartbeat ${cmp.first.heartbeat}${cmp.first.epoch ? ` of epoch ${cmp.first.epoch}` : ''}`, shared: cmp.shared };
  const desynced = STEAM_PAIR_SIDES.filter((s) => results?.[s]?.outcome === 'desync');
  if (desynced.length) return { state: 'failed', reason: `${desynced.map((s) => LABEL[s]).join(' and ')} saw a desync`, ...(cmp ? { shared: cmp.shared } : {}) };
  for (const s of STEAM_PAIR_SIDES) if (results?.[s]?.outcome === 'steam-not-connected') return { state: 'did-not-run', reason: `Steam on ${LABEL[s]} is not connected` };
  const silent = STEAM_PAIR_SIDES.filter((s) => !results?.[s]);
  if (silent.length) return { state: 'did-not-finish', reason: `${silent.map((s) => LABEL[s]).join(' and ')} gave no result after the go` };
  if ((client === 'lobby-not-found' || client === 'lobby-not-joined') && (host === 'clean' || host === 'no-client' || host === 'timed-out')) {
    if (steamDown) return { state: 'did-not-run', reason: steamDown };
    return { state: 'failed', reason: `could not join the lobby: ${LABEL.client} ${SAID[client]}, with Steam connected on both computers` };
  }
  const bad = STEAM_PAIR_SIDES.filter((s) => results![s]!.outcome !== 'clean');
  if (bad.length) return { state: 'did-not-finish', reason: bad.map((s) => `${LABEL[s]} ${SAID[results![s]!.outcome]}`).join('; ') };
  if (!cmp) return { state: 'did-not-finish', reason: `no readable checksum file from ${STEAM_PAIR_SIDES.filter((s) => !sums[s]).map((s) => LABEL[s]).join(' and ')}` };
  if (cmp.shared < STEAM_PAIR_HEARTBEATS) return { state: 'did-not-finish', reason: `only ${cmp.shared} of ${STEAM_PAIR_HEARTBEATS} heartbeats could be compared`, shared: cmp.shared };
  return { state: 'passed', reason: `${cmp.shared} heartbeats compared, all the same`, shared: cmp.shared };
}

/** The night's line, for the run request's log and the dashboard. */
export function steamPairLine(p: NightSteamPair): string {
  const why = p.reason ?? '';
  switch (p.state) {
    case 'waiting':
      return `waiting for both computers${why ? ` (${why})` : ''}`;
    case 'starting':
      return 'starting both workers';
    case 'preparing':
      return 'both workers getting ready';
    case 'running':
      return 'running';
    case 'skipped':
      return `Skipped: ${why}`;
    case 'did-not-run':
      return `Did not run: ${why}`;
    case 'did-not-finish':
      return `Did not finish: ${why}`;
    case 'failed':
      return `Failed: ${why}`;
    case 'passed':
      return `Passed: ${why}`;
  }
}

/** One side's whole brief. Fixed words: only the commit, the lobby's tag and FF Factory's own ids go in, and never the password. */
export function steamPairBrief(side: SteamPairSide, x: { work: string; commit: string; tag: string }): string {
  const run = `python3 scripts/nightly/steam_pair_leg.py`;
  const args = `--side ${side} --commit ${x.commit} --tag ${x.tag}`;
  return [
    `# The nightly Steam lobby test, the ${side}'s side (${x.work})`,
    `FF Factory runs this test: it started you and one worker on another computer together. You ${side === 'host' ? 'host the game in a Steam lobby' : "find the host's Steam lobby by its tag and join it"}. You never contact the other worker or its computer: FF Factory says when to go and compares the two results itself.`,
    `The lobby's password is in your environment as ${STEAM_PAIR_PASSWORD_ENV}, and the script reads it there. Never print it, echo it, list your environment, put it on a command line or write it anywhere.`,
    'Steps, in order, with no others:',
    `1. Get the player as the section below says. Do not build one, and change no code.`,
    `2. Run \`${run} prepare ${args}\` from the sandbox. It checks the player, the script and that Steam is connected; it starts no game.`,
    `3. If it succeeds, call mcp__machine__steam_test with state "ready", then end your turn with "${x.work}: still open: waiting for FF Factory's go". FF Factory's go resumes you. If it fails, call steam_test with state "result" and the outcome it prints, and go to step 6.`,
    `4. On the go: \`${run} run ${args}\`. It ends by itself within 30 minutes. Wait for it in one call (or in the background until it ends).`,
    `5. Publish the checksum file and the log it names with publish_attachment, then call steam_test with state "result", the outcome it prints, checksums and log (the attachment ids). Give the outcome the script printed, never your own reading.`,
    `6. End anything you started (ff-leftovers end), then end with "DONE: ${x.work}" and one line saying the outcome. Do not repeat the test, do not look for the cause and do not file anything: FF Factory does that.`,
    'Start or restart nothing of Steam itself, sign nobody in or out, and touch no program a person is using on this computer.',
  ].join('\n\n');
}

export const steamPairGo = (work: string) => `[steam test ${work}] Go: both sides are ready. Do step 4 of your brief now.`;

export type SteamPairMode = 'off' | 'warn' | 'on';
export type SteamPairRoom = { refs: [string, string] } | { why: string };

/** What the runner asks of the rest of FF Factory (Agents and Orchestrators; a stand-in in tests). */
export interface SteamPairHost {
  /** Why either computer's Steam cannot take part now, or undefined. */
  steamDown(): string | undefined;
  /** A free sandbox on each computer for `player`'s test, host first, or why there is none now. */
  room(player: PairPlayer): SteamPairRoom;
  /** The packed player `id` names; throws when it is none. */
  player(id: string): PairPlayer;
  /** Fallback: the newest published Windows player for `sha` from `workId`'s own workers, when the report omitted `steamPair.player`. */
  publishedPlayer?(workId: string, sha: string): PairPlayer | undefined;
  /** Files the test's request; it is started at once and only by FF Factory. */
  file(x: { night: string; player: PairPlayer; relatedTo?: string }): string;
  /** Starts both workers together or neither (throws why); answers their sessions, host first. */
  start(work: string, refs: [string, string], briefs: [string, string]): Promise<[string, string]>;
  send(session: string, text: string): void;
  stop(session: string): void;
  /** Whether the session can no longer answer (it errored, or is not there). */
  gone(session: string): boolean;
  /** Whether the test's request is still open. */
  open(work: string): boolean;
  /** Closes the test's request with its outcome. */
  close(work: string, outcome: string, ran: boolean): void;
  /** The text of attachment `id` if `session` published it, else undefined. */
  published(session: string, id: string, maxBytes: number): string | undefined;
  /** Whether `session` published attachment `id`. */
  owns(session: string, id: string): boolean;
}

export interface SteamPairDeps {
  now: () => number;
  mode: () => SteamPairMode;
  nights: () => NightlyNight[];
  changed: () => void;
  host: () => SteamPairHost | undefined;
  /** A line on the night's run request. */
  note: (n: NightlyNight, text: string) => void;
  /** Tells the nightly's person. */
  tell: (text: string) => void;
  /** A failure of the game: files it like a scenario's (or tells the person when nightly filing is off). */
  failed: (n: NightlyNight, p: NightSteamPair) => void;
  /** Registers a value to be masked in everything FF Factory writes or shows. */
  secret?: (value: string) => void;
}

const iso = (ms: number) => new Date(ms).toISOString();
const hm = (ms: number) => `${iso(ms).slice(11, 16)} UTC`;
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300);

export class SteamPairs {
  /** The running test's lobby password, in memory only: a portal restart loses it, on purpose. */
  private password?: { date: string; value: string };
  private readonly d: SteamPairDeps;

  constructor(d: SteamPairDeps) {
    this.d = d;
  }

  /** The night's report is in: the test waits for its two computers, or is recorded as skipped. Once a night. */
  onReport(n: NightlyNight, playerId: string | undefined): void {
    if (n.steamPair) return;
    const mode = this.d.mode();
    const p: NightSteamPair = (n.steamPair = { mode, state: 'waiting', since: iso(this.d.now()) });
    if (mode === 'off') return this.end(n, 'skipped', 'switched off', { quiet: true });
    const noBuild = 'the night has no finished build';
    if (n.status === 'broken' || !n.sha) return this.end(n, 'skipped', noBuild);
    try {
      const host = this.d.host();
      const player = playerId
        ? host?.player(playerId)
        : n.workId
          ? host?.publishedPlayer?.(n.workId, n.sha)
          : undefined;
      if (!player || player.os !== 'win' || !player.key.toLowerCase().startsWith(n.sha.toLowerCase())) return this.end(n, 'skipped', noBuild);
      p.player = player.id;
    } catch {
      return this.end(n, 'skipped', noBuild);
    }
    this.d.changed();
  }

  /** The minute's look: each night's test goes one step on, or ends. */
  check(): void {
    const mode = this.d.mode();
    for (const n of [...this.d.nights()]) {
      if (n.status === 'missing' && !n.steamPair && mode !== 'off' && this.d.now() - Date.parse(n.dueBy ?? '') < 86_400_000) {
        n.steamPair = { mode, state: 'waiting', since: iso(this.d.now()) };
        this.end(n, 'skipped', 'the night has no finished build');
      }
      if (steamPairActive(n.steamPair)) this.step(n, n.steamPair, mode);
    }
  }

  private step(n: NightlyNight, p: NightSteamPair, mode: SteamPairMode): void {
    const host = this.d.host();
    if (!host) return;
    const now = this.d.now();
    if (p.state === 'waiting') {
      if (mode === 'off') return this.end(n, 'skipped', 'switched off');
      p.mode = mode;
      return this.wait(n, p, host, now);
    }
    if (mode !== 'on') return this.end(n, 'did-not-finish', 'switched off while it ran');
    if (p.workId && !host.open(p.workId)) return this.end(n, p.state === 'running' ? 'did-not-finish' : 'did-not-run', 'its request was closed');
    if (p.state !== 'running' && this.password?.date !== n.date) return this.end(n, 'did-not-run', 'FF Factory restarted while it was getting ready');
    if (p.state === 'starting' && p.startedAt && now - Date.parse(p.startedAt) >= STEAM_PAIR_PREPARE_MS) return this.end(n, 'did-not-run', `the workers did not start within ${STEAM_PAIR_PREPARE_MS / 60_000} minutes`);
    if (p.state === 'preparing') {
      for (const s of STEAM_PAIR_SIDES) if (!p.ready?.includes(s) && host.gone(p.sessions![s])) return this.end(n, 'did-not-run', `${LABEL[s]} was not ready: its worker stopped`);
      if (now - Date.parse(p.startedAt!) >= STEAM_PAIR_PREPARE_MS) {
        const late = STEAM_PAIR_SIDES.filter((s) => !p.ready?.includes(s)).map((s) => LABEL[s]);
        return this.end(n, 'did-not-run', `${late.join(' and ')} ${late.length > 1 ? 'were' : 'was'} not ready within ${STEAM_PAIR_PREPARE_MS / 60_000} minutes`);
      }
    }
    if (p.state === 'running') {
      const over = now - Date.parse(p.goAt!) >= STEAM_PAIR_RUN_MS;
      const ends = STEAM_PAIR_SIDES.map((s) => p.results?.[s]).filter((r) => r !== undefined);
      const grace = ends.some((r) => r.outcome !== 'clean' && now - Date.parse(r.at) >= STEAM_PAIR_GRACE_MS);
      const died = STEAM_PAIR_SIDES.find((s) => !p.results?.[s] && host.gone(p.sessions![s]));
      if (died && !ends.length) return this.end(n, 'did-not-finish', `${LABEL[died]} stopped after the go: its worker is gone`);
      if (over || grace || died) this.judge(n, p, host);
    }
  }

  private wait(n: NightlyNight, p: NightSteamPair, host: SteamPairHost, now: number): void {
    let player: PairPlayer;
    try {
      player = host.player(p.player!);
    } catch {
      return this.end(n, 'skipped', "the night's build is no longer kept");
    }
    const room = host.room(player);
    if ('why' in room) {
      if (now - Date.parse(p.since) >= STEAM_PAIR_WAIT_MS) return this.end(n, 'skipped', `${oneLine(room.why)} (waited until ${hm(now)})`);
      if (p.reason !== oneLine(room.why)) {
        p.reason = oneLine(room.why);
        this.d.changed();
      }
      return;
    }
    if (p.mode !== 'on') return this.end(n, 'skipped', `only watching: it would have started at ${hm(now)} in ${room.refs.join(' and ')}`);
    void this.begin(n, p, host, player, room.refs, now);
  }

  private async begin(n: NightlyNight, p: NightSteamPair, host: SteamPairHost, player: PairPlayer, refs: [string, string], now: number): Promise<void> {
    const value = `ffsp_${randomBytes(18).toString('base64url')}`;
    this.d.secret?.(value);
    this.password = { date: n.date, value };
    const tag = `ffn-${randomBytes(8).toString('hex')}`;
    p.state = 'starting';
    p.tag = tag;
    delete p.reason;
    this.d.changed();
    try {
      const work = host.file({ night: n.date, player, ...(n.workId ? { relatedTo: n.workId } : {}) });
      p.workId = work;
      p.startedAt = iso(now);
      this.d.changed();
      const [h, c] = await host.start(work, refs, [steamPairBrief('host', { work, commit: n.sha!, tag }), steamPairBrief('client', { work, commit: n.sha!, tag })]);
      p.sessions = { host: h, client: c };
      // Switched off, or closed, while the two were being started.
      if (!steamPairActive(p)) {
        host.stop(h);
        host.stop(c);
        return;
      }
      p.state = 'preparing';
      p.startedAt = iso(this.d.now());
      this.d.note(n, `nightly: Steam lobby test: started both workers for ${work}`);
      this.d.changed();
    } catch (e) {
      if (!steamPairActive(p)) return;
      const why = oneLine((e as Error).message);
      const side = /\bleg 2\b/.test(why) ? 'client' : /\bleg 1\b/.test(why) ? 'host' : undefined;
      this.end(n, 'did-not-run', side ? `the ${side} worker on ${LABEL[side]} did not start: ${why}` : `the workers did not start: ${why}`);
    }
  }

  /** The tool steam_test, from worker `session`: its side is ready, or how it ended. */
  report(session: string, a: Record<string, unknown>): string {
    const n = this.d.nights().find((x) => x.steamPair?.sessions && Object.values(x.steamPair.sessions).includes(session));
    const p = n?.steamPair;
    if (!n || !p?.sessions) throw new Error('steam_test is only for the two workers of the nightly Steam lobby test, which FF Factory starts itself.');
    if (!steamPairActive(p)) throw new Error(`the test is over (${steamPairLine(p)}). End anything you started and end with DONE.`);
    const side: SteamPairSide = p.sessions.host === session ? 'host' : 'client';
    const host = this.d.host()!;
    if (a.state === 'ready') {
      if (p.state === 'running') return 'FF Factory already said go.';
      if (p.results?.[side]) throw new Error('you already gave a result.');
      p.ready = [...new Set([...(p.ready ?? []), side])];
      if (STEAM_PAIR_SIDES.every((s) => p.ready!.includes(s))) {
        p.state = 'running';
        p.goAt = iso(this.d.now());
        for (const s of STEAM_PAIR_SIDES) host.send(p.sessions[s], steamPairGo(p.workId!));
        this.d.note(n, 'nightly: Steam lobby test: both sides ready, go');
      }
      this.d.changed();
      return `Noted: the ${side} is ready. End your turn now; FF Factory's go resumes you.`;
    }
    if (a.state !== 'result') throw new Error('state is "ready" or "result"');
    const outcome = a.outcome as SteamPairOutcome;
    if (!STEAM_PAIR_OUTCOMES.includes(outcome)) throw new Error(`outcome is one of ${STEAM_PAIR_OUTCOMES.join(', ')}`);
    if (ONLY[outcome] && ONLY[outcome] !== side) throw new Error(`${outcome} is an outcome of the ${ONLY[outcome]}'s side; you are the ${side}`);
    if (p.results?.[side]) throw new Error(`you already gave a result (${p.results[side].outcome}): it stands.`);
    const files: { checksums?: string; log?: string } = {};
    for (const k of ['checksums', 'log'] as const) {
      const id = String(a[k] ?? '').trim();
      if (!id) continue;
      if (!host.owns(session, id)) throw new Error(`${k}: you published no such attachment; publish the file with publish_attachment and give the id it answers`);
      files[k] = id;
    }
    if (p.state !== 'running') {
      if (outcome === 'clean') throw new Error('FF Factory has not said go yet: there is no clean result before it.');
      p.results = { ...p.results, [side]: { outcome, at: iso(this.d.now()), ...files } };
      this.end(n, 'did-not-run', outcome === 'steam-not-connected' ? `Steam on ${LABEL[side]} is not connected` : `${LABEL[side]} was not ready: it ${SAID[outcome]}`, { keep: session });
      return 'Noted: the test does not run tonight. End with DONE.';
    }
    if (outcome === 'clean' && !files.checksums) throw new Error('a clean result needs checksums: publish the checksum file and give its id');
    p.results = { ...p.results, [side]: { outcome, at: iso(this.d.now()), ...files } };
    this.d.changed();
    if (STEAM_PAIR_SIDES.every((s) => p.results![s])) this.judge(n, p, host);
    return 'Noted. End with DONE.';
  }

  private judge(n: NightlyNight, p: NightSteamPair, host: SteamPairHost): void {
    const sums: Partial<Record<SteamPairSide, Map<string, string>>> = {};
    for (const s of STEAM_PAIR_SIDES) {
      const id = p.results?.[s]?.checksums;
      const text = id ? host.published(p.sessions![s], id, STEAM_PAIR_MAX_SUMS_BYTES) : undefined;
      const map = text === undefined ? undefined : parseChecksums(text);
      if (map) sums[s] = map;
    }
    const v = steamPairVerdict(p.results, sums, host.steamDown());
    if (v.shared !== undefined) p.shared = v.shared;
    this.end(n, v.state, v.reason ?? '');
  }

  private end(n: NightlyNight, state: NightSteamPair['state'], reason: string, o: { quiet?: boolean; keep?: string } = {}): void {
    const p = n.steamPair!;
    const host = this.d.host();
    p.state = state;
    p.reason = reason;
    p.endedAt = iso(this.d.now());
    if (this.password?.date === n.date) this.password = undefined;
    const line = steamPairLine(p);
    if (p.workId && host) {
      // A side that has given its result ends by itself; the other is stopped, so nothing holds a sandbox for a dead test.
      for (const s of STEAM_PAIR_SIDES) {
        const sid = p.sessions?.[s];
        if (sid && sid !== o.keep && !p.results?.[s]) host.stop(sid);
      }
      if (host.open(p.workId)) host.close(p.workId, line, judged(p));
    }
    if (!o.quiet) this.d.note(n, `nightly: Steam lobby test: ${line}`);
    if (state === 'failed') this.d.failed(n, p);
    if (p.mode === 'on' && !judged(p)) this.countQuiet();
    this.d.changed();
  }

  /** A test that never answers is told once, at the third night running: a skip each night must not pass for a pass. */
  private countQuiet(): void {
    let run = 0;
    for (const n of [...this.d.nights()].sort((a, b) => b.date.localeCompare(a.date))) {
      const p = n.steamPair;
      if (!p) continue;
      if (p.mode !== 'on' || steamPairActive(p) || judged(p)) break;
      run++;
    }
    if (run !== STEAM_PAIR_QUIET_NIGHTS) return;
    const last = this.d.nights().map((n) => n.steamPair).find((p) => p && !steamPairActive(p));
    this.d.tell(`The nightly Steam lobby test has given no pass and no fail for ${run} nights in a row. Last night: ${last ? steamPairLine(last) : 'nothing recorded'}`);
  }

  /** The lobby password for a worker on the test's request, while it runs; nothing for anyone else. */
  env(workIds: readonly string[]): Record<string, string> {
    const n = this.password && this.d.nights().find((x) => x.date === this.password!.date);
    const p = n?.steamPair;
    return this.password && steamPairActive(p) && p.workId && workIds.includes(p.workId) ? { [STEAM_PAIR_PASSWORD_ENV]: this.password.value } : {};
  }
}
