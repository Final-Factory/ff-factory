// w11558: FFBox's link belongs to a project's portal (its cell) once that project is split off, and the main portal keeps
// showing its state. The cell says it on the hub's badge poll (POST /internal/badge, server/cellProxy.ts); here is what it
// says, how the hub checks it, and the view the hub makes of it. The hub never links FFBox itself.
import { z } from 'zod';
import type { Provider } from '../shared/types.ts';
import { CapacitySchema, HelloSchema, MetricsSchema } from './providerProtocol.ts';

const time = z.iso.datetime({ offset: true });
const count = z.number().int().min(0).max(1_000_000);
const NO_COUNTS = { conversations: 0, active: 0, intake: 0, intake24h: 0 };

/** Only what the main portal shows: no address, no token fingerprint, no conversation or report. A bad detail is dropped alone. */
const ReportSchema = z.object({
  enabled: z.boolean(),
  tokenSet: z.boolean(),
  online: z.boolean(),
  connectedSince: time.optional().catch(undefined),
  lastSeen: time.optional().catch(undefined),
  connector: HelloSchema.shape.connector.optional().catch(undefined),
  capacity: CapacitySchema.omit({ type: true, ffwatch: true }).extend({ at: time }).optional().catch(undefined),
  metrics: MetricsSchema.omit({ type: true }).extend({ receivedAt: time }).optional().catch(undefined),
  counts: z.object({ conversations: count, active: count, intake: count, intake24h: count }).catch(NO_COUNTS),
  lastIntakeAt: time.optional().catch(undefined),
});
export type CellProviderReport = z.infer<typeof ReportSchema>;

/**
 * What a cell says of its FFBox (`provider` in the badge answer): the cell cuts its own summary to it, and the hub checks
 * what it got with it. undefined from an older cell, or when it makes no sense.
 */
export function checkCellProvider(v: unknown): CellProviderReport | undefined {
  const r = ReportSchema.safeParse(v);
  return r.success ? r.data : undefined;
}

/** Where the main portal reads FFBox's state after the split, and who may see it (server/index.ts). */
export interface ProviderHome {
  project: string;
  name(): string;
  report(): CellProviderReport | undefined;
  sees(user: string): boolean;
}

/** The main portal's view of an FFBox linked to `home`. No report (the cell is silent, or older): not known, never offline. */
export function providerAtHome(id: string, name: string, home: Pick<ProviderHome, 'project' | 'name' | 'report'>): Provider {
  const r = home.report();
  const at = (state: NonNullable<Provider['home']>['state']) => ({ home: { project: home.project, name: home.name(), state } });
  if (!r) return { id, name, enabled: true, tokenSet: true, online: false, counts: NO_COUNTS, ...at('unknown') };
  return { id, name, ...r, ...at(r.online ? 'online' : 'offline') };
}
