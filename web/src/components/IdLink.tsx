import { createContext, useContext, useMemo } from 'react';
import type { AppState } from '../../../shared/types';
import { linkedRequestOf, REVEAL_REQUEST_EVENT } from '../../../shared/ledgerLink';
import { buildIdIndex, isIdCandidate, linkIdsInTree, prOfToken, resolveIdToken, type IdHastNode, type IdIndex, type IdTarget } from '../../../shared/idLinks';
import { sessionRoute } from '../attention';
import { sessionIndex, useStore } from '../store';
import { href, type Route } from '../util';

/**
 * Clickable ids in a chat (w6216, shared/idLinks.ts): set by the orchestrator's view (OrchestratorView) around its
 * transcript, so the Markdown inside it links the sessions, sandboxes, machines and requests its messages name. Off
 * elsewhere: reports, cards and worker transcripts are drawn as before.
 */
export const IdLinksOn = createContext(false);

/**
 * w9011: the ids of a chat whose lines come from another project than this page's (the All projects chat, MasterView).
 * This page's sessions, machines and ledger are not that project's, so only what the line's own project names is linked:
 * a request ("w8013") opens in that project's Dispatcher, and a pull request named with its repo
 * ("Final-Factory/ff-factory#2172") on GitHub. Set around each line; anything else stays text.
 */
export interface IdLinkScope {
  /** The request's page in the line's project, and what opens it in this page (a project switch with no load). */
  request: (id: string) => { href: string; title: string; open: () => void };
}
export const IdLinkScopeContext = createContext<IdLinkScope | undefined>(undefined);

/** The words that name a machine on this page, as one string: it changes only when a machine is added or renamed. */
const machineKey = (app: AppState | null) => (app ? app.machines.map((m) => `${m.id}\t${m.name ?? ''}`).join('\n') : '');

/**
 * The rehype plugin for this chat's Markdown, or undefined when it links nothing: every word shaped like an id
 * (isIdCandidate) outside links and code becomes a span that resolves itself (IdRef), so the message is not drawn again
 * when a session starts or a request is filed; only that span is.
 */
export function useIdLinkPlugin(): (() => (tree: IdHastNode) => void) | undefined {
  const scoped = !!useContext(IdLinkScopeContext);
  const on = useContext(IdLinksOn) || scoped;
  // A scoped chat links no machine of this page: its lines are another project's (IdLinkScope).
  const key = useStore((s) => (on && !scoped ? machineKey(s.app) : ''));
  return useMemo(() => {
    if (!on) return undefined;
    const words = new Set<string>();
    for (const line of key.split('\n').filter(Boolean)) {
      const [id, name] = line.split('\t');
      words.add(id).add(id.toUpperCase());
      if (name) words.add(name);
    }
    const wrap = (token: string): IdHastNode | undefined =>
      isIdCandidate(token, words) ? { type: 'element', tagName: 'span', properties: { dataIdToken: token }, children: [{ type: 'text', value: token }] } : undefined;
    return () => (tree: IdHastNode) => linkIdsInTree(tree, wrap);
  }, [on, key]);
}

let cached: { sessions: unknown; machines: unknown; work: unknown; ix: IdIndex } | undefined;

/** This state's index, built once per sessions, machines and work lists (a portal holds thousands of sessions). */
function idIndex(app: AppState): IdIndex {
  if (cached && cached.sessions === app.sessions && cached.machines === app.machines && cached.work === app.work) return cached.ix;
  const ix = buildIdIndex({ sessions: app.sessions, machines: app.machines, work: app.work });
  cached = { sessions: app.sessions, machines: app.machines, work: app.work, ix };
  return ix;
}

/** The dashboard page a target opens: the same right-panel page the sidebar opens for it. */
export function routeOf(t: IdTarget, app: AppState): Route | undefined {
  switch (t.kind) {
    case 'request':
      return { view: 'dispatcher', tab: t.id };
    case 'machine':
      return { view: 'machine', machineId: t.machineId };
    case 'sandbox':
      return { view: 'msandbox', machineId: t.machineId, sandboxId: t.sandboxId };
    case 'pr':
      return undefined;
    case 'session': {
      const s = sessionIndex(app.sessions).get(t.sessionId);
      // The orchestrator's own chat is this page: a link to it would go nowhere.
      return s && s.id !== app.orchestratorId ? sessionRoute(s, app) : undefined;
    }
  }
}

const KIND_LABEL: Record<IdTarget['kind'], string> = { session: 'worker', sandbox: 'sandbox', machine: 'computer', request: 'request', pr: 'pull request' };

/** w9011: a pull request's link, on GitHub in a new tab, as a message's own links open. */
function PrLink({ token, url }: { token: string; url: string }) {
  return (
    <a className="id-link" href={url} target="_blank" rel="noreferrer noopener" data-id-kind="pr" title={`Open pull request ${token} on GitHub`}>
      {token}
    </a>
  );
}

/** w9011: a word shaped like an id in a line of another project (IdLinkScope): its request or a repo's pull request. */
function ScopedIdRef({ token, scope }: { token: string; scope: IdLinkScope }) {
  const pr = prOfToken(token);
  if (pr) return <PrLink token={token} url={pr.url} />;
  if (!/^w\d+$/.test(token)) return <>{token}</>;
  const r = scope.request(token);
  return (
    <a
      className="id-link"
      href={r.href}
      data-id-kind="request"
      title={r.title}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        r.open();
      }}
    >
      {token}
    </a>
  );
}

/**
 * A request's link clicked while the page is already on it (w7954): the hash stays the same, so the browser sends no
 * hashchange and the Requests tab would not move; tell it to scroll to the row and highlight it again.
 */
function revealAgain(to: string) {
  const id = linkedRequestOf(to);
  if (id && location.hash === to) window.dispatchEvent(new CustomEvent(REVEAL_REQUEST_EVENT, { detail: id }));
}

/** A word shaped like an id: a link while this page knows exactly one thing it names, else its text. */
export function IdRef({ token }: { token: string }) {
  const scope = useContext(IdLinkScopeContext);
  return scope ? <ScopedIdRef token={token} scope={scope} /> : <PageIdRef token={token} />;
}

function PageIdRef({ token }: { token: string }) {
  const link = useStore((s) => {
    if (!s.app) return '';
    const t = resolveIdToken(token, idIndex(s.app));
    if (t?.kind === 'pr') return `pr ${t.url}`;
    const r = t && routeOf(t, s.app);
    return r && t ? `${t.kind} ${href(r)}` : '';
  });
  if (!link) return <>{token}</>;
  const [kind, to] = [link.slice(0, link.indexOf(' ')) as IdTarget['kind'], link.slice(link.indexOf(' ') + 1)];
  if (kind === 'pr') return <PrLink token={token} url={to} />;
  return (
    <a className="id-link" href={to} data-id-kind={kind} title={`Open ${KIND_LABEL[kind]} ${token}`} onClick={kind === 'request' ? () => revealAgain(to) : undefined}>
      {token}
    </a>
  );
}
