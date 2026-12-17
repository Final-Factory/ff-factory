import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { answerMessage, answersText, cardQuestions, legacySteps, plainQuestion } from '../../../shared/questionCard';
import { APPROVE_LABEL, DECLINE_LABEL, followUpsOf, handUpAsk, whatOf } from '../../../shared/waitSummary';
import type { Ask } from '../../../shared/ask';
import { LINE_MAX, type ForMeCard, type ForMeLine } from '../../../shared/forMe';
import type { ImageRef } from '../../../shared/types';
import { andList, atWork, linePhase, masterPlaceholder, masterStarters, noneAnswers, noticeLink, stillReading, stillWaiting, unreadNote, unreadSentence, waitingNone, type NoticeAnswer as AnswerKind, type NoticeLink, type PendingSend } from '../../../shared/masterChat';
import { portalLean, type RouteAnswer } from '../../../shared/masterRoute';
import { labelParts, needsYouForPerson, parseNotice, type Notice } from '../../../shared/notices';
import { projectApi } from '../base';
import { aimSend, answerAsk, approveDelegation, beginSend, decideIntake, decidePermission, dropSend, readAll, readWholeLine, routeMessage, sendTo, setAddingProject, setMasterOpen, setProjects, startPolling, useAddingProject, useMaster, type MasterProject } from '../master';
import { splitForYou } from '../../../shared/forYou';
import { personMessageView } from '../../../shared/personMessage';
import { refreshTabs, startReply, switchProject, toast, toastError, useStore } from '../store';
import { NewProjectForm } from './Projects';
import { fmtClock, fmtDay, href } from '../util';
import { AnsweredQuotes } from './AnsweredQuotes';
import { Composer, type ComposerMessage, type ComposerTarget } from './Composer';
import { ImageStrip, MentionedImages } from './Images';
import { AttachmentBase } from './Attachments';
import { IdLinkScopeContext, type IdLinkScope } from './IdLink';
import { LocalImages, Markdown } from './Markdown';
import { glance, useActionsHost } from './MessageActions';
import { FollowUps, QuestionCard } from './QuestionCard';
import { ForYouTag, JumpPill, NOTICE_ICON, markFoot } from './Transcript';
import { Toasts } from './Toasts';
import { Dot, Icon } from './ui';
import { NothingWaits } from './NothingWaits';
import { portalHash } from '../../../shared/ledgerScope';

/**
 * w8925 (docs/master-view.md): the "All projects" view. One chat across every project the person holds: each line says
 * its project, and a message goes, in the person's own words, to their own orchestrator in the project it is for (a reply,
 * a chip, a name in it, or the hub's router; asked with buttons when unsure). Beside it one Waiting list: every project's
 * cards, each answered through its own project's routes exactly as its own Waiting tab answers it.
 */
export function MasterView() {
  const tabs = useStore((s) => s.tabs);
  const portal = useStore((s) => !!s.tabsPortal);
  useEffect(() => {
    if (tabs) setProjects(tabs, portal);
  }, [tabs, portal]);
  useEffect(() => startPolling(), []);
  const projects = useMaster((s) => s.projects);
  const [pane, setPane] = useState<'chat' | 'waiting'>('chat');
  const late = useMaster((s) => s.late);
  const capped = useMaster((s) => !!s.capAt);
  const cards = useMemo(() => mergedCards(projects, late), [projects, late]);
  // w8938: the person's list of projects has landed and is the one read here (a list of none is a list too).
  const known = !!tabs && tabs.length + (portal ? 1 : 0) === projects.length;
  // w8945: FF Factory's own entry is no project of the person's: with only it, they still have none.
  const nothing = useMemo(() => waitingNone(projects.some((p) => !p.ledger) ? projects : [], known, capped), [projects, known, capped]);
  const reading = stillWaiting(projects, known, capped);
  const still = reading ? '' : stillReading(projects);
  const unread = useMemo(() => unreadNote(projects), [projects]);
  // w8979: a notice's "Answer" brings its card into view and marks it for a moment; on a phone the Waiting pane first.
  const [marked, setMarked] = useState<{ card: string; n: number; fromHidden: boolean } | undefined>();
  const toCard = useCallback((pid: string, key: string) => {
    const waiting = document.querySelector<HTMLElement>('.master-waiting');
    const fromHidden = !!waiting && getComputedStyle(waiting).display === 'none';
    setPane('waiting');
    setMarked((m) => ({ card: `${pid}:${key}`, n: (m?.n ?? 0) + 1, fromHidden }));
  }, []);
  useEffect(() => {
    if (!marked) return;
    // On a phone `.master-waiting` just switched from `display: none` to `display: flex`: wait a frame so WebKit has
    // laid out the scroll container, focus before scrolling so `focus()` cannot cancel a smooth scroll, and jump
    // directly (`auto`) when revealing a hidden pane instead of starting a smooth scroll that WebKit can drop.
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`.master-waiting [data-card="${CSS.escape(marked.card)}"]`);
      if (!el) return;
      el.focus({ preventScroll: true });
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ block: 'center', behavior: still || marked.fromHidden ? 'auto' : 'smooth' });
    });
    const t = setTimeout(() => setMarked(undefined), MARK_MS);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [marked]);
  return (
    <div className="master" data-testid="master-view">
      <div className="master-switch" role="tablist" aria-label="Chat or Waiting">
        <button type="button" role="tab" aria-selected={pane === 'chat'} className={pane === 'chat' ? 'on' : ''} onClick={() => setPane('chat')}>
          Chat
        </button>
        <button type="button" role="tab" aria-selected={pane === 'waiting'} className={pane === 'waiting' ? 'on' : ''} onClick={() => setPane('waiting')} data-testid="master-waiting-switch">
          {/* The project's own amber count (.wp-count): on a phone it is the only sign of a question while the chat is shown. */}
          Waiting on you{cards.length ? <>{' '}<span className="wp-count">{cards.length}</span></> : null}
        </button>
      </div>
      <section className={`master-chat${pane === 'chat' ? ' shown' : ''}`} aria-label="Chat with every project">
        <MasterChat projects={projects} known={known} reading={reading} onAnswer={toCard} />
      </section>
      <section className={`master-waiting${pane === 'waiting' ? ' shown' : ''}`} aria-label="Waiting on you in every project" data-testid="master-waiting">
        <h2 className="master-head">
          Waiting on you{cards.length ? <>{' '}<span className="wp-count" data-testid="master-count">{cards.length}</span></> : null}
        </h2>
        {/* w8938: the project's own "Nothing waits on you" (WaitingPanel), said only of the projects that answered. */}
        {cards.length === 0 || reading ? (
          <NothingWaits
            className={`master-none ${nothing.tone}`}
            testId="master-none"
            title={nothing.title}
            note={nothing.note}
            mark={nothing.tone === 'reading' ? <span className="spinner" /> : nothing.tone === 'unread' || nothing.tone === 'empty' ? <Icon name={nothing.tone === 'unread' ? 'alert' : 'folder'} size={22} /> : undefined}
          />
        ) : null}
        {reading ? null : cards.map(({ p, c }) => (
          <MasterCard key={`${p.id}:${c.key}`} p={p} c={c} marked={marked?.card === `${p.id}:${c.key}` ? marked.n : 0} />
        ))}
        {/* w8980: after the cap, the projects whose first read is still out; their cards land here, after the others. */}
        {still ? (
          <p className="master-still small dim" role="status" data-testid="master-still">
            <span className="spinner" /> {still}
          </p>
        ) : null}
        {/* The cards are not the whole list while a project could not be read. */}
        {cards.length > 0 && unread ? (
          <p className="master-unread small dim" data-testid="master-unread">
            {unread}
          </p>
        ) : null}
      </section>
      {/* The project's page, with its own Toasts, is hidden under this view (ProjectTabs): without these a failed send
          or a note said nothing here. */}
      <Toasts />
    </div>
  );
}

