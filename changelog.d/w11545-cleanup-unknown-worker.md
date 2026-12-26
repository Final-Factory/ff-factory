- **A computer's clean-up keeps what it cannot judge (w11545).** After Final Factory moved to its own portal, the main portal no longer
  knew its workers, and the clean-up took them for finished and deleted their temp folders. Now a temp folder, FFU build slot or light
  folder of a worker the portal does not know, or whose requests are partly in another portal, is kept by every rule, the low-space
  passes included. `staleOutput` on dry-run now keeps every worker's temp folder. And a finished worker's clone with uncommitted or
  untracked files, or one git cannot read, stays and is listed; until now only commits and stashes kept it.
  Programs such a worker left running are left alone as well. At each connection a computer's log says that the rule is in force and
  which temp folders it keeps; the portal's log says the light sweep's mode.
The same now holds for an agent that still runs on a computer whose portal does not list it: it is left running, its folder, sandbox and FFU slot stay its own. After the split, the main portal's age rules also keep the attachments, chat pictures and review pictures that may belong to what moved.
An agent the portal removed while its computer was offline is stopped when that computer connects again: the portal remembers whom it removed.
