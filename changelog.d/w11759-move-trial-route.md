- **The Claude and Gemini move trial can be run by a worker: `ff-eval moveTrial`** (w11759, docs/evals.md "The move trial").
  It moves one scratch chat between the real Claude Code and the real agy and prints what each side still knew
  (`--context handOff|resume`), or whether agy takes a long first message (`--long 90000`). The run needs two sign-ins, so the
  daemon asks the portal for the person's Google one (`eval_agy`, `server/evalAgy.ts`): given only for this script, to a
  sandbox worker with an open request, never to a session that read players' text. The worker sees neither sign-in: both go to
  the script on its stdin and are masked in its output, and it runs only on a Windows machine whose worker and read fences are on. `scripts/moveTrial.ts` is now `scripts/moveTrialEval.ts`, so it ships
  with the daemon's code. Needs a portal deploy and each machine's daemon update.
