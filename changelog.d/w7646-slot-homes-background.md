- **Slot Claude homes are filled in the background, about 2.5 times fewer icacls a slot, four slots at a time** (w7646,
  lothsahn: "26 minutes? It shouldn't take THAT long"). On LothDesktop (2026-12-02, CPU at 100%) the slot step held the
  daemon off the portal and its tray for 26 minutes, and timed-out children left 79 copies in `tools-medium/slot-plugins`.
  The cause, measured on BEAST: one slot's labelling was 960 icacls processes, and a process start is nearly all of each
  call's 16-17 ms. Now the daemon connects and starts its tray first, then fills the homes 4 at a time without holding its
  event loop; a fresh stage is labelled with one icacls per folder (380 a slot); a child ended part way leaves
  `<slot>.stage`, which the next try resumes; one seed per slot at a time (`<slot>.lock`); and the daemon sweeps the stale
  copies, only inside its own `tools-medium/slot-plugins`. Measured on BEAST at 37-54% CPU: one slot 18.2 s to 8.3 s, eight
  slots 145 s to 27 s. Every OS (the labels are Windows only). Docs: `docs/worker-fence.md` "Filled in the background".
  Tests: `server/w7646SlotBackground.test.ts`, `server/transcriptLabels.test.ts`.
