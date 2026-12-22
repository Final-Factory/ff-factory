- **Local Whisper works on every project tab** (w8993, ben: "fix the local whisper problem too asap"). A project tab's
  mic and voice settings called its cell's `/p/<id>/api/voice`, and a cell has voice off, so the sheet said "unavailable
  (turned off in config.json (voice.enabled))" and dictation fell back to the browser's recognition. Voice is now the
  hub's on every tab (`HUB_PATHS` in web/src/base.ts): BEAST's GPU Whisper, else the hub's own. Anyone signed in may use
  it without a Final Factory grant (server/hubVoice.ts). No cell needs a voice setting.
