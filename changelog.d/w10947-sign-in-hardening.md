- **Sign-in hardening (w10947). Everyone signs in once more after this deploy.** Four changes both owners approved:
  - Failed sign-ins are counted per login at one address too, a browser that signed in before is not held up by strangers
    failing on its login, and password checks queue instead of answering "Busy".
  - A one-time set-password link made by `fffctl user link` or by an orchestrator is never printed: it waits in the person's
    card on Settings > Projects & People ("Show the waiting link").
  - Over HTTPS the session and device cookies carry the `__Host-` prefix, so no other host of the tailnet domain can plant
    one. Approved devices stay approved.
  - `/api/health` names the exact commit only to signed-in people, the tailnet and the portal's own computer.
