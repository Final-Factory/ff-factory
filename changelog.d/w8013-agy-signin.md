- **A Google account signs in to Antigravity CLI on the portal** (w8013; ben: "i want to use the antigravity cli, like we
  use claude code, not api"): Settings → Vault → "Sign in a Google account (Antigravity CLI)" shows Google's sign-in link; the
  owner signs in and pastes the code back, and the portal seals agy's sign-in files as a new vault kind `antigravity`. It
  checks each sign-in daily with `agy usage` (plan and quota), refreshes the sealed files when agy renews the token, and
  system_status lists it. No run uses it yet (docs/vault.md section 16).
