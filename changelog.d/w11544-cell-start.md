- **An owner can have a project's stopped portal started from FF Factory** (w11544). The message that says a project is down
  and the server has stopped trying to start it now gives the words to use: "Start the <project> project's portal." The owner's orchestrator
  hands that to the ops worker, which may start that one project's portal once, within 15 minutes. Only its memory cap can
  change, and a start that fails puts it back; its data, settings, port and key stay. The worker watches it for 12 minutes and reports its memory, restarts and
  whether it answers. Needs a portal deploy.
