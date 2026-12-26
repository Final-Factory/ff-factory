- **The main portal's own reports can come back from Final Factory's portal** (w11551, lothsahn). The split read a report's
  request from a file no report has, so all 458 went to Final Factory's portal and the main one listed none. The split now
  reads `report.json`, with a test on reports the real store filed. New: `fffctl migrate-h4 check-reports` counts what would
  come back; `restore-reports --by <login>` copies it while both portals run, never over a report filed since. A later
  rollback counts a restored report and the cell's copy as one. Runbook: docs/multi-project.md.
