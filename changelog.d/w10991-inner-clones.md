- Clean-up (w10991): a repository without a remote is a test's leftover only when every commit in it is by a test's identity, not by its
  config or folder name alone: a prototype with a test e-mail in its config was deleted with commits nothing else had. Before a clone is
  deleted, git folders in all its folders, ignored ones (`target/`, `Library/`, `node_modules/`) included, are found and judged too. One git
  cannot read, a git stopped at its time limit and a search that reaches its limit keep the clone. The older rule that skips a
  test's repository by its folder's name now looks at its commits too.
