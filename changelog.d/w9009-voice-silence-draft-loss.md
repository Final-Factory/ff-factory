- **Voice dictation preserves drafts and spoken text on silence stop and errors** (w9009, ben: "if I stop talking after
  saying some stuff for a few seconds, then the voice chat stops and I lose the entire chat that I was entering").
  Fixed three paths that could discard spoken or live-transcribed text in chat composers and question cards:
  (1) local Whisper's 10 s VAD `nospeech` timer now finishes and keeps the transcript instead of calling `cancel()` when
  live passes have already transcribed words into the box;
  (2) an empty/blank final transcript falls back to the latest live transcript instead of wiping the box;
  (3) browser `SpeechRecognition` now handles automatic `onend` after silence and commits already-heard text on
  transient errors or pressing Escape on an error bar.
