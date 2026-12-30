import { at } from '../base';
import { notReviewedWhy } from '../../../shared/cardReview';
import { useEffect, useRef, type ReactNode } from 'react';
import type { Ask } from '../../../shared/ask';
import { answerMessage, answersText, cardMedia, cardParts, ownerAnswerMessage, cardQuestions, legacySteps, namesForPaths, partCardId, partTestId, plainQuestion, type CardPart } from '../../../shared/questionCard';
import { FLAG_LABEL, type AppState, type WorkDigest, type WorkItem } from '../../../shared/types';
import { holdsWorker, intakeRecommendation, ownerAnswersFor, receiptFor, waitAge, waitOrder, type AskItem, type WaitingItem } from '../../../shared/waiting';
import { APPROVE_LABEL, DECLINE_LABEL, approveAsk, handUpAsk, waitSummary, waitedFor, whatOf, type WaitSummary } from '../../../shared/waitSummary';
import { digestCaption, digestHeading, digestMissing, digestRows } from '../../../shared/intakeDigest';
import { namesReporter, sourceLabel, untrustedLabel } from '../../../shared/workLabels';
import { api } from '../api';
import { promptFrom, sessionRoute, useOnYou } from '../attention';
import { handUpCardOf, handUpPerson } from '../../../shared/workState';
import { attempt, flushPendingClear, focusWait, sessionIndex, sessionsByIds, toast, useStore } from '../store';
import { fmtClock, fmtRelative, href, navigate } from '../util';
import { LocalImages, Markdown } from './Markdown';
import { DetailLine, Previews, QuestionCard, type CardSummary } from './QuestionCard';
import { PermissionCard } from './Transcript';
import { Icon } from './ui';
import { NothingWaits } from './NothingWaits';
import { OnYouCard, countLine } from './WaitingPanel';
import { currentProduct } from '../brand';

const AGE_TONE = { fresh: 'grey', old: 'amber', stale: 'red' } as const;

/**
 * Every request that waits on a person (w1228, Ben: "please make a good UI for intake in FFF"): one queue, the viewer's own
 * moves first, then what waits on someone else. Each card says what it is, what is asked, how long it has waited, the
 * evidence (the player's words, the source, the triage, repeats) and FF Factory's recommendation, with the buttons that
 * clear it: Approve, Decline with a reason, Answer (sent to the viewer's own orchestrator, the way they would say it),
 * or Open. The same endpoints the Intake tab and the orchestrator chat use; nothing new is allowed here.
 */
