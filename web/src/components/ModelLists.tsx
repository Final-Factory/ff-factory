import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ModelListView, ModelTiers } from '../../../shared/types';
import { MODEL_CATALOG, MODEL_LIST_INFO, MODEL_TIER_INFO, catalogModel, modelLabel, type AnyModelList } from '../../../shared/modelPriority';
import { api } from '../api';
import { attempt, useStore } from '../store';

/**
 * w9100 (lothsahn, 2026-12-13: Chat separately from Workers, the dispatcher under the same abstraction, then "Use Primary +
 * Fallback tiers with soonest-reset scheduling in Primary"): the signed-in person's model lists, and the dispatcher's for an
 * owner. Each list has a Primary tier, whose usable model with the soonest quota reset is used (so neither a Claude plan nor
 * an Antigravity plan resets with quota left), and a Fallback tier, used in order when no Primary model can run. The server
 * keeps and resolves them (shared/modelPriority.ts, GET /api/models); a change anywhere comes back here as the settings event.
 */
type ActiveTierTip = { id: string; tier: keyof ModelTiers; el: HTMLElement; at: DOMRect };

export function ModelLists() {
  const settings = useStore((s) => s.app?.settings);
  const me = useStore((s) => s.app?.me?.userId);
  // w9097's live account events: a quota used up or reset on either engine moves a list's pick, so the "Now" lines follow it.
  const accounts = useStore((s) => s.app?.accounts);
  const antigravity = useStore((s) => s.app?.antigravity);
  const [lists, setLists] = useState<Partial<Record<AnyModelList, ModelListView>>>();
  const [err, setErr] = useState<string>();
  const [tip, setTip] = useState<ActiveTierTip | null>(null);
  const tipOpen = tip !== null;
  // Refetched on every settings event (a change here, from another tab, or set_default_model) and account event, so the "Now" lines stay live.
  useEffect(() => {
    if (!me) return;
    let live = true;
    api.getModels().then(
      (r) => live && (setLists(r.lists), setErr(undefined)),
      (e: Error) => live && setErr(e.message),
    );
    return () => {
      live = false;
    };
  }, [me, settings, accounts, antigravity]);
  useEffect(() => {
    if (!tipOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setTip(null);
      }
    };
    const sync = () => {
      setTip((cur) => {
        if (!cur || !cur.el.isConnected) return null;
        const r = cur.el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) return null;
        return { ...cur, at: r };
      });
    };
    window.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [tipOpen]);
  if (!me) return null;
  const openTip = (id: string, tier: keyof ModelTiers, el: HTMLElement) => setTip({ id, tier, el, at: el.getBoundingClientRect() });
  const closeTip = (id: string) => setTip((cur) => (cur?.id === id ? null : cur));
  return (
    <div className="field model-lists" data-testid="model-lists">
      <span>Models</span>
      <span className="small dim">
        Primary: weekly-only plans order by soonest reset; plans with a 5-hour limit use the weighted quota score (weekly % left per effective hour to reset ×
        5-hour room); mixed plans compare the best 5-hour plan against the soonest-expiring weekly-only plan on that score. Fallback: used in order only when no
        Primary model can run. One Primary model pins it.
      </span>
      {err && <span className="small error">{err}</span>}
      {lists &&
        (['chat', 'worker', 'small', 'dispatcher'] as const).map((kind) => {
          const v = lists[kind];
          return v ? <ModelListCard key={kind} kind={kind} view={v} activeTipId={tip?.id} onOpenTip={openTip} onCloseTip={closeTip} /> : null;
        })}
      {tip && <TierTip id={tip.id} at={tip.at} text={MODEL_TIER_INFO[tip.tier].tip} />}
    </div>
  );
}

const when = (iso: string | undefined) => (iso ? `${iso.slice(5, 10)} ${iso.slice(11, 16)} UTC` : undefined);

