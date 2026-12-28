// Compact CI metrics portal page (w10240): shows today vs previous 7d scoreboard from shared/ciMetrics.ts,
// daily trends with marked merged changes, top causes by runner-hour cost, recent main breaks by w10154's 4 classes,
// and instant before/after comparison for any date, PR, or saved marker.
import { useCallback, useEffect, useState } from 'react';
import {
  activeCiMetrics,
  coverageText,
  linuxGpuText,
  formatMetricValue,
  MAIN_BREAK_CAUSE_LABEL,
  NO_CULPRIT_LABEL,
  metricChangeState,
  type CiDailyPoint,
  type CiMarker,
  type CiScoreboardReply,
  type MainBreakSummary,
} from '../../../shared/ciMetrics';
import { api } from '../api';
import { toast } from '../store';

const REPOS = [
  { id: 'ffu', label: 'FFU (Final-Factory/ffu)' },
  { id: 'FinalFactory', label: 'FF1 (Final-Factory/FinalFactory)' },
] as const;

const toneOf = (s: 'better' | 'worse' | 'flat') => (s === 'better' ? 'tone-green' : s === 'worse' ? 'tone-red' : 'dim');

/** Compact SVG bar chart for a daily trend series with vertical lines for marked changes. */
function TrendBars({
  points,
  markers,
  valueOf,
  title,
  unit,
}: {
  points: readonly CiDailyPoint[];
  markers: readonly CiMarker[];
  valueOf: (p: CiDailyPoint) => number | null;
  title: string;
  unit: string;
}) {
  const vals = points.map(valueOf);
  const max = Math.max(1e-6, ...vals.filter((v): v is number => v !== null && v > 0));
  const w = 260;
  const h = 54;
  const n = Math.max(1, points.length);
  const barW = Math.max(4, Math.floor((w - 8) / n) - 2);
  const markerDays = new Set(markers.map((m) => m.at.slice(0, 10)));

  return (
    <div style={{ flex: '1 1 240px', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px' }}>
      <div className="small" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
        <strong>{title}</strong>
        <span className="dim">max {max.toFixed(1)}{unit}</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} style={{ display: 'block' }} aria-label={title}>
        {points.map((p, i) => {
          const v = vals[i];
          const x = 4 + i * ((w - 8) / n);
          const bh = v !== null && v > 0 ? Math.max(2, Math.round((v / max) * (h - 10))) : 1;
          const y = h - 4 - bh;
          const marked = markerDays.has(p.day);
          return (
            <g key={p.day}>
              <rect x={x} y={y} width={barW} height={bh} rx={1.5} fill={v === null ? 'var(--border)' : 'var(--accent, #5b9bd5)'} opacity={v === null ? 0.4 : 0.85}>
                <title>{`${p.day}: ${v === null ? '—' : `${v.toFixed(2)}${unit}`} (${p.mergedPrs} merged PRs)`}</title>
              </rect>
              {marked && (
                <line x1={x + barW / 2} y1={2} x2={x + barW / 2} y2={h - 2} stroke="var(--amber, #e0a800)" strokeWidth={1.5} strokeDasharray="2,2">
                  <title>{`Marked change on ${p.day}`}</title>
                </line>
              )}
            </g>
          );
        })}
      </svg>
      <div className="small dim" style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
        <span>{points[0]?.day.slice(5) ?? ''}</span>
        <span>{points.at(-1)?.day.slice(5) ?? ''}</span>
      </div>
    </div>
  );
}

export function CiMetricsTab() {
  const [repo, setRepo] = useState<'ffu' | 'FinalFactory'>('ffu');
  const [days, setDays] = useState(14);
  const [compareInput, setCompareInput] = useState('');
  const [compareDays, setCompareDays] = useState(3);
  const [appliedCompare, setAppliedCompare] = useState<{ date?: string; pr?: number }>({});
  const [data, setData] = useState<CiScoreboardReply>();
  const [breaks, setBreaks] = useState<MainBreakSummary[]>([]);
  const [err, setErr] = useState<string>();
  const [loading, setLoading] = useState(false);

  // Add marker form state
  const [markOpen, setMarkOpen] = useState(false);
  const [markPr, setMarkPr] = useState('');
  const [markDate, setMarkDate] = useState('');
  const [markLabel, setMarkLabel] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    setErr(undefined);
    Promise.all([
      api.ciScoreboard({
        repo,
        days,
        compareDate: appliedCompare.date,
        comparePr: appliedCompare.pr,
        compareDays,
      }),
      api.ciBreaks(repo, Math.min(30, days)),
    ])
      .then(([sb, br]) => {
        setData(sb);
        setBreaks(br.breaks);
      })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setLoading(false));
  }, [repo, days, appliedCompare, compareDays]);

  useEffect(() => {
    load();
  }, [load]);

  const applyCompare = () => {
    const raw = compareInput.trim();
    if (!raw) {
      setAppliedCompare({});
      return;
    }
    const prMatch = /^#?(\d+)$/.exec(raw);
    if (prMatch) {
      setAppliedCompare({ pr: Number(prMatch[1]) });
      return;
    }
    setAppliedCompare({ date: raw });
  };

  const submitMarker = async () => {
    const label = markLabel.trim();
    if (!label) return;
    const prNum = markPr.trim() ? Number(markPr.trim().replace(/^#/, '')) : undefined;
    try {
      await api.ciAddMarker({
        repo,
        ...(prNum && Number.isFinite(prNum) ? { pr: prNum } : {}),
        ...(markDate.trim() ? { at: markDate.trim() } : {}),
        label,
      });
      toast(`Marked change on ${repo}: ${label}`);
      setMarkLabel('');
      setMarkPr('');
      setMarkDate('');
      setMarkOpen(false);
      load();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const metrics = activeCiMetrics();

  return (
    <div className="panel-body" style={{ padding: '12px 16px', overflowY: 'auto' }} data-testid="ci-metrics-tab">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        {REPOS.map((r) => (
          <button key={r.id} className={`chip${repo === r.id ? ' active' : ''}`} onClick={() => setRepo(r.id)}>
            {r.label}
          </button>
        ))}
        <span className="dim">|</span>
        {[7, 14, 30].map((d) => (
          <button key={d} className={`chip${days === d ? ' active' : ''}`} onClick={() => setDays(d)}>
            {d}d
          </button>
        ))}
        <span className="dim">|</span>
        <input
          type="text"
          className="input small"
          style={{ width: 170 }}
          placeholder="Before/after: #PR or YYYY-MM-DD"
          value={compareInput}
          onChange={(e) => setCompareInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && applyCompare()}
        />
        <select className="input small" value={compareDays} onChange={(e) => setCompareDays(Number(e.target.value))} title="Comparison window (± days)">
          <option value={1}>±1d</option>
          <option value={3}>±3d</option>
          <option value={7}>±7d</option>
        </select>
        <button className="btn small" onClick={applyCompare}>Compare</button>
        {(appliedCompare.date || appliedCompare.pr) && (
          <button className="btn small" onClick={() => { setCompareInput(''); setAppliedCompare({}); }}>Clear</button>
        )}
        <button className="btn small" style={{ marginLeft: 'auto' }} onClick={() => setMarkOpen((v) => !v)}>
          {markOpen ? 'Cancel mark' : '+ Mark change'}
        </button>
      </div>

      {markOpen && (
        <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12, padding: 8, border: '1px solid var(--border)', borderRadius: 6 }}>
          <input type="text" className="input small" style={{ width: 90 }} placeholder="PR # (opt)" value={markPr} onChange={(e) => setMarkPr(e.target.value)} />
          <input type="text" className="input small" style={{ width: 130 }} placeholder="YYYY-MM-DD (opt)" value={markDate} onChange={(e) => setMarkDate(e.target.value)} />
          <input type="text" className="input small" style={{ flex: '1 1 200px' }} placeholder="What merged (e.g. w10154 fast recheck gate)" value={markLabel} onChange={(e) => setMarkLabel(e.target.value)} />
          <button className="btn small" onClick={() => void submitMarker()}>Save marker</button>
        </div>
      )}

      {err && <p className="small tone-red">CI metrics error: {err}</p>}
      {loading && !data && <p className="small dim">Loading CI metrics…</p>}

      {data && (
        <>
          <p className="small dim" style={{ marginBottom: 10 }}>
            <strong>{data.repo}</strong> · Today (24h): {data.today.mergedPrs} merged PRs, {data.today.totalRuns} CI runs · Prev 7d: {data.prev7d.mergedPrs} merged PRs ({(data.prev7d.mergedPrs / 7).toFixed(1)}/d), {data.prev7d.totalRuns} runs · Registry: <span className="mono">{data.registryPath}</span>
          </p>

          {data.mainRun && (
            <p className="small" style={{ marginBottom: 10 }}>
              Newest full run of main: <strong className={data.mainRun.green ? 'tone-green' : 'tone-red'}>{data.mainRun.green ? 'green' : 'red'}</strong>
              <span className="dim"> (run {data.mainRun.runId}, finished {data.mainRun.completedAt.slice(0, 16).replace('T', ' ')}Z)</span>
              {data.mainRun.linuxGpu && <strong className="tone-amber"> · {linuxGpuText(data.mainRun.linuxGpu)}</strong>}
            </p>
          )}

          {/* Compact Scoreboard */}
          <table className="spend-table small" style={{ width: '100%', marginBottom: 14 }}>
            <thead>
              <tr>
                <th>Metric</th>
                <th>Today (24h)</th>
                <th>Prev 7d</th>
                <th>Change</th>
                <th>Decision informed</th>
              </tr>
            </thead>
            <tbody>
              {metrics.map((m) => {
                const cur = data.today.metrics[m.id] ?? null;
                const prev = data.prev7d.metrics[m.id] ?? null;
                const st = metricChangeState(m, prev, cur);
                const diff = cur !== null && prev !== null ? cur - prev : null;
                const pct = diff !== null && Math.abs(prev!) > 1e-6 ? `${diff >= 0 ? '+' : ''}${Math.round((diff / prev!) * 100)}%` : '—';
                return (
                  <tr key={m.id} title={`Goal: ${m.goal}`}>
                    <td><strong>{m.label}</strong></td>
                    <td className="mono">{formatMetricValue(m, cur)}</td>
                    <td className="mono dim">{formatMetricValue(m, prev)}</td>
                    <td className={`mono ${toneOf(st)}`}>{diff === null ? '—' : `${diff >= 0 ? '+' : ''}${diff.toFixed(1)} (${pct})`}</td>
                    <td className="dim">{m.decision}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {data.today.mainHealth.coverage && data.prev7d.mainHealth.coverage && (
            <p className="small" style={{ marginBottom: 14 }} title="A merge is covered once a full run of main that finished green or red holds it.">
              <strong>Over covered merges only</strong>
              <br />
              Today: {coverageText(data.today.mainHealth.coverage)}
              <br />
              <span className="dim">Prev 7d: {coverageText(data.prev7d.mainHealth.coverage)}</span>
            </p>
          )}

          {/* Before / After comparison */}
          {data.comparison && (
            <div style={{ marginBottom: 14, padding: 10, border: '1px solid var(--border)', borderRadius: 6 }}>
              <div className="small" style={{ marginBottom: 6 }}>
                <strong>Before vs After {data.comparison.pivotLabel}</strong>{' '}
                <span className="dim">({data.comparison.pivotAt.slice(0, 16)}Z, ±{data.comparison.windowDays}d · before {data.comparison.before.mergedPrs} PRs vs after {data.comparison.after.mergedPrs} PRs)</span>
              </div>
              <table className="spend-table small" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th>Before</th>
                    <th>After</th>
                    <th>Delta</th>
                  </tr>
                </thead>
                <tbody>
                  {metrics.map((m) => {
                    const b = data.comparison!.before.metrics[m.id] ?? null;
                    const a = data.comparison!.after.metrics[m.id] ?? null;
                    const st = metricChangeState(m, b, a);
                    const diff = a !== null && b !== null ? a - b : null;
                    return (
                      <tr key={m.id}>
                        <td>{m.label}</td>
                        <td className="mono dim">{formatMetricValue(m, b)}</td>
                        <td className="mono">{formatMetricValue(m, a)}</td>
                        <td className={`mono ${toneOf(st)}`}>{diff === null ? '—' : `${diff >= 0 ? '+' : ''}${diff.toFixed(2)} (${st})`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Daily trend charts */}
          {data.trend.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
              <TrendBars points={data.trend} markers={data.markers} valueOf={(p) => p.breaks} title="Main breaks / day (all red causes)" unit="" />
              <TrendBars points={data.trend} markers={data.markers} valueOf={(p) => p.mergeBreaks} title="Main breaks / day (caused by a merge)" unit="" />
              <TrendBars points={data.trend} markers={data.markers} valueOf={(p) => p.runnerHoursPerMergedPr} title="Runner-h / merged PR" unit=" rh" />
              <TrendBars points={data.trend} markers={data.markers} valueOf={(p) => p.wastedRunnerHours} title="Wasted runner-h / day" unit=" rh" />
              <TrendBars points={data.trend} markers={data.markers} valueOf={(p) => p.prMergeMinP50} title="PR merge p50 (min)" unit="m" />
            </div>
          )}

          {/* Trend markers */}
          {data.markers.length > 0 && (
            <div className="small" style={{ marginBottom: 14 }}>
              <strong>Marked changes:</strong>{' '}
              {data.markers.slice(0, 8).map((mk) => (
                <button
                  key={mk.id}
                  className="chip"
                  style={{ marginRight: 6, marginTop: 4 }}
                  onClick={() => {
                    const v = mk.pr ? `#${mk.pr}` : mk.at.slice(0, 10);
                    setCompareInput(v);
                    setAppliedCompare(mk.pr ? { pr: mk.pr } : { date: mk.at });
                  }}
                  title={`Click to compare before/after ${mk.at.slice(0, 16)}Z`}
                >
                  {mk.at.slice(5, 10)} {mk.pr ? `#${mk.pr} ` : ''}{mk.label}
                </button>
              ))}
            </div>
          )}

          {/* Top causes by cost + Recent main breaks side by side */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
            <div style={{ flex: '1 1 320px' }}>
              <p className="small" style={{ marginBottom: 4 }}><strong>Top causes by runner-hours (prev 7d)</strong></p>
              <table className="spend-table small" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Cause</th>
                    <th>Runner-h</th>
                    <th>Share</th>
                  </tr>
                </thead>
                <tbody>
                  {data.prev7d.topCausesByCost.slice(0, 10).map((c, i) => (
                    <tr key={`${c.kind}-${c.name}-${i}`}>
                      <td>{c.name}</td>
                      <td className="mono">{c.runnerHours.toFixed(2)}</td>
                      <td className="mono dim">{c.sharePct.toFixed(1)}%</td>
                    </tr>
                  ))}
                  {!data.prev7d.topCausesByCost.length && (
                    <tr><td colSpan={3} className="dim">No CI runs collected yet.</td></tr>
                  )}
                </tbody>
              </table>
              {(data.prev7d.cost.waste.rerunAfterFailOrCancel > 0 || data.prev7d.cost.waste.rerunAfterNeverStarted > 0) && (
                <p className="small dim" style={{ marginTop: 6 }}>
                  Non-waste reruns (excluded from waste): after fail/cancel{' '}
                  <span className="mono">{data.prev7d.cost.waste.rerunAfterFailOrCancel.toFixed(2)} rh</span> · after never-started{' '}
                  <span className="mono">{data.prev7d.cost.waste.rerunAfterNeverStarted.toFixed(2)} rh</span>
                </p>
              )}
            </div>

            <div style={{ flex: '1 1 380px' }}>
              <p className="small" style={{ marginBottom: 4 }}><strong>Recent main breaks ({breaks.filter((b) => !b.nonBlocking).length} in last {Math.min(30, days)}d, flakes that blocked nothing not counted)</strong></p>
              <table className="spend-table small" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Started</th>
                    <th>Cause</th>
                    <th>PR</th>
                    <th>Red h</th>
                    <th>Test / Step</th>
                  </tr>
                </thead>
                <tbody>
                  {breaks.slice(-10).reverse().map((b) => (
                    <tr key={b.id}>
                      <td className="mono dim">{b.startedAt.slice(5, 16)}</td>
                      <td>{MAIN_BREAK_CAUSE_LABEL[b.cause]}{b.nonBlocking ? ' (blocked nothing)' : ''}</td>
                      <td className="mono">{b.pr ? `#${b.pr}` : NO_CULPRIT_LABEL}</td>
                      <td className="mono">{b.redHours.toFixed(1)}h</td>
                      <td className="mono dim" style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={b.test ?? ''}>{b.test ?? '—'}{b.logUnreadable ? ' (log not readable)' : ''}</td>
                    </tr>
                  ))}
                  {!breaks.length && (
                    <tr><td colSpan={5} className="dim">No main breaks recorded in this window.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
