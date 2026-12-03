- **FF1 reference stills go to any free game sandbox on an unlocked screen, batched** (w7865, lothsahn: FF1 reference
  stills should "stop queueing for hours behind LothDesktop's game sandboxes"). The dispatcher and every orchestrator now
  brief FF1 stills (FF1 at High for an FFU port, a UI retake, a before/after) to the game repo's
  `scripts/stills/ff1_stills.py`: its still library first, else one batch from a cached master player with no Unity
  editor. They never pin such a request to one computer for its screen or its player cache (w7836 was pinned to
  lothdesktop and waited 2 h 54 min for a sandbox there, measured from its ledger log), and still requests waiting at the
  same time go to one worker as one batch. Only offscreen prefab renders (`FF1ReferenceStills.RenderBatch`) keep the
  editor. Rule: `FF1_STILLS_RULE` in server/agents.ts. Test: `project.test.ts`.
