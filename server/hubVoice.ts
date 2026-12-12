// w8993: voice is the hub's, on every project's page. A project tab's mic and its voice settings call the hub's
// /api/voice (web/src/base.ts HUB_PATHS), never its cell's: a cell has no Whisper of its own (its config leaves
// voice.enabled off and its automatic install off, docs/multi-project.md §4.8), so it would answer "unavailable" and the
// mic would fall back to the browser's recognition. The hub's VoiceService picks BEAST's GPU Whisper, else its own.

/** The hub's voice routes: the status, warming, the install button, transcription and read-aloud. */
export const HUB_VOICE_ROUTE = /^\/api\/voice(\/(warm|install|transcribe|tts))?$/;

/**
 * Whether a signed-in person who holds no grant to the hub's own project (Final Factory) may still use its voice routes:
 * on the hub yes (they speak into their own project's tab), never on a cell (whose voice nobody's page calls).
 */
export const voiceOpenWithoutProject = (path: string, cellMode: boolean): boolean => !cellMode && HUB_VOICE_ROUTE.test(path);
