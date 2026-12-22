// The product's name on this install (w15, docs/project.md): "Ryding Factory" on every install (Final Factory's too since
// w9003); another project's page reads "Ryding Factory for <project>". The server says which (AppState.config.project.product).
import type { ProjectView } from '../../shared/types';
import { FINAL_FACTORY_PRODUCT, resolvePageProject } from '../../shared/pageBrand.ts';
import { PROJECT } from './base';
import { getState, useStore } from './store';

export { FINAL_FACTORY_PRODUCT };

/** The name the server gave the page before any script ran (server/webStatic.ts withBrand), for the login page. */
const served = typeof document !== 'undefined' && document.title ? document.title : FINAL_FACTORY_PRODUCT;

/**
 * w8913 / w8946: the project this page shows. A cell's page preserves its server-supplied ProjectView (so `/p/final-factory/`
 * keeps `custom: false, product: 'Ryding Factory'`); only when `p` is absent (pre-load or a legacy cell) does it synthesize a
 * custom Ryding Factory view from its tab name.
 */
export function pageProject(p: ProjectView | undefined): ProjectView | undefined {
  const name = PROJECT ? getState().tabs?.find((t) => t.id === PROJECT)?.name : undefined;
  return resolvePageProject(PROJECT, p, name);
}

export const productOf = (p: ProjectView | undefined): string => pageProject(p)?.product ?? FINAL_FACTORY_PRODUCT;

/** The install's title: "Ryding Factory", or "Ryding Factory for Lens Scout" (the project's name alone from an older server). */
export const brandOf = (p: ProjectView | undefined): string => {
  const q = pageProject(p);
  return q?.custom ? (q.product ? `${q.product} for ${q.name}` : q.name) : productOf(q);
};

export function useProduct(): string {
  return useStore((s) => productOf(s.app?.config?.project));
}

/** Outside React (a notification's title). */
export const currentProduct = (): string => productOf(getState().app?.config?.project);

/** Before login, when the app state is not there yet. */
export const servedBrand = (): string => served;
