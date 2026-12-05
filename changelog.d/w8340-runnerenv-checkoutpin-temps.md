- **The daemon's state and pin writers no longer make a file through a link planted at a guessable temp name** (w8340,
  lothsahn; a follow-up of w8312). Two of the folders involved can be written by a worker or a CI job: `<worker root>/tmp`
  is a worker folder, and so is a sandbox's git folder.
  - runnerEnv's state file (`tmp/runner-env.json`) was written with a plain `w` to a fixed `.tmp` name. That follows a link
    on every OS. It is now made under a random name (`wx`) and renamed in, after a check that `tmp` is a real folder under
    the worker root.
  - runnerEnv's kept originals (`tmp/runner-env/<name>.orig`): the folder is checked the same way, so a junction there takes
    no copy elsewhere. A plist is read as a regular file and kept like a `.env`'s text (a hard link from a random temp), no
    longer copied by path to a name where a dangling link would be followed.
  - checkoutPin's `writeBeside` (the foreign-files list in a sandbox's git folder) and the checkout-pin file used a pid and
    the time as the temp name. They now use `writeFresh`, which picks 24 random hex characters and removes only a temp it
    made.
