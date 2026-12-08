// The product's name on this install (w15, docs/project.md): "FF Factory" on Final Factory's own install, "Ryding Factory"
// on every other, whose page reads "Ryding Factory for <project>". The server says which (AppState.config.project.product).
import type { ProjectView } from '../../shared/types';
import { PROJECT } from './base';
import { getState, useStore } from './store';

export const FINAL_FACTORY_PRODUCT = 'FF Factory';
/** server/config.ts PRODUCT_NAME: every project but Final Factory. */
const PRODUCT = 'Ryding Factory';

/** The name the server gave the page before any script ran (server/webStatic.ts withBrand), for the login page. */
const served = typeof document !== 'undefined' && document.title ? document.title : FINAL_FACTORY_PRODUCT;

/**
 * w8913: the project this page shows. A cell's page always reads as its project ("Ryding Factory for Wingman"), even
 * when the cell's state names none of its own; Final Factory's page is the server's view as it was.
 */
export function pageProject(p: ProjectView | undefined): ProjectView | undefined {
  if (!PROJECT || p?.custom) return p;
  const name = getState().tabs?.find((t) => t.id === PROJECT)?.name ?? PROJECT;
  return { community: false, ...p, name, custom: true, product: PRODUCT };
}

export const productOf = (p: ProjectView | undefined): string => pageProject(p)?.product ?? FINAL_FACTORY_PRODUCT;

/** The install's title: "FF Factory", or "Ryding Factory for Lens Scout" (the project's name alone from an older server). */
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
