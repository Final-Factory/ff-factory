- **LothLaptop takes no build or test work** (w8420, lothsahn's standing rule: "LothLaptop takes no build or test work. It
  shuts off (overheats) when our work runs on it"). `server/machines.ts` `NO_BUILD_WORK` names it, in code. The portal
  places no game-repo work, no FFU work (ffu build slot), no timed or bench run, no pair or player run, no player build,
  no Live view and no window work there, offers no ffu move to it, and refuses a start pinned there for such work, a pair
  leg there, a message_agent or decide_work link handing a worker there such a request, and any move there. Placement
  never picks it, agent work included; read-only agent work goes there only when started there by name, and a worker
  there is told to work only by reading. The room-now lines (the ledger ping, a queue refusal) never offer it, and
  ffu_runner_adopt refuses it. A worker there starts no Unity editor or Live view, an extra agent with no request is
  refused there, a queue whose needs name only it is refused for build work, and the exclusion audit keeps it out. Docs: machines.md ("A computer that
  takes no build or test work"). Tests: `server/w8420NoBuildWork.test.ts`, `server/w8420NoBuildWorkTools.test.ts`.
  A worker already there with build or test work (game work, or agent work that is FFU, timed, a player build, Live view or a window: `buildWorkOf`) is neither resumed nor placed again there: `PlaceAgain.answer` gives its message a wait for room ("no sandbox on lothlaptop for FFU work: ..."), so the room move takes it to another computer; a worker whose open requests only read resumes there. An urgent resume there frees nobody's sandbox there, and a worker in a light folder there (no branch known) is moved rather than kept for its branch. A pin of build work to it (`decide_work pin`, or a request's constraints) is refused or dropped (`machinePinOf`); read-only work may be pinned there. A timed run queued for it before the rule fails at dispatch with a note, and is never sent.
