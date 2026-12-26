import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type { SessionInfo } from '../../../shared/types';
import { api } from '../api';
import { attempt, openSession, reloadTranscript, toast, useStore } from '../store';
import { Composer } from './Composer';
import { IdLinksOn } from './IdLink';
import { NoticeSourceProvider } from './NoticeAnswer';
import { PeopleMessages } from './PeopleMessages';
import { ModeSelect } from './SessionView';
import { Transcript } from './Transcript';
import { useKeptState } from '../keep';
import { AttentionButton, DrawerButton, WaitingButton } from './ShellButtons';
import { Confirm, Icon, Menu, ModelChip, StateText } from './ui';
import { chatOwner, contextGlance, fmtCost, fmtRelative, sessionLabel, sessionTone, useNow } from '../util';
import { accountOf, sessionAccountName } from './SystemMeters';
import { TimersButton } from './Timers';
import { homeSuggestions } from '../../../shared/projectHome';
import { pageProject } from '../brand';
import { BASE } from '../base';
import { MOVED_PROJECT, movedChatNotice, projectPath } from '../../../shared/movedChat';

const HEARTBEATS = [10, 15, 30, 60];

/** Your heartbeat: while your workers are busy, your orchestrator is woken every N minutes for a one-line status (server/wake.ts). */
const useHeartbeat = () => useStore((s) => (s.app?.me ? (s.app.settings?.heartbeat?.[s.app.me.userId] ?? null) : (s.app?.settings?.heartbeatMinutes ?? null)));

function HeartbeatSelect() {
  const minutes = useHeartbeat();
  return (
    <select className="input input-sm" value={minutes ?? ''} aria-label="Heartbeat" onChange={(e) => void attempt(api.setSettings({ heartbeatMinutes: e.target.value ? Number(e.target.value) : null }))}>
      <option value="">Off</option>
      {HEARTBEATS.map((m) => (
        <option key={m} value={m}>
          Every {m} min
        </option>
      ))}
    </select>
  );
}

/** w11553: on a hub with no project of its own, a project chat is the one from before that project moved: it says so, and where. */
function MovedNotice({ session }: { session: SessionInfo }) {
  const portalOnly = useStore((s) => s.tabsCurrent === 'portal' && BASE === '');
  const tab = useStore((s) => s.tabs?.find((t) => t.id === MOVED_PROJECT));
  if (!portalOnly || !chatOwner(session)) return null;
  const name = tab?.name ?? 'Final Factory';
  return (
    <div className="banner banner-warn orch-moved" role="note" data-testid="moved-notice">
      {movedChatNotice(name)}{' '}
      {tab && (
        <a href={projectPath(tab.id)} data-testid="moved-link">
          Open {name}
        </a>
      )}
    </div>
  );
}

/**
 * An orchestrator's chat (docs/orchestrators.md): your own, or with `readOnly`, someone else's, which only they write
 * to (their name in the header, no menu, and a line where the composer would be).
 */