/** How long a card a notice led to stays marked. */
const MARK_MS = 2000;

function mergedCards(projects: readonly MasterProject[], late: readonly string[]) {
  const all = projects.flatMap((p) => p.cards.map((c) => ({ p, c, late: late.includes(p.id) })));
  // The cards of projects read late come after the others, so they never push down what is shown (w8980); within each,
  // what holds a worker comes first, then the newest.
  return all.sort((a, b) => Number(a.late) - Number(b.late) || Number(b.c.holds) - Number(a.c.holds) || (a.c.at < b.c.at ? 1 : a.c.at > b.c.at ? -1 : 0));
}

/** The chat's id for the shared composer (its draft and reply live under it, web/src/components/Composer.tsx). */
const CHAT_ID = 'master';
/** Where the plain box of w8925 kept its draft: carried into the composer once. */
const OLD_DRAFT_KEY = 'ffsb.master.draft';
const takeOldDraft = () => {
  try {
    const t = localStorage.getItem(OLD_DRAFT_KEY);
    localStorage.removeItem(OLD_DRAFT_KEY);
    return t || null;
  } catch {
    return null;
  }
};

/** A line and the project it is of. The line object is the one the store holds, so a line drawn once is not drawn again (w8938). */
type Line = { l: ForMeLine; p: MasterProject };
/** A message the router was not sure of: it waits here, out of the box, until a project is picked. */
type Held = { m: ComposerMessage; r: RouteAnswer };

/** Pixels from the bottom that still count as at the latest line. */
const NEAR_END = 80;
/** How long the note of why a message went where it went stays over the box. */
const SENT_NOTE_MS = 8000;

/**
 * w8929: the chat draws its lines with the project chat's own parts (the bubble, the For you tag, the jump pill of
 * ./Transcript.tsx) and sends through the same composer as every chat (./Composer.tsx): replies, pasted images and the
 * mic. Which project a message goes to is the "To" chip in the box; a reply goes to its line's project.
 */
