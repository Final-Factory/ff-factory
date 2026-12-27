- **Voice dictation preserves drafts and spoken text on Done, silence stop, and errors** (w9009, ben & Cassidy:
  "the transcribing keeps transcribing and then when I hit done it disappears"; "if I stop talking after saying some
  stuff for a few seconds, then the voice chat stops and I lose the entire chat that I was entering").
  Fixed all paths that could discard spoken or live-transcribed text across chat composers and question cards:
  (1) local Whisper's 10 s VAD `nospeech` timer now finishes and keeps the transcript instead of calling `cancel()` when
  live passes have already transcribed words into the box;
  (2) an empty/blank final transcript falls back to the latest live transcript instead of wiping the box, and an
  in-flight partial pass that finishes after hitting Done still updates the box while waiting for the final pass;
  (3) while `Transcribing…`, clicking **Keep text**, clicking **X**, or pressing **Escape** commits and keeps the live
  text instead of wiping it, and sending mid-dictation cleanly stops dictation so late passes cannot overwrite the box;
  (4) browser `SpeechRecognition` handles automatic `onend` after silence and commits already-heard text on transient
  errors or pressing Escape, and portal auto-reloads wait until active dictation/transcription finishes.
