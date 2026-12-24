- **The voice tools keep Hugging Face's folder inside the install** (w9769, lothsahn: "Move FF Factory's remaining writes
  outside /Users/benryding/ffw into the install folder"). The portal's and each daemon's Whisper and Kokoro setup and workers
  set `HF_HOME=<voice tools>/hf-home`, where before huggingface_hub fell back to `~/.cache/huggingface`. The models already
  lived in `<voice tools>/models` and are not downloaded again. docs/worker-root.md 2.7 gains rows for each place outside the
  root that w9767 measured on m5: Hugging Face (fixed); Codex and firefly2 (not FF Factory's); the `~/.config/finalfactory`
  slot pointers and the Discord bot's config (exceptions); the person's `~/.claude` (no FF Factory transcript made there
  since 2026-11-23 on m3; later times are the secret scrubber's in-place masking); and `~/.cache/uv`, `gh` and
  `watch_video` (written by runs outside FF Factory). Tests: `outsideWrites.test.ts` (the voice env, no Codex launch, the
  inventory's rows).
