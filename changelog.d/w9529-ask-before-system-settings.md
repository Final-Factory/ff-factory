- **Docs: a machine's OS settings change only on its owner's explicit OK** (w9529; lothsahn, 2026-12-17: "Please don't
  change system settings without asking."): `docs/worker-install.md` now says so beside the installer rules, installer and
  update steps included, after #2292 set WER registry values, moved the live kernel dump folder and added a scheduled task
  on LothDesktop without asking. FF Factory's own files in its install folder are not system settings. Docs only.
