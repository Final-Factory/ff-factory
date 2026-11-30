- **An ffu slot stays with a session stopped on a check-in or an FF Factory update, and a take never resets a dirty tree**
  (w7295, lothsahn). On biscuit, 2026-11-30, the daemon's sweep freed slot3 from w7254's session during its 90 min wake_me
  (stopped, unused past 30 min); it resumed on the new code, wrote docs in the released checkout, and its own `take` moved
  them to a rescue branch and reset the tree to origin/main. Now a holder the portal says is on an open, Working request and
  resumable keeps its slot however long it is stopped; the session a sweep freed gets its slot back as it left it; and a take
  saves any uncommitted or untracked change as a WIP commit on a pushed rescue branch before a reset, or refuses.
  Docs: ffu-sandboxes.md. Tests: `ffuSlots.test.ts` (w7295).
