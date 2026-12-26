- **No worker's folder is deleted while it holds work saved nowhere else, and each delete is in the log** (w11600, lothsahn).
  Removing a worker erased its temp folder with no look at the clones in it, `delete_sandbox` deleted a game sandbox with its
  uncommitted files, and a light folder's files outside a repository went unseen while `folderSaves` was off. Now a sandbox's
  unsaved work is committed and pushed first, the files git ignores are moved to `backups/sandbox-files`, and the delete is
  refused, naming what is left, when either fails or a look cannot run. A person can still say "delete slot5 and lose these
  files" (`lose_words`); an agent cannot on its own. `daemon.log` gets one `folder deleted:` line for each delete (path, whose,
  who asked, what was checked, last commit and the remote branch that holds it) and one `folder kept:` line for each reason a
  folder stays. The same for the main portal and a project's own. Docs: machines.md.
