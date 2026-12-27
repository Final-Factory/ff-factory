import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useStore } from '../store';
import { dismissToast, getToasts, subscribeToasts } from '../toasts';
import { Icon } from './ui';

/** Up to this width the pages are one pane and toasts show at the top (styles.css `.toasts`). */
const PHONE = '(max-width: 899px)';
/** The bars a person steers with, at the top of a phone's page. */
const BARS = '.project-tabs, .master-switch, .gbars, .orch-head, .page-head, .sb-head, .wp-head, .ph, .tab-row';
/** A bar further than this below the last one is part of the page's content (a header's padding fits between). */
const BAR_GAP = 24;
const PLACE_EVERY_MS = 250;

const shown = (selector: string) =>
  [...document.querySelectorAll(selector)].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);

/** Clear of the menus and the message box: under a phone page's bars, and on a desktop at the foot, over a message box there. */
function place(el: HTMLElement) {
  if (matchMedia(PHONE).matches) {
    let edge = 0;
    for (const r of shown(BARS).sort((a, b) => a.top - b.top)) if (r.top <= edge + BAR_GAP) edge = Math.max(edge, r.bottom);
    el.style.bottom = '';
    el.style.top = edge ? `${edge + 8}px` : '';
    return;
  }
  const { left, right, height } = el.getBoundingClientRect();
  const under = shown('.composer').filter((r) => r.left < right && r.right > left && r.bottom > innerHeight - height - 32);
  el.style.top = '';
  el.style.bottom = under.length ? `${innerHeight - Math.min(...under.map((r) => r.top)) + 8}px` : '';
}

/** One for the whole page, over whatever it shows (App.tsx). */
export function Toasts() {
  const toasts = useSyncExternalStore(subscribeToasts, getToasts);
  const drawer = useStore((s) => s.drawer);
  const ref = useRef<HTMLDivElement>(null);
  // The page under an error that stays moves on: another view's bars, a message box that grows.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !toasts.length) return;
    const put = () => place(el);
    put();
    const timer = setInterval(put, PLACE_EVERY_MS);
    // Another page is drawn by the next frame: placed in it, not over its header until the timer.
    const turned = () => requestAnimationFrame(put);
    addEventListener('resize', put);
    addEventListener('hashchange', turned);
    return () => {
      clearInterval(timer);
      removeEventListener('resize', put);
      removeEventListener('hashchange', turned);
      el.style.top = el.style.bottom = '';
    };
  }, [toasts]);
  return (
    <div ref={ref} className={`toasts${drawer ? ' under-drawer' : ''}`} aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.tone}`}>
          <span className="toast-text">{t.text}</span>
          {t.tone !== 'info' && (
            <button type="button" className="btn btn-ghost toast-x" aria-label="Dismiss" title="Dismiss" onClick={() => dismissToast(t.id)}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
