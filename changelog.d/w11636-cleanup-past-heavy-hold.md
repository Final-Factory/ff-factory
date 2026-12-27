- **A disk clean-up starts on a computer that takes no new heavy work** (w11636): `noNewHeavyWork` read a request about FFU slots as
  FFU build work even when it was marked as building nothing, so the job that would have freed the disk was refused. Now a request
  marked `disk_cleanup` for that computer, and agent work marked `ffu_build: false`, start there; work that builds is still
  refused, whatever its words say, and the refusal names these marks. ([docs/machines.md](docs/machines.md), "A computer's work settings")
