- **The clean-up can delete locked temp folders, and the installer no longer makes them** (lothsahn's w11194): the elevated Windows
  installer rewrote the owner of every folder with `icacls /setowner`, after which Windows ignores the entry that lets a private temp
  folder's owner in, so the daemon could not delete it. The installer now writes owner and access list together. For the old ones, a
  removal the clean-up already decided on gives this account full rights on what is locked in it, only in our own temp folders inside
  the install folder and never where a lock was set on purpose, and tries once more.
  What is locked on purpose inside such a folder survives, and a refused removal now says so within seconds instead of minutes.
