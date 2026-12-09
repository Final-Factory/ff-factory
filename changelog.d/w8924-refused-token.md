- **A token Claude refuses is taken out of the pool at once** (w8924). On 2026-12-09 Ben's vault token ben-pw answered a
  worker's first turn with "Your organization has disabled Claude subscription access for Claude Code" while system_status
  still showed it `pool:ok priority`. Now a turn that ends on an auth or entitlement refusal (organization or account
  disabled, subscription or OAuth token revoked, invalid key, a 401/403 auth error; never a rate or usage limit) marks the
  token unusable with the reason (kept across restarts, no reset: an owner clears it with `clear_token_mark` or Refresh
  usage), re-runs that turn on the next token of the pool, shows `pool:refused` and a `Token refused` line in system_status
  and the state on the vault page, and tells the token's owner's orchestrator once. Docs: vault.md section 4, "When Claude
  refuses a token". Tests: `server/tokenSwitch.test.ts` ("w8924").
