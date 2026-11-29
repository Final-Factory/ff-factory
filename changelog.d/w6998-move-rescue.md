- **A move rescues the old worker's work first, warn-only for now** (w6998, after w6985's and w6986's moves off BEAST
  left work in ffu slots and temp folders). Before a request moves to another computer, the old computer's daemon reads
  the worker's ffu slots, sandbox or light folder, the clones in its temp folder and the temp folder's own files, and the
  new worker's handover says what was not pushed and where. Its `"on"` stage (its own PR, after lothsahn's go; refused
  until then) also commits that work beside each checkout (never changing it), pushes it to a `rescue/ffu-slot/…` or
  `rescue/move/…` branch (a bundle attachment if the push fails), publishes the temp folder as a `.tar.gz` attachment
  and names both in the handover; a computer that is offline at the move is rescued when it is back, and the new worker
  is told then. The owner's setting `moveRescue` (set_app_config) is unset: `"warn"` on LothDesktop, `"off"` elsewhere;
  `"off"` is the recovery switch. Needs a portal deploy and the daemon update. Docs: machines.md ("The move rescue").
  Its independent review (w7016) is fixed for "warn": it never reads a sandbox another worker holds, its git reads take no
  index lock and it writes nothing, its temp folder walk is capped, and a move waits a minute at most for it.
  Tests: `moveRescue.test.ts` (machine and server), `moveRescueMove.test.ts`.
