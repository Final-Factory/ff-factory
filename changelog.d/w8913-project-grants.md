- **Projects and people: per-project grants, an admin, and the People page** (w8913, ben: "I can add Scott to the
  Wingman but not to Final Factory ... But I'm on all of them because this is my portal"). Stage S1 of
  docs/multi-project.md. A login now holds the projects it may enter, each with a role; the portal's admin holds every
  project and manages logins and grants on Settings > Projects & People (a new person gets a one-time set-password link)
  or with `node server/user.ts <login> --admin | --projects "id=role,..."`. A login without the Final Factory grant gets
  403 on every Final Factory route and socket, appears in no Final Factory list, notice or orchestrator, and its page
  lists its own projects. Such logins live in `data/people.json`, which older code never reads, so a rollback locks them
  out rather than letting them in; every existing login keeps exactly what it had (its grants are written out once at
  start). Owners see and decide only their own project's browsers. `fffctl user list` names each login's projects.
  Docs: identity.md, multi-project.md. Tests: `projectGrants.test.ts`.