export function WaitingTab({ app, now }: { app: AppState; now: number }) {
  // w6825: the list and order every count of what waits on the viewer reads (shared/waiting.ts onYou): this section, the
  // orchestrator page's panel, the sidebar, the bell and the browser title show the same items in the same order.
  const { list } = useOnYou();
  const items = list.queue;
  const asks = list.items.filter((i) => i.kind === 'ask');
  const byId = sessionIndex(app.sessions);
  // w4238: another owner's waiting questions an owner may answer for them, by the owner(s) they wait on ("Waiting on Ben").
  const forOwner = (i: WaitingItem) => (i.mine ? undefined : ownerAnswersFor(i.w, i.live, app.me, app.owners));
  const owned = list.others.filter((i) => !!forOwner(i));
  // w4352: handed-up follow-ups an orchestrator has yet to file are its backlog, not a wait on a person.
  const backlog = list.others.filter((i) => !forOwner(i) && !!i.live.backlog);
  const others = list.others.filter((i) => !forOwner(i) && !i.live.backlog);
  const mine = list.items.filter((i) => i.kind === 'wait');
  const ownerGroups = [...new Set(owned.map((i) => forOwner(i)!.join(' and ')))].map((who) => ({ who, items: owned.filter((i) => forOwner(i)!.join(' and ') === who) }));
  // w2856: what holds up an agent or a worker first (one answer and it goes on), then the rest, oldest first within each.
  const holds = (w: AskItem['w']) => holdsWorker(w, app.sessions);
  const ownCards = list.items.map((it) => {
    if (it.kind !== 'permission') return { holds: it.holds, key: it.key, el: <OnYouCard key={it.key} app={app} it={it} now={now} /> };
    const s = byId.get(it.sessionId);
    const p = s?.pendingPermissions.find((x) => x.requestId === it.requestId);
    const el = s && p ? <PermissionCard key={it.key} sessionId={s.id} requestId={p.requestId} toolName={p.toolName} input={p.input} {...(p.reason ? { reason: p.reason } : {})} pending who={promptFrom(s, app)} /> : null;
    return { holds: true, key: it.key, el };
  });
  const ownerCards = ownerGroups.map((g) => ({ who: g.who, cards: waitOrder(g.items.map((i) => ({ at: i.since, holds: holds(i.w), key: `o:${i.w.id}`, el: <WaitCard key={`o:${i.w.id}`} app={app} item={i} now={now} holds={holds(i.w)} forOwner={forOwner(i)} /> }))) }));
  const otherCards = waitOrder(others.map((i) => ({ at: i.since, holds: holds(i.w), key: i.w.id, el: <WaitCard key={i.w.id} app={app} item={i} now={now} holds={holds(i.w)} /> })));
  const backlogCards = waitOrder(backlog.map((i) => ({ at: i.since, holds: false, key: `b:${i.w.id}`, el: <WaitCard key={`b:${i.w.id}`} app={app} item={i} now={now} holds={false} /> })));
  const holding = ownCards.filter((c) => c.holds).length;
  const onYou = list.items.length;
  const prompts = list.items.filter((i) => i.kind === 'permission' || i.kind === 'delegation');
  // A "Needs you" item names the request it is about (w1356): put its card at the top, with its buttons in view, and flash it.
  const focusId = useStore((s) => s.focusWaitId);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusId) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const el = root.current?.querySelector<HTMLElement>(`[data-testid="wait-${CSS.escape(focusId)}"]`);
    if (el) {
      el.scrollIntoView({ block: 'start' });
      el.classList.add('flash');
      t = setTimeout(() => el.classList.remove('flash'), 1600);
    }
    focusWait(null);
    return () => clearTimeout(t);
  }, [focusId, items.length]);
  // Nothing waits on anyone (w8938): one centred state, as the Waiting on you panel's, not a summary line, a heading with a
  // zero and a second "nothing" line.
  if (!onYou && !items.length && !list.others.length)
    return (
      <NothingWaits className="waiting-none" testId="waiting-tab" titleTestId="waiting-summary" rootRef={root} />
    );
  return (
    <div className="sa-scroll waiting-tab" data-testid="waiting-tab" ref={root}>
      <p className="dim small ledger-none" data-testid="waiting-summary">
        {items.length || onYou
          ? `${prompts.length ? `${countLine(prompts)} ${prompts.length === 1 ? 'waits' : 'wait'} on you. ` : ''}${items.length} ${items.length === 1 ? 'request waits' : 'requests wait'} on input: ${mine.length} on you, ${owned.length ? `${owned.length} on another owner that you may answer, ` : ''}${others.length} on someone else${backlog.length ? `, ${backlog.length} in an orchestrator's backlog` : ''}.${asks.length ? ` Your orchestrator asks you ${asks.length} more question${asks.length > 1 ? 's' : ''}.` : ''} ${holding ? `First the ${holding === 1 ? 'one' : holding} that ${holding === 1 ? 'holds' : 'hold'} up a worker, then the rest; oldest first.` : 'The oldest waits first.'}`
          : 'Nothing waits on input.'}
      </p>
      <h3 className="intake-h">Waiting on you · {onYou}</h3>
      {onYou ? (
        <div className="wait-list" data-testid="waiting-mine">
          {ownCards.map((c) => c.el)}
        </div>
      ) : (
        <NothingWaits className="wp-empty-line" note={null} testId="waiting-mine-none" mark={<Icon name="check" size={14} />} />
      )}
      {ownerCards.map((g) => (
        <section key={g.who} data-testid="waiting-owner">
          <h3 className="intake-h">
            Waiting on {g.who} · {g.cards.length}
          </h3>
          <p className="dim small ledger-none">You may answer these as {g.who} would: you are both owners. Your answer goes on the request as yours, and {g.who} is told who answered and what.</p>
          <div className="wait-list">{g.cards.map((c) => c.el)}</div>
        </section>
      ))}
      {others.length > 0 && (
        <>
          <h3 className="intake-h">Waiting on someone else · {others.length}</h3>
          <div className="wait-list" data-testid="waiting-others">
            {otherCards.map((c) => c.el)}
          </div>
        </>
      )}
      {backlog.length > 0 && (
        <>
          <h3 className="intake-h">Orchestrators' backlog · {backlog.length}</h3>
          <p className="dim small ledger-none">Follow-up requests a worker handed up for its requester's orchestrator to file. Nobody needs to answer them: {currentProduct()} files any still unfiled 12 h after the hand-up at low priority, drops those that other work covers, and closes the request.</p>
          <div className="wait-list" data-testid="waiting-backlog">
            {backlogCards.map((c) => c.el)}
          </div>
        </>
      )}
    </div>
  );
}

