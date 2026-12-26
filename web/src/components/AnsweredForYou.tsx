// What the project's orchestrator answered or closed for the viewer in the last week (w11569): each question with its answer,
// the reason, and Undo, which puts the question back before them. Folded; nothing when there is none.
import { useMemo, useState } from 'react';
import { answeredForYou } from '../../../shared/cardReview';
import type { AppState } from '../../../shared/types';
import { api } from '../api';
import { attempt, toast } from '../store';
import { fmtRelative, navigate } from '../util';

export function AnsweredForYou({ app, now }: { app: AppState; now: number }) {
  const list = useMemo(() => (app.me ? answeredForYou(app.work ?? [], app.me, now) : []), [app.work, app.me, now]);
  const [busy, setBusy] = useState<string>();
  if (!list.length) return null;
  return (
    <details className="wp-sec afy" data-testid="answered-for-you">
      <summary className="wp-h">Answered for you · {list.length}</summary>
      {list.map(({ w, r, undo }) => {
        const key = `${w.id}.${r.doneAt}`;
        const take = async () => {
          setBusy(key);
          const ok = await attempt(api.undoCardReview(w.id, r.doneAt!));
          setBusy(undefined);
          if (ok !== undefined) toast(`The question on ${w.id} is open again.`);
        };
        return (
          <div key={key} className="afy-row" data-testid={`afy-${w.id}`}>
            <div className="afy-q">{r.question}</div>
            <div className="small">{r.answer ? `Answered by ${r.reviewer.displayName}'s orchestrator: ${r.answer}` : `Closed by ${r.reviewer.displayName}'s orchestrator without an answer`}</div>
            {r.quote && <div className="small">On your own words: "{r.quote}"</div>}
            <div className="dim small">
              {r.reason} · {fmtRelative(r.doneAt ?? r.at, now)} ·{' '}
              <button className="link-btn small" onClick={() => navigate({ view: 'dispatcher', tab: w.id })}>
                {w.id} {w.title}
              </button>
            </div>
            {undo ? (
              <button className="btn btn-sm" disabled={busy === key} onClick={() => void take()} data-testid={`afy-undo-${w.id}`}>
                Undo and ask me
              </button>
            ) : (
              r.state === 'undone' && <div className="dim small">You took this back.</div>
            )}
          </div>
        );
      })}
    </details>
  );
}
