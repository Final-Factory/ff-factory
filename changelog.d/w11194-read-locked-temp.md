- **The clean-up can look into locked temp folders** (lothsahn's w11194): a temp folder left by an old test run that its own account
  may not list held back every clone on the computer, since a clone in it might borrow another's git objects. The daemon now adds
  the right to read it, for its own account alone and only for temp folders truly inside the install folder, and looks for clones in it.
