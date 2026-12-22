- **The ops worker makes a member's one-time sign-in link** (w8913): `fffctl user link ID [--hours N] --by ben` prints
  the set-password link of a member login (open once, 24 hours unless `--hours` says up to 168, replacing any earlier
  one), so it goes to the admin who asked, in their chat, and they send it on; no click on Settings > Projects & People.
  It refuses an owner's and the admin's login, and the log names the login, never the token. Ben, 2026-12-09: "give me
  the link yourself so i can send it to kyle, stop telling me to click in the UI for this stuff".
