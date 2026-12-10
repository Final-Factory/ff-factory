- **Portal settings live over All projects** (w8937, Ben: "Final Factory is just one of the projects that we can work
  on"). *Settings* at the end of the project tab bar opens Portal settings: the token vault (with Claude lending), Projects
  & People (admin only) and Devices. A project tab's own Settings keeps notifications, voice, the Claude pool and default
  models, and on a cell's page that cell's own vault; it links to Portal settings instead of repeating them. The admin and
  the hub project's owners see it (`/api/projects` `portal`), with the tab bar and All projects even at one project;
  members see none of it. No route changed: the vault answers at `/api/vault*` as before. The first step of making the hub
  the portal rather than the Final Factory project (docs/multi-project.md §8.1, steps H2 to H4). Tests:
  `e2e/masterSettings.spec.ts`, `server/webBase.test.ts`.
