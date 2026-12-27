import type { VaultEntryMeta, VaultKind, VaultRole, VaultShare } from './types.ts';

/**
 * w9742: whether a vault entry is personal (belongs to one person; stored on the FFBox host under
 * `/etc/fff-vm/secrets/people/<id>/`) or global (shared / build / release account; stored under `vault-extra/`,
 * or VM-only for `github-app`).
 *
 * Mirrors `vault_target` and `vault_is_personal_extra` in `deploy/vm/host/vault.sh` (w9741) so the portal Vault page
 * and the FFBox host storage layout always agree. Ownership alone never decides it: a shared or build/release account
 * (such as `lothsahn-steam` with `roles: ['releases']` and `share: 'anyone'`) stays `global` even when `owner` names
 * a person.
 */
export type VaultScope = 'personal' | 'global';

export interface VaultScopeInfo {
  scope: VaultScope;
  /** Portal user id when scope === 'personal'. */
  person?: string;
  /** Where the FFBox host keeps this entry (`people/<id>`, `people/<id>/extras/<name>`, `vault-extra/<name>`, or `vm-only`). */
  hostPath: string;
}

const OWNER_DIR = /^[A-Za-z0-9._-]{1,30}$/;
const SLOT = /^[a-z0-9][a-z0-9._-]{0,15}$/;

export type VaultScopeInput = Pick<VaultEntryMeta, 'name' | 'kind' | 'owner' | 'share' | 'roles'>;

/** True when a non-standard entry belongs under `people/<owner>/extras/<name>/` (exact match of `vault_is_personal_extra`). */
export function isPersonalExtra(kind: VaultKind, owner: string | undefined, share: VaultShare, roles: readonly VaultRole[]): boolean {
  if (!owner || !OWNER_DIR.test(owner)) return false;
  if (roles.includes('releases')) return false;
  if (share === 'owner') return true;
  return kind === 'claude' || kind === 'antigravity';
}

/** Classify a vault entry as personal (under `people/<id>/`) or global (`vault-extra/` or VM-only `github-app`). */
export function vaultScopeOf(e: VaultScopeInput): VaultScopeInfo {
  if (e.kind === 'github-app') return { scope: 'global', hostPath: 'vm-only' };
  const owner = e.owner?.trim() || undefined;
  if (owner && OWNER_DIR.test(owner)) {
    const lower = owner.toLowerCase();
    const prefix = `vault-${lower}-`;
    const slot = e.name.startsWith(prefix) ? e.name.slice(prefix.length) : '';
    if (e.kind === 'claude') {
      if (e.name === `vault-${lower}`) return { scope: 'personal', person: owner, hostPath: `people/${owner}/claude-token` };
      if (slot && slot !== 'github' && SLOT.test(slot)) return { scope: 'personal', person: owner, hostPath: `people/${owner}/claude-tokens/${slot}` };
    } else if (e.kind === 'antigravity') {
      const gPrefix = `vault-${lower}-gemini-`;
      const gSlot = e.name.startsWith(gPrefix) ? e.name.slice(gPrefix.length) : '';
      if (gSlot && SLOT.test(gSlot)) return { scope: 'personal', person: owner, hostPath: `people/${owner}/gemini-tokens/${gSlot}` };
    } else if (e.kind === 'github' && e.name === `vault-${lower}-github`) {
      return { scope: 'personal', person: owner, hostPath: `people/${owner}/github-token` };
    }
    if (isPersonalExtra(e.kind, owner, e.share, e.roles)) {
      return { scope: 'personal', person: owner, hostPath: `people/${owner}/extras/${e.name}` };
    }
  }
  return { scope: 'global', hostPath: `vault-extra/${e.name}` };
}
