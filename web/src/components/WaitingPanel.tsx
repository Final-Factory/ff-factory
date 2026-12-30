// The Waiting on you list (w6825, layout B of r228): the orchestrator page's right panel on a wide window, its own page on a
// narrower one (the header's "N waiting on you" button, the phone's bell). Permission prompts on top, in full; every other
// item a folded row, one card open in full; an answered card leaves a one-line receipt and the next one opens. The cards
// are the Waiting on input tab's own (WaitCard, AskWaitCard, PermissionCard, DelegationActions): a click sends exactly what
// it sends there.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppState } from '../../../shared/types';
import { holdsWorker, ownerAnswersFor, receiptFor, type OnYouItem, type WaitingItem } from '../../../shared/waiting';
import { waitedFor } from '../../../shared/waitSummary';
import { partCardId } from '../../../shared/questionCard';
import { splitMedia } from '../../../shared/ask';
import { promptFrom, sessionRoute, useOnYou } from '../attention';
import { openWait, sessionIndex, useStore, type AnsweredCard } from '../store';
import { useKeepScroll } from '../scrollKeep';
import { navigate, useNow } from '../util';
import { Markdown } from './Markdown';
import { DelegationActions } from './StandingPanel';
import { PermissionCard } from './Transcript';
import { AskWaitCard, WaitCard } from './WaitingTab';
import { Icon } from './ui';
import { NothingWaits } from './NothingWaits';
import { AnsweredForYou } from './AnsweredForYou';
import { notReviewedWhy } from '../../../shared/cardReview';

type Card = Exclude<OnYouItem, { kind: 'permission' }>;
type Answered = Record<string, AnsweredCard>;

/** The receipt an item's card left when it was answered here, if it was. */
export function answeredOf(it: Card, answered: Answered): AnsweredCard | undefined {
  switch (it.kind) {
    case 'wait': {
      const { w, since } = it.item;
      // w6925: a question's own card of several has its own receipt.
      if (it.part) return receiptFor(answered, partCardId(w.id, it.part), since);
      return receiptFor(answered, `wait.${w.id}`, since) ?? receiptFor(answered, `approve.${w.id}`, since) ?? receiptFor(answered, `handup.${w.id}`, since);
    }
    case 'ask':
      return answered[`ask.${it.item.sessionId}.${it.item.a.seq}`];
    case 'delegation':
      return answered[`deleg.${it.delegationId}`];
  }
}

/**
 * The card open in the list: the one the person opened if it is not answered yet, else the next one not answered after it,
 * else the first one not answered.
 */
