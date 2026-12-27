/**
 * The page's toasts (components/Toasts.tsx). They belong to the page, not to the project it shows: a project's state is
 * kept as it was left while another tab is up (store.ts keepLive), and a toast kept with it came back with no timer left
 * to take it off, for good (w11644).
 */
export interface Toast {
  id: number;
  text: string;
  /** `info` says what was done, and goes by itself. `error`, and `warn` (done, with something left to do), stay until dismissed. */
  tone: 'error' | 'warn' | 'info';
  /** When an `info` goes, by the wall clock. */
  until?: number;
}

/** How long a confirmation shows (lothsahn, w11644: "Please make it disappear after 3 seconds"). */
export const TOAST_MS = 3000;

let toasts: readonly Toast[] = [];
let seq = 0;
const listeners = new Set<() => void>();

function put(next: readonly Toast[]) {
  if (next.length === toasts.length && next.every((t, i) => t === toasts[i])) return;
  toasts = next;
  for (const l of listeners) l();
}

export const getToasts = () => toasts;

export function subscribeToasts(l: () => void) {
  listeners.add(l);
  return () => void listeners.delete(l);
}

/** Shows a toast. The same words again replace the one that is up, so errors that stay never pile up as copies. */
export function toast(text: string, tone: Toast['tone'] = 'info') {
  const id = ++seq;
  const up = toasts.filter((t) => t.text !== text || t.tone !== tone);
  if (tone !== 'info') return put([...up, { id, text, tone }]);
  put([...up, { id, text, tone, until: Date.now() + TOAST_MS }]);
  setTimeout(() => dismissToast(id), TOAST_MS);
}

export function dismissToast(id: number) {
  put(toasts.filter((t) => t.id !== id));
}

export function clearToasts() {
  put([]);
}

/** Takes off what is past its time: a browser holds a background tab's timers back, or stops them. */
export function dropExpired(now = Date.now()) {
  put(toasts.filter((t) => t.until === undefined || t.until > now));
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => dropExpired());
  addEventListener('pageshow', () => dropExpired());
}
