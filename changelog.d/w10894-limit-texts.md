- **One name for a computer's agent limit (w10894).** `machine_settings` `agentLimit` answers with what it did, read back from
  placement ("biscuit: 8 -> 5 agents, 4 running"), and says so when it changed nothing. `max_agents_per_sandbox`, which is only
  how many agents may share one game sandbox, is refused where it would decide nothing, with the setting that would. With only
  a computer, `machine_settings` reads the agent limit, the light folder limit and the FFU build slots back together, and the
  status lines say "4 of 5 agents".
