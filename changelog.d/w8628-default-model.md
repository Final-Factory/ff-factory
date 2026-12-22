- **Each person picks their default model in Settings, "Claude pool"** (w8628; lothsahn: "a configuration option for the default
  model for the pool", "per user, as it is today for the pool selection"): **Default model** (Auto, Fable, Opus, Sonnet) and,
  right under it, **Default Gemini model** (Auto, Neon, Neon extra-high) for the Antigravity CLI. Auto, the default, keeps
  today's models. Fable, Opus or Sonnet puts that person's orchestrator (from its next turn), new workers and ops jobs on it;
  a model the person named for one job still wins, running workers keep theirs, and the dispatcher stays on Auto. Neon passes
  agy `--model gemini-4-neon`; Auto passes none (agy's default, Neon). Their orchestrator sets them with `set_default_model`.
  docs/vault.md section 4, "Default model". Needs a portal deploy.
