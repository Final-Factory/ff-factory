- **One agent limit per computer, set at runtime** (w10894, lothsahn: "Let's just set the agent limit on machines and each
  agent, light or otherwise, takes one agent slot"). The doubled total for light agents and the separate cap on game sandbox
  work are gone, on the portal and the daemon, for starts and resumes. `machine_settings` (setting `agentLimit`, a whole
  number, why) sets a computer's limit without a restart and reads back what placement uses. Each computer starts
  at the cap its game sandbox work had until someone sets one. Lowering a limit ends no running agent. Docs: machines.md, "Agent limit".
