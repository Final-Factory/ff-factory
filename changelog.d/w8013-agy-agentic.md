- **An orchestrator starts a Google sign-in to Antigravity CLI** (w8013; ben: "please make sure there's a way to do that
  easily, and ideally agentically, so I don't have to use the UI"): `portal_action` `POST /api/vault-agy/start` answers a
  link to a sign-in page of the portal's own. The person opens it, signs in to Google, and pastes the code (or the whole
  address of Google's page) there; the code never goes through a chat. docs/vault.md section 16 says why one paste is left
  and that the sign-in runs on the Google AI plan's quota, not API billing.
