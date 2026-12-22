- In the All projects chat your message now shows the moment you send it, with what is happening to it ("Working out
  which project…", "Sending to Final Factory…", "Sent to Final Factory"), instead of appearing only after the router
  and the project had both answered (w8938). Measured with a router that takes 2.5 seconds: 2.7 seconds before your
  words showed, now on the next frame.
- An orchestrator's answer shows within about a second of being written, not at the next 4 second check: a project is
  read every second while its orchestrator works, and a row under the chat says which projects are working.
- Picking a project in "Which project is this for?" closes the panel at once; if the send fails the panel comes back
  with your message and the reason.
- Fixed: error notes never showed in the All projects view (a failed send said nothing). They were drawn in the
  project's page, which is hidden under the view.
