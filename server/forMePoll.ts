// The All projects view's poll (GET /api/for-me, docs/master-view.md §4), kept cheap while nothing changes (w8938). The view
// asks every project every 4 s per open page (about every second while its orchestrator works), and each ask read the last
// CHAT_TAIL lines of the person's orchestrator's transcript (megabytes, with its tool results) and sorted the whole ledger
// for the router's titles, to answer "nothing new".
// Apart from server/index.ts so `node --test` loads it: the route itself is covered by e2e/master.spec.ts only.
import { ANSWERS_KEPT, ANSWER_KEEP_MS, CHAT_TAIL, cardsOf, chatLines, recentTitles, wholeLine, type ForMe, type ForMeAnswer, type ForMeDecided, type ForMeLine } from '../shared/forMe.ts';
import { onYou, type OnYou, type OnYouInput } from '../shared/waiting.ts';
import type { DelegationRequest, UserInfo } from '../shared/types.ts';
import type { Store } from './store.ts';

/** The person who asks: what auth.userInfo answers. */
export type ForMeViewer = Pick<UserInfo, 'userId' | 'displayName' | 'role'>;

/**
 * A person's chat lines after a seq, from their orchestrator's transcript: chatLines over its tail, as the route always
 * answered, without the read when the transcript holds nothing newer for them.
 *
 * The page asks from the seq of the last chat line it holds, and a transcript nearly always ends with lines the chat leaves
 * out (each turn's result line, tool calls, the harness's notes), so "its last seq is at most `after`" alone is almost never
 * true. What a read found is kept instead: at that state of the file, no chat line has a seq above `upTo`. The file is in that
 * state while its last seq (an append raises it: Store.append, appendFull) and the store's count of rewrites (amend,
 * deleteTranscript) are what they were. The data guard only compresses a transcript (the same lines) or removes it (no line
 * is new then), so neither can make a kept "nothing newer" wrong.
 */
export class ChatRead {
  /** Per transcript: what its last read found. A few numbers per orchestrator ever asked for in this process. */
  private readonly seen = new Map<string, { last: number; rewrites: number; upTo: number }>();
  private readonly store: Pick<Store, 'lastSeqNow' | 'readTranscript' | 'transcriptRewrites'>;

  constructor(store: Pick<Store, 'lastSeqNow' | 'readTranscript' | 'transcriptRewrites'>) {
    this.store = store;
  }

  lines(sessionId: string, after: number): ForMeLine[] {
    const from = Number.isFinite(after) ? after : 0;
    // Undefined: a compressed transcript whose last seq is not known without unzipping it. Read then, as always.
    const last = this.store.lastSeqNow(sessionId);
    const rewrites = this.store.transcriptRewrites;
    if (last !== undefined) {
      // No line on file has a seq above the last one.
      if (from > 0 && last <= from) return [];
      const s = this.seen.get(sessionId);
      if (s && s.last === last && s.rewrites === rewrites && from >= s.upTo) return [];
    }
    const lines = chatLines(this.store.readTranscript(sessionId, CHAT_TAIL), from);
    // chatLines answers the newest lines after `from`, and seqs rise down the file: nothing is above the last of them, or
    // above `from` when there is none.
    const upTo = lines.length ? lines[lines.length - 1].seq : from;
    if (last !== undefined && Number.isFinite(upTo)) this.seen.set(sessionId, { last, rewrites, upTo });
    else this.seen.delete(sessionId);
    return lines;
  }

  /** w8983: the whole text of the chat line at `seq`, which `lines` sends cut at LINE_MAX. */
  whole(sessionId: string, seq: number): string | undefined {
    return Number.isSafeInteger(seq) && seq > 0 ? wholeLine(this.store.readTranscript(sessionId, CHAT_TAIL), seq) : undefined;
  }
}

/** onYou's inputs that are the same for every viewer, and the reviewers' user ids in lower case. */
export type WaitingInputs = Omit<OnYouInput, 'me' | 'orchestratorId'> & { reviewers: string[] };

/** How long one read of the inputs is kept: workLive reads every request, and a tab bar asks once a minute per page. */
export const WAITING_KEEP_MS = 5000;

