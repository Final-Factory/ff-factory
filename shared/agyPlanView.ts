import type { AgyPlan, UsageMeter } from './types.ts';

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
}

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
  return {
    name: p.name,
    sub: `${who} · ${use}`,
    groups,
    ...(unknown ? { unknown } : {}),
    ...(!p.ok && p.error ? { error: p.error } : {}),
    ...(p.checkedAt ? { checkedAt: p.checkedAt } : {}),
  };
}
