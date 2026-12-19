// What a notice offers under it, and what it says once answered (w8979, w9012), for both All projects chats: MasterView's
// (a person without the portal grant, each project read through /api/for-me) and the portal owners' (w9956: the portal
// orchestrator's own transcript, Transcript.tsx NoticeRow, answered on this page). Only who answers differs: a
// NoticeAnswerer.
import { createContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cardsOf, type ForMe, type ForMeCard } from '../../../shared/forMe';
import { noticeLink, type NoticeAnswer as AnswerKind, type NoticeLink, type NoticeRef } from '../../../shared/masterChat';
import { api } from '../api';
import { openOnYou, useOnYou } from '../attention';
import { toast } from '../store';
import { Icon } from './ui';

/** How a notice's answer is sent, and where its toast says it went ("Final Factory"; empty on the page's own project). */
export interface NoticeAnswerer {
  where: string;
  decide(sessionId: string, requestId: string, allow: boolean): Promise<void>;
  approve(delegationId: string): Promise<void>;
  /** Brings the card of `key` into view in Waiting on you. */
  go(key: string): void;
}

/** A notice's link as plain words for a row's memo, and back. */
export const linkWords = (k: NoticeLink) => JSON.stringify(k);
export const wordsLink = (s: string) => JSON.parse(s) as NoticeLink;

/**
 * w9012: what an answered notice says. A permission says how it was answered, a delegation how it was decided, and who
 * answered when it was not the person ("Allowed", "Denied by Sam", "Approved automatically"): "No longer waiting on
 * you" alone left it unsaid once the toast had gone (ben; a fresh critic found the same of an approved delegation).
 */
const ANSWER_WORDS: Record<AnswerKind, string> = { allow: 'Allowed', deny: 'Denied', approve: 'Approved', reject: 'Rejected' };
export function doneWords(k: Extract<NoticeLink, { state: 'done' }>): string {
  if (!k.answer) return 'No longer waiting on you';
  return `${ANSWER_WORDS[k.answer]}${k.auto ? ' automatically' : k.by ? ` by ${k.by}` : ''}`;
}

/** w8979: what a notice stood for is settled: said under it, and nothing offered. */
export function NoticeDone({ link, testId, className = '' }: { link: Extract<NoticeLink, { state: 'done' }>; testId?: string; className?: string }) {
  return (
    <div className={`master-notice-done${className ? ` ${className}` : ''}`} data-testid={testId && `${testId}-done`} data-answer={link.answer}>
      <Icon name={link.answer === 'deny' || link.answer === 'reject' ? 'x' : 'check'} size={12} /> {doneWords(link)}
    </div>
  );
}

const sent = (where: string, what: string) => (where ? `${what} in ${where}.` : `${what}.`);

/**
 * What a notice that still waits offers (w8979), under its row: a permission's Allow and Deny, or "Answer", which brings
 * its card in Waiting on you into view. A fresh critic found both rows with nothing to press and no way to their answer.
 * w9012: a delegation also offers Approve; rejecting it, with a reason, stays on its card.
 */
export function NoticeAnswer({ link, answerer, testId, className = '' }: { link: Extract<NoticeLink, { state: 'waiting' }>; answerer: NoticeAnswerer; testId?: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  const cls = `master-notice-act${className ? ` ${className}` : ''}`;
  const tid = (s: string) => testId && `${testId}${s}`;
  const run = async (what: string, send: () => Promise<void>) => {
    setBusy(true);
    try {
      await send();
      // Stays pressed: the next read shows the row answered.
      toast(sent(answerer.where, what));
    } catch (e) {
      setBusy(false);
      toast(answerer.where ? `${answerer.where}: ${(e as Error).message}` : (e as Error).message, 'error');
    }
  };
  const perm = link.permission;
  if (perm) {
    const decide = (allow: boolean) => run(allow ? 'Allowed' : 'Denied', () => answerer.decide(perm.sessionId, perm.requestId, allow));
    return (
      <div className={cls} role="group" aria-label="Answer the permission" data-testid={testId}>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void decide(true)} data-testid={tid('-allow')}>
          <Icon name="check" size={13} /> Allow
        </button>
        <button type="button" className="btn btn-sm btn-outline" disabled={busy} onClick={() => void decide(false)} data-testid={tid('-deny')}>
          <Icon name="x" size={13} /> Deny
        </button>
      </div>
    );
  }
  const delegation = link.delegation;
  // w9012: no chevron on Answer. Under a notice's fold mark, two alike chevrons said "open here" and "go there" the same
  // way (a critic); its words say where it goes.
  return (
    <div className={cls} role={delegation ? 'group' : undefined} aria-label={delegation ? 'Answer the delegation' : undefined} data-testid={testId}>
      {delegation && (
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void run('Approved', () => answerer.approve(delegation))} data-testid={tid('-approve')}>
          <Icon name="check" size={13} /> Approve
        </button>
      )}
      <button type="button" className="btn btn-sm btn-outline" disabled={busy} onClick={() => answerer.go(link.key)} title="Show its card in Waiting on you" data-testid={tid('-go')}>
        Answer
      </button>
    </div>
  );
}

