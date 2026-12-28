// A request number two ledgers used (w11742, w11746; docs/orchestrators.md, "A number two ledgers used"): the one rule for
// whether a pull request that names a number means this ledger's request or the other ledger's. Every place that turns a
// number in a pull request's text, title or branch into a request of this ledger, and acts on it, asks here.

import { HUB_PROJECT } from './auth.ts';
import { isPortalOnlyHub, type Config } from './config.ts';
import { inNumbers, numberOfId } from './requestNumbers.ts';
import type { Store } from './store.ts';
import type { PrHealth } from '../shared/blockers.ts';
import { isPortalRepo } from '../shared/portalWork.ts';

export interface LedgerFacts {
  cfg: Partial<Pick<Config, 'cellMode' | 'hub'>>;
  store: Pick<Store, 'numberRule' | 'usedTwice'>;
}

/**
 * Whether `id`, named by a pull request of `repo`, is the other ledger's request of that number. The main portal and Final
 * Factory's own portal both used some numbers (w11590), and both read the game's and this app's repos. This app's own work
 * is the main portal's and never a project's, so the repo tells the two apart. 'unknown': a project's portal that has not
 * heard its numbers from the main portal yet (they come soon after it starts). A pull request the request's own worker
 * opened is that request's whatever this says: the caller looks at that (the ledger sweep keeps it as a link).
 */
export function otherLedgers(d: LedgerFacts, repo: string, id: string): boolean | 'unknown' {
  const { cfg, store } = d;
  const cell = !!cfg.cellMode;
  // One portal with one ledger: no number is used twice.
  if (!cell && !isPortalOnlyHub(cfg)) return false;
  if (isPortalRepo(repo) !== cell) return false;
  const rule = store.numberRule;
  const own = rule && 'own' in rule ? rule.own : undefined;
  if (cell && !own) return 'unknown';
  // Final Factory's portal and the main one know which numbers both used; any other project counted from w1 before it had its own.
  if (store.usedTwice?.(id)) return true;
  const n = numberOfId(id);
  return !!own && cfg.cellMode?.project !== HUB_PROJECT && (n === undefined || !inNumbers(own, n));
}

/** The ids of `ids` that a pull request of `repo` may name in this ledger; one not known yet is left out, never guessed. */
export const ownLedgerIds = (d: LedgerFacts, repo: string, ids: readonly string[]): string[] => ids.filter((id) => !otherLedgers(d, repo, id));

/** `h`, the health of pull request `ref`, with the numbers in its description and its branch's name that are the other ledger's (PrHealth.others). */
export function withOtherLedgers(d: LedgerFacts, ref: string, h: PrHealth): PrHealth {
  const repo = ref.split('#')[0];
  const branch = [...(h.headRef ?? '').matchAll(/(?:^|[^a-z0-9])(w\d+)(?![0-9])/gi)].map((m) => m[1].toLowerCase());
  const others = [...new Set([...(h.requests ?? []), ...(h.partOf ?? []), ...branch])].filter((id) => otherLedgers(d, repo, id));
  return others.length ? { ...h, others } : h;
}
