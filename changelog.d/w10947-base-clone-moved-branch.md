- **`fffctl base-clone check` no longer takes merged commits for unsaved ones** (w10947): when a branch moved on at GitHub
  after the clone's last fetch, its older merges were listed as only here and the removal was refused. The check now
  compares with GitHub's newer branch tips, in a throwaway folder; the clone itself stays untouched.
