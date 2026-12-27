- **The Account pool is one setting for all projects** (w11736, lothsahn). A person's choice of whose accounts their work runs on
  was kept per project, so a change on the main portal could leave a project on the old accounts. Now the main portal keeps
  it: a change on any Settings page, or with `set_pool` in any project, changes it everywhere, and each page and
  `account_settings` say who set it, when and where. With the main portal out of reach a change in a project fails and says so.
  A person other than lothsahn whose project had another value keeps it there until they choose on their Settings page.