/** What waits on `me` (onYou), from inputs every viewer shares. `orchestratorId`: their own orchestrator here, if they have one. */
export function onYouFrom(inputs: WaitingInputs, me: ForMeViewer, orchestratorId: string | undefined): OnYou {
  const { reviewers, ...input } = inputs;
  const viewer = { userId: me.userId, displayName: me.displayName, reviewer: reviewers.includes(me.userId.toLowerCase()), role: me.role };
  return onYou({ ...input, me: viewer, ...(orchestratorId ? { orchestratorId } : {}) });
}

/**
 * What waits on each person in this project (onYou: the list their own Waiting tab shows), from inputs read at most once
 * per WAITING_KEEP_MS for everyone: the tab bars' counts, a cell's badge and the All projects view's cards all ask here.
 *
 * Only the inputs are kept, not a person's list (w8938, measured with scripts/bench-for-me.ts): onYou over kept inputs is
 * a small part of a poll, and the sessions and requests in the kept lists are the store's own objects, so a prompt
 * answered or a question closed since the read shows in the next answer. A kept list would show it for the rest of the keep.
 */
export class WaitingRead {
  private kept: { at: number; v: WaitingInputs } | undefined;
  private readonly read: () => WaitingInputs;
  private readonly now: () => number;

  private readonly readSliced: (() => Promise<WaitingInputs>) | undefined;
  private reading: Promise<void> | undefined;
  private drops = 0;

  constructor(read: () => WaitingInputs, now: () => number = Date.now, readSliced?: () => Promise<WaitingInputs>) {
    this.read = read;
    this.now = now;
    this.readSliced = readSliced;
  }

  /** w11643: something opened or closed: the next answer reads again, and a read under way is not kept. */
  drop() {
    this.kept = undefined;
    this.reading = undefined;
    this.drops++;
  }

  /**
   * w11141: the inputs read in steps, others served in between, for a caller that can wait; what it asks next answers from
   * them. One read for all who wait at once. They count as read when the read began, so none is kept longer than before.
   */
  ready(): Promise<void> {
    if (!this.readSliced || (this.kept && this.now() - this.kept.at <= WAITING_KEEP_MS)) return Promise.resolve();
    if (this.reading) return this.reading;
    const at = this.now();
    const drops = this.drops;
    const reading: Promise<void> = this.readSliced()
      .then((v) => {
        if (drops === this.drops && (!this.kept || this.kept.at < at)) this.kept = { at, v };
      })
      .finally(() => {
        if (this.reading === reading) this.reading = undefined;
      });
    return (this.reading = reading);
  }

  inputs(): WaitingInputs {
    const now = this.now();
    if (!this.kept || now - this.kept.at > WAITING_KEEP_MS) this.kept = { at: now, v: this.read() };
    return this.kept.v;
  }

  onYou(me: ForMeViewer, orchestratorId: string | undefined): OnYou {
    return onYouFrom(this.inputs(), me, orchestratorId);
  }
}

/**
 * w9012: the workers' permission prompts people answered lately in this process, so the All projects chat can say under a
 * notice whether it was allowed or denied, and by whom. The worker's transcript keeps the answer for good (`decidedBy`);
 * this is a few hundred small records, read on every /api/for-me without a transcript read.
 */