export const OrchestratorView = memo(function OrchestratorView({ session, compact, readOnly }: { session: SessionInfo | undefined; compact?: boolean; readOnly?: boolean }) {
  const [prefill, setPrefill] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const clearPrefill = useCallback(() => setPrefill(null), []);
  // `/clear` (or `/new`, as in Claude Code) asks before starting a fresh conversation, like the menu's New conversation (w518).
  const clearCommand = useCallback((t: string) => /^\/(clear|new)$/i.test(t.trim()) && (setConfirmReset(true), true), []);
  const heartbeat = useHeartbeat();
  const now = useNow(30_000);
  const account = useStore((s) => (s.app && session ? accountOf(s.app, session.id) : undefined));
  const project = useStore((s) => s.app?.config?.project);
  // Quiet chat (w7859): the person's setting hides routine harness turns; "Show routine turns" brings them back here, for a while.
  const quiet = useStore((s) => s.app?.config?.quietChat === true) && !readOnly;
  const [showRoutine, setShowRoutine] = useKeptState('quiet.showRoutine', false);

  useEffect(() => (session ? openSession(session.id) : undefined), [session?.id]);

  if (!session) {
    return (
      <section className="orch orch-missing">
        <div className="transcript-loading">
          <span className="spinner" /> Waiting for the orchestrator…
        </div>
      </section>
    );
  }

  const running = session.status === 'running' || session.status === 'starting';
  const owner = readOnly ? chatOwner(session) : undefined;
  // Its context and last compaction (w535): what each turn sends again, and when it was last cut down.
  const ctx = contextGlance(session, now);
  const ctxChip = ctx && (
    <span className="hb-on hide-phone" title={ctx.line} data-testid="context-size">
      Context {ctx.short}
    </span>
  );
  if (owner) {
    return (
      <section className={`orch orch-readonly${compact ? ' orch-compact' : ''}`}>
        <header className="orch-head">
          {!compact && <DrawerButton />}
          <div className="orch-title">
            <span className="orch-name">{owner.displayName}</span>
            <StateText tone={sessionTone(session.status)} label={sessionLabel[session.status]} pulse={running} className="orch-state" />
          </div>
          <ModelChip session={session} />
          {ctxChip}
          {!compact && <AttentionButton />}
        </header>
        <MovedNotice session={session} />
        <IdLinksOn.Provider value>
          <Transcript
            session={session}
            size={compact ? 'normal' : 'large'}
            readOnlyFor={owner.displayName}
            empty={
              <div className="panel-empty">
                <p>{owner.displayName} has not written to their orchestrator yet.</p>
              </div>
            }
          />
        </IdLinksOn.Provider>
        <p className="orch-readonly-note" data-testid="read-only-note">
          {owner.displayName}’s conversation · only {owner.displayName} writes here
        </p>
      </section>
    );
  }
  const empty = useMemo(
    () => (
      <div className="orch-empty">
        <div className="orch-mark" aria-hidden>
          <span />
          <span />
          <span />
        </div>
        <h1>{project?.heading ?? 'What should the factory work on?'}</h1>
        <p>Say it in plain words. Your orchestrator checks what is already in flight, hands the work to the dispatcher, and reports back here.</p>
        <div className="chips">
          {homeSuggestions(pageProject(project)).map((s) => (
            <button key={s} className="suggest" onClick={() => setPrefill(s)}>
              {s}
            </button>
          ))}
        </div>
      </div>
    ),
    [project],
  );

  return (
    <section className={`orch${compact ? ' orch-compact' : ''}`}>
      <header className="orch-head">
        {!compact && <DrawerButton />}
        <div className="orch-title">
          <span className="orch-name">Orchestrator</span>
          <StateText tone={sessionTone(session.status)} label={sessionLabel[session.status]} pulse={running} className="orch-state" />
        </div>
        {heartbeat && (
          <span className="hb-on hide-phone" title={`Heartbeat: while workers are busy, a one-line status every ${heartbeat} minutes`}>
            <Icon name="pulse" size={13} /> {heartbeat} min
          </span>
        )}
        <ModelChip session={session} />
        {ctxChip}
        <TimersButton sessionId={session.id} />
        {!compact && <WaitingButton portal={!!session.portal} />}
        {!compact && <AttentionButton portal={!!session.portal} />}
        <Menu label="Conversation options" className="orch-menu">
          {(close) => (
            <>
              <label className="menu-field">
                <span>
                  Heartbeat
                  <small>A one-line status while workers are busy</small>
                </span>
                <HeartbeatSelect />
              </label>
              {quiet && (
                <label className="menu-field">
                  <span>
                    Show routine turns
                    <small>Quiet chat hides harness turns with nothing for you</small>
                  </span>
                  <input type="checkbox" checked={showRoutine} aria-label="Show routine turns" onChange={(e) => setShowRoutine(e.target.checked)} />
                </label>
              )}
              <label className="menu-field">
                <span>
                  Permissions
                  <small>When the orchestrator asks first</small>
                </span>
                <ModeSelect session={session} plain />
              </label>
              <button
                className="menu-item"
                onClick={() => {
                  close();
                  setConfirmReset(true);
                }}
              >
                <Icon name="plus" size={15} /> New conversation…
              </button>
              <button
                className="menu-item"
                title="Summarise the conversation so far, so each turn costs less (the same as typing /compact)"
                onClick={async () => {
                  close();
                  const ok = await attempt(api.compact(session.id));
                  if (ok?.note) toast(ok.note);
                }}
              >
                <Icon name="refresh" size={15} /> Compact conversation
              </button>
              <div className="menu-foot">
                {session.model ?? 'default model'}
                {account ? ` on ${sessionAccountName(account).label}` : ''} · {fmtCost(session.costUsd)} over {session.turns} turns · active {fmtRelative(session.lastActivityAt, now)}
                {ctx && (
                  <>
                    <br />
                    {ctx.line}
                  </>
                )}
              </div>
            </>
          )}
        </Menu>
      </header>
      <MovedNotice session={session} />
      {/* The ids its messages name open their page in the right panel (w6216, ./IdLink.tsx). */}
      <IdLinksOn.Provider value>
        {/* w9956: the portal owners' All projects chat answers its notices where they are (NoticeAnswer.tsx). */}
        <NoticeSourceProvider on={!!session.portal}>
          <Transcript session={session} size={compact ? 'normal' : 'large'} empty={empty} interactive hideRoutine={quiet && !showRoutine} />
        </NoticeSourceProvider>
      </IdLinksOn.Provider>
      <div className="orch-composer-wrap">
        {/* Messages from other people, unread until cleared here (w1546): right over the box, where you look to write. */}
        <PeopleMessages session={session} />
        <Composer key={session.id} session={session} size={compact ? 'normal' : 'large'} placeholder="Message the orchestrator" prefill={prefill} onPrefillUsed={clearPrefill} autoFocus={!compact} onCommand={clearCommand} />
      </div>
      {confirmReset && (
        <Confirm
          title="Start a new conversation?"
          confirmLabel="New conversation"
          body="Your orchestrator starts fresh. Your requests, sandboxes and worker agents carry on."
          onConfirm={async () => {
            const ok = await attempt(api.resetOrchestrator(session.portal ? 'portal' : 'mine'));
            if (ok !== undefined) reloadTranscript(ok.id);
          }}
          onClose={() => setConfirmReset(false)}
        />
      )}
    </section>
  );
});
