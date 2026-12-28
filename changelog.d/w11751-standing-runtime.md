- **Standing agents run on the runtime their person's account pool gives, Claude or Gemini** (w11751, lothsahn). A
  Gemini-only pool, or a pool whose Claude accounts were used up, left every run waiting. A run now keeps its own Claude model
  while Claude has room, then goes to Gemini on the Antigravity CLI (`agentProvider.standing: "agy"` puts Gemini first). Tool
  groups, the read-only shell and the folder limits hold on both; on Gemini every tool asks, and a call to a tool that never
  asks ends the run. A computer's daemon must be updated first; until then it gets Claude runs only. Docs: agy-runtime.md,
  "Standing agents".
