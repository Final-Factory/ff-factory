- **The portal keeps off a Google account's last 20% of weekly Gemini** (w9491; ben: "make sure that this portal cannot use
  more than 80% of my weekly google usage so i have 20% for my personal use"): once an Antigravity sign-in's weekly Gemini
  meter reaches config `agyCap.weeklyPercent` (default 80, set with set_app_config), every agy start refuses it until the
  weekly reset; orchestrators, the dispatcher and Auto workers run on Claude meanwhile, and a worker on Gemini moves to
  Claude before its next turn with a hand-off. A meter not read for 60 minutes counts as over. The All projects chat hears
  when the cap engages and lifts, system_status shows it, and `fffctl agy-cap` checks it (docs/agy-runtime.md "The weekly cap").
