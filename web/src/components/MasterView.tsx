import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { answerMessage, answersText, cardQuestions, legacySteps, plainQuestion } from '../../../shared/questionCard';
import { APPROVE_LABEL, DECLINE_LABEL } from '../../../shared/waitSummary';
import type { Ask } from '../../../shared/ask';
import type { ForMeCard, ForMeLine } from '../../../shared/forMe';
import type { RouteAnswer } from '../../../shared/masterRoute';
import { answerAsk, decideIntake, readAll, routeMessage, sendTo, setMasterOpen, setProjects, startPolling, useMaster, type MasterProject } from '../master';
import { switchProject, toast, useStore } from '../store';
import { Markdown } from './Markdown';
import { QuestionCard } from './QuestionCard';

/**
 * w8925 (docs/master-view.md): the "All projects" view. One chat across every project the person holds: each line says
 * its project, and a message goes, in the person's own words, to their own orchestrator in the project it is for (a reply,
 * a chip, a name in it, or the hub's router; asked with buttons when unsure). Beside it one Waiting list: every project's
 * cards, each answered through its own project's routes exactly as its own Waiting tab answers it.
 */
export function MasterView() {
  const tabs = useStore((s) => s.tabs);
  useEffect(() => {
    if (tabs) setProjects(tabs);
  }, [tabs]);
  useEffect(() => startPolling(), []);
  const projects = useMaster((s) => s.projects);
  const [pane, setPane] = useState<'chat' | 'waiting'>('chat');
  const cards = useMemo(() => mergedCards(projects), [projects]);
  return (
    <div className="master" data-testid="master-view">
      <div className="master-switch" role="tablist" aria-label="Chat or Waiting">
        <button type="button" role="tab" aria-selected={pane === 'chat'} className={pane === 'chat' ? 'on' : ''} onClick={() => setPane('chat')}>
          Chat
        </button>
        <button type="button" role="tab" aria-selected={pane === 'waiting'} className={pane === 'waiting' ? 'on' : ''} onClick={() => setPane('waiting')} data-testid="master-waiting-switch">
          Waiting on you{cards.length ? ` (${cards.length})` : ''}
        </button>
      </div>
      <section className={`master-chat${pane === 'chat' ? ' shown' : ''}`} aria-label="Chat with every project">
        <MasterChat projects={projects} />
      </section>
      <section className={`master-waiting${pane === 'waiting' ? ' shown' : ''}`} aria-label="Waiting on you in every project" data-testid="master-waiting">
        <h2 className="master-head">Waiting on you</h2>
        {cards.length === 0 ? <p className="small dim">{projects.some((p) => !p.loaded) ? 'Reading your projects…' : 'Nothing waits on you in any project.'}</p> : null}
        {cards.map(({ p, c }) => (
          <MasterCard key={`${p.id}:${c.key}`} p={p} c={c} />
        ))}
      </section>
    </div>
  );
}

function mergedCards(projects: readonly MasterProject[]) {
  const all = projects.flatMap((p) => p.cards.map((c) => ({ p, c })));
  // What holds a worker comes first, then the newest.
  return all.sort((a, b) => Number(b.c.holds) - Number(a.c.holds) || (a.c.at < b.c.at ? 1 : a.c.at > b.c.at ? -1 : 0));
}

const DRAFT_KEY = 'ffsb.master.draft';
const readDraft = () => {
  try {
    return localStorage.getItem(DRAFT_KEY) ?? '';
  } catch {
    return '';
  }
};

type Line = ForMeLine & { p: MasterProject };