export class PermissionAnswers {
  private readonly kept: { sessionId: string; requestId: string; at: string; allow: boolean; by: { userId: string; displayName: string }; audience: string[]; t: number }[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** `audience`: the user ids the worker's notices go to; the one who answered sees it too. */
  record(a: { sessionId: string; requestId: string; at: string; allow: boolean; by: { userId: string; displayName: string }; audience: readonly string[] }) {
    const audience = [...new Set([...a.audience, a.by.userId].map((u) => u.toLowerCase()))];
    this.kept.push({ sessionId: a.sessionId, requestId: a.requestId, at: a.at, allow: a.allow, by: a.by, audience, t: this.now() });
    this.prune();
  }

  /** What `userId` may read, oldest first: only their own workers' prompts and the ones they answered. */
  of(userId: string): ForMeAnswer[] {
    this.prune();
    const me = userId.toLowerCase();
    return this.kept
      .filter((a) => a.audience.includes(me))
      .map((a) => ({ sessionId: a.sessionId, requestId: a.requestId, at: a.at, allow: a.allow, ...(a.by.userId.toLowerCase() === me ? {} : { by: a.by.displayName }) }));
  }

  private prune() {
    const old = this.now() - ANSWER_KEEP_MS;
    while (this.kept.length && (this.kept.length > ANSWERS_KEPT || this.kept[0].t < old)) this.kept.shift();
  }
}

/**
 * w9012: the delegation requests decided in the last ANSWER_KEEP_MS, the newest ANSWERS_KEPT, oldest first. Delegations
 * are on every person's page (state.delegations), so nobody's is hidden; `by` is left out for the one who approved it.
 */
export function decidedDelegations(all: Iterable<DelegationRequest>, userId: string, now: number = Date.now()): ForMeDecided[] {
  const old = now - ANSWER_KEEP_MS;
  const me = userId.toLowerCase();
  const kept: { t: number; d: DelegationRequest }[] = [];
  for (const d of all) {
    if (d.status !== 'approved' && d.status !== 'rejected') continue;
    const t = d.decidedAt ? Date.parse(d.decidedAt) : NaN;
    if (t >= old) kept.push({ t, d });
  }
  kept.sort((a, b) => a.t - b.t);
  return kept.slice(-ANSWERS_KEPT).map(({ d }) => {
    const by = d.approvedBy && d.approvedBy.userId.toLowerCase() !== me ? d.approvedBy.displayName : undefined;
    return { delegationId: d.id, approved: d.status === 'approved', ...(d.autoApproved ? { auto: true } : {}), ...(by ? { by } : {}) };
  });
}

/** Where one project's answer comes from. */
export interface ForMeSources {
  /** This project's id (the hub's for Final Factory). */
  project: string;
  chat: ChatRead;
  waiting: WaitingRead;
  /** The person's own orchestrator here, if they have one yet: a read makes none. */
  orchestratorOf(userId: string): { id: string; status: string } | undefined;
  /**
   * w8945 (docs/multi-project.md §8.1 H3): the portal's own entry (its ledger and the person's portal orchestrator), not
   * the hub's project's. Each holds only its own ledger's requests.
   */
  portal?: boolean;
  /** w9012: the permission answers `userId` may read here (PermissionAnswers.of). */
  answered?(userId: string): ForMeAnswer[];
  /** w9012: the delegation requests decided lately (decidedDelegations). */
  decided?(userId: string): ForMeDecided[];
}

/** What GET /api/for-me answers `me`: their chat lines after seq `after`, what waits on them, and their newest requests' titles. */
export function forMe(d: ForMeSources, me: ForMeViewer, after: number): ForMe {
  const mine = d.orchestratorOf(me.userId);
  const all = d.waiting.inputs();
  // w8945: the portal's ledger answers at the portal's entry, the rest at the project's.
  const inputs = { ...all, work: all.work.filter((w) => (w.ledger === 'portal') === !!d.portal) };
  return {
    project: d.project,
    orchestrator: mine ? { id: mine.id, status: mine.status } : null,
    chat: mine ? d.chat.lines(mine.id, after) : [],
    cards: cardsOf(onYouFrom(inputs, me, mine?.id).items),
    // The open requests the cards are made from, WAITING_KEEP_MS old at most: not the whole ledger sorted once more per poll.
    recent: recentTitles(inputs.work, me.userId),
    ...answersOf(d, me.userId),
    ...decidedOf(d, me.userId),
  };
}

/** `decided`, only when there is one. */
function decidedOf(d: ForMeSources, userId: string): { decided?: ForMeDecided[] } {
  const a = d.decided?.(userId) ?? [];
  return a.length ? { decided: a } : {};
}

/** `answered`, only when there is one: an answer without it reads the same as before w9012. */
function answersOf(d: ForMeSources, userId: string): { answered?: ForMeAnswer[] } {
  const a = d.answered?.(userId) ?? [];
  return a.length ? { answered: a } : {};
}
