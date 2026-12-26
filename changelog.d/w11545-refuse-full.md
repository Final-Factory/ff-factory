- **A computer cannot be assigned to a project with the "full" profile until its daemon can share its folders safely**
  (w11545): the main portal's daemon and the project's do not yet know each other's workers, so one's clean-up could delete
  the other's unsaved work or close an editor in use. The hub now refuses such an assignment for every caller, before
  anything is recorded or queued, and an assignment queued earlier waits. The daemon says it is ready with
  `fullProfileShared` in its hello; none does yet. Final Factory's cell is refused the "light" profile with the reason, where
  the hub used to record it and the computer then failed. At its start the hub logs the full-profile assignments on record.