function MasterChat({ projects }: { projects: MasterProject[] }) {
  const lines = useMemo(() => projects.flatMap((p) => p.chat.map((l): Line => ({ ...l, p }))).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), [projects]);
  const [text, setText] = useState(readDraft);
  const [target, setTarget] = useState<string>('');
  const [reply, setReply] = useState<Line | undefined>();
  const [ask, setAsk] = useState<{ text: string; r: RouteAnswer } | undefined>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string>('');
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    try {
      if (text) localStorage.setItem(DRAFT_KEY, text);
      else localStorage.removeItem(DRAFT_KEY);
    } catch {
      // Storage refused: the draft lives as long as the page.
    }
  }, [text]);
  const last = lines.at(-1);
  // In braces: Chromium's scroll methods now return a promise, which React would take for a clean-up and call.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [last?.p.id, last?.seq]);
  const nameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

  const deliver = async (ids: string[], words: string, why?: string) => {
    for (const id of ids) await sendTo(id, words, reply && reply.p.id === id ? reply.seq : undefined);
    setSent(`Sent to ${ids.map(nameOf).join(' and ')}${why ? `: ${why}` : ''}`);
    setText('');
    setReply(undefined);
    setAsk(undefined);
  };
  const send = async () => {
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    setSent('');
    try {
      if (reply) await deliver([reply.p.id], words);
      else if (target) await deliver([target], words);
      else {
        const r = await routeMessage(words);
        if (r.sure && r.projects.length) await deliver(r.projects, words, r.why);
        else setAsk({ text: words, r });
      }
    } catch (e) {
      toast(`Not sent: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  const pick = async (id: string) => {
    if (!ask) return;
    setBusy(true);
    try {
      await deliver([id], ask.text);
    } catch (e) {
      toast(`Not sent: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <>
      <div className="master-lines" data-testid="master-lines">
        {lines.length === 0 ? <p className="small dim master-empty">{projects.some((p) => !p.loaded) ? 'Reading your projects…' : 'Write to any of your projects here. Name one, pick it below, or let it be worked out from what you say.'}</p> : null}
        {lines.map((l) => (
          <div key={`${l.p.id}:${l.seq}`} className={`master-line from-${l.from}${l.forYou ? ' for-you' : ''}`} data-testid={`master-line-${l.p.id}-${l.seq}`}>
            <div className="master-line-head">
              <span className="master-project">{l.p.name}</span>
              <span className="small dim">{l.from === 'person' ? 'You' : l.from === 'notice' ? 'Notice' : 'Orchestrator'} · {new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              {l.from !== 'person' && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => (setReply(l), box.current?.focus())}>
                  Reply
                </button>
              )}
            </div>
            <div className="master-line-text">
              <Markdown text={l.text} />
            </div>
          </div>
        ))}
        <div ref={end} />
      </div>
      {ask && (
        <div className="master-ask" data-testid="master-ask">
          <p className="small">Which project is this for?{ask.r.why ? ` ${ask.r.why}` : ''}</p>
          <div className="master-chips">
            {projects.map((p) => (
              <button key={p.id} type="button" className={`master-chip${ask.r.projects.includes(p.id) ? ' likely' : ''}`} disabled={busy} onClick={() => void pick(p.id)} data-testid={`master-ask-${p.id}`}>
                {p.name}
              </button>
            ))}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAsk(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <div className="master-compose">
        <div className="master-chips" role="radiogroup" aria-label="Send to">
          {reply ? (
            <span className="small">
              Replying in <b>{reply.p.name}</b>{' '}
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setReply(undefined)}>
                Cancel
              </button>
            </span>
          ) : (
            <>
              <button type="button" role="radio" aria-checked={!target} className={`master-chip${!target ? ' on' : ''}`} onClick={() => setTarget('')} title="Worked out from what you write" data-testid="master-target-auto">
                Any project
              </button>
              {projects.map((p) => (
                <button key={p.id} type="button" role="radio" aria-checked={target === p.id} className={`master-chip${target === p.id ? ' on' : ''}`} onClick={() => setTarget(p.id)} title={p.error ? `${p.name}: ${p.error}` : p.name} data-testid={`master-target-${p.id}`}>
                  {p.name}
                  {p.error ? ' ⚠' : ''}
                </button>
              ))}
            </>
          )}
        </div>
        <div className="master-input-row">
          <textarea ref={box} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder="Message any of your projects…" aria-label="Message" autoComplete="off" data-testid="master-input" />
          <button type="button" className="btn btn-primary" disabled={busy || !text.trim()} onClick={() => void send()} data-testid="master-send">
            {busy ? 'Sending…' : 'Send'}
          </button>
        </div>
        {sent && (
          <p className="small dim" data-testid="master-sent">
            {sent}
          </p>
        )}
      </div>
    </>
  );
}

const APPROVE_ASK: Ask = {
  question: 'Should this be worked on?',
  options: [
    { label: APPROVE_LABEL, description: 'The dispatcher picks it up and work starts.' },
    { label: DECLINE_LABEL, description: 'Nothing is worked on it.' },
  ],
};

function open(p: MasterProject) {
  setMasterOpen(false);
  switchProject(p.path);
}

/** One card of one project, answered through that project's own routes. */
function MasterCard({ p, c }: { p: MasterProject; c: ForMeCard }) {
  const testId = `master-card-${p.id}-${c.key.replace(/[^\w-]/g, '-')}`;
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
  if (c.kind === 'permission' || c.kind === 'delegation' || (c.kind === 'wait' && c.handUp)) {
    const what = c.kind === 'permission' ? 'A worker waits for your OK on a tool.' : c.kind === 'delegation' ? 'A delegation waits for your answer.' : `${c.w.id} (${c.w.title}): follow-ups wait to be filed or dropped.`;
    return (
      <div className="master-card" data-testid={testId}>
        <div className="master-line-head">{tag}</div>
        <p>{what}</p>
        {opener}
      </div>
    );
  }
  if (c.kind === 'ask') {
    const a = c.a;
    return (
      <div className="master-card" data-testid={testId}>
        <div className="master-line-head">
          {tag}
          {c.w ? <span className="small dim">{c.w.id}</span> : null}
        </div>
        <QuestionCard
          id={`master.${p.id}.${c.key}`}
          testId={`${testId}-q`}
          title={c.w?.title ?? 'Your orchestrator asks'}
          asks={[a.ask]}
          question=""
          previews={[]}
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
          subject
        />
      </div>
    );
  }
  const w = c.w;
  if (c.ask === 'approve') {
    return (
      <div className="master-card" data-testid={testId}>
        <div className="master-line-head">
          {tag}
          <span className="small dim">{w.id} · intake</span>
        </div>
        <QuestionCard
          id={`master.${p.id}.approve.${w.id}`}
          testId={`${testId}-q`}
          title={w.title}
          asks={[APPROVE_ASK]}
          question=""
          previews={[]}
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
          subject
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
    <div className="master-card" data-testid={testId}>
      <div className="master-line-head">
        {tag}
        <span className="small dim">
          {w.id}
          {c.part ? ` · question ${c.part.index + 1} of ${c.part.of}` : ''}
        </span>
      </div>
      <QuestionCard
        id={`master.${p.id}.${c.key}`}
        testId={`${testId}-q`}
        title={w.title}
        asks={asks}
        question={question}
        previews={[]}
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
        details={<p className="small">{w.brief}</p>}
        subject
      />
    </div>
  );
}

/** Read every project again now (after a tab switch back to the view). */
export const refreshMaster = () => void readAll();
