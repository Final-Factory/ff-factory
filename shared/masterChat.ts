// The All projects view's page-side rules (docs/master-view.md), kept free of the page so `node --test` loads them:
// how one project's read joins what the page already holds.
import type { ForMe, ForMeAnswer, ForMeCard, ForMeDecided, ForMeLine } from './forMe.ts';

/** What the page holds of one project's reads (web/src/master.ts adds the tab's name and paths). */
export interface HeldProject {
  orchestrator: { id: string; status: string } | null;
  chat: ForMeLine[];
  cards: ForMeCard[];
  recent: string[];
  /** w9012: the permission answers the project's last read named (ForMe.answered). */
  answered?: ForMeAnswer[];
  /** w9012: the delegation requests decided lately (ForMe.decided). */
  decided?: ForMeDecided[];
  error?: string;
  loaded: boolean;
}

const sameJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * `q` with the read `r` joined in: new lines after the ones held (at most `keep`), the cards and titles as they are now.
 *
 * w8938: a read that changes nothing answers `q` itself, and a part that did not change keeps its own array, so the page
 * draws nothing for it. The view reads every project every few seconds; before this each read made a new project object,
 * and the whole chat (every line's Markdown) was drawn again for a poll that brought nothing.
 */
export function mergeRead<T extends HeldProject>(q: T, r: ForMe, keep: number): T {
  // A new orchestrator starts its seqs again: its chat replaces the last one's.
  const fresh = q.orchestrator?.id !== r.orchestrator?.id;
  const have = new Set(fresh ? [] : q.chat.map((l) => l.seq));
  const added = r.chat.filter((l) => !have.has(l.seq));
  const chat = fresh ? (q.chat.length || added.length ? added.slice(-keep) : q.chat) : added.length ? [...q.chat, ...added].slice(-keep) : q.chat;
  const orchestrator = q.orchestrator?.id === r.orchestrator?.id && q.orchestrator?.status === r.orchestrator?.status && !q.orchestrator === !r.orchestrator ? q.orchestrator : r.orchestrator;
  const cards = sameJson(q.cards, r.cards) ? q.cards : r.cards;
  const recent = sameJson(q.recent, r.recent) ? q.recent : r.recent;
  const answered = sameJson(q.answered ?? [], r.answered ?? []) ? q.answered : r.answered;
  const decided = sameJson(q.decided ?? [], r.decided ?? []) ? q.decided : r.decided;
  if (q.loaded && q.error === undefined && chat === q.chat && orchestrator === q.orchestrator && cards === q.cards && recent === q.recent && answered === q.answered && decided === q.decided) return q;
  return { ...q, orchestrator, chat, cards, recent, answered, decided, loaded: true, error: undefined };
}

/** `q` after a read that failed: the same object when it already says so. */
export function failedRead<T extends HeldProject>(q: T, error: string): T {
  return q.loaded && q.error === error ? q : { ...q, loaded: true, error };
}

// ---- a message on its way (w8938): shown the moment it is sent, until its project's chat shows it.

/** One project a message goes to. */
export interface PendingLeg {
  project: string;
  /** The orchestrator and the last line held of it when the message was sent: its line is a new one after that. */
  orchestrator: string | null;
  floor: number;
  /** The project took the message (its POST answered). */
  posted: boolean;
}

/** A message the person sent that its project's chat does not show yet. `legs` is empty while its project is worked out. */
export interface PendingSend {
  id: string;
  at: string;
  text: string;
  images: number;
  voice: boolean;
  /** The words it replies to. */
  quote?: string;
  legs: PendingLeg[];
}

/** A leg for `project` as its chat stands now. */
export const legFor = (project: string, held: HeldProject | undefined): PendingLeg => ({ project, orchestrator: held?.orchestrator?.id ?? null, floor: held?.chat.at(-1)?.seq ?? 0, posted: false });

/**
 * `pending` without the legs their projects' chats now show, and without the messages left with none.
 *
 * A leg is shown by the next line of the person's own in its project after the one held when it was sent; each line shows
 * one leg, oldest message first. (A line written from another device in the same second can stand in for it: the message
 * then leaves this list one read early, and its own line follows.) A new orchestrator starts its numbers again, so every
 * line of it counts as new. Nothing to drop answers `pending` itself.
 */
export function settle(pending: readonly PendingSend[], projectOf: (id: string) => HeldProject | undefined): readonly PendingSend[] {
  const claimed = new Map<string, Set<number>>();
  let changed = false;
  const next: PendingSend[] = [];
  for (const m of pending) {
    const legs = m.legs.filter((leg) => {
      const p = projectOf(leg.project);
      if (!p) return true;
      const floor = (p.orchestrator?.id ?? null) === leg.orchestrator ? leg.floor : 0;
      const taken = claimed.get(leg.project) ?? new Set<number>();
      claimed.set(leg.project, taken);
      const line = p.chat.find((l) => l.from === 'person' && l.seq > floor && !taken.has(l.seq));
      if (!line) return true;
      taken.add(line.seq);
      return false;
    });
    if (legs.length === m.legs.length) next.push(m);
    else {
      changed = true;
      if (legs.length) next.push({ ...m, legs });
    }
  }
  return changed ? next : pending;
}

/** Statuses in which an orchestrator is at work on its turn (a held permission is a card in Waiting, not work). */
const AT_WORK: Record<string, 'working' | 'starting'> = { running: 'working', starting: 'starting' };
export const atWork = (p: HeldProject): 'working' | 'starting' | undefined => (p.error ? undefined : AT_WORK[p.orchestrator?.status ?? '']);

/**
 * How long to wait before the next read of a project that is hot (its orchestrator is at work, or the person just wrote to
 * it): a second, or four times what its last read took when that is more, and never slower than the calm pace. A portal
 * that answers slowly is so asked less, not more.
 */
export const hotWait = (lastReadMs: number, calmMs: number, hotMs = 1000): number => Math.min(calmMs, Math.max(hotMs, Math.round(lastReadMs * 4)));

/**
 * How long until a project is read again. The quick pace is for a person who is there: `seen` is the page being visible,
 * `there` that they touched it lately (a view left open overnight is read at the calm pace, as before w8938), `busy` that
 * the project's orchestrator is at work or they just wrote to it.
 */
export function readPace(q: { seen: boolean; there: boolean; busy: boolean; lastReadMs: number }, calmMs: number, awayMs: number): number {
  if (!q.seen) return awayMs;
  return q.there && q.busy ? hotWait(q.lastReadMs, calmMs) : calmMs;
}

/**
 * w8938: does a page load come back to the All projects view this browser tab had open? Only a load that returns to where
 * the person was: a reload (theirs, or the page's own after a deploy), or Back and Forward into the page. A load that goes
 * somewhere (a link, a typed address, a bookmark, a notification that opens the page) shows its target: the view on top of
 * it would hide the very thing the person asked for. `kind` is the load's PerformanceNavigationTiming type; a browser that
 * does not say (undefined) keeps the view, as every load did before.
 */
export function opensAtLoad(stored: boolean, kind: string | undefined): boolean {
  if (!stored) return false;
  return kind === undefined || kind === 'reload' || kind === 'back_forward';
}

// ---- the view with nothing in it (w8938): what the empty chat offers, and what the Waiting list says when it holds no
// card. Both were one grey sentence, and the list said "Nothing waits on you in any project." while a project did not
// answer at all, which nobody can know of a project that was not read.

/** "A", "A and B", "A, B and C". */
export const andList = (names: readonly string[]): string => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** A first message the empty chat offers: the chip's words, and the message it puts in the box. */
export interface MasterStarter {
  label: string;
  text: string;
}

/**
 * The empty chat's starters, for the projects that answer (`names`). The message names each of them: a name in a message
 * is what sends it there for sure (shared/masterRoute.ts namedIn), and every project named answers in the one chat. A
 * starter that named none would open "Which project is this for?" on a person's first click. The chip keeps the short
 * words; the box shows the whole message before it is sent. No project answers: no starter.
 */
export function masterStarters(names: readonly string[]): MasterStarter[] {
  if (!names.length) return [];
  const all = andList(names);
  return [
    { label: "What's running, and what needs me?", text: `What's running in ${all}, and what needs me?` },
    { label: 'What changed since yesterday?', text: `What changed in ${all} since yesterday?` },
    { label: 'What should I look at first?', text: `What should I look at first in ${all}?` },
  ];
}

/** What the sentences below read of a project: its name and why its last read failed (web/src/master.ts errorText). */
export interface ReadProject {
  name: string;
  error?: string;
  loaded: boolean;
}

/** The reason a project's cell gives when it is not running (the hub's 502, 503 or 504; web/src/master.ts errorText). */
export const NOT_RUNNING = 'not running';

/**
 * One sentence on the projects that could not be read: "Wingman is not running.", "Wingman and Lens Scout are not
 * running.", "Wingman did not answer.", or both kinds in one. Empty when every project answered.
 */
export function unreadSentence(projects: readonly ReadProject[]): string {
  const stopped = projects.filter((p) => p.error === NOT_RUNNING).map((p) => p.name);
  const silent = projects.filter((p) => p.error && p.error !== NOT_RUNNING).map((p) => p.name);
  const parts = [stopped.length ? `${andList(stopped)} ${stopped.length > 1 ? 'are' : 'is'} not running` : '', silent.length ? `${andList(silent)} did not answer` : ''].filter(Boolean);
  return parts.length ? `${parts.join(', and ')}.` : '';
}

/** Under the cards of the projects that answered: the ones that did not, and what happens next. Empty when all answered. */
export function unreadNote(projects: readonly ReadProject[]): string {
  const down = unreadSentence(projects);
  return down ? `${down} What waits on you there shows once ${projects.filter((p) => p.error).length > 1 ? 'they answer' : 'it answers'}.` : '';
}

/**
 * The empty chat when none of the person's projects answers: a message cannot be taken, so the chat says that instead of
 * asking for one. Null while one answers, and for a person who holds no project.
 */
export function noneAnswers(projects: readonly ReadProject[]): { title: string; note: string } | null {
  if (!projects.length || projects.some((p) => !p.error)) return null;
  const one = projects.length === 1;
  return { title: one ? `${projects[0].name} is not answering` : 'None of your projects is answering', note: `${unreadSentence(projects)} This page keeps trying. A message sent now can't be delivered: it comes back to the box, to send again once ${one ? 'it answers' : 'one of them answers'}.` };
}

/**
 * The message box's grey words: whom a message reaches right now. The box stays while no project answers (a draft is
 * never taken from under the person, and a send then comes back with the reason), so its words say that nobody answers.
 */
export function masterPlaceholder(projects: readonly ReadProject[], to?: { name: string; reply?: boolean }): string {
  if (noneAnswers(projects)) return projects.length === 1 ? `${projects[0].name} is not answering yet` : 'No project is answering yet';
  // A message aimed at one project, or a reply (which goes to its message's project), says whom it reaches (w8982).
  if (to) return `${to.reply ? 'Reply to' : 'Message'} ${to.name}`;
  return projects.length === 1 ? `Message ${projects[0].name}` : 'Message any of your projects';
}

/**
 * What the Waiting list says when it holds no card.
 * reading: a first read is still out. clear: every project answered and nothing waits. partial: some answered, and
 * nothing waits in those. unread: none answered, so nothing is known.
 */
/** The words every "nothing waits on you" state says, word for word (w8983 item 8): the project's Waiting on you panel, the
 * dispatcher's Waiting tab and All projects (web/src/components/NothingWaits.tsx). */
export const NOTHING_WAITS = 'Nothing waits on you';
export const NOTHING_WAITS_NOTE = 'Questions, approvals and permission prompts land here the moment an agent asks.';

export interface WaitingNone {
  tone: 'reading' | 'clear' | 'partial' | 'unread' | 'empty';
  title: string;
  note: string;
  /** After the first-read cap: the quiet row for the projects whose first read is still out ("Still reading Wingman…"). */
  still?: string;
}

/**
 * How long All projects waits for every project's first read before it shows the ones that answered (w8980). A project
 * still out then gets a quiet "Still reading <name>…" row, and its lines and cards land after what is already shown.
 */
export const FIRST_READ_CAP_MS = 2000;

/**
 * Where a line of All projects' chat stands once the cap has passed (w8980), so a project read late never moves what is
 * already on screen: the lines from before the cap of the projects read in time (0), then those of the projects read
 * late (1, where the "Still reading" row stood), then every line since the cap in time order (2). Before the cap: 0.
 */
export function linePhase(at: string, late: boolean, capAt: string | undefined): number {
  if (!capAt) return 0;
  return at > capAt ? 2 : late ? 1 : 0;
}

/** The quiet row for projects whose first read is still out after the cap; empty when none is. */
export function stillReading(projects: readonly ReadProject[]): string {
  const out = projects.filter((p) => !p.loaded).map((p) => p.name);
  return out.length ? `Still reading ${andList(out)}…` : '';
}

/**
 * Whether All projects still shows only "Reading your projects…": until the list of projects has landed, and until every
 * project's first read is in, or the cap has passed and at least one is (w8980).
 */
export function stillWaiting(projects: readonly ReadProject[], known: boolean, capped: boolean): boolean {
  if (!known) return true;
  const out = projects.filter((p) => !p.loaded).length;
  return out > 0 && (!capped || out === projects.length);
}

/**
 * The Waiting list with no card in it. `known` is false until the person's list of projects has landed. "Nothing waits on
 * you" is said only of projects that answered: one that did not is named, with what happens next.
 */
export function waitingNone(all: readonly ReadProject[], known = true, capped = false): WaitingNone {
  if (stillWaiting(all, known, capped)) return { tone: 'reading', title: 'Reading your projects…', note: '' };
  const still = stillReading(all);
  const said = waitingRead(all.filter((p) => p.loaded), !!still);
  return still ? { ...said, still } : said;
}

/** The Waiting list's empty words over the projects that were read; `more` when others are still being read. */
function waitingRead(projects: readonly ReadProject[], more: boolean): WaitingNone {
  // No project: nothing waits, and no project is said to be watched. The plain check: the green one is for projects
  // that answered.
  if (!projects.length) return { tone: 'empty', title: 'Nothing waits on you', note: 'Questions, approvals and permission prompts land here once you have a project.' };
  const down = unreadSentence(projects);
  if (!down && more) return { tone: 'partial', title: `Nothing waits on you in ${projects.length <= 3 ? andList(projects.map((p) => p.name)) : `the ${projects.length} projects read`}`, note: '' };
  if (!down) return { tone: 'clear', title: NOTHING_WAITS, note: NOTHING_WAITS_NOTE };
  const read = projects.filter((p) => !p.error).map((p) => p.name);
  const they = projects.length - read.length > 1 ? 'they answer' : 'it answers';
  if (!read.length) return { tone: 'unread', title: "Can't tell what waits on you", note: `${down} This page keeps trying, and what waits on you shows once ${they}.` };
  return { tone: 'partial', title: `Nothing waits on you in ${read.length <= 3 ? andList(read) : `your other ${read.length} projects`}`, note: unreadNote(projects) };
}

// ---- a notice and its card (w8979): a notice in the chat leads to the card it stands for in Waiting on you.

/** What a notice needs to find its card: what parseNotice (shared/notices.ts) reads of it. */
export interface NoticeRef {
  kind: string;
  workId?: string;
  sessionId?: string;
  requestId?: string;
}

/**
 * A notice's card in its project, as the project's cards stand now. `waiting`: the card is in Waiting on you (its key is
 * the one data-testid master-card-<project>-<key> uses), with the prompt a permission answers. `done`: nothing of it waits
 * on the person any more. Undefined: a notice that has no card (another person's message), or a project not read yet.
 * w9012: a delegation that waits carries its id (it is approved from the notice). One that is done carries its `answer`
 * (a permission allowed or denied, a delegation approved or rejected), `auto` for a delegation its agent's rules approved,
 * and `by`, who answered when it was not the person, when its project still knows (ForMe.answered, ForMe.decided).
 */
export type NoticeAnswer = 'allow' | 'deny' | 'approve' | 'reject';
export type NoticeLink =
  | { state: 'waiting'; key: string; permission?: { sessionId: string; requestId: string }; delegation?: string }
  | { state: 'done'; answer?: NoticeAnswer; auto?: true; by?: string };

/** A permission notice comes a moment after its prompt: a prompt made this long after the notice is a later one. */
export const PROMPT_SLACK_MS = 15_000;

/**
 * The card `n` stands for among `cards` (its project's, or undefined before a read). A question ([needs you] wNNN) is its
 * request's card, the digest the project's first question; a delegation its own card. A worker's permission is the prompt of
 * that worker made by the notice's time (`at`) and after the worker's notice before it (`since`): a worker asks again after an
 * answer, and its older notice must not offer to answer the new prompt.
 */
export function noticeLink(
  n: NoticeRef,
  cards: readonly ForMeCard[] | undefined,
  at: string,
  since?: string,
  known: { answered?: readonly ForMeAnswer[]; decided?: readonly ForMeDecided[] } = {},
): NoticeLink | undefined {
  if (!cards) return undefined;
  const { answered, decided } = known;
  if (n.kind === 'worker-permission') {
    if (!n.sessionId) return undefined;
    const upTo = Date.parse(at) + PROMPT_SLACK_MS;
    const from = since ? Date.parse(since) : -Infinity;
    for (const c of cards) {
      if (c.kind !== 'permission' || c.sessionId !== n.sessionId) continue;
      const t = Date.parse(c.at);
      if (t <= upTo && t > from) return { state: 'waiting', key: c.key, permission: { sessionId: c.sessionId, requestId: c.requestId } };
    }
    // w9012: how it was answered, the newest answer to a prompt of that worker in the same span.
    for (let i = (answered?.length ?? 0) - 1; i >= 0; i--) {
      const a = answered![i];
      const t = Date.parse(a.at);
      if (a.sessionId === n.sessionId && t <= upTo && t > from) return { state: 'done', answer: a.allow ? 'allow' : 'deny', ...(a.by ? { by: a.by } : {}) };
    }
    return { state: 'done' };
  }
  if (n.kind === 'needs-you') {
    const c = cards.find((x) => (x.kind === 'wait' || x.kind === 'ask') && (!n.workId || x.w?.id === n.workId));
    return c ? { state: 'waiting', key: c.key } : { state: 'done' };
  }
  if (n.kind === 'delegation-request' && n.requestId) {
    const c = cards.find((x) => x.kind === 'delegation' && x.delegationId === n.requestId);
    if (c?.kind === 'delegation') return { state: 'waiting', key: c.key, delegation: c.delegationId };
    // w9012: how it was decided, when it was decided lately.
    const d = decided?.find((x) => x.delegationId === n.requestId);
    if (!d) return { state: 'done' };
    return { state: 'done', answer: d.approved ? 'approve' : 'reject', ...(d.auto ? { auto: true } : {}), ...(d.by ? { by: d.by } : {}) };
  }
  return undefined;
}
