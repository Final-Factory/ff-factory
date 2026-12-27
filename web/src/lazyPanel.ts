// Panels in chunks of their own that still open at once (w10824). A bare React.lazy pays for the chunk on the first click and
// shows its fallback for a frame or more even when the chunk is already here; measured, that made the first open of the
// Dispatcher and of Settings 70-100 ms slower. So the panels a click away are fetched once the page is idle (warmPanels), and a
// panel whose code is here renders directly.
import { createElement, lazy, useState, type ComponentType } from 'react';

const warm: (() => Promise<unknown>)[] = [];

/** A panel loaded on demand; render it inside a Suspense. `warmed` fetches it once the page is idle. */
export function lazyPanel<P extends object>(load: () => Promise<ComponentType<P>>, warmed = false): ComponentType<P> {
  let ready: ComponentType<P> | undefined;
  const get = () =>
    load().then((c) => {
      ready = c;
      return { default: c };
    });
  const Lazy = lazy(get) as unknown as ComponentType<P>;
  if (warmed) warm.push(get);
  return function LazyPanel(props: P) {
    // Chosen once per mount: a change of component type would mount the panel again and lose its state.
    const [Panel] = useState<ComponentType<P>>(() => ready ?? Lazy);
    return createElement(Panel, props);
  };
}

/** Fetch the warmed panels one at a time, each when the page is idle. A failed fetch is left to the click that needs it. */
export function warmPanels(): void {
  // Safari has no requestIdleCallback.
  const idle = (run: () => void) => (window.requestIdleCallback ? window.requestIdleCallback(run, { timeout: 2000 }) : setTimeout(run, 200));
  const next = () => {
    const get = warm.shift();
    if (get) idle(() => void get().catch(() => {}).then(next));
  };
  if (document.readyState === 'complete') next();
  else window.addEventListener('load', next, { once: true });
}