function Evidence({ w }: { w: WorkItem }) {
  const s = w.source;
  return (
    <div className="wait-evidence" data-testid={`wait-evidence-${w.id}`}>
      {s && (
        <p className="small intake-facts">
          {sourceLabel(s)}
          {s.untrusted ? <span className="tone-amber"> · {untrustedLabel(s)}</span> : null}
          {s.version ? ` · version ${s.version}` : ''}
          {namesReporter(s) ? ` · reported by ${s.reporter}` : ''}
          {s.url?.startsWith('https://') ? (
            <>
              {' · '}
              <a href={s.url} target="_blank" rel="noreferrer noopener">
                {s.url.startsWith('https://discord.com/') ? 'Discord thread' : 'source'}
              </a>
            </>
          ) : null}
          {s.alsoThreads?.length ? ` · also reported ${s.alsoThreads.length} more time(s)` : ''}
        </p>
      )}
      {w.triage && (
        <p className="small dim" data-testid="triage">
          Triage: {w.triage.reason}
        </p>
      )}
      {/* Players' text is shown as it is, never as Markdown: no links, images or formatting from it. */}
      <div className="wait-brief">{s?.untrusted ? <pre className="code intake-brief">{w.brief}</pre> : <Markdown text={namesForPaths(w.brief)} />}</div>
      {w.overlaps.length > 0 && (
        <p className="dim small">Found at filing, may repeat: {w.overlaps.map((o) => `${o.ref} “${o.title}” (${o.why})`).join('; ')}</p>
      )}
    </div>
  );
}

/** A pull request ref ("owner/repo#12" or "#12") as a link to it on GitHub when its repo is known. */
function PrLink({ pr }: { pr: string }) {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(pr);
  if (!m) return <span className="mono">{pr}</span>;
  return (
    <a href={`https://github.com/${m[1]}/pull/${m[2]}`} target="_blank" rel="noreferrer noopener" className="mono">
      {pr}
    </a>
  );
}

/**
 * Stills in Details text: a review still needs no session; any other path is read through the worker that waits (w2576:
 * without it every such still was refused with 400 and showed only its alt text).
 */
export const detailsImage = (worker?: string) => (p: string) => at(`/api/image?${new URLSearchParams({ ...(worker ? { session: worker } : {}), path: p })}`);

/**
 * Everything a card does not ask (w1597, behind its Details link): who asked and when, the request, the worker's own words
 * and the dispatcher's restatement, the pull requests, the end of the worker's report, and the request's evidence. Paths
 * are shown as file names.
 */
