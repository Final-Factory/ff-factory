- **The vault holds Gemini credentials** (w8013; ben: "add my google account to this portal so it can eventually be used like
  the anthropic accounts"): a new entry kind `gemini` takes one AI Studio API key (`AIza…`) with its Google account's email.
  No run is given one yet. The portal checks each key at once and then daily with one tiny `gemini-4-neon` call, and the vault
  page and system_status show the model that answered, its service tier and tokens, or Google's error and the quota a 429
  names; Google exposes no remaining quota or reset for a key, and the line says so (docs/vault.md section 15).
