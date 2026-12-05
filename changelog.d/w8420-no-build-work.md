- **LothLaptop takes no build or test work** (w8420, lothsahn's standing rule: "LothLaptop takes no build or test work. It
  shuts off (overheats) when our work runs on it"). `server/machines.ts` `NO_BUILD_WORK` names it, in code. The portal
  places no game-repo work, no FFU work (ffu build slot), no timed or bench run, no pair or player run, no player build,
  no Live view and no window work there, offers no ffu move to it, and refuses a start pinned there for such work;
  read-only agent work still goes there. Docs: machines.md ("A computer that takes no build or test work"). Tests:
  `server/w8420NoBuildWork.test.ts`.
