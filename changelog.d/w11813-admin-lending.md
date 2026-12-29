- **The admin can set which projects another person's accounts go to, and how much each may use** (w11813). Settings → Vault has
  a "Whose accounts the projects may use" list for the admin, and `PUT /api/vault/lending` and `/api/vault/project-limits` take
  `person`. The owner is told in their chat, sees who changed it and when, and can change it again.
