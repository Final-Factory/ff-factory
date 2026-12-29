- **A light project's own settings pass the door** (w11567): the clean-up, activity pause, usage, FFU slot count and CI memory settings a
  portal sends are kept in the project's own folder, so its portal may set them inside the main worker program too. They no longer log
  `inside the main daemon it would be refused`, and `FF_LINK_DOOR=computer` would not have left the project without its clean-up.
- The daemon's start line no longer says `agents run the pinned claude undefined`: the version is the Agent SDK's own.
