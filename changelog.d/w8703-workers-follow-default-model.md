- **A person's default model now reaches their running, idle and stopped workers** (w8703; lothsahn: "Can we switch the workers
  to fable?", "When the model is switched on the UI it should affect running workers too"). A worker whose process runs on
  another model than its person's Default model (Settings, "Claude pool", or `set_default_model`: both write the same setting)
  starts its next process on it, in the same conversation: a live idle worker at its next message, between turns and never
  mid-turn; a stopped one with the start it has anyway (a resume, a CI or blocker unblock, a check-in). A worker a person
  named a model for ("asked: …") keeps it, the dispatcher's own starts and unattributed work stay on Auto, and a return to
  Auto moves a worker back. Each switch is logged like a token switch (`model switch (w8703): …`, on the request too), and
  `system_status` shows each agent's model per token, the switches of the last 24 hours and the workers still waiting for
  their next turn. Cost: one prompt-cache write of the worker's context on the new model. docs/vault.md section 4, "Default
  model". Needs a portal deploy only.
