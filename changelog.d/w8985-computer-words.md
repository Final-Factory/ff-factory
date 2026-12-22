- **One set of words for a computer's Unity editor, its sandboxes and its name** (w8985, from the w8938 review of a
  computer's page). The sidebar, the Overview and a computer's page now say the same thing about an editor: "Unity
  running", "Unity starting", "Unity crashed" or "Unity stopping", and nothing when it is off (the hover still says "Unity
  off"). A sandbox with agents is "taken", not "in use", beside "Idle". A card says "1 of 3 sandboxes taken · 1 of 2
  editors" ("8 sandboxes taken, limit 5" when over its limit), and an offline computer's card says "offline" once. A computer is named by its name (LothDesktop), never by
  its label, which can read "Unused": in search, the standing-agent form and list, a transcript's place and a computer's
  state. What a person reads says "computer", not "machine".
- **A computer's page shows what the computer is and can make a sandbox there**: its OS, CPU, RAM, GPU and disk with
  the sidebar's meters; a "Sandboxes" heading even when it has none; a New sandbox button beside "room for N more"
  (`POST /api/sandboxes` takes an optional `machine`, checked by the same `createSandbox` as before). Its rows end in a
  chevron, its agent rows line up under their sandbox's name, the line under a sandbox no longer repeats the titles of
  the agents listed below it, every agent row has its owner's column, and the header drops the main clone's bare branch
  name (it is in Details). A sandbox's page shows "New agent" once, and on a phone the Overview's switch keeps the page's
  margin.