function ModelListCard({
  kind,
  view,
  activeTipId,
  onOpenTip,
  onCloseTip,
}: {
  kind: AnyModelList;
  view: ModelListView;
  activeTipId?: string;
  onOpenTip: (id: string, tier: keyof ModelTiers, el: HTMLElement) => void;
  onCloseTip: (id: string) => void;
}) {
  const info = MODEL_LIST_INFO[kind];
  const tiers: ModelTiers = { primary: view.primary, fallback: view.fallback };
  const save = (t: ModelTiers | null) => void attempt(api.setModelList(kind, t));
  const used = new Set([...tiers.primary, ...tiers.fallback]);
  const free = MODEL_CATALOG.filter((m) => !used.has(m.id));
  const move = (tier: keyof ModelTiers, i: number, by: -1 | 1) => {
    const xs = [...tiers[tier]];
    const j = i + by;
    if (j < 0 || j >= xs.length) return;
    [xs[i], xs[j]] = [xs[j], xs[i]];
    save({ ...tiers, [tier]: xs });
  };
  const remove = (tier: keyof ModelTiers, i: number) => save({ ...tiers, [tier]: tiers[tier].filter((_, k) => k !== i) });
  const swapTier = (tier: keyof ModelTiers, i: number) => {
    const other: keyof ModelTiers = tier === 'primary' ? 'fallback' : 'primary';
    const m = tiers[tier][i];
    save({ ...tiers, [tier]: tiers[tier].filter((_, k) => k !== i), [other]: [...tiers[other], m] } as ModelTiers);
  };
  const add = (tier: keyof ModelTiers, id: string) => id && save({ ...tiers, [tier]: [...tiers[tier], id] });
  const tierRows = (tier: keyof ModelTiers) => (
    <ol className="model-tier" data-testid={`model-list-${kind}-${tier}`}>
      {tiers[tier].map((m, i) => (
        <li key={m} className={m === view.model && view.tier === tier && !view.none ? 'model-row model-row-now' : 'model-row'} data-testid={`model-row-${kind}-${m}`}>
          <span className="model-row-name" title={catalogModel(m)?.full ?? m}>
            {modelLabel(m)}
          </span>
          <span className="model-row-tools">
            <button type="button" className="btn btn-xs btn-ghost" aria-label={`Move ${modelLabel(m)} up`} disabled={i === 0} onClick={() => move(tier, i, -1)}>
              ↑
            </button>
            <button type="button" className="btn btn-xs btn-ghost" aria-label={`Move ${modelLabel(m)} down`} disabled={i === tiers[tier].length - 1} onClick={() => move(tier, i, 1)}>
              ↓
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={tier === 'primary' ? 'Move to Fallback' : 'Move to Primary'}
              aria-label={`Move ${modelLabel(m)} to ${tier === 'primary' ? 'Fallback' : 'Primary'}`}
              disabled={tier === 'primary' && tiers.primary.length === 1}
              onClick={() => swapTier(tier, i)}
            >
              {tier === 'primary' ? '→ Fallback' : '→ Primary'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              aria-label={`Remove ${modelLabel(m)}`}
              disabled={tier === 'primary' && tiers.primary.length === 1 && !tiers.fallback.length}
              onClick={() => remove(tier, i)}
            >
              ✕
            </button>
          </span>
        </li>
      ))}
      {free.length > 0 && (
        <li className="model-row model-row-add">
          <select className="input input-sm" value="" aria-label={`Add a model to ${info.title} ${tier}`} data-testid={`model-add-${kind}-${tier}`} onChange={(e) => add(tier, e.target.value)}>
            <option value="">Add a model…</option>
            {free.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </li>
      )}
    </ol>
  );
  const passed = view.passed.filter((p) => p.resetsAt || p.score !== undefined);
  const meta = (m: { score?: number; resetsAt?: string }) => [m.score !== undefined ? `${m.score.toFixed(1)}%/day` : undefined, m.resetsAt ? `resets ${when(m.resetsAt)}` : undefined].filter(Boolean).join(', ');
  return (
    <div className="model-list" data-testid={`model-list-${kind}`}>
      <div className="model-list-head">
        <strong>{info.title}</strong>
        {view.auto ? (
          <span className="badge" data-testid={`model-list-${kind}-auto`}>
            Auto
          </span>
        ) : (
          <button type="button" className="btn btn-xs btn-ghost" data-testid={`model-list-${kind}-reset`} onClick={() => save(null)}>
            Use Auto
          </button>
        )}
      </div>
      <span className="small dim">{info.hint}</span>
      <TierLabel kind={kind} tier="primary" activeTipId={activeTipId} onOpen={onOpenTip} onClose={onCloseTip} />
      {tierRows('primary')}
      <TierLabel kind={kind} tier="fallback" activeTipId={activeTipId} onOpen={onOpenTip} onClose={onCloseTip} />
      {tierRows('fallback')}
      <span className="small model-pick-note" data-testid={`model-list-${kind}-now`}>
        {view.none ? 'Nothing in this list can run now; it waits for ' : 'Now: '}
        {modelLabel(view.model)}
        {!view.none && ` (${view.tier}${meta(view) ? `, ${meta(view)}` : ''})`}
        {passed.length > 0 && `; also ready: ${passed.map((p) => `${modelLabel(p.model)} (${meta(p)})`).join(', ')}`}
      </span>
      {view.skipped.map((s) => (
        <span key={s.model} className="small dim model-pick-note">
          {modelLabel(s.model)} skipped: {s.why}
        </span>
      ))}
    </div>
  );
}

/**
 * w9133: Primary / Fallback tier label with a short hover and keyboard-focus tooltip explaining the tier's behaviour.
 * Rendered into document.body with fixed coordinates so the Settings modal's scroll container never clips it.
 */
function TierLabel({
  kind,
  tier,
  activeTipId,
  onOpen,
  onClose,
}: {
  kind: AnyModelList;
  tier: keyof ModelTiers;
  activeTipId?: string;
  onOpen: (id: string, tier: keyof ModelTiers, el: HTMLElement) => void;
  onClose: (id: string) => void;
}) {
  const { label } = MODEL_TIER_INFO[tier];
  const tipId = useId();
  return (
    <span
      className="small dim model-tier-label"
      tabIndex={0}
      data-testid={`model-tier-label-${kind}-${tier}`}
      aria-describedby={activeTipId === tipId ? tipId : undefined}
      onMouseEnter={(e) => onOpen(tipId, tier, e.currentTarget)}
      onMouseLeave={() => onClose(tipId)}
      onFocus={(e) => onOpen(tipId, tier, e.currentTarget)}
      onBlur={() => onClose(tipId)}
    >
      {label}
    </span>
  );
}

function TierTip({ id, at, text }: { id: string; at: DOMRect; text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pad = 12;
    const gap = 6;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(pad, Math.min(at.left, window.innerWidth - w - pad));
    const below = at.bottom + gap;
    const top = below + h <= window.innerHeight - pad ? below : Math.max(pad, at.top - gap - h);
    setPos({ left, top });
  }, [at]);
  return createPortal(
    <div id={id} ref={ref} className="tier-tip" role="tooltip" data-testid="model-tier-tip" style={pos ?? { left: at.left, top: 0, visibility: 'hidden' }}>
      {text}
    </div>,
    document.body,
  );
}
