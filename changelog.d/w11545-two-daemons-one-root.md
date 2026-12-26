- **A computer can work for the main portal and for Final Factory's portal at once** (w11545). The two daemons share one worker folder,
  and each now tells the other which workers, sandboxes and build slots are in use; only the main one cleans the disk. Game sandboxes
  change hands only when nobody works in one. Disconnecting such a computer waits until the project's workers there have finished, and
  only then takes its credential away.
