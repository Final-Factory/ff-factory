- A person's default model is one setting, read live at every start (w8744). The Settings select says it is your own and
  overrides the portal's Auto; the portal-wide default is now `"auto"` (Opus for workers; config.json's `"opus"` is
  rewritten at start). Under Auto, start_agent refuses a model an orchestrator names without `small:` (Sonnet, Haiku) or
  `asked:`, so a stale copy of a person's old default no longer starts work on it. FFBox, intake and nightly work, and the
  system payer's own starts, take the paying person's default model.
