- **`fffctl user add` and `fffctl user probe --like`** (w8913). The ops worker can add a person's login to projects other
  than Final Factory without a click from Ben (`user add ID --projects IDS [--name NAME] --by ben`): a member of each,
  with a random password nobody keeps. The person signs in first from the one-time link the admin makes on Settings >
  Projects & People. `user probe --like LOGIN` checks a throwaway login holding exactly what LOGIN holds, since a
  person's own login is never signed in by a probe.