function CardDetails({ app, item, now }: { app: AppState; item: WaitingItem; now: number }) {
  const { w, ask, since } = item;
  const r = w.needsYou;
  const workers = sessionsByIds(app.sessions, w.sessionIds);
  const asker = ask === 'approve' ? 'The intake' : r && r.kind !== 'question' ? `Worker ${r.worker ?? ''}`.trim() : 'The dispatcher';
  const age = waitAge(since, now);
  return (
    <LocalImages.Provider value={detailsImage(r?.worker)}>
      <DetailLine label="Asked">
        {asker},{' '}
        <span className={`tone-${AGE_TONE[age]}`} title={new Date(since).toLocaleString()} data-testid={`wait-age-${w.id}`}>
          {age === 'stale' ? 'stale · ' : ''}
          {fmtRelative(since, now)}
        </span>{' '}
        · <span className="mono">{w.id}</span>{' '}
        <button className="link-btn small" onClick={() => navigate({ view: 'dispatcher', tab: w.id })}>
          Open {w.id}
        </button>
        {workers.slice(0, 2).map((x) => (
          <button key={x.id} className="link-btn small" onClick={() => navigate(sessionRoute(x, app))}>
            {' '}
            <Icon name="chevron" size={11} /> Open {x.id}
          </button>
        ))}
      </DetailLine>
      {!item.mine && <DetailLine label="Waits on">{item.on.join(', ') || 'someone else'}</DetailLine>}
      {ask === 'approve' && <DetailLine label="Why it waits">{item.text}</DetailLine>}
      {item.recommendation && <DetailLine label={`${currentProduct()} recommends`}>{item.recommendation}</DetailLine>}
      {r && r.kind !== 'question' && (
        <div className="small" data-testid={`wait-question-${w.id}`}>
          <span className="dim">Its worker’s words:</span> <Markdown text={namesForPaths(r.question)} />
        </div>
      )}
      {w.question && (
        <div className="small">
          <span className="dim">The dispatcher’s words:</span> <Markdown text={namesForPaths(w.question.text)} />
        </div>
      )}
      {w.flag && <DetailLine label={FLAG_LABEL[w.flag.kind]}>{namesForPaths(w.flag.text)}</DetailLine>}
      {r && r.prs.length > 0 && (
        <p className="small" data-testid={`wait-prs-${w.id}`}>
          <span className="dim">Pull requests:</span>{' '}
          {r.prs.map((pr, i) => (
            <span key={pr}>
              {i ? ', ' : ''}
              <PrLink pr={pr} />
            </span>
          ))}
        </p>
      )}
      {r && !r.answered && r.asks?.length && r.previews.length > 0 ? (
        <div className="small">
          <span className="dim">Review files it names:</span>
          <Previews media={cardMedia(undefined, r.previews)} {...(r.worker ? { session: r.worker } : {})} />
        </div>
      ) : null}
      {r?.report && r.report.trim() !== r.question.trim() && (
        <details className="wait-report" data-testid={`wait-report-${w.id}`}>
          <summary className="small">The end of its worker’s last report</summary>
          <Markdown text={namesForPaths(r.report)} />
        </details>
      )}
      {r && (
        <p className="small dim" data-testid={`wait-routed-${w.id}`}>
          {r.answered ? `${r.answered.by} answered ${fmtClock(r.answered.at)}.` : `Also sent to ${r.who.join(', ')}'s orchestrator chat ${fmtClock(r.at)}.`}
        </p>
      )}
      <Evidence w={w} />
    </LocalImages.Provider>
  );
}

export { APPROVE_LABEL, DECLINE_LABEL };

/** A summary's parts as the card shows them (w1868): what it is, who acts and for how long, the step, what follows, stale. */
/** `id`: the request's number, linked to it in the Requests tab (w2143: the Intake tab's cards showed none on a phone). */
export function cardSummary(s: WaitSummary, now: number, title?: string, id?: string): CardSummary {
  const age = waitAge(s.since, now);
  return {
    ...(id || title ? { head: <RequestHead id={id} title={title} /> } : {}),
    what: s.what,
    ...(s.followUps?.length ? { followUps: s.followUps } : {}),
    meta: (
      <span className={age === 'fresh' ? '' : `tone-${AGE_TONE[age]}`}>
        {s.who} must act · waiting {waitedFor(s.since, now)}
      </span>
    ),
    ...(s.step ? { step: s.step } : {}),
    ...(s.after ? { after: s.after } : {}),
    ...(s.stale ? { stale: s.stale } : {}),
    ...(s.noMedia ? { noMedia: true } : {}),
  };
}

/** w9022: the card's first line: the request's number (a link to it) and its whole title. */
export function RequestHead({ id, title }: { id?: string | undefined; title?: string | undefined }) {
  return (
    <span className="qc-req">
      {id && (
        <a className="mono qc-id" href={href({ view: 'dispatcher', tab: id })} data-testid={`work-id-${id}`}>
          {id}
        </a>
      )}
      {title && <span className="qc-title">{title}</span>}
    </span>
  );
}

/**
 * An intake request's summary at the top of its card (w3602): what the player hit, the cause, the fix, its tests and what
 * nobody could check, labelled as FFBox's or the player's words. Plain text: a model or a player wrote it.
 */
