// w8946: pure pageProject resolution shared between web/src/brand.ts and server tests.
import type { ProjectView } from './types.ts';

export const RYDING_FACTORY_PRODUCT = 'Ryding Factory';
/** The product's name on Final Factory's own pages: "Ryding Factory" too since w9003 (it was "FF Factory"). */
export const FINAL_FACTORY_PRODUCT = RYDING_FACTORY_PRODUCT;

/**
 * Resolve the ProjectView shown on a page:
 * - On `/` (`project === ''`), return the server's view as-is.
 * - On a cell (`/p/<id>/`), preserve any server-supplied ProjectView (so `/p/final-factory/` keeps
 *   `custom: false, product: 'Ryding Factory', community: true`).
 * - Only when `p` is absent (pre-load or a legacy cell) synthesize a custom Ryding Factory view.
 */
export function resolvePageProject(project: string, p: ProjectView | undefined, tabName?: string): ProjectView | undefined {
  if (!project || p) return p;
  return { community: false, name: tabName ?? project, custom: true, product: RYDING_FACTORY_PRODUCT };
}
