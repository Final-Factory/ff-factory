// w11648: a linked computer with steadyFfu whose disk, memory pressure and ffu slots a test sets.
import type { FfuSlotsReport, MachineStats } from '../shared/types.ts';
import type { Computer } from './placement.ts';
import { OWNERS, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import { startTestMachine } from './testMachine.ts';

const GB = 1024 ** 3;
export const slots = (holder?: string): FfuSlotsReport => ({ at: new Date().toISOString(), max: 1, slots: [{ id: 'slot1', ...(holder ? { holder } : {}), free: !holder, stale: false }] });

export async function small(t: Parameters<typeof setupOnMachine>[0], steady: boolean) {
  const e = await setupOnMachine(t, { people: OWNERS }, { sandboxes: ['alpha', 'beta'] });
  e.store.putMachine({ ...e.store.machines.get('pc')!, diskWarnGB: 10, diskCriticalGB: 10, ...(steady ? { steadyFfu: true } : {}) });
  const now = { freeGB: 26, memPressure: 'normal' as MachineStats['memPressure'], ffuSlots: slots() };
  const statsOf = e.machines.statsOf.bind(e.machines);
  e.machines.statsOf = (id) => {
    const base = statsOf(id);
    return base && id === 'pc' ? { ...base, memPressure: now.memPressure, ffuSlots: now.ffuSlots } : base;
  };
  const inside = e.machines as unknown as { disks: Map<string, { freeBytes: number }> };
  const row = () => {
    inside.disks.set('pc', { ...inside.disks.get('pc'), freeBytes: now.freeGB * GB });
    return (e.agents as unknown as { placesWork(): Computer[] }).placesWork().find((p) => p.id === 'pc')!;
  };
  let n = 0;
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => e.store.machines.get('pc')!.sandboxes![n++]!) as unknown as typeof e.machines.createLightFolder;
  (e.agents as unknown as { ffuShared: () => Promise<unknown[]> }).ffuShared = async () => [];
  putRequests(e.store, [{ id: 'w1', status: 'queued', needs: 'agent', repo: 'Final-Factory/ffu' }]);
  const start = () => (row(), e.call(e.dispatcher().info, 'start_agent', { machine: 'pc', prompt: 'Fix the FFU bug', title: 'w1: ffu fix', work_id: 'w1' }));
  return { ...e, now, row, start };
}

export const FFU = { status: 'queued' as const, needs: 'agent' as const, repo: 'Final-Factory/ffu', title: 'Fix a hash', brief: 'The hash of a belt differs.' };

/** `small` beside a second computer with room. `log`: what the portal printed. */
export async function two(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await small(t, true);
  const big = await startTestMachine(e.machines, { id: 'big', sandboxes: ['gamma', 'delta'] });
  e.closers.push(() => big.stop());
  const light = e.machines.createLightFolder;
  e.machines.createLightFolder = (async (id: string) => (id === 'big' ? e.store.machines.get('big')!.sandboxes![0]! : light(id, 'w1'))) as unknown as typeof light;
  const log: string[] = [];
  const print = console.log;
  console.log = (...a: unknown[]) => void log.push(a.join(' '));
  t.after(() => void (console.log = print));
  e.cfg.orchestrator.autoDispatch = 'live';
  const on = () => e.store.work.get('w1')!.sessionIds.map((s) => e.store.sessions.get(s)?.machineId);
  const auto = async () => {
    e.row();
    const r = e.agents.assessAutoDispatch(e.store.work.get('w1')!, 'capacity_freed');
    return typeof r === 'function' ? r() : r;
  };
  const byHand = (machine: string, more: Record<string, unknown> = {}) => (e.row(), e.call(e.dispatcher().info, 'start_agent', { machine, prompt: 'Fix the FFU bug', title: 'w1: ffu fix', work_id: 'w1', ...more }));
  return { ...e, log, on, auto, byHand };
}