function MasterChat({ projects, known, reading, onAnswer }: { projects: MasterProject[]; known: boolean; reading: boolean; onAnswer: (pid: string, key: string) => void }) {
  const capAt = useMaster((s) => s.capAt);
  const late = useMaster((s) => s.late);
  // Nothing is drawn until every project is read or the cap passed (w8980): what is shown first is never moved by a
  // project read late, whose lines go where its "Still reading" row stood (shared/masterChat.ts linePhase).
  const { lines, lateLines } = useMemo(() => {
    if (reading) return { lines: [], lateLines: 0 };
    const phased = projects.flatMap((p) => p.chat.map((l) => ({ x: { l, p } as Line, phase: linePhase(l.at, late.includes(p.id), capAt) })));
    phased.sort((a, b) => a.phase - b.phase || (a.x.l.at < b.x.l.at ? -1 : a.x.l.at > b.x.l.at ? 1 : 0));
    return { lines: phased.map((y) => y.x), lateLines: phased.filter((y) => y.phase === 1).length };
  }, [projects, reading, late, capAt]);
  const still = useMemo(() => (reading ? '' : stillReading(projects)), [projects, reading]);
  // w8979: each notice's card as its project's cards stand now (shared/masterChat.ts noticeLink), as plain words, so a
  // line's memo holds while its card does not change. A worker's permission notice knows the one before it: the prompt
  // it stands for came after that one.
  const links = useMemo(() => {
    const out = new Map<string, string>();
    const asked = new Map<string, string>();
    for (const { l, p } of lines) {
      if (l.from !== 'notice') continue;
      const n = noticeOf(l);
      const worker = n.kind === 'worker-permission' && n.sessionId ? `${p.id}:${n.sessionId}` : '';
      const since = worker ? asked.get(worker) : undefined;
      if (worker) asked.set(worker, l.at);
      const link = noticeLink(n, p.loaded ? p.cards : undefined, l.at, since, p);
      if (link) out.set(`${p.id}:${l.seq}`, linkWords(link));
    }
    return out;
  }, [lines]);
  // What stands before each line, worked out when the lines change and not on every draw of the view. Like the project
  // chat (w8929 round 2), a project's name shows only where the speaker changes or after a quiet spell (or the line is
  // marked for the person), not as a tag on every line. Only a new day gets a line of its own, and it names the day alone
  // (w8938): every line that starts after a quiet spell carries its own time, so "09:21 PM" over a row stamped 09:21 PM
  // said it twice. A quiet spell within a day draws nothing of its own: a band of room there read as something missing
  // (a second critic).
  const marks = useMemo(
    () =>
      lines.map(({ l, p }, i) => {
        const prev = lines[i - 1];
        const gap = !prev || Date.parse(l.at) - Date.parse(prev.l.at) > GAP_MS;
        const day = !prev || new Date(l.at).toDateString() !== new Date(prev.l.at).toDateString();
        return { day, head: gap || prev.l.from !== 'orchestrator' || prev.p.id !== p.id };
      }),
    [lines],
  );
  const [to, setTo] = useState<string>('');
  const [held, setHeld] = useState<Held | undefined>();
  const [sent, setSent] = useState<string>('');
  // The person's messages on their way (w8938): each shows the moment it is sent, until its project's chat shows it.
  const pending = useMaster((s) => s.pending);
  const [prefill, setPrefill] = useState<string | null>(takeOldDraft);
  const clearPrefill = useCallback(() => setPrefill(null), []);
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [jump, setJump] = useState<'none' | 'far' | 'new'>('none');
  const nameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const now = Date.now();
  // w8945: the portal's own entry is offered by its own button below, not again among the projects.
  const live = projects.filter((p) => !p.error && !p.ledger);
  // The projects themselves: the portal's entry is no project of the person's, so the first screens, the box and To count without it.
  const own = useMemo(() => projects.filter((p) => !p.ledger), [projects]);
  // w8938: the chat with nothing in it offers first messages to the projects that answer, and a phone (which has no
  // head over the chat) is told of the ones that do not.
  const starters = useMemo(() => masterStarters(own.filter((p) => !p.error).map((p) => p.name)), [projects]);
  const down = useMemo(() => unreadSentence(own), [own]);
  const stuck = useMemo(() => noneAnswers(own), [own]);
  const mayAdd = useStore((s) => !!s.tabsAdmin);
  // A reply goes to its message's project (the chip below says so); the box names it too (w8982).
  const replyKey = useStore((s) => s.replying[CHAT_ID]?.key);
  const shown = replyKey ?? to;
  const shownName = shown ? (projects.find((p) => p.id === shown)?.name ?? shown) : undefined;
  const placeholder = useMemo(() => masterPlaceholder(own, shownName ? { name: shownName, reply: !!replyKey } : undefined), [own, shownName, replyKey]);
  // A login with no project has nobody to write to: the first screen says how to get one, and no box asks for a message.
  const nobody = known && own.length === 0;
  // Where the "new project" form is open: in this page ('page') or under the bar's + ('bar'). The screen's own button
  // shows for neither.
  const adding = useAddingProject();
  // Whose orchestrator is at work, said under the last line as the project chat says "Working" (w8938).
  const working = projects.filter((p) => atWork(p) === 'working').map((p) => p.name);
  const starting = projects.filter((p) => atWork(p) === 'starting').map((p) => p.name);
  const atWorkText = [working.length ? `${andList(working)} ${working.length > 1 ? 'are' : 'is'} working` : '', starting.length ? `${andList(starting)} ${starting.length > 1 ? 'are' : 'is'} starting` : ''].filter(Boolean).join(' · ');

  // Follow the end while it is in view, also as a line grows after it is drawn (a diagram, an image); else offer the pill.
  const toEnd = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  // A project read late lands under what is shown (w8980): the chat keeps its place, and the pill says there is more below,
  // rather than scroll what the person is reading away. Declared first, so the follow below sees it.
  const lateSeen = useRef(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (lateLines > lateSeen.current && el && el.scrollHeight - el.scrollTop - el.clientHeight > 1) atEnd.current = false;
    lateSeen.current = lateLines;
  }, [lateLines]);
  useLayoutEffect(() => {
    if (atEnd.current) toEnd();
    else if (lines.length) setJump('new');
  }, [lines.length, toEnd]);
  // A message of the person's own on its way is always shown: the chat goes to it.
  useLayoutEffect(() => {
    if (pending.length) ((atEnd.current = true), toEnd());
  }, [pending.length, toEnd]);
  // The note of why a message went where it went is news for a moment, not a fixture over the box.
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => setSent(''), SENT_NOTE_MS);
    return () => clearTimeout(t);
  }, [sent]);
  useEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(() => atEnd.current && toEnd());
    ro.observe(el);
    // The list shrinks when the box grows (a long draft, a reply strip, the "Which project?" panel): keep the last line in view.
    if (scroller.current) ro.observe(scroller.current);
    return () => ro.disconnect();
  }, [toEnd]);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    markFoot(el);
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
    atEnd.current = near;
    setJump((j) => (near ? 'none' : j === 'new' ? 'new' : 'far'));
  };

  /** Shows `m` as on its way, before anything is asked of a server. */
  const begin = (m: ComposerMessage) => beginSend({ text: m.text, images: m.images?.length ?? 0, voice: !!m.voiced, quote: m.reply?.excerpt });
  const deliver = async (pid: string, ids: string[], m: ComposerMessage, why?: string) => {
    aimSend(pid, ids);
    const replyTo = m.reply?.key ? m.reply.seq : undefined;
    for (const id of ids) {
      const res = await sendTo(id, m.text, m.reply?.key === id ? replyTo : undefined, { images: m.images, clientId: m.clientId, voice: m.voiced, pending: pid });
      if (res.note) toast(res.note);
    }
    // The line itself says where it went; only a project worked out for the person is worth a word on why.
    setSent(why ? `Sent to ${andList(ids.map(nameOf))}: ${why}` : '');
  };
  const target = useMemo<ComposerTarget>(
    () => ({
      id: CHAT_ID,
      hint: null,
      showReply: (r) => {
        const el = r.key ? scroller.current?.querySelector(`[data-line="${CSS.escape(`${r.key}:${r.seq}`)}"]`) : null;
        el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      },
      send: async (m) => {
        setSent('');
        setHeld(undefined);
        const pid = begin(m);
        try {
          if (m.reply?.key) return await deliver(pid, [m.reply.key], m);
          if (to) return await deliver(pid, [to], m);
          const r = await routeMessage(m.text || '(an image)');
          if (r.sure && r.projects.length) return await deliver(pid, r.projects, m, r.why);
          // Not sure: the message waits over the box with a button per project (docs/master-view.md §3).
          dropSend(pid);
          setHeld({ m, r });
        } catch (e) {
          // The composer puts the message back in the box and says why.
          dropSend(pid);
          throw e;
        }
      },
    }),
    [to, projects],
  );
  const pick = async (id: string) => {
    if (!held) return;
    // The panel closes at once and the message shows as on its way; a send that fails brings the panel back.
    const h = held;
    setHeld(undefined);
    const pid = begin(h.m);
    try {
      await deliver(pid, [id], h.m);
    } catch (e) {
      dropSend(pid);
      setHeld(h);
      toast(`Not sent: ${(e as Error).message}`, 'error');
    }
  };
  // w9011: another person's message is answered the same way, through the line's project; its quote names them.
  const reply = useCallback(
    (l: ForMeLine, pid: string, pname: string, who?: { from: string; excerpt: string }) =>
      startReply(CHAT_ID, { seq: l.seq, from: who?.from ?? `${pname}'s orchestrator`, excerpt: who?.excerpt ?? glance(splitForYou(l.text).text), key: pid }),
    [],
  );
  // w9011: each project's ids link in its own lines (IdLinkScope); kept while its name and place stay, so the lines' memo holds.
  const scopeKey = projects.map((p) => [p.id, p.name, p.path, p.ledger ?? ''].join('\t')).join('\n');
  const scopes = useMemo(() => new Map(projects.map((p) => [p.id, requestScope(p)])), [scopeKey]);

  // A reply goes to its message's project: the chip says so, and is not a choice until the reply is cancelled. With one
  // project there is nothing to pick, and the box names it: no chip.
  const toChip = (
    <label className={`master-to${shown ? ' on' : ''}${replyKey ? ' locked' : ''}`} title={replyKey ? "A reply goes to its message's project" : 'Which project the message goes to; a reply goes to its message’s project'}>
      <span className="master-to-label">To</span>
      {/* The pill is as wide as the name it shows: the select lies over it, unseen, and a phone still gets its own picker. */}
      <span className="master-to-value" aria-hidden>
        {shownName ?? 'Any project'}
      </span>
      <select value={shown} onChange={(e) => setTo(e.target.value)} disabled={!!replyKey} aria-label="Send to" data-testid="master-to">
        <option value="">Any project</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id} disabled={!!p.error}>
            {p.name}
            {p.error ? ` (${p.error})` : ''}
          </option>
        ))}
      </select>
      <Icon name="chevron" size={12} />
    </label>
  );

  return (
    <>
      <header className="orch-head master-chat-head">
        <div className="orch-title">
          <span className="orch-name">All projects</span>
          <span className="master-head-projects" data-testid="master-projects">
            {projects.map((p) => (
              <span key={p.id} className={`master-head-project${p.error ? ' down' : ''}`} title={p.error ? `${p.name}: ${p.error}` : `${p.name}: your orchestrator ${p.orchestrator?.status ?? 'not started'}`} data-testid={`master-project-${p.id}`}>
                <Dot tone={p.error ? "red" : p.loaded ? "green" : "grey"} />
                {p.name}
                {p.error ? ` · ${p.error}` : ''}
              </span>
            ))}
          </span>
        </div>
      </header>
      {/* Not over the empty chat that says the same itself (no project answers). */}
      {down && !(stuck && lines.length === 0 && pending.length === 0) ? (
        <p className="master-down" role="status" data-testid="master-down">
          <Dot tone="red" />
          {down}
        </p>
      ) : null}
      <div className={`transcript transcript-large master-transcript${jump !== 'none' ? ' is-up' : ''}`}>
        <div className="transcript-scroll" ref={scroller} onScroll={onScroll}>
          <div className="transcript-inner" ref={inner} data-testid="master-lines">
            {lines.length === 0 && pending.length === 0 ? (
              reading ? (
                <div className="transcript-empty master-empty">
                  <span className="spinner" /> Reading your projects…
                </div>
              ) : still ? null : (
                // w8938: the project chat's own first screen (OrchestratorView), for every project at once.
                <div className="orch-empty master-start" data-testid="master-empty">
                  <div className="orch-mark" aria-hidden>
                    <span />
                    <span />
                    <span />
                  </div>
                  {stuck ? (
                    <>
                      <h1>{stuck.title}</h1>
                      <p>{stuck.note}</p>
                    </>
                  ) : own.length ? (
                    <>
                      {/* A short name stays on one line ("Final / Factory" read as two things on a phone). */}
                      <h1>{own.length === 1 ? <>What should <span className={own[0].name.length <= 24 ? 'nowrap' : undefined}>{own[0].name}</span> work on?</> : 'What should your projects work on?'}</h1>
                      {own.length === 1 ? (
                        <p>Say it in plain words. Your orchestrator in {own[0].name} takes it and reports back here.</p>
                      ) : (
                        <p>
                          Say it in plain words. Name the project or pick it under <b>To</b>, and your orchestrator there takes it. Every project reports back here.
                        </p>
                      )}
                      <div className="chips">
                        {starters.map((s) => (
                          <button key={s.label} type="button" className="suggest" title={s.text} onClick={() => setPrefill(s.text)}>
                            {s.label}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <>
                      <h1>No project yet</h1>
                      <p>{mayAdd ? 'Each project has its own orchestrator, and every one of yours answers here.' : 'You hold no project in this portal yet. Once an owner or the admin adds you to one, its orchestrator answers here.'}</p>
                      {/* The bar's own form, opened here, where the button was pressed: nobody has to find a 10 px + to
                          get on, or look for the form under it at the other end of the page. */}
                      {mayAdd && adding === 'page' ? (
                        <div className="master-add" role="group" aria-label="Add a project" data-testid="master-add-form">
                          {/* The same title as under the bar's +: one form, one look. */}
                          <h3>New project</h3>
                          <NewProjectForm
                            autoFocus
                            onCancel={() => setAddingProject(false)}
                            onAdded={(p) => {
                              setAddingProject(false);
                              refreshTabs();
                              switchProject(`/p/${p.id}/`);
                            }}
                          />
                        </div>
                      ) : mayAdd && !adding ? (
                        <button type="button" className="btn btn-primary" onClick={() => setAddingProject('page')} data-testid="master-add-project">
                          Add a project
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              )
            ) : null}
            {lines.map(({ l, p }, i) => {
              const { day, head } = marks[i];
              const k = `${p.id}:${l.seq}`;
              return (
                <Fragment key={k}>
                  {day && (
                    <div className="tr-divider" role="separator">
                      <span>{fmtDay(l.at, now)}</span>
                    </div>
                  )}
                  <AttachmentBase.Provider value={p.base}>
                    <IdLinkScopeContext.Provider value={scopes.get(p.id)}>
                      <MasterLine l={l} pid={p.id} pname={p.name} base={p.base} sid={p.orchestrator?.id ?? ''} head={head} onReply={reply} link={links.get(k)} onAnswer={onAnswer} />
                    </IdLinkScopeContext.Provider>
                  </AttachmentBase.Provider>
                </Fragment>
              );
            })}
            {still ? (
              <p className="master-still small dim" role="status" data-testid="master-chat-still">
                <span className="spinner" /> {still}
              </p>
            ) : null}
            {pending.map((m) => (
              <PendingLine key={m.id} m={m} to={andList(m.legs.map((leg) => nameOf(leg.project)))} />
            ))}
            {atWorkText && (
              <div className="working master-working" role="status" data-testid="master-working">
                <span className="working-bars" aria-hidden>
                  <i />
                  <i />
                  <i />
                </span>
                <span>{atWorkText}</span>
              </div>
            )}
          </div>
        </div>
        {jump !== 'none' && <JumpPill fresh={jump === 'new'} label="New messages" onJump={() => ((atEnd.current = true), toEnd(), setJump('none'))} />}
      </div>
      <div className="orch-composer-wrap master-composer">
        {held && (
          <div className="master-ask" data-testid="master-ask">
            <div className="master-ask-text">
              <Icon name="folder" size={15} />
              <span>
                <span className="master-ask-q">Which project is this for?</span>
                {/* w8936: the whole message, wrapped, so the point is never cut off. w8938: then why the panel asks, as
                    the aside under it (a class and no test id: the tests count the panel's ids as its buttons). */}
                <span className="master-ask-quote" data-testid="master-ask-quote">{held.m.text.trim() || '(an image)'}</span>
                {held.r.why ? <span className="master-ask-why">{held.r.why}</span> : null}
              </span>
            </div>
            <div className="master-ask-choices">
              {/* w8936 (ben: "you have UI bugs"): the portal is a choice of its own, recommended when the router leans that
                  way; no project is ever the highlighted default. */}
              {held.r.portal && (
                <button type="button" className={`btn btn-sm ${portalLean(held.r) ? 'btn-rec' : 'btn-outline'}`} onClick={() => void pick(held.r.portal!)} data-testid="master-ask-portal">
                  {/* w8981: tinted with a small tag, not a solid orange block (two critics graded that ugly). */}
                  Ryding Factory (the portal)
                  {portalLean(held.r) && <> <span className="chip chip-amber btn-tag">Recommended</span></>}
                </button>
              )}
              {live.map((p) => (
                <button key={p.id} type="button" className="btn btn-sm btn-outline" onClick={() => void pick(p.id)} data-testid={`master-ask-${p.id}`}>
                  {p.name}
                </button>
              ))}
              <button
                type="button"
                className="btn btn-sm btn-ghost master-ask-cancel"
                onClick={() => {
                  setPrefill(held.m.text);
                  setHeld(undefined);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
        {sent && !held && (
          <p className="master-sent" data-testid="master-sent">
            <Icon name="check" size={12} /> {sent}
          </p>
        )}
        {nobody ? null : <Composer target={target} size="large" placeholder={placeholder} prefill={prefill} onPrefillUsed={clearPrefill} autoFocus tools={own.length > 1 ? toChip : undefined} />}
      </div>
    </>
  );
}

/** A quiet spell that starts a new time line, as in the project chat (Transcript's GAP_MS). */
const GAP_MS = 15 * 60_000;
/** How long a message a project took may go unshown before its line says it waits for the orchestrator. */
const WAITS_AFTER_MS = 5000;

/**
 * A message of the person's own on its way (w8938), drawn as its line will be: it shows the moment it is sent, with where
 * it stands under it, and gives way to its real line when its project's chat shows that. Before this the box emptied and
 * the chat showed nothing until the router and the project had both answered (measured: 2.8 to 3.1 s).
 */
const PendingLine = memo(function PendingLine({ m, to }: { m: PendingSend; to: string }) {
  const taken = m.legs.length > 0 && m.legs.every((leg) => leg.posted);
  // A project took it and its chat still does not show it: its orchestrator has not started on it (no free slot, its
  // machine or plan held). Said only after a moment, so the usual second between the two is not a flicker of words.
  const [waits, setWaits] = useState(false);
  useEffect(() => {
    if (!taken) return setWaits(false);
    const t = setTimeout(() => setWaits(true), WAITS_AFTER_MS);
    return () => clearTimeout(t);
  }, [taken]);
  const words = m.text.trim();
  const state = !m.legs.length ? 'Working out which project…' : !taken ? `Sending to ${to}…` : waits ? `Sent to ${to} · its orchestrator has not picked it up yet` : `Sent to ${to}`;
  return (
    <div className="msg msg-user master-msg-user master-pending" data-testid="master-pending">
      <div className="msg-user-body">
        {m.quote && (
          <span className="reply-quote master-quote">
            <Icon name="reply" size={12} />
            <span className="reply-quote-text">{glance(m.quote)}</span>
          </span>
        )}
        {words && (
          <div className="bubble">
            <div className="bubble-text">{words}</div>
          </div>
        )}
        <span className="master-sent-to" role="status" data-testid="master-pending-state">
          {m.voice && (
            <span className="master-voice" title="Dictated with the mic">
              <Icon name="mic" size={11} />
            </span>
          )}
          {!taken && <span className="spinner" aria-hidden />}
          {state}
          {m.images > 0 ? ` · ${m.images} ${m.images === 1 ? 'image' : 'images'}` : ''}
        </span>
      </div>
    </div>
  );
});

/**
 * Where a line's pictures are read (w8938): its own project, as that project's chat reads them. The copy kept with the
 * transcript first, which outlives the folder the file was in; else the file, which that project serves for its
 * orchestrator's session (server/index.ts, /api/image). Never another project's route: each answers for its own files only
 * (w8913), so a line of Wingman's asks Wingman.
 */
function linePictures(base: string, sid: string, images: readonly ImageRef[] | undefined) {
  const kept = (r: ImageRef) => projectApi(base, `/uploads/${encodeURIComponent(sid)}/${encodeURIComponent(r.id)}`);
  const copies = new Map((images ?? []).flatMap((r) => (r.path ? [[r.path, kept(r)] as const] : [])));
  const src = (path: string) => copies.get(path) ?? projectApi(base, `/image?${new URLSearchParams(sid ? { session: sid, path } : { path })}`);
  return { kept, src };
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

/**
 * One line of the chat, drawn like the project chat (w8929 round 2): the person's own as a bubble with the project it
 * went to under it, an orchestrator's as prose under its project's name where the speaker changes, a notice as a quiet
 * row. Reply floats at the corner on hover, or once the line is tapped on a touch screen, as in the project chat.
 *
 * Its props are the store's own line and plain words (w8938), so the memo holds: a poll that brings one new line draws
 * that line, not the whole chat again. `base` and `sid` are the line's project and its orchestrator's session there: where
 * its pictures are read.
 */
/**
 * w8983: a line the poll sent cut at LINE_MAX says so under it and offers its whole text, read from its own project on a
 * click (GET /api/for-me/line). `whole` is that text once read.
 */
function useWhole(base: string, l: ForMeLine) {
  const [whole, setWhole] = useState<string>();
  const [busy, setBusy] = useState(false);
  const note = l.full && whole === undefined && (
    <p className="small dim master-cut" data-testid="master-cut">
      Cut at {LINE_MAX.toLocaleString('en-US')} of {l.full.toLocaleString('en-US')} characters.{' '}
      <button
        type="button"
        className="link-btn"
        data-testid="master-cut-whole"
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation();
          setBusy(true);
          readWholeLine(base, l.seq)
            .then(setWhole)
            .catch(toastError)
            .finally(() => setBusy(false));
        }}
      >
        {busy ? 'Reading…' : 'Show the whole message'}
      </button>
    </p>
  );
  return { text: whole ?? l.text, note };
}

type OnReply = (l: ForMeLine, pid: string, pname: string, who?: { from: string; excerpt: string }) => void;

const MasterLine = memo(function MasterLine({ l: sent, pid, pname, base, sid, head, onReply, link, onAnswer }: { l: ForMeLine; pid: string; pname: string; base: string; sid: string; head: boolean; onReply: OnReply; link?: string; onAnswer: (pid: string, key: string) => void }) {
  const cut = useWhole(base, sent);
  const l = cut.text === sent.text ? sent : { ...sent, text: cut.text };
  const host = useActionsHost(l.from === 'orchestrator');
  const pics = useMemo(() => linePictures(base, sid, l.images), [base, sid, l.images]);
  const time = (
    <time dateTime={l.at} title={new Date(l.at).toLocaleString()}>
      {fmtClock(l.at)}
    </time>
  );
  const testId = `master-line-${pid}-${l.seq}`;
  const where = `${pid}:${l.seq}`;
  if (l.from === 'person') {
    const v = personMessageView(l.text);
    return (
      <div className="msg msg-user master-msg-user" data-testid={testId} data-line={where}>
        <div className="msg-user-body">
          {v.quote && (
            <span className="reply-quote master-quote">
              <Icon name="reply" size={12} />
              <span className="reply-quote-text">{glance(v.quote.excerpt)}</span>
            </span>
          )}
          {l.images?.length ? <ImageStrip items={l.images.map((r, i) => ({ src: pics.kept(r), name: `image-${l.seq}-${i + 1}.${r.mediaType.split('/')[1]}` }))} /> : null}
          {v.words && (
            <div className="bubble">
              <div className="bubble-text">{v.words}</div>
            </div>
          )}
          {cut.note}
          <span className="master-sent-to">
            {v.voice && (
              <span className="master-voice" title="Dictated with the mic" data-testid="msg-voice">
                <Icon name="mic" size={11} />
              </span>
            )}
            to <span className="master-project">{pname}</span> · {time}
          </span>
        </div>
      </div>
    );
  }
  if (l.from === 'notice') {
    return (
      <>
        <MasterNotice text={l.text} pid={pid} pname={pname} testId={testId} where={where} src={pics.src} link={link} onAnswer={onAnswer} onReply={(who) => onReply(l, pid, pname, who)}>
          {time}
        </MasterNotice>
        {cut.note}
      </>
    );
  }
  // The server sends the mark as a flag (shared/forMe.ts); a line from an older hub may still carry it in its text.
  const fy = splitForYou(l.text);
  const forYou = !!l.forYou || fy.forYou;
  return (
    <div className={`msg msg-assistant master-msg${head || forYou ? ' master-run' : ''}${forYou ? ' for-you' : ''}${host.open ? ' actions-open' : ''}`} data-testid={testId} data-line={where} ref={host.ref} onClick={host.onClick}>
      <div className="msg-actions" role="toolbar" aria-label="Message actions">
        <button
          type="button"
          className="msg-action master-reply"
          title={`Reply to ${pname}`}
          aria-label={`Reply in ${pname}`}
          onClick={() => {
            host.close();
            onReply(l, pid, pname);
          }}
        >
          <Icon name="reply" size={16} />
          <span className="master-reply-label">Reply</span>
        </button>
      </div>
      {(head || forYou) && (
        <div className="master-speaker">
          <span className="master-avatar" aria-hidden>
            {initials(pname)}
          </span>
          <span className="master-project">{pname}</span>
          {time}
          {forYou && <ForYouTag />}
        </div>
      )}
      <LocalImages.Provider value={pics.src}>
        <Markdown text={fy.text} />
      </LocalImages.Provider>
      <MentionedImages text={fy.text} src={pics.src} />
      {cut.note}
    </div>
  );
});

/**
 * What a harness notice says to its person (w8938), in the words the project chat uses for it. The names come from the
 * notice itself: the titles and labels a project's chat swaps in are that project's state, and this page holds one
 * project's at a time while its lines are every project's.
 */
function noticeWords(n: Notice): { text: string; body?: string; markdown?: boolean } {
  const place = n.sandboxId ?? n.machineId;
  switch (n.kind) {
    case 'worker-permission':
      // The worker's title is its task's name ("Skip a removed station on load"), which reads as the start of a
      // sentence about a station: quoted after "Worker", as a question's request is (w8938).
      return { text: `${n.agentTitle ? `Worker “${n.agentTitle}”` : 'A worker'} wants to use ${n.tool}${n.detail ? `: ${n.detail}` : ''}${place ? ` · ${place}` : ''}` };
    case 'unity-blocked':
      return { text: `${n.summary}${place ? ` in ${place}` : ''}`, body: n.body };
    case 'needs-you':
      // The question and what is the person's to read; how to relay it is its orchestrator's (shared/notices.ts).
      // Its parts' labels ("What it is", "After the answer") on lines of their own, set apart from their text (w8979).
      return { text: n.summary, body: n.body ? labelParts(needsYouForPerson(n.body)) : undefined, markdown: true };
    default:
      return { text: n.summary, body: n.body };
  }
}

/**
 * A harness notice as a quiet row on the chat's own left edge (w8938), its mark where a speaker's initials stand: the
 * project, the time and its sentence, never the harness's own text, which is written for the
 * orchestrator ("[needs you] w12 … do not ask it again with ask_person …"). Only notices that need the person reach this
 * chat (shared/forMe.ts), so its icon is amber. Opened, it shows what there is to read: the question, the dialog, the
 * words. Another person's message has no card of its own on this page, so it starts open, under who wrote it.
 */
function MasterNotice({
  text,
  pid,
  pname,
  testId,
  where,
  src,
  link,
  onAnswer,
  onReply,
  children,
}: {
  text: string;
  pid: string;
  pname: string;
  testId: string;
  where: string;
  src: (path: string) => string;
  link?: string;
  onAnswer: (pid: string, key: string) => void;
  /** w9011: answer another person's message, through this project's orchestrator. */
  onReply: (who: { from: string; excerpt: string }) => void;
  children: ReactNode;
}) {
  const n = useMemo(() => parseNotice(text), [text]);
  const w = useMemo(() => noticeWords(n), [n]);
  const person = n.kind === 'person-message' && !!n.fromName && !!n.body;
  const card = useMemo(() => (link ? wordsLink(link) : undefined), [link]);
  return (
    <div className="master-notice-row">
    <details className={`master-notice${w.body ? '' : ' master-notice-plain'}`} data-testid={testId} data-line={where} data-notice={n.kind} open={person || undefined}>
      {/* A notice with nothing more to read has nothing to open: its row is no button. */}
      <summary title={w.body ? 'Show or hide the rest' : undefined} tabIndex={w.body ? undefined : -1} onClick={w.body ? undefined : (e) => e.preventDefault()}>
        <span className="master-notice-mark" aria-hidden>
          <Icon name={NOTICE_ICON[n.kind]} size={15} />
        </span>
        <span className="master-notice-line">
          <span className="master-project">{pname}</span> {children}{' '}
          {person ? (
            <span className="master-notice-text">
              {n.fromName}
              <span className="master-notice-shut">: {glance(n.body!)}</span>
              <span className="master-notice-open"> wrote to you</span>
            </span>
          ) : (
            <span className="master-notice-text">{w.text}</span>
          )}
        </span>
        {w.body && (
          <span className="master-notice-fold" aria-hidden>
            <Icon name="chevron" size={14} />
          </span>
        )}
      </summary>
      {w.body && (
        <div className="master-notice-body">
          {n.answers && <AnsweredQuotes answers={n.answers} whose="your" />}
          {w.markdown ? (
            <>
              <LocalImages.Provider value={src}>
                <Markdown text={w.body} />
              </LocalImages.Provider>
              {/* The stills its question names ("Look at: <path>"), as the card beside the chat shows them. */}
              <MentionedImages text={w.body} src={src} />
            </>
          ) : (
            <div className="pre-wrap">{w.body}</div>
          )}
        </div>
      )}
    </details>
    {/* w8979: what it stood for is settled: said under it, and nothing offered. */}
    {card?.state === 'done' && (
      <div className="master-notice-done" data-testid={`${testId}-done`} data-answer={card.answer}>
        <Icon name={card.answer === 'deny' || card.answer === 'reject' ? 'x' : 'check'} size={12} /> {doneWords(card)}
      </div>
    )}
    {card?.state === 'waiting' && <NoticeAnswer pid={pid} pname={pname} link={card} onAnswer={onAnswer} testId={`${testId}-answer`} />}
    {/* w9011: another person's message takes a Reply, as a project's lines do; it goes to this project's orchestrator,
        which relays it to them (message_person). Shown, not on hover: the row's own tap opens and shuts it. */}
    {person && (
      <div className="master-notice-act">
        <button
          type="button"
          className="btn btn-sm btn-outline master-notice-reply"
          onClick={() => onReply({ from: n.fromName!, excerpt: glance(n.body!) })}
          title={`Your answer goes to ${n.fromName} through your orchestrator in ${pname}`}
          aria-label={`Reply to ${n.fromName} in ${pname}`}
          data-testid={`${testId}-reply`}
        >
          <Icon name="reply" size={13} /> Reply
        </button>
      </div>
    )}
    </div>
  );
}

/** A notice's parsed form, kept with its line: the chat works out every notice's card on each read (w8979). */
const parsed = new WeakMap<ForMeLine, Notice>();
function noticeOf(l: ForMeLine): Notice {
  let n = parsed.get(l);
  if (!n) parsed.set(l, (n = parseNotice(l.text)));
  return n;
}

/** A notice's link as plain words for MasterLine's memo, and back. */
const linkWords = (k: NoticeLink) => JSON.stringify(k);
const wordsLink = (s: string) => JSON.parse(s) as NoticeLink;

/**
 * w9012: what an answered notice says. A permission says how it was answered, a delegation how it was decided, and who
 * answered when it was not the person ("Allowed", "Denied by Sam", "Approved automatically"): "No longer waiting on
 * you" alone left it unsaid once the toast had gone (ben; a fresh critic found the same of an approved delegation).
 */
const ANSWER_WORDS: Record<AnswerKind, string> = { allow: 'Allowed', deny: 'Denied', approve: 'Approved', reject: 'Rejected' };
function doneWords(k: Extract<NoticeLink, { state: 'done' }>): string {
  if (!k.answer) return 'No longer waiting on you';
  return `${ANSWER_WORDS[k.answer]}${k.auto ? ' automatically' : k.by ? ` by ${k.by}` : ''}`;
}

/**
 * What a notice that still waits offers (w8979), under its row: a permission's Allow and Deny, through its project's own
 * route (master.ts decidePermission), or "Answer", which brings its card in Waiting on you into view. A fresh critic found
 * both rows with nothing to press and no way to their answer. w9012: a delegation also offers Approve, through its
 * project's own route (master.ts approveDelegation); rejecting it, with a reason, stays on its card.
 */
function NoticeAnswer({ pid, pname, link, onAnswer, testId }: { pid: string; pname: string; link: Extract<NoticeLink, { state: 'waiting' }>; onAnswer: (pid: string, key: string) => void; testId: string }) {
  const [busy, setBusy] = useState(false);
  const perm = link.permission;
  if (perm) {
    const decide = async (allow: boolean) => {
      setBusy(true);
      try {
        await decidePermission(pid, perm.sessionId, perm.requestId, allow);
        // Stays pressed: the next read of the project shows the row answered.
        toast(allow ? `Allowed in ${pname}.` : `Denied in ${pname}.`);
      } catch (e) {
        setBusy(false);
        toast(`${pname}: ${(e as Error).message}`, 'error');
      }
    };
    return (
      <div className="master-notice-act" role="group" aria-label="Answer the permission" data-testid={testId}>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void decide(true)} data-testid={`${testId}-allow`}>
          <Icon name="check" size={13} /> Allow
        </button>
        <button type="button" className="btn btn-sm btn-outline" disabled={busy} onClick={() => void decide(false)} data-testid={`${testId}-deny`}>
          <Icon name="x" size={13} /> Deny
        </button>
      </div>
    );
  }
  const delegation = link.delegation;
  const approve = async () => {
    if (!delegation) return;
    setBusy(true);
    try {
      await approveDelegation(pid, delegation);
      // Stays pressed: the next read of the project shows the row answered.
      toast(`Approved in ${pname}.`);
    } catch (e) {
      setBusy(false);
      toast(`${pname}: ${(e as Error).message}`, 'error');
    }
  };
  // w9012: no chevron on Answer. Under a notice's fold mark, two alike chevrons said "open here" and "go there" the same
  // way (a critic); its words say where it goes.
  return (
    <div className="master-notice-act" role={delegation ? 'group' : undefined} aria-label={delegation ? 'Answer the delegation' : undefined} data-testid={testId}>
      {delegation && (
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void approve()} data-testid={`${testId}-approve`}>
          <Icon name="check" size={13} /> Approve
        </button>
      )}
      <button type="button" className="btn btn-sm btn-outline" disabled={busy} onClick={() => onAnswer(pid, link.key)} title="Show its card in Waiting on you" data-testid={`${testId}-go`}>
        Answer
      </button>
    </div>
  );
}

// Each label says what its answer does, so neither carries a second line (w8938): "Approve it: the dispatcher picks it
// up and work starts" over "The dispatcher picks it up and work starts." said everything twice (a fresh critic).
const APPROVE_ASK: Ask = {
  question: 'Should this be worked on?',
  options: [
    { label: APPROVE_LABEL, description: '' },
    { label: DECLINE_LABEL, description: '' },
  ],
};

function open(p: Pick<MasterProject, 'path' | 'ledger'>, hash?: string) {
  setMasterOpen(false);
  // w8997: FF Factory's own entry has no project page of its own: its place is the All projects view's Dispatcher.
  switchProject(p.path, false, hash ?? (p.ledger === 'portal' ? portalHash({ view: 'dispatcher' }) : undefined));
}

/**
 * Where a project's request opens (w8983): its own project's Dispatcher, with no load. w8997: FF Factory's own request
 * opens in the All projects view's Dispatcher (the hub's page at its portal route). w9011: the chat's ids link the same way.
 */
function requestScope(p: Pick<MasterProject, 'name' | 'path' | 'ledger'>): IdLinkScope {
  return {
    request: (id) => {
      const to = href({ view: 'dispatcher', tab: id, ...(p.ledger === 'portal' ? { portal: true as const } : {}) });
      return { href: `${p.path}${to}`, title: p.ledger === 'portal' ? `Open ${id} in All projects' Dispatcher` : `Open ${id} in ${p.name}`, open: () => open(p, to) };
    },
  };
}

/**
 * w8983: the request a card is of, said as one ("Request w112") and a link to it in its own project, where a bare "w112"
 * stood beside the project's name with nothing to say what it was.
 */
function RequestLink({ p, id, extra }: { p: MasterProject; id: string; extra?: string }) {
  const r = requestScope(p).request(id);
  return (
    <span className="small dim master-req">
      Request{' '}
      <a
        className="mono qc-id"
        href={r.href}
        title={r.title}
        data-testid={`master-req-${id}`}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          r.open();
        }}
      >
        {id}
      </a>
      {extra}
    </span>
  );
}

/** One card of one project, answered through that project's own routes. */
function MasterCard({ p, c, marked }: { p: MasterProject; c: ForMeCard; marked: number }) {
  const testId = `master-card-${p.id}-${c.key.replace(/[^\w-]/g, '-')}`;
  // w8979: where a notice's "Answer" finds it, and the mark it wears for a moment (a new key each time restarts it).
  const at = { 'data-card': `${p.id}:${c.key}`, tabIndex: -1 };
  const cls = marked ? ' master-card-marked' : '';
  const tag = <span className="master-project">{p.name}</span>;
  const opener = (
    <button type="button" className="btn btn-sm btn-outline" onClick={() => open(p)}>
      Open in {p.name}
    </button>
  );
  const fail = (e: unknown) => {
    toast(`${p.name}: ${(e as Error).message}`, 'error');
    return false;
  };
  if (c.kind === 'wait' && c.handUp) {
    // w9022: what is decided and the follow-ups themselves, whole; it is filed or dropped in its own project.
    return (
      <div className={`master-card${cls}`} data-testid={testId} {...at}>
        <div className="master-line-head">
          {tag}
          <RequestLink p={p} id={c.w.id} />
        </div>
        <span className="qc-title">{c.w.title}</span>
        <p className="qc-q" data-testid="qc-question">
          {handUpAsk(c.w).question}
        </p>
        <FollowUps items={followUpsOf(c.w)} />
        {opener}
      </div>
    );
  }
  if (c.kind === 'permission' || c.kind === 'delegation') {
    const what = c.kind === 'permission' ? 'A worker waits for your OK on a tool.' : 'A delegation waits for your answer.';
    return (
      <div className={`master-card${cls}`} data-testid={testId} {...at}>
        <div className="master-line-head">{tag}</div>
        <p>{what}</p>
        {opener}
      </div>
    );
  }
  if (c.kind === 'ask') {
    const a = c.a;
    return (
      <div className={`master-card${cls}`} data-testid={testId} {...at}>
        <div className="master-line-head">
          {tag}
          {c.w ? <RequestLink p={p} id={c.w.id} /> : null}
        </div>
        <QuestionCard
          id={`master.${p.id}.${c.key}`}
          testId={`${testId}-q`}
          title={c.w?.title ?? 'Your orchestrator asks'}
          asks={[a.ask]}
          question=""
          previews={[]}
          mediaSession={c.sessionId}
          mediaBase={p.base}
          holds={c.holds}
          mine
          onAnswer={async (text, answers) => {
            const choice = a.ask.options.findIndex((o) => o.label === (answers[0] ?? text));
            try {
              if (choice >= 0) await answerAsk(p.id, c.sessionId, a.seq, choice);
              else await sendTo(p.id, text, a.seq);
              toast(`Sent to your orchestrator in ${p.name}.`);
              return true;
            } catch (e) {
              return fail(e);
            }
          }}
          details={a.after ? <p className="small">{a.after}</p> : null}
        />
      </div>
    );
  }
  const w = c.w;
  if (c.ask === 'approve') {
    return (
      <div className={`master-card${cls}`} data-testid={testId} {...at}>
        <div className="master-line-head">
          {tag}
          <RequestLink p={p} id={w.id} extra=" · intake" />
        </div>
        <QuestionCard
          id={`master.${p.id}.approve.${w.id}`}
          testId={`${testId}-q`}
          title={w.title}
          asks={[APPROVE_ASK]}
          question=""
          previews={[]}
          mediaBase={p.base}
          holds={c.holds}
          mine={c.mine}
          answeredBy={c.on.join(' or ') || 'A reviewer'}
          freeLabel="Or decline with a reason"
          onAnswer={async (text) => {
            try {
              await decideIntake(p.id, w.id, text === APPROVE_LABEL, text === APPROVE_LABEL || text === DECLINE_LABEL ? undefined : text.slice(0, 300));
              toast(text === APPROVE_LABEL ? `${w.id} approved in ${p.name}.` : `${w.id} declined in ${p.name}.`);
              return true;
            } catch (e) {
              return fail(e);
            }
          }}
          details={<p className="small">{w.brief}</p>}
        />
      </div>
    );
  }
  const r = w.needsYou;
  const answerable = c.mine && (c.ask === 'answer' || (c.ask === 'check' && !!r && !r.answered));
  const cq = cardQuestions(w);
  const question = cq.asks.length ? '' : cq.text || plainQuestion(c.text);
  const own = c.part ? cq.asks[cq.index.indexOf(c.part.index)] : undefined;
  const asks = own ? [own] : cq.asks.length ? cq.asks : (legacySteps(question) ?? []);
  return (
    <div className={`master-card${cls}`} data-testid={testId} {...at}>
      <div className="master-line-head">
        {tag}
        <RequestLink p={p} id={w.id} {...(c.part ? { extra: ` · question ${c.part.index + 1} of ${c.part.of}` } : {})} />
      </div>
      <QuestionCard
        id={`master.${p.id}.${c.key}`}
        testId={`${testId}-q`}
        title={w.title}
        asks={asks}
        question={question}
        previews={r && !r.answered ? r.previews : []}
        {...(r?.worker ? { mediaSession: r.worker } : {})}
        mediaBase={p.base}
        holds={c.holds}
        mine={answerable}
        answeredBy={c.on.join(' or ')}
        {...(answerable
          ? {
              onAnswer: async (_text: string, answers: string[]) => {
                try {
                  await sendTo(p.id, answerMessage(w, answersText(asks, answers), own ? c.part : undefined));
                  toast(`Sent to your orchestrator in ${p.name}: it records the answer on ${w.id}.`);
                  return true;
                } catch (e) {
                  return fail(e);
                }
              },
            }
          : {})}
        extra={answerable ? undefined : opener}
        summary={{ what: whatOf(w), meta: null }}
        details={<p className="small">{w.brief}</p>}
      />
    </div>
  );
}

/** Read every project again now (after a tab switch back to the view). */
export const refreshMaster = () => void readAll();
