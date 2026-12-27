- **The check on FF Factory's own repository reads PowerShell commands by PowerShell's rules** (w11588, lothsahn). A worker
  on Windows was refused `cd V:\ffw\...\ffu; ff-pr merge 3675` and paths on `$env:TEMP`, since the w8934 check dropped the
  backslashes as Bash would and did not read the session's environment. It also refused a `gh api` read of
  `repos/Final-Factory/ffu/contents/$f`, whose owner and repository are written out. All three now resolve, a target it
  cannot read is still refused, and the refusal names the plain form that passes. PowerShell ways around the check
  (`$env:GH_REPO`, `$env:GIT_DIR`, a backtick inside or after a word) and `gh api -X PUT repos/$(...)/...` in either shell
  are now refused. Docs: github-authority.md.
