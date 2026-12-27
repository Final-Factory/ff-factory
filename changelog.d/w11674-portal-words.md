- **A project's portal takes a person's words from All projects for a computer's settings** (w11674). `add_machine` refused
  lothsahn's "Let m3 go down to 10gb.", written in All projects, although its refusal said that quoted words pass: a project
  searched only its own chats. `route_to_project` now checks `person_words` against the person's own messages of the last 72
  hours, in any turn, and signs them with the time they were written; the project then lets `add_machine` change limits, disk
  guards and `steady_ffu` of a computer those words name, for a request whose `words` quote them. Every other tool that needs a person's ask is unchanged.
- **Quoted words that do not count are answered with the reason** (w11674): `update_work` and `request_work` used to record
  the request as not the person's ask without telling the caller.
