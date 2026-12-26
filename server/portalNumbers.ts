/** w11590: request numbers at work in a running portal: the main portal's side and a project cell's (server/requestNumbers.ts). */
import { HUB_PROJECT } from './auth.ts';
import type { Projects } from './projects.ts';
import { numberOfId, usedTwice, whoseNumber, type RequestNumbers } from './requestNumbers.ts';
import type { Store } from './store.ts';

/** The main portal: gives each project its numbers, skips them itself, and goes on above what a project used before it had them. */
export class HubNumbers {
  private readonly store: Store;
  private readonly projects: Projects;

  constructor(store: Store, projects: Projects) {
    this.store = store;
    this.projects = projects;
    try {
      const given = projects.giveNumbers();
      if (given.length) console.log(`w11590: gave request numbers of their own to: ${given.join(', ')}`);
    } catch (e) {
      console.warn(`w11590: could not give the projects request numbers of their own: ${(e as Error).message}`);
    }
    store.numberRule = { taken: () => projects.numberBlocks() };
    // The registry is on disk before the counter: a crash between the two is made good here.
    for (const n of projects.numberBlocks()) this.goOnAbove(n.usedBefore ?? 0);
    store.whose = (id) => whoseNumber(id, { projects: projects.list().flatMap((p) => (p.requestNumbers ? [{ id: p.id, numbers: p.requestNumbers }] : [])) });
    store.usedTwice = (id) => usedTwice(id, projects.list().find((p) => p.id === HUB_PROJECT)?.requestNumbers?.both, false);
  }

  /** A project's portal took its block. Once per project: what both had used by then is noted, and this one goes on above it. */
  took(id: string, from: number, usedBefore: number): void {
    const hubSeq = this.store.workSeq;
    const created = Date.parse(this.projects.list().find((p) => p.id === id)?.createdAt ?? '');
    // Before Final Factory moved there was one ledger: only a number after its move can be in both.
    const both = id === HUB_PROJECT && Number.isFinite(created) ? { above: this.lastBefore(created), upTo: Math.min(hubSeq, usedBefore) } : undefined;
    if (!this.projects.tookNumbers(id, from, usedBefore, both)) return;
    this.goOnAbove(usedBefore);
    console.log(`w11590: ${id}'s portal hands out its own request numbers from w${from}; it had used numbers up to w${usedBefore}, so this portal goes on after w${this.store.workSeq}`);
  }

  private goOnAbove(n: number) {
    if (n > this.store.workSeq) this.store.workSeq = n;
  }

  private lastBefore(t: number): number {
    let last = 0;
    for (const w of this.store.work.values()) if (Date.parse(w.createdAt) < t) last = Math.max(last, numberOfId(w.id) ?? 0);
    return last;
  }
}

/** A project's portal takes the numbers the hub sent. Returns the highest one it used before them. */
export function takeCellNumbers(store: Store, own: RequestNumbers, finalFactory: boolean): number {
  const usedBefore = store.useNumbers(own);
  store.whose = (id) => whoseNumber(id, { own });
  store.usedTwice = (id) => (finalFactory ? usedTwice(id, own.both, true) : undefined);
  return usedBefore;
}
