// The Waiting on input cards lothsahn could not answer on 2026-12-12 (w9022: "There are 18 cards on the dispatcher pane but
// I don't understand enough context to answer ... There a lots of words but they're not all relevant and then relevant
// sections are cut off"), rebuilt from what his orchestrator's list_work read that morning: hand-up cards whose "What it
// is" was "For lothsahn." or "Follow-up to w8789." and whose follow-ups' titles were cut at 70 characters (four at most),
// and question cards whose context sat under the answers. The unit test (server/w9022Cards.test.ts) and the screenshot test
// (e2e/w9022Cards.spec.ts) both read it.
import type { Ask } from '../../shared/ask.ts';
import type { Requester, WorkItem } from '../../shared/types.ts';

const ago = (now: number, min: number) => new Date(now - min * 60_000).toISOString();

const base = (now: number, id: string, by: Requester, extra: Partial<WorkItem>): WorkItem =>
  ({
    id,
    title: id,
    brief: '',
    priority: 'normal',
    keys: [],
    requestedBy: by,
    requesters: [by],
    humanAsked: true,
    status: 'active',
    createdAt: ago(now, 3000),
    updatedAt: ago(now, 30),
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    ...extra,
  }) as WorkItem;

/** Three follow-ups with titles longer than the 70 characters the old card kept. */
export const GAP8_FOLLOW_UPS = [
  {
    title: 'FFU mobile station: brake to a stop over 1.5 s after Disable Transit instead of stopping dead in one tick',
    brief: 'When a player turns off transit, the station should slow evenly to rest over about 1.5 seconds, as FF1 does, instead of its speed dropping to zero in one tick. Add a sim test that the speed falls monotonically and a still pair of the before and after.',
  },
  {
    title: 'FFU mobile station: pass-through stops on a route keep the station moving at cruise speed through the waypoint',
    brief: 'A route stop marked pass-through should not brake: the station keeps its cruise speed through the waypoint and turns toward the next one.',
  },
  {
    title: 'FFU mobile station: fog of war reveals the cells the station flies through, the same radius as FF1',
    brief: 'Cells the station passes are revealed with the radius FF1 uses.',
  },
];

/** A question longer than any line limit, with its decision in its last sentence. */
export const LONG_QUESTION =
  'The Hold slot polish is built and matches FF1 everywhere except the count tab: in FF1 the count sits in a dark tab that overlaps the slot frame by 4 px, but in FFU the slot frame is drawn by the shared panel shader, so the tab either overlaps it (and the frame shows through the tab at 125% UI scale, a 1 px seam) or sits beside it (no seam, but the slot reads 6 px wider than FF1\'s). Which should the count tab do on a Hold slot: overlap the frame like FF1 and accept the seam at 125%, or sit beside the frame with no seam?';

export const COUNT_TAB_ASK: Ask = {
  question: LONG_QUESTION,
  options: [
    { label: 'Sit beside the frame', description: 'No seam at any scale; the slot is 6 px wider than FF1’s. Ships with the polish PR today.', recommended: true },
    { label: 'Overlap the frame like FF1', description: 'Looks like FF1 at 100%; a 1 px seam shows at 125% until the panel shader is split (about a day).' },
  ],
};

/** The cases, at `now`, for person `p` (lothsahn on the live portal; the e2e tester). */
export function w9022Cases(now: number, p: Requester) {
  const handedAt = ago(now, 47 * 60);
  return [
    // A hand-up of one, its request's brief opening on "For lothsahn." (the live card's "What it is").
    base(now, 'w5768', p, {
      title: 'Per-worker caps: watch a week of warn peaks on every machine',
      brief: 'For lothsahn.\n\nWatch each machine\'s per-worker memory and CPU caps in warn mode for a week, and record the peaks, so the caps can be set from real numbers.',
      handedUp: {
        worker: '5b1c0e2a',
        at: handedAt,
        count: 1,
        items: [{ title: 'w5554 follow-up: turn worker caps to enforce after a week of warn peaks', brief: 'Move each machine\'s per-worker caps from warn to enforce once a week of real peaks shows the caps are right (none was hit in the week to 2026-12-10).' }],
        to: [p.userId],
        filed: [],
        card: ago(now, 35 * 60),
      },
    }),
    // A hand-up of three, its brief opening on a provenance line.
    base(now, 'w8571', p, {
      title: 'FFU mobile station: close gap 8 (motion) of the gap list',
      brief: "Gap 8 of w8506's mobile-station gap list.\n\nThe FFU station's motion differs from FF1's in three ways the gap list names: braking, pass-through stops and fog. This request found them and handed each up as its own request.",
      handedUp: { worker: '0a9d33f1', at: ago(now, 4 * 24 * 60), count: 3, items: GAP8_FOLLOW_UPS, to: [p.userId], filed: [], card: ago(now, 4 * 24 * 60 - 12 * 60) },
    }),
    // A worker's waiting_on_person card with a long question; its brief opens on "Part of:".
    base(now, 'w8954', p, {
      title: 'FFU Hold window: slot polish to match FF1',
      brief: 'Part of: w8331 (FFU must look identical to FF1, lothsahn).\n\nPolish the Hold window\'s slots so they match FF1\'s: frame, count tab, hover and drag highlight.',
      sessionIds: ['7d2e19aa'],
      needsYou: {
        key: 'declared:7d2e19aa:x',
        kind: 'declared',
        question: 'waiting on lothsahn to pick how the count tab sits on a Hold slot',
        who: [p.displayName],
        to: [p.userId],
        at: ago(now, 22 * 60),
        worker: '7d2e19aa',
        previews: [],
        prs: [],
        asks: [COUNT_TAB_ASK],
        about: "The Hold's slot polish is built, but the count tab can't both look like FF1's and stay seamless at 125% UI scale; the polish PR waits on this pick.",
        after: 'I finish the picked tab, push the polish PR and merge it on green CI.',
      },
    }),
    // A free-text wait (no answers to pick), its brief opening on "From w8608 (...)".
    base(now, 'w8710', p, {
      title: 'FFU: a New Game reaches a flying station',
      brief: 'From w8608 (lothsahn: check a New Game reaches a flying station).\n\nPlay a New Game in FFU from the menu until the starting station flies, and fix what stops it.',
      sessionIds: ['c41f0b77'],
      needsYou: {
        key: 'declared:c41f0b77:x',
        kind: 'declared',
        question: 'A New Game now reaches a flying station in 6 minutes on every machine I tried, but the tutorial asks the player to build a Thruster before the Thruster recipe is unlocked, so a new player is stuck at step 4 unless they already know to research Propulsion first. Should I reorder the tutorial so research comes first, unlock the Thruster recipe at the start, or leave the tutorial to w8331\'s tutorial pass and close this as done?',
        who: [p.displayName],
        to: [p.userId],
        at: ago(now, 5 * 60),
        worker: 'c41f0b77',
        previews: [],
        prs: [],
      },
    }),
  ];
}