export function DigestLead({ d }: { d: WorkDigest }) {
  return (
    <div className="qc-digest" data-testid="qc-digest">
      <p className="qc-digest-head">{digestHeading(d)}</p>
      <p className="qc-digest-by">{digestCaption(d)}</p>
      {digestRows(d).map((r) => (
        <p key={r.label} className="qc-digest-row" data-testid="qc-digest-row">
          <span className="qc-digest-label">{r.label}:</span> {r.text}
        </p>
      ))}
    </div>
  );
}

/** An FFBox intake card whose summary is not there (w3602): the same heading, and where FFBox's write-up is. */
export function DigestMissingLead({ text }: { text: string }) {
  return (
    <div className="qc-digest" data-testid="qc-digest">
      <p className="qc-digest-head">FFBox left no summary for this request</p>
      <p className="qc-digest-row" data-testid="qc-digest-missing">{text}</p>
    </div>
  );
}

/**
 * An intake request waiting for a reviewer, as a question (w1597): "Should FF Factory work on this?", Approve (marked
 * recommended when the triage says so) or Decline; the free box declines with a reason. The same endpoints as before.
 */
export function ApproveCard({ app, w, mine, reviewers, details, testId, summary }: { app: AppState; w: WorkItem; mine: boolean; reviewers: string; details: ReactNode; testId: string; summary?: CardSummary }) {
  const rec = intakeRecommendation(w);
  // A possible repeat (intakeRecommendation's "Check first"), named by its title on the answer it bears on.
  const repeat = w.overlaps[0];
  const asks: Ask[] = [approveAsk(w, rec)];
  const onAnswer = async (text: string) => {
    const ok = await attempt(text === APPROVE_LABEL ? api.approveWork(w.id) : api.declineWork(w.id, text === DECLINE_LABEL ? undefined : text.slice(0, 300)));
    if (ok !== undefined) toast(text === APPROVE_LABEL ? `${w.id} approved: the dispatcher decides it now.` : `${w.id} declined.`);
    return ok !== undefined;
  };
  void app;
  return (
    <QuestionCard
      id={`approve.${w.id}`}
      testId={testId}
      title={w.title}
      asks={asks}
      question=""
      previews={[]}
      mine={mine}
      answeredBy={reviewers}
      onAnswer={onAnswer}
      freeLabel="Or decline with a reason"
      {...(repeat ? { note: `It may repeat “${repeat.title.length > 80 ? `${repeat.title.slice(0, 79)}…` : repeat.title}” (${repeat.why}).` } : {})}
      details={details}
      {...(summary ? { summary } : {})}
      {...(w.source?.digest ? { lead: <DigestLead d={w.source.digest} /> } : digestMissing(w) ? { lead: <DigestMissingLead text={digestMissing(w)!} /> } : {})}
    />
  );
}

/**
 * w5577: follow-ups a worker handed up, left unfiled 12 h, as a card for the person they were handed up to: File them
 * (through their own orchestrator's file_follow_ups, every request_work limit included) or Drop them; the free box drops
 * them with a reason. Nothing files a hand-up by itself.
 */
function HandUpCard({ w, mine, forOwner, details, testId, summary }: { w: WorkItem; mine: boolean; forOwner?: string[]; details: ReactNode; testId: string; summary?: CardSummary }) {
  const answerable = mine || !!forOwner?.length;
  const whom = forOwner?.join(' and ');
  const onAnswer = async (text: string) => {
    const [file, drop] = handUpAsk(w).options;
    if (text === file!.label) {
      const r = await attempt(api.fileHandUps(w.id));
      if (r === undefined) return false;
      toast(
        r.left
          ? `${w.id}: not all filed (${r.left} left): ${r.text.slice(0, 200)}`
          : whom
          ? `${w.id}'s follow-ups are filed for ${whom}, who is told.`
          : `${w.id}'s follow-ups are filed.`,
        r.left ? 'warn' : 'info',
      );
      return true;
    }
    const ok = await attempt(api.dropHandUps(w.id, text === drop!.label ? undefined : text.slice(0, 300)));
    if (ok !== undefined) toast(whom ? `${w.id}'s follow-ups dropped for ${whom}, who is told.` : `${w.id}'s follow-ups dropped.`);
    return ok !== undefined;
  };
  return (
    <QuestionCard
      id={`handup.${w.id}`}
      testId={testId}
      title={w.title}
      asks={[handUpAsk(w)]}
      question=""
      previews={[]}
      mine={answerable}
      answeredBy={whom ?? handUpPerson(w).displayName}
      {...(whom && answerable ? { onBehalfOf: whom } : {})}
      onAnswer={onAnswer}
      freeLabel="Or drop them with a reason"
      details={details}
      {...(summary ? { summary } : {})}
    />
  );
}