/**
 * w9956: what the portal owners' All projects chat (the portal orchestrator's transcript) knows of its notices' cards: the
 * page's own Waiting on you list as cards, and how lately answered ones went (`answered` and `decided` of
 * /api/for-me?ledger=portal, read again whenever a permission or delegation leaves the list). Undefined elsewhere: a
 * notice then offers nothing, as before.
 */
export interface NoticeSource {
  cards: ForMeCard[];
  known: Pick<ForMe, 'answered' | 'decided'>;
  answerer: NoticeAnswerer;
}
export const NoticeSourceContext = createContext<NoticeSource | undefined>(undefined);

/** This page's own answers (the hub's routes; the portal is on the hub). */
const pageAnswerer: NoticeAnswerer = {
  where: '',
  decide: async (sessionId, requestId, allow) => void (await api.permission(sessionId, requestId, allow)),
  approve: async (id) => void (await api.decideDelegation(id, true)),
  go: (key) => openOnYou(key),
};

/** Far above any chat seq: the read asks for no chat lines, only the cards and answers. */
const NO_LINES = Number.MAX_SAFE_INTEGER;

/**
 * w9956: the NoticeSource of the portal owners' All projects chat, around that chat's Transcript only (`on`). The list is
 * worked out again on every state change; its cards are kept while their words are the same, so the chat's rows are not
 * drawn again for another agent's line.
 */
export function NoticeSourceProvider({ on, children }: { on: boolean; children: ReactNode }) {
  const src = useNoticeSource(on);
  return <NoticeSourceContext.Provider value={src}>{children}</NoticeSourceContext.Provider>;
}

function useNoticeSource(on: boolean): NoticeSource | undefined {
  const items = useOnYou().list.items;
  const kept = useRef<{ words: string; cards: ForMeCard[] }>({ words: '', cards: [] });
  const cards = useMemo(() => {
    const next = cardsOf(items);
    const words = JSON.stringify(next);
    if (words !== kept.current.words) kept.current = { words, cards: next };
    return kept.current.cards;
  }, [items]);
  // The answers are read again when what can be answered from a notice changes (an answer takes a card away).
  const answerable = useMemo(() => cards.filter((c) => c.kind === 'permission' || c.kind === 'delegation').map((c) => c.key).join(' '), [cards]);
  const [known, setKnown] = useState<NoticeSource['known']>({});
  useEffect(() => {
    if (!on) return;
    let live = true;
    api
      .forMePortal(NO_LINES)
      .then((r) => live && setKnown((k) => (JSON.stringify(k) === JSON.stringify({ answered: r.answered, decided: r.decided }) ? k : { answered: r.answered, decided: r.decided })))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [on, answerable]);
  return useMemo(() => (on ? { cards, known, answerer: pageAnswerer } : undefined), [on, cards, known]);
}

/**
 * Each notice's link (as linkWords) by its key, in chat order: a worker's permission notice knows the one before it, since
 * the prompt it stands for came after that one (shared/masterChat.ts noticeLink).
 */
export function noticeLinks(notices: readonly { key: string; n: NoticeRef; at: string }[], src: NoticeSource): Map<string, string> {
  const out = new Map<string, string>();
  const asked = new Map<string, string>();
  for (const { key, n, at } of notices) {
    const worker = n.kind === 'worker-permission' ? n.sessionId : undefined;
    const since = worker ? asked.get(worker) : undefined;
    if (worker) asked.set(worker, at);
    const link = noticeLink(n, src.cards, at, since, src.known);
    if (link) out.set(key, linkWords(link));
  }
  return out;
}
