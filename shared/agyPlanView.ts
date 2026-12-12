import type { AgyPlan, AgyQuotaGroup, UsageMeter } from './types.ts';

/** w9018: one meter of an Antigravity sign-in on the usage sheet; `pct` undefined is a window agy's check did not give. */
export interface AgyMeterView {
  label: string;
  pct?: number;
  value: string;
  resetsAt?: string;
}

export interface AgyPlanView {
  name: string;
  /** "ben's · in use now: 2 agents", "shared · not in use". */
  sub: string;
  /** Each quota group ("Gemini", "Claude and GPT") with its 5-hour and weekly meter. */
  groups: { name: string; meters: AgyMeterView[] }[];
  /** Why there are no meters (not checked yet, the check failed, agy printed no quota). */
  unknown?: string;
  /** The last check's failure, also when its earlier quota is still shown. */
  error?: string;
  checkedAt?: number;
  /** w9069: what kind of plan this is, for the line's hover ("Antigravity (Gemini) sign-in"). */
  type: string;
  /** w9069: the plan list's one line after the name, as a Claude account's reads: "weekly 17%, session 10%" (the fullest group). */
  line: string;
  /** w9069: the line's colour as planTone gives a Claude account's: red when a window is full, yellow from 80%, blue otherwise. */
  tone: 'red' | 'yellow' | 'blue';
}

export const AGY_TYPE = 'Antigravity (Gemini) sign-in';

const shortGroup = (g: string) => g.replace(/\s+models?$/i, '').trim() || g;

const meter = (label: string, m?: UsageMeter): AgyMeterView =>
  m ? { label, pct: m.percent, value: `${Math.round(m.percent)}%`, ...(m.resetsAt ? { resetsAt: m.resetsAt } : {}) } : { label, value: 'unknown' };

/**
 * w9018: what the usage sheet shows for one Antigravity CLI sign-in: each quota group's 5-hour and weekly window (the share
 * used, as the Claude meters show it), with "unknown" for a window the check did not read, and who runs on it.
 */
export function agyPlanView(p: AgyPlan): AgyPlanView {
  const who = p.owner ? `${p.owner}'s` : 'shared';
  const use = p.live ? `in use now: ${p.live} agent${p.live === 1 ? '' : 's'}` : 'not in use';
  const groups = (p.quota ?? []).map((g) => ({ name: shortGroup(g.group), meters: [meter('5h', g.fiveHour), meter('Weekly', g.weekly)] }));
  const unknown = groups.length
    ? undefined
    : !p.checkedAt
      ? 'usage unknown: not checked yet'
      : !p.ok
        ? 'usage unknown: the check failed'
        : 'usage unknown: agy usage printed no quota';
  // The fullest group's window stands for the sign-in on its one line: the one an agent runs out of first.
  const most = (pick: (g: AgyQuotaGroup) => UsageMeter | undefined) => {
    const ps = (p.quota ?? []).map(pick).filter((m): m is UsageMeter => !!m).map((m) => m.percent);
    return ps.length ? Math.max(...ps) : undefined;
  };
  const weekly = most((g) => g.weekly);
  const session = most((g) => g.fiveHour);
  const pct = (n?: number) => (n === undefined ? '?' : `${Math.round(n)}%`);
  const line = groups.length ? `weekly ${pct(weekly)}, session ${pct(session)}` : !p.checkedAt ? 'not fetched yet' : 'usage unavailable';
  const top = Math.max(weekly ?? 0, session ?? 0);
  const tone = top >= 99.5 ? 'red' : top >= 80 ? 'yellow' : 'blue';
  return {
    name: p.name,
    type: AGY_TYPE,
    line,
    tone,
    sub: `${who} · ${use}`,
    groups,
    ...(unknown ? { unknown } : {}),
    ...(!p.ok && p.error ? { error: p.error } : {}),
    ...(p.checkedAt ? { checkedAt: p.checkedAt } : {}),
  };
}