export function WaitCard(props: { app: AppState; item: WaitingItem; now: number; holds?: boolean; forOwner?: string[]; promptsOnTop?: boolean; part?: CardPart }) {
  // w6925 (lothsahn: "Do one option per card, for all my cards please"): a wait of several questions is a card per question,
  // each with its own buttons; one given its part (the Waiting on you list splits them itself, shared/waiting.ts onYou) is one.
  const parts = props.part || props.item.ask === 'approve' || handUpCardOf(props.item.w) ? [] : cardParts(props.item.w);
  if (parts.length) return <>{parts.map((part) => <OneWaitCard key={part.index} {...props} part={part} />)}</>;
  return <OneWaitCard {...props} />;
}

function OneWaitCard({ app, item, now, holds, forOwner, promptsOnTop, part }: { app: AppState; item: WaitingItem; now: number; holds?: boolean; forOwner?: string[]; promptsOnTop?: boolean; part?: CardPart }) {
  const { w, ask, mine } = item;
  const cardId = partCardId(w.id, part);
  // w6825: kept in the store, so the panel's card keeps its "Sent" line when the panel gives way to another page and comes
  // back; only for the wait it answered (receiptFor), so a later question on the same request gets its buttons.
  const sent = useStore((s) => !!receiptFor(s.answered, cardId, item.since));
  const workers = sessionsByIds(app.sessions, w.sessionIds);
  // A worker of it streams its Live view (w1430): the wait is often "drag the knobs", so the card opens it in one click.
  const live = app.config.live?.enabled ? app.live?.find((v) => v.state !== 'stopped' && w.sessionIds.includes(v.sessionId)) : undefined;
  const details = <CardDetails app={app} item={item} now={now} />;
  const reviewers = app.intake?.reviewers.join(' or ') || 'A reviewer';
  // The six parts (w1868, shared/waitSummary.ts): what it is, who acts and since when, the question, its answers, media, what follows.
  const byId = sessionIndex(app.sessions);
  const sum = waitSummary(item, { session: (id) => byId.get(id), reviewers: app.intake?.reviewers.join(' or ') });
  // w9022: its number and whole title lead the card; the line under them says what it is in plain words.
  const summary = cardSummary(sum, now, w.title, w.id);
  if (ask === 'approve') return <ApproveCard app={app} w={w} mine={mine} reviewers={reviewers} details={details} testId={`wait-${w.id}`} summary={summary} />;
  if (handUpCardOf(w)) return <HandUpCard w={w} mine={mine} forOwner={forOwner} details={details} testId={`wait-${w.id}`} summary={summary} />;
  const r = w.needsYou;
  const more = (w.needsYouMore ?? []).filter((x) => !x.held).length;
  const cq = cardQuestions(w);
  // A wait with no question of its own (a worker's permission, a report that ends asking): the summary's question.
  const question = cq.asks.length ? '' : cq.text || sum.question || plainQuestion(item.text);
  // w6925: one question's own card asks that question alone. A free-text list of decisions is asked one at a time, each
  // answered in words (its parts have no record to be answered one by one).
  const own = part ? cq.asks[cq.index.indexOf(part.index)] : undefined;
  const asks = own ? [own] : cq.asks.length ? cq.asks : (legacySteps(question) ?? []);
  const first = !part || cq.index[0] === part.index;
  // w4238: or another owner's question, answered for them (shared/waiting.ts ownerAnswersFor gave `forOwner`).
  const answerable = (mine || !!forOwner?.length) && (ask === 'answer' || (ask === 'check' && !!r && !r.answered));
  const whom = forOwner?.join(' and ');
  // A click on an answer and a typed answer send the same message (w1597; shared/questionCard.ts answerMessage).
  // Files attached to the answer ride along as attachments of the message, so the orchestrator can hand them to the worker by id (w1912).
  const onAnswer = async (_text: string, answers: string[], files: string[]) => {
    if (!app.orchestratorId) return false;
    const words = answersText(asks, answers);
    const left = asks.length > 1 && answers.length < asks.length ? asks.map((_, i) => i + 1).slice(answers.length) : [];
    const message = whom ? ownerAnswerMessage(w, words, forOwner!, left, own ? part : undefined) : answerMessage(w, words, own ? part : undefined);
    await flushPendingClear(app.orchestratorId);
    const ok = await attempt(api.sendMessage(app.orchestratorId, message, undefined, files));
    if (ok === undefined) return false;
    toast(whom ? `Sent to your orchestrator: it records your answer on ${w.id} for ${whom}, who is told.` : `Sent to your orchestrator: it records the answer on ${w.id}.`);
    return true;
  };
  const permissions =
    ask === 'check' &&
    !promptsOnTop &&
    first &&
    workers.flatMap((x) =>
      x.pendingPermissions.map((p) => (
        <div key={p.requestId}>
          <p className="small tone-amber">{x.title} waits for an OK:</p>
          <PermissionCard sessionId={x.id} requestId={p.requestId} toolName={p.toolName} input={p.input} reason={p.reason} pending />
        </div>
      )),
    );
  const look = live && (
    <button type="button" className="btn btn-sm btn-ghost qc-live" title="Watch the game beside the worker's conversation and move the asset's knobs" data-testid={`wait-live-${w.id}`} onClick={() => navigate({ view: 'live', sessionId: live.sessionId })}>
      <span className="lv-rec" aria-hidden /> Watch it in the Live view
    </button>
  );
  const done = sent ? (
    <p className="small tone-green" data-testid={`wait-sent-${w.id}${part && !first ? `-q${part.index + 1}` : ''}`}>
      {whom ? `Sent to your orchestrator as your answer for ${whom}. The card goes when it has recorded it.` : 'Sent to your orchestrator. The card goes when it has recorded the answer.'}
    </p>
  ) : r?.answered ? (
    <p className="small dim">
      {r.answered.by} answered {fmtClock(r.answered.at)}; {r.worker ? 'its worker resumes with it.' : 'the dispatcher carries on.'}
    </p>
  ) : undefined;
  return (
    <QuestionCard
      id={cardId}
      testId={partTestId(w.id, part, first)}
      title={w.title}
      asks={asks}
      {...(own && part ? { part } : {})}
      question={question}
      previews={r && !r.answered ? r.previews : []}
      {...(r?.worker ? { mediaSession: r.worker } : {})}
      mine={answerable}
      attachable
      answeredBy={item.on.join(', ') || undefined}
      {...(whom && answerable ? { onBehalfOf: whom, leaveRest: whom } : {})}
      {...(answerable ? { onAnswer } : {})}
      {...(done ? { done } : {})}
      look={look}
      extra={
        <>
          {notReviewedWhy(w) && (
            <p className="small dim" data-testid={`wait-not-reviewed-${w.id}`}>
              Not reviewed by the project's orchestrator first: {notReviewedWhy(w)}.
            </p>
          )}
          {w.needsYou?.added && !w.needsYou.answered && (
            <p className="small" data-testid={`wait-added-${w.id}`}>
              The project's orchestrator adds: {w.needsYou.added}
            </p>
          )}
          {more > 0 && (
            <p className="small dim" data-testid={`wait-more-${w.id}`}>
              {more === 1 ? 'One more question' : `${more} more questions`} on this request {more === 1 ? 'comes' : 'come'} after this one.
            </p>
          )}
          {w.needsYou?.asWritten && !w.needsYou.answered && (
            <details className="small dim" data-testid={`wait-as-written-${w.id}`}>
              <summary>Reworded by the project's orchestrator</summary>
              <div style={{ whiteSpace: 'pre-wrap' }}>As asked: {w.needsYou.asWritten}</div>
            </details>
          )}
          {permissions}
        </>
      }
      details={details}
      summary={summary}
      holds={!!holds}
    />
  );
}

