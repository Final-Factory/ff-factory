import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { vaultScopeOf, type VaultScopeInput } from './vaultScope.ts';

test('w9742: vaultScopeOf classifies personal vs global entries and matches deploy/vm/host/vault.sh vault_target', () => {
  const cases: { entry: VaultScopeInput; scope: 'personal' | 'global'; person?: string; hostPath: string }[] = [
    { entry: { name: 'vault-ben', kind: 'claude', owner: 'ben', share: 'owner', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/claude-token' },
    { entry: { name: 'vault-ben-1', kind: 'claude', owner: 'ben', share: 'owner', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/claude-tokens/1' },
    { entry: { name: 'vault-ben-gemini-1', kind: 'antigravity', owner: 'ben', share: 'anyone', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/gemini-tokens/1' },
    { entry: { name: 'vault-ben-github', kind: 'github', owner: 'ben', share: 'owner', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/github-token' },
    { entry: { name: 'finalfactory-git-ben', kind: 'github', owner: 'ben', share: 'owner', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/extras/finalfactory-git-ben' },
    { entry: { name: 'ben-pw', kind: 'env', owner: 'ben', share: 'owner', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/extras/ben-pw' },
    { entry: { name: 'vault-ben-gemini', kind: 'gemini', owner: 'ben', share: 'owner', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/extras/vault-ben-gemini' },
    { entry: { name: 'agy-ben', kind: 'antigravity', owner: 'ben', share: 'anyone', roles: ['workers', 'standing'] }, scope: 'personal', person: 'ben', hostPath: 'people/ben/extras/agy-ben' },
    // Shared / build / release accounts stay global even when owner names a person.
    { entry: { name: 'lothsahn-steam', kind: 'env', owner: 'lothsahn', share: 'anyone', roles: ['releases'] }, scope: 'global', hostPath: 'vault-extra/lothsahn-steam' },
    { entry: { name: 'shared-env', kind: 'env', owner: 'lothsahn', share: 'anyone', roles: ['workers'] }, scope: 'global', hostPath: 'vault-extra/shared-env' },
    { entry: { name: 'max-discord', kind: 'env', owner: undefined, share: 'anyone', roles: ['workers'] }, scope: 'global', hostPath: 'vault-extra/max-discord' },
    { entry: { name: 'app-gherik', kind: 'github-app', owner: 'lothsahn', share: 'anyone', roles: ['workers', 'standing'] }, scope: 'global', hostPath: 'vm-only' },
  ];

  for (const c of cases) {
    const got = vaultScopeOf(c.entry);
    assert.equal(got.scope, c.scope, `${c.entry.name} scope`);
    assert.equal(got.person, c.person, `${c.entry.name} person`);
    assert.equal(got.hostPath, c.hostPath, `${c.entry.name} hostPath`);
  }

  // Cross-check every non-github-app case directly against deploy/vm/host/vault.sh's vault_target on Linux/macOS.
  if (process.platform !== 'win32') {
    for (const c of cases) {
      if (c.entry.kind === 'github-app') continue;
      const out = execFileSync(
        'bash',
        [
          '-c',
          'FFF_VM_ETC=/etc/fff-vm; source deploy/vm/host/vault.sh; vault_target "$1" "$2" "$3" "$4" "$5"',
          '_',
          c.entry.name,
          c.entry.kind,
          c.entry.owner ?? '-',
          c.entry.share,
          c.entry.roles.join(','),
        ],
        { encoding: 'utf8' },
      ).trim();
      const shellScope = out === 'extra' ? 'global' : 'personal';
      assert.equal(shellScope, c.scope, `vault.sh vault_target disagreed on ${c.entry.name}: got ${out}`);
    }
  }
});
