import type { MachineSandbox } from './types.ts';

/**
 * Light agent folders (w5924) ride the daemon's sandbox list as `kind: "light"`: a plain folder for work that needs only an
 * agent slot (no game checkout, no Unity editor, no Library). Everything that counts, picks or manages game sandboxes
 * (max_sandboxes, FREE marking, a game placement, unity, switch_branch) goes through `gameSandboxes`; light folders count
 * against the machine's agent cap only.
 */
export const isLight = (sb: Pick<MachineSandbox, 'kind'> | undefined): boolean => sb?.kind === 'light';
export const gameSandboxes = <T extends Pick<MachineSandbox, 'kind'>>(list: readonly T[] | undefined): T[] => (list ?? []).filter((s) => !isLight(s));
export const lightFolders = <T extends Pick<MachineSandbox, 'kind'>>(list: readonly T[] | undefined): T[] => (list ?? []).filter((s) => isLight(s));

/** w11587: the light folders of this portal, without those of another portal on the same computer. */
export const ownLightFolders = <T extends Pick<MachineSandbox, 'kind' | 'otherPortal'>>(list: readonly T[] | undefined): T[] => lightFolders(list).filter((s) => !s.otherPortal);

/** How a machine's light folders read in list_sandboxes and system_status: how many, how many hold a worker, how many are free; `others`: another portal's (w11587). */
export function lightUseText(busy: readonly boolean[], offers: boolean, others = 0): string {
  const inUse = busy.filter(Boolean).length;
  const made = offers ? 'a new one is made for each agent-only start' : 'its daemon makes no new ones (not updated yet, or offline)';
  const more = others ? `; ${others} more ${others === 1 ? 'is' : 'are'} another portal's on this computer, not for this portal's workers` : '';
  if (!busy.length) return `none now; ${made}${more}`;
  return `${busy.length} (${inUse} in use, ${busy.length - inUse} free); ${made}${more}`;
}
