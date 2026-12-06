- **Idle ffu slots go to waiting workers, urgent first** (w8597; lothsahn: a holder that isn't building "gives up its slot,
  with its work saved first", and "Strict priority: an urgent waiter gets the next free slot ahead of lower priorities").
  On 2026-12-06 all 4 LothDesktop slots were held 20 to 50 min while 5 or more workers waited; one holder (w8531) left its
  slot unused 38 to 47 min under the 2 h rule. While a worker waits, a running holder's slot unused for 25 min, and a
  stopped or waiting holder's (on CI, a question, a check-in) for 10 min, is freed by the daemon's sweep, its work rescued
  to a branch first and its cargo target kept warm. Never while a process names the slot. The line is ordered by request
  priority, and the lowest priority holder gives up first. The guards refuse a freed holder's cargo, edits and git writes in
  the checkout once it is handed on (docs/ffu-sandboxes.md, "While others wait, shorter limits, and never under a running build").
