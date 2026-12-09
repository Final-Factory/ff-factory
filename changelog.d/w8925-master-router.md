- **The hub can tell which of a person's projects a message is for, `POST /api/master/route`** (w8925, the master view
  across projects, docs/master-view.md §3): a message that names a project (`@lens-scout`, "in Lens Scout") or a person
  with one project needs no model; otherwise one tool-less Haiku turn on the person's own vault pool reads their projects'
  names and recent request titles and answers the projects and whether it is sure (not sure: the view asks with buttons).
  The projects are the caller's own grants, never the body's, and an id the model makes up is dropped. 20 calls a minute
  per person. Hub only (a cell answers 404). Needs a portal deploy; the view that calls it lands next.
