- **A low clean-up pass no longer stops the released ffu slots' targets from going, and a pass a restart cuts off shows on the portal** (w8603).
  On m3 on 2026-12-06, low and asked passes sat 51 to 62 minutes in their `own` step until deploy restarts cut them off, and beside a low pass
  the released-targets step never ran alone, so targets released after a pass began stayed while the disk fell to 10 GB free. Once a low pass
  is past its own first step, a low-space tick (at most every 15 minutes) or an asked or critical pass now runs that step beside it, as it
  already did beside an hourly pass. A pass cut off by a restart now reaches the portal's clean-up log (`portal_logs` source `cleanup`,
  `cutOff: true`) with the step it was in, how long it ran and what it had removed, where before only the machine's own log had it, with
  removed always 0. Needs each machine's daemon update.
