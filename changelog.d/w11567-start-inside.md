- **A light project's daemon can run in the main worker program** (w11567, step 4, off): `"childProgram": "main"` in a computer's
  `daemon.json`, or `childRuleModes.<project>.childProgram` for one project, starts it there in place of a process of its own. It keeps
  its own folder, logins and environment. After two starts that did not last, it gets a process of its own again until the next release.
- A daemon that ends for a newer one of its computer first writes what it still had to write (w11567).
