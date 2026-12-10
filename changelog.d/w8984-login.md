- **The login card no longer jumps, and says who to ask for a forgotten password** (w8984, from the w8938 walk). The
  error line keeps its room while empty, so "Wrong username or password." no longer pushes Sign in down, and a line
  under Sign in says to ask an admin for a new link (Portal settings' "Password link"). Tests: `e2e/login.spec.ts`.
