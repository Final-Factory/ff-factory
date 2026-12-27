// The global bars (.gbars: connection lost, a restart pending, a token warning) sit above the page in its layout, so one
// that comes or goes moves every button below it. When that fell between a tap's press and its release, the release landed
// beside the button and the browser made no click of it: the tap was lost (w11725: the phone's Menu did not open, a
// dictation's Done did not stop it). So while a finger or a mouse button is down the bars keep the height they had, and
// what changed in them gets its room once the click is out.

/** A touch's click comes after its pointerup, in a task of its own; a press that makes no click (a drag) ends here. */
const CLICK_AFTER_MS = 350;
/** No press is held longer than this: a pointerup the page never got (a native menu took it) must not hide a bar for good. */
const HOLD_MAX_MS = 10_000;

export function holdBarsWhilePressed() {
  let held: HTMLElement[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const release = () => {
    clearTimeout(timer);
    for (const el of held) el.style.height = el.style.display = el.style.overflow = '';
    held = [];
  };
  const releaseIn = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(release, ms);
  };

  const opts = { capture: true, passive: true };
  addEventListener(
    'pointerdown',
    () => {
      if (!held.length) {
        held = [...document.querySelectorAll<HTMLElement>('.gbars')];
        // Measured first, then set: one layout, not one per bar. `display`: an empty .gbars is `display: none`.
        const heights = held.map((el) => el.getBoundingClientRect().height);
        held.forEach((el, i) => Object.assign(el.style, { height: `${heights[i]}px`, display: 'flex', overflow: 'hidden' }));
      }
      releaseIn(HOLD_MAX_MS);
    },
    opts,
  );
  addEventListener('pointerup', () => held.length && releaseIn(CLICK_AFTER_MS), opts);
  // After the click's own handlers, which run in this task.
  addEventListener('click', () => held.length && releaseIn(0), opts);
  // The browser took the touch for a scroll, or the window lost the pointer: no click will come.
  addEventListener('pointercancel', release, opts);
  addEventListener('blur', (e) => e.target === window && release(), opts);
}