export function openKey(cards: readonly Card[], answered: Answered, wanted: string | null): string | null {
  const free = (c: Card) => !answeredOf(c, answered);
  const at = wanted ? cards.findIndex((c) => c.key === wanted) : -1;
  if (at >= 0) {
    const next = cards.slice(at).find(free);
    if (next) return next.key;
  }
  return cards.find(free)?.key ?? null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "1 permission prompt, 1 agent's request, 3 requests and 10 questions from your orchestrator." */
export function countLine(items: readonly OnYouItem[]): string {
  let perm = 0;
  let deleg = 0;
  let wait = 0;
  let ask = 0;
  for (const i of items) {
    if (i.kind === 'permission') perm++;
    else if (i.kind === 'delegation') deleg++;
    else if (i.kind === 'wait') wait++;
    else if (i.kind === 'ask') ask++;
  }
  const parts = [
    perm && plural(perm, 'permission prompt', 'permission prompts'),
    deleg && plural(deleg, "agent's request", "agents' requests"),
    wait && plural(wait, 'request', 'requests'),
    ask && plural(ask, 'question from your orchestrator', 'questions from your orchestrator'),
  ].filter(Boolean) as string[];
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : (parts[0] ?? '');
}

/** What a folded row says: the question, its chips, how long it has waited and what it is about. */
function rowWords(app: AppState, it: Card): { question: string; chips: string[]; about: string } {
  switch (it.kind) {
    case 'delegation': {
      const d = app.delegations.find((x) => x.id === it.delegationId);
      return { question: d?.title ?? 'A standing agent wants a worker', chips: ['Wants a worker'], about: d?.agentName ?? 'a standing agent' };
    }
    case 'wait': {
      const { w, ask } = it.item;
      // w6925 + w9238: always show the actual structured question when one exists (both multi-card parts and single-question cards),
      // never a summary `what` or worker status line in its place.
      const asks = w.needsYou && !w.needsYou.answered && w.needsYou.asks?.length ? w.needsYou.asks : w.question?.asks;
      const openIdx = it.part
        ? it.part.index
        : asks?.findIndex((_, i) => !(w.needsYou?.answeredAsks ?? []).includes(i));
      const one = openIdx !== undefined && openIdx >= 0 ? asks?.[openIdx] : undefined;
      const q = one ? splitMedia(one.question).text : w.needsYou && !w.needsYou.answered ? w.needsYou.question : w.question?.text ?? w.flag?.text ?? it.item.text;
      const chips = [ask === 'approve' ? 'Approve or decline' : '', it.part ? `Question ${it.part.index + 1} of ${it.part.of}` : '', it.holds ? 'A worker waits on this' : '', notReviewedWhy(w) ? 'Not reviewed' : ''].filter(Boolean);
      return { question: ask === 'approve' ? `${w.title}` : q, chips, about: `${w.id} · ${clip(w.title, 60)}` };
    }
    case 'ask': {
      const { a, w } = it.item;
      return { question: a.ask.question, chips: it.holds ? ['A worker waits on this'] : [], about: w ? `${w.id} · ${clip(w.title, 60)}` : 'your orchestrator' };
    }
  }
}

/** One item's card in full: the same component and the same click as the Waiting on input tab's. */
export function OnYouCard({ app, it, now }: { app: AppState; it: Card; now: number }) {
  switch (it.kind) {
    case 'wait': {
      // Its worker's permission prompts are on top of the list already (onYou): the card does not show them again.
      const forOwner = it.item.mine ? undefined : ownerAnswersFor(it.item.w, it.item.live, app.me, app.owners);
      return <WaitCard app={app} item={it.item} now={now} holds={it.holds} promptsOnTop {...(forOwner ? { forOwner } : {})} {...(it.part ? { part: it.part } : {})} />;
    }
    case 'ask':
      return <AskWaitCard app={app} item={it.item} now={now} holds={it.holds} />;
    case 'delegation': {
      const d = app.delegations.find((x) => x.id === it.delegationId);
      if (!d) return null;
      return (
        <div className="wp-deleg" data-testid={`wp-deleg-${d.id}`}>
          <div className="wp-deleg-head">
            <strong>{d.agentName} wants a worker</strong>
            <span className="dim small">waiting {waitedFor(d.createdAt, now)}</span>
          </div>
          <div className="wp-deleg-title">{d.title}</div>
          <div className="wp-deleg-task small">
            <Markdown text={d.task} />
          </div>
          <DelegationActions d={d} />
        </div>
      );
    }
  }
}

function Receipt({ r, k }: { r: AnsweredCard; k: string }) {
  return (
    <div className="wp-receipt" data-testid={`wp-receipt-${k}`}>
      <Icon name="check" size={14} />
      <div className="wp-receipt-text">
        <div className="wp-receipt-line">You answered: {clip(r.text, 140)}</div>
        <div className="dim small ellipsis">{r.question}</div>
      </div>
    </div>
  );
}

/** A receipt stays this long after its item has left the list (the server saw the answer). */
const RECEIPT_MS = 15 * 60_000;

export const WaitingPanel = memo(function WaitingPanel({ app, page }: { app: AppState; page?: boolean }) {
  const now = useNow(30_000);
  const { list } = useOnYou();
  const answered = useStore((s) => s.answered);
  const wanted = useStore((s) => s.waitOpen);
  const [openOther, setOpenOther] = useState<string | null>(null);
  const prompts = useMemo(() => list.items.filter((i): i is Extract<OnYouItem, { kind: 'permission' }> => i.kind === 'permission'), [list]);
  const cards = useMemo(() => list.items.filter((i): i is Card => i.kind !== 'permission'), [list]);
  const open = openKey(cards, answered, wanted);
  // Receipts of cards answered here whose items have since left the list, newest first.
  const gone = useMemo(() => {
    const listed = new Set<string>();
    for (const c of cards) {
      if (c.kind === 'wait') {
        ['wait', 'approve', 'handup'].forEach((p) => listed.add(`${p}.${c.item.w.id}`));
        if (c.part) listed.add(partCardId(c.item.w.id, c.part));
      }
      else if (c.kind === 'ask') listed.add(`ask.${c.item.sessionId}.${c.item.a.seq}`);
      else listed.add(`deleg.${c.delegationId}`);
    }
    return Object.entries(answered)
      .filter(([id, r]) => !listed.has(id) && now - r.at < RECEIPT_MS)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 3);
  }, [answered, cards, now]);
  const scroll = useKeepScroll(page ? 'waiting-page' : 'waiting-panel');
  const root = useRef<HTMLDivElement | null>(null);
  const setScrollEl = useCallback(
    (el: HTMLDivElement | null) => {
      root.current = el;
      scroll(el);
    },
    [scroll],
  );
  // A row clicked elsewhere (the sidebar's Needs you, a notice's Answer) brings its card into view, and marks it: a card
  // already open and in view showed nothing for the press (w9956, a fresh critic).
  const asks = useStore((s) => s.waitOpenN);
  useEffect(() => {
    if (!wanted) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(wanted)}"]`);
    if (!el) return;
    // On the phone's page, at the top: "nearest" left it half under the fold (a critic).
    el.scrollIntoView({ block: page ? 'start' : 'nearest' });
    // The ring on the card itself, so it follows the card's rounded corners (a critic: square on a round card).
    const card = (el.firstElementChild as HTMLElement | null) ?? el;
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
    const t = setTimeout(() => card.classList.remove('flash'), 1600);
    return () => clearTimeout(t);
  }, [wanted, asks, page]);
  const byId = sessionIndex(app.sessions);
  const total = list.items.length;
  return (
    <section className={`wp ${page ? 'wp-page' : 'wp-panel'}`} data-testid="waiting-panel" aria-label="Waiting on you">
      <header className="wp-head">
        <div className="wp-title">
          {page && (
            <button className="btn btn-ghost btn-icon" onClick={() => navigate({ view: 'home' })} title="Back" aria-label="Back">
              <Icon name="back" />
            </button>
          )}
          <Icon name="bell" size={16} />
          <h2 className="pane-title">Waiting on you</h2>
          <span className={total ? 'wp-count' : 'wp-count wp-count-none'} data-testid="waiting-panel-count">
            {total}
          </span>
        </div>
        {total > 0 && (
          <p className="dim small wp-sub">
            {countLine(list.items)}. First what blocks an agent or a worker, then oldest first.
          </p>
        )}
      </header>
      <div className="wp-scroll" ref={setScrollEl}>
        {prompts.length > 0 && (
          <section className="wp-sec" data-testid="wp-prompts">
            <h3 className="wp-h">Permission prompts · {prompts.length}</h3>
            {prompts.map((it) => {
              const s = byId.get(it.sessionId);
              const p = s?.pendingPermissions.find((x) => x.requestId === it.requestId);
              if (!s || !p) return null;
              return (
                <div key={it.key} className="wp-prompt" data-key={it.key}>
                  <PermissionCard
                    sessionId={s.id}
                    requestId={p.requestId}
                    toolName={p.toolName}
                    input={p.input}
                    {...(p.reason ? { reason: p.reason } : {})}
                    pending
                    who={promptFrom(s, app)}
                    aside={<span className="dim small wp-aside">waiting {waitedFor(p.createdAt, now)}</span>}
                    links={
                      <button className="link-btn wp-open-agent" onClick={() => navigate(sessionRoute(s, app))}>
                        Open the agent <Icon name="chevron" size={11} />
                      </button>
                    }
                  />
                </div>
              );
            })}
          </section>
        )}
        {(cards.length > 0 || gone.length > 0) && (
          <section className="wp-sec" data-testid="wp-cards">
            <h3 className="wp-h">Questions and approvals · {cards.filter((c) => !answeredOf(c, answered)).length}</h3>
            {gone.map(([id, r]) => (
              <Receipt key={id} r={r} k={id} />
            ))}
            {cards.map((it) => {
              const r = answeredOf(it, answered);
              if (r) return <Receipt key={it.key} r={r} k={it.key} />;
              if (it.key === open)
                return (
                  <div key={it.key} className="wp-open" data-key={it.key} data-testid={`wp-open-${it.key}`}>
                    <OnYouCard app={app} it={it} now={now} />
                  </div>
                );
              const words = rowWords(app, it);
              return (
                <button key={it.key} className={`wp-row${it.holds ? ' wp-row-holding' : ''}`} data-key={it.key} data-testid={`wp-row-${it.key}`} onClick={() => openWait(it.key)}>
                  <span className="wp-row-body">
                    <span className="wp-row-q">{words.question}</span>
                    <span className="wp-row-meta small">
                      {words.chips.map((c) => (
                        <span key={c} className="chip chip-amber wp-chip">
                          {c}
                        </span>
                      ))}
                      <span className="dim">
                        waiting {waitedFor(it.at, now)} · {words.about}
                      </span>
                    </span>
                  </span>
                  <Icon name="chevron" size={14} />
                </button>
              );
            })}
          </section>
        )}
        {total === 0 && (
          <NothingWaits testId="wp-empty" />
        )}
        {list.others.length > 0 && (
          <section className="wp-sec" data-testid="wp-others">
            <h3 className="wp-h">Waiting on someone else · {list.others.length}</h3>
            {(total === 0 ? list.others : list.others.slice(0, 3)).map((i) => {
              const forOwner = ownerAnswersFor(i.w, i.live, app.me, app.owners);
              if (openOther === i.w.id) {
                return (
                  <div key={i.w.id} className="wp-open wp-other-open" data-testid={`wp-other-open-${i.w.id}`}>
                    <div className="wp-other-head">
                      <span className="small dim">
                        on {i.on.join(', ') || 'someone else'} · waiting {waitedFor(i.since, now)} · {i.w.id}
                      </span>
                      <button
                        type="button"
                        className="link-btn small"
                        data-testid={`wp-other-close-${i.w.id}`}
                        onClick={() => setOpenOther(null)}
                      >
                        Collapse
                      </button>
                    </div>
                    <WaitCard
                      app={app}
                      item={i}
                      now={now}
                      holds={holdsWorker(i.w, app.sessions)}
                      promptsOnTop
                      {...(forOwner ? { forOwner } : {})}
                    />
                  </div>
                );
              }
              return <OtherRow key={i.w.id} i={i} now={now} canAnswer={!!forOwner?.length} onOpen={() => setOpenOther(i.w.id)} />;
            })}
            {total > 0 && list.others.length > 3 && <p className="dim small wp-more">and {list.others.length - 3} more</p>}
          </section>
        )}
        <AnsweredForYou app={app} now={now} />
        <button className="link-btn small wp-everyone" data-testid="wp-everyone" onClick={() => navigate({ view: 'dispatcher', tab: 'waiting' })}>
          Everyone's waits, in the Dispatcher <Icon name="chevron" size={11} />
        </button>
      </div>
    </section>
  );
}, (prev, next) =>
  prev.page === next.page &&
  prev.app.delegations === next.app.delegations &&
  prev.app.me === next.app.me &&
  prev.app.owners === next.app.owners &&
  prev.app.work === next.app.work &&
  prev.app.live === next.app.live &&
  prev.app.config.live === next.app.config.live &&
  prev.app.intake === next.app.intake &&
  prev.app.orchestratorId === next.app.orchestratorId,
);

function OtherRow({ i, now, canAnswer, onOpen }: { i: WaitingItem; now: number; canAnswer: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      className="wp-row wp-row-other"
      data-testid={`wp-other-${i.w.id}`}
      onClick={onOpen}
    >
      <span className="wp-row-body">
        <span className="wp-row-q">{i.w.title}</span>
        <span className="wp-row-meta small dim">
          on {i.on.join(', ') || 'someone else'} · waiting {waitedFor(i.since, now)} · {i.w.id}
          {canAnswer ? ' · you can answer' : ''}
        </span>
      </span>
      <Icon name="chevron" size={14} />
    </button>
  );
}
