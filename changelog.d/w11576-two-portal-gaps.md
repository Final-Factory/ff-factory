- **Two portals on one computer no longer clean up after each other in three rare cases (w11576).** A project's daemon keeps
  its timed runs' builds, pieces and results in its own folder, so neither daemon writes over or trims the other's. A Unity
  editor stays when any sandbox on the computer needs it, whichever daemon made the sandbox, and no editor is removed while the
  other daemon's sandboxes are not known. The log folder of a worker this computer's portal does not know stays when the
  worker's program ends.
