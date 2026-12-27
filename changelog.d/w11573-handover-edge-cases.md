- **Ten rare cases of a computer shared by two portals are tested and fixed** (w11573, lothsahn; left out of #2827). While a
  project is being disconnected its page names the workers it waits for, and an admin can end them ("End them now") when the
  project's portal is gone; no file is deleted. The light folders a disconnected project left are listed as "Left by ..." and
  an admin can delete one, never with unsaved work in it. FFU slots its workers held are freed. A reused process number, a clock set
  back or a damaged `sandboxes.json` no longer holds up or spoils the hand-over; on Windows a second copy of the main daemon
  ends itself with a project connected too. The portal is told when a computer cannot read its project list, and an update to a
  daemon from before #2827 is refused while a project is connected. Docs: two-portals-first-connection.md, "The rare cases".
