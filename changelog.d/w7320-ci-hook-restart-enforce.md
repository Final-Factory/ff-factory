- **The macOS/Linux ci-park hook restart is on by default** (w7320, for lothsahn). After biscuit logged the warn-only line
  for ffu-biscuit as expected, `daemon.json` `ciHookRestart` unset now means `enforce`: an idle listener that started before
  its `.env` named the hook is restarted once. `warn` or an unknown value only logs; `off` turns it off; an unreadable
  daemon.json still means warn.
