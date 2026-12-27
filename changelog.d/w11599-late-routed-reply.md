
- **A project's late reply still reaches the All projects chat** (w11599, lothsahn). A first reply that took longer than 15
  minutes was lost: the chat was told "no reply yet" and the main portal stopped looking. It now says that once and keeps
  looking for 12 hours, also across a restart. A reply that names only a closed thread arrives once too. Needs a deploy of
  the main portal; the project's portal needs it as well to find a reply after a turn of more than 600 transcript lines.
  Docs: master-view.md.