/**
 * One open question of the viewer's own orchestrator (w1868): what it is about, the question with its buttons, its stills and
 * clips, and what follows. A click answers it exactly as the click in the chat does (POST /api/sessions/<id>/answer: the
 * person's own message, the question quoted); typed words go as a reply to it. The card goes once the server sees the answer.
 */
export function AskWaitCard({ app, item, now, holds }: { app: AppState; item: AskItem; now: number; holds?: boolean }) {
  const { a, w, sessionId } = item;
  const sent = useStore((s) => !!s.answered[`ask.${sessionId}.${a.seq}`]);
  const me = app.me?.displayName ?? 'you';
  const summary: CardSummary = {
    ...(w ? { head: <RequestHead id={w.id} title={w.title} /> } : {}),
    // w7369: the orchestrator's own line on what it is and why it asks now, else the request's.
    what: a.ask.about ?? (w ? whatOf(w) : 'A question from your orchestrator, in your chat with it.'),
    meta: (
      <span className={waitAge(a.at, now) === 'fresh' ? '' : `tone-${AGE_TONE[waitAge(a.at, now)]}`}>
        {me} must act · waiting {waitedFor(a.at, now)} · asked by your orchestrator{a.request ? ` about ${a.request}` : ''}
        {item.closedRequest && w ? ` (${w.status === 'stalled' ? 'stalled' : 'closed'} since; the question still waits)` : ''}
      </span>
    ),
    // w9022: only the orchestrator's own line; "it carries on with your answer" on every card said nothing.
    ...(a.after ? { after: a.after } : {}),
  };
  const onAnswer = async (text: string, _answers: string[], files: string[]) => {
    const i = a.ask.options.findIndex((o) => o.label === text);
    await flushPendingClear(sessionId);
    const ok = i >= 0 ? await attempt(api.answer(sessionId, a.seq, i, files)) : await attempt(api.sendMessage(sessionId, text, undefined, files, a.seq));
    if (ok === undefined) return false;
    toast('Sent to your orchestrator as your answer.');
    return true;
  };
  const details = (
    <>
      <DetailLine label="Asked">
        your orchestrator, {fmtRelative(a.at, now)}{' '}
        <button className="link-btn small" onClick={() => { const chat = sessionIndex(app.sessions).get(sessionId); navigate(chat ? sessionRoute(chat, app) : { view: 'session', sessionId }); }}>
          Open the chat
        </button>
        {w && (
          <button className="link-btn small" onClick={() => navigate({ view: 'dispatcher', tab: w.id })}>
            {' '}
            Open {w.id}
          </button>
        )}
      </DetailLine>
      {w && <DetailLine label="The request">{w.title}</DetailLine>}
    </>
  );
  return (
    <QuestionCard
      id={`ask.${sessionId}.${a.seq}`}
      testId={`ask-${a.seq}`}
      title={w?.title ?? 'Your orchestrator asks'}
      asks={[a.ask]}
      question=""
      previews={[]}
      mine
      attachable
      onAnswer={onAnswer}
      {...(sent ? { done: <p className="small tone-green">Sent to your orchestrator. The card goes when it has your answer.</p> } : {})}
      details={details}
      summary={summary}
      holds={!!holds}
    />
  );
}

/** The Intake tab's card for a request waiting for a reviewer (w1597): the same question card the Waiting on input tab shows. */
export function IntakeApproveCard({ app, w, reviewer, now }: { app: AppState; w: WorkItem; reviewer: boolean; now: number }) {
  const item = { w, ask: 'approve', mine: reviewer, on: [], since: w.createdAt, text: `Nothing is worked on it until it is approved${w.approval?.why ? ` (not approved automatically: ${w.approval.why})` : ''}.`, recommendation: intakeRecommendation(w) } as unknown as WaitingItem;
  const summary = cardSummary(waitSummary({ ...item, live: { state: 'waiting', why: '' } }, { reviewers: app.intake?.reviewers.join(' or ') }), now, w.title, w.id);
  return <ApproveCard app={app} w={w} mine={reviewer} reviewers={app.intake?.reviewers.join(' or ') || 'A reviewer'} details={<CardDetails app={app} item={item} now={now} />} testId={`intake-${w.id}`} summary={summary} />;
}
