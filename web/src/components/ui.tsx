import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { SessionInfo } from '../../../shared/types';
import { modelGlance } from '../../../shared/models';
import type { Tone } from '../util';
import { copyText } from '../util';

export function Dot({ tone, pulse, title }: { tone: Tone; pulse?: boolean; title?: string }) {
  return <span className={`dot dot-${tone}${pulse ? ' dot-pulse' : ''}`} title={title} aria-label={title} />;
}

export function Chip({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`chip chip-${tone}`} title={title}>
      <Dot tone={tone} pulse={tone === 'blue'} />
      {children}
    </span>
  );
}

/** A chip that is a switch (w903): click it to flip the setting it shows; `title` says what it toggles. */
export function ToggleChip({ tone, children, title, onClick, disabled, testId }: { tone: Tone; children: ReactNode; title: string; onClick: () => void; disabled?: boolean; testId?: string }) {
  return (
    <button type="button" className={`chip chip-${tone} chip-toggle`} title={title} aria-label={title} onClick={onClick} disabled={disabled} data-testid={testId}>
      <Dot tone={tone} />
      {children}
    </button>
  );
}

export type IconName =
  | 'menu' | 'plus' | 'send' | 'stop' | 'trash' | 'copy' | 'check' | 'x' | 'chevron' | 'back'
  | 'expand' | 'play' | 'power' | 'log' | 'refresh' | 'bell' | 'chat' | 'branch' | 'folder' | 'bot' | 'logout'
  | 'clock' | 'pause' | 'edit' | 'wallet' | 'image' | 'download' | 'paperclip' | 'bellOff' | 'search' | 'mic' | 'wave' | 'more'
  | 'pulse' | 'alert' | 'inbox' | 'info' | 'tools' | 'arrowDown' | 'bulb' | 'settings' | 'monitor' | 'file' | 'camera' | 'reply' | 'smile' | 'external';

const PATHS: Record<IconName, ReactNode> = {
  pulse: <path d="M3 12h4l2.5-6 4 12 2.5-6H21" />,
  reply: <path d="M10 7L4.5 12 10 17M5 12h9a5.5 5.5 0 0 1 5.5 5.5V19" />,
  smile: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M8.7 14.2c.8 1.1 2 1.8 3.3 1.8s2.5-.7 3.3-1.8M9.3 9.8h.01M14.7 9.8h.01" />
    </>
  ),
  alert: (
    <>
      <path d="M12 4.5l8.5 15h-17z" />
      <path d="M12 10v4.5M12 17.2h.01" />
    </>
  ),
  inbox: (
    <>
      <path d="M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
      <path d="M4 13h4.5l1 2h5l1-2H20" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
  tools: <path d="M14.7 6.3a4 4 0 0 0-5.4 5.1L4.5 16.2a1.8 1.8 0 0 0 2.5 2.5l4.8-4.8a4 4 0 0 0 5.1-5.4l-2.4 2.4-2.1-.4-.4-2.1z" />,
  arrowDown: <path d="M12 5v14M6.5 13.5L12 19l5.5-5.5" />,
  external: <path d="M14 4h6v6M10 14L20 4M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />,
  bulb: <path d="M9.5 18h5M10.5 21h3M12 3.5a5.5 5.5 0 0 0-3.3 9.9c.6.5.9 1.1.9 1.9V16h4.8v-.7c0-.8.3-1.4.9-1.9A5.5 5.5 0 0 0 12 3.5z" />,
  settings: (
    <>
      {/* w8986: a gear (Lucide's "settings", ISC); the rays read as a sun, a light/dark switch (w8938). */}
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  monitor: (
    <>
      <rect x="3.5" y="5" width="17" height="11" rx="1.5" />
      <path d="M9 20h6M12 16v4" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4.5l3 2" />
    </>
  ),
  pause: <path d="M9 6v12M15 6v12" />,
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none" />
    </>
  ),
  wave: <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />,
  mic: (
    <>
      <rect x="9" y="3.5" width="6" height="11" rx="3" />
      <path d="M6 11.5a6 6 0 0 0 12 0M12 17.5V21M9 21h6" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.5-4.5" />
    </>
  ),
  image: (
    <>
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M5 17l5-5 4 4 2-2 3 3" />
    </>
  ),
  download: <path d="M12 4v11M7 10l5 5 5-5M5 19h14" />,
  camera: (
    <>
      <path d="M4 8h3l2-2.5h6L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
      <circle cx="12" cy="13" r="3.5" />
    </>
  ),
  paperclip: <path d="M8 12.5l5.5-5.5a3 3 0 0 1 4.2 4.2l-7 7a5 5 0 0 1-7-7L10 5" />,
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
  edit: <path d="M5 19h4L19 9l-4-4L5 15zM13.5 6.5l4 4" />,
  wallet: <path d="M5 7h13a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zM4 10h15M15.5 14h.01" />,
  logout: <path d="M14 5h4a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-4M10 8l-4 4 4 4M6 12h10" />,
  plus: <path d="M12 5v14M5 12h14" />,
  send: <path d="M5 12h13M13 6l6 6-6 6" />,
  stop: <rect x="7" y="7" width="10" height="10" rx="1.5" />,
  trash: <path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" />,
  copy: (
    <>
      <rect x="9" y="9" width="10" height="10" rx="2" />
      <path d="M15 9V6a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h3" />
    </>
  ),
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  back: <path d="M15 6l-6 6 6 6" />,
  expand: <path d="M14 5h5v5M10 19H5v-5M19 5l-6 6M5 19l6-6" />,
  play: <path d="M8 5.5v13l11-6.5z" />,
  power: <path d="M12 4v8M7.5 7a7 7 0 1 0 9 0" />,
  log: <path d="M5 6h14M5 10h14M5 14h9M5 18h6" />,
  refresh: <path d="M19 8a7.5 7.5 0 1 0 .5 6M19 4v4h-4" />,
  bell: <path d="M7 16V11a5 5 0 0 1 10 0v5l1.5 2h-13zM10 20h4" />,
  bellOff: <path d="M7 16V11a5 5 0 0 1 8-4M17 11v5l1.5 2h-13M10 20h4M4 4l16 16" />,
  chat: <path d="M5 6h14v10H10l-4 3v-3H5z" />,
  branch: (
    <>
      <circle cx="7" cy="6" r="2" />
      <circle cx="7" cy="18" r="2" />
      <circle cx="17" cy="8" r="2" />
      <path d="M7 8v8M17 10c0 4-10 2-10 6" />
    </>
  ),
  folder: <path d="M4 7a1 1 0 0 1 1-1h4l2 2h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />,
  bot: (
    <>
      <rect x="5" y="8" width="14" height="10" rx="3" />
      <path d="M12 8V5M9.5 13h.01M14.5 13h.01" />
    </>
  ),
};

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {PATHS[name]}
    </svg>
  );
}

/** Copy some text; `getText` reads it at click time (a code block's rendered text). */
export function CopyButton({ text, getText, label, className = '' }: { text?: string; getText?: () => string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={`btn btn-ghost btn-icon btn-xs ${className}`}
      title={done ? 'Copied' : (label ?? 'Copy')}
      aria-label={label ?? 'Copy'}
      onClick={async (e) => {
        e.stopPropagation();
        if (await copyText(getText ? getText() : (text ?? ''))) {
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        }
      }}
    >
      <Icon name={done ? 'check' : 'copy'} size={14} />
    </button>
  );
}

/** A button that opens a small menu under it; it closes on a pick, a click outside or Escape. */
export function Menu({ label, icon = 'more', className = '', children }: { label: string; icon?: IconName; className?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className={`menu ${className}`} ref={ref}>
      <button type="button" className={`btn btn-ghost btn-icon menu-btn${open ? ' active' : ''}`} title={label} aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={icon} />
      </button>
      {open && (
        <div className="menu-pop" role="menu">
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

/** A state in words with its dot: "● Working". */
export function StateText({ tone, label, pulse, className = '' }: { tone: Tone; label: ReactNode; pulse?: boolean; className?: string }) {
  return (
    <span className={`state tone-${tone} ${className}`}>
      <Dot tone={tone} pulse={pulse} />
      {label}
    </span>
  );
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Callers pass a fresh onClose on every render (each server state push): read it through a ref, so
  // the first field is focused once when the modal opens, not again under the user's caret.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close.current();
    window.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector<HTMLElement>('input, textarea, select, button.btn-primary');
    first?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' modal-wide' : ''}`} ref={ref} role="dialog" aria-modal>
        <header className="modal-head">
          <h2>{title}</h2>
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-foot">{footer}</footer>}
      </div>
    </div>
  );
}

export function Confirm({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<unknown> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
              } finally {
                setBusy(false);
                onClose();
              }
            }}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="confirm-body">{body}</div>
    </Modal>
  );
}

/**
 * The model a conversation runs on, for its header (w1358): "Opus 5.5", the full id on hover. The model its last reply came
 * from; before a first reply, the configured one, marked. Nothing when neither is known. Styled as the header's quiet chips
 * (`hb-on`, as "Context 81k" is), so no header moves.
 */
export function ModelChip({ session, className = '', who }: { session: Pick<SessionInfo, 'activeModel' | 'model'>; className?: string; who?: string }) {
  const g = modelGlance(session);
  if (!g) return null;
  const of = who ? `${who}: ` : '';
  return (
    <span
      className={`hb-on model-chip${g.configured ? ' model-chip-configured' : ''} ${className}`.trim()}
      title={g.configured ? `${of}${g.id}: the model it was started with; no reply yet` : `${of}${g.id}: the model of its last reply`}
      data-testid="active-model"
      data-source={g.configured ? 'configured' : 'reply'}
    >
      {/* w8984: one name for a model on every page; the hover says when it is the configured one, before a first reply. */}
      {g.name}
    </span>
  );
}

/**
 * A row of tabs that may be wider than its pane (w6907: the Dispatcher's, beside the chat on a 1440 px desktop and on a
 * phone). It scrolls sideways; the end that has more fades out (as `.wc-chips` does) and shows an arrow that scrolls a
 * pane's width that way, so no tab is cut off unseen. The selected tab is scrolled clear of the fades (w8938: one that
 * was only "in view" could stand half under a fade). A row narrower than 720 px sets its tabs closer and drops a label's
 * `.tab-tail` ("Waiting<span> on input</span>") from sight, not from the tab's name (styles.css .tab-row).
 */
export function TabRow({ children, selected }: { children: ReactNode; selected?: string }) {
  const ref = useRef<HTMLElement>(null);
  // start/end: tabs hidden that way; picked: the selected tab is one of them (its arrow is drawn bright).
  const [more, setMore] = useState({ start: false, end: false, picked: 0 as -1 | 0 | 1 });
  // After an arrow's click the tab that slides under the still pointer is not hovered: it stays quiet till the pointer moves.
  // Chrome sends a pointermove when the content scrolls under a still pointer: only one that moves it counts.
  const [quiet, setQuiet] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // By the tabs, not scrollWidth: a row whose only overflow is its own end padding hides no tab and gets no arrow.
    const measure = () => {
      const first = el.firstElementChild as HTMLElement | null;
      const last = el.lastElementChild as HTMLElement | null;
      const start = !!first && first.offsetLeft < el.scrollLeft - 1;
      const end = !!last && last.offsetLeft + last.offsetWidth > el.scrollLeft + el.clientWidth + 1;
      const tab = el.querySelector<HTMLElement>('[aria-selected="true"]');
      // Hidden: its middle under the fade's clear part or beyond (48 px, styles.css .tab-row).
      const mid = tab ? tab.offsetLeft + tab.offsetWidth / 2 : 0;
      const picked = !tab ? 0 : mid < el.scrollLeft + 48 ? -1 : mid > el.scrollLeft + el.clientWidth - 48 ? 1 : 0;
      setMore((m) => (m.start === start && m.end === end && m.picked === picked ? m : { start, end, picked }));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const c of Array.from(el.children)) ro.observe(c);
    return () => {
      el.removeEventListener('scroll', measure);
      ro.disconnect();
    };
  }, [children, selected]);
  useEffect(() => {
    const el = ref.current;
    const tab = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!el || !tab) return;
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 1) return;
    // The row is the tab's offset parent (.tab-row > .tabs is positioned): offsetLeft is in its scrolled content.
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    // The fade's width (128 px, styles.css .tab-row), as page() uses: a tab nearer than that to an end with more is dimmed.
    const fade = 128;
    const lo = right - el.clientWidth + fade; // from this scroll on, the tab is clear of the end's fade
    const hi = left - fade; // up to this one, clear of the start's
    const at = el.scrollLeft;
    let to: number;
    // The row's own start and end carry no fade: where the tab reads whole there, the row rests there, not part-way.
    if (lo <= 0 && at > hi) to = 0;
    else if (hi >= max && at < lo) to = max;
    // A tab wider than the clear part between the fades: its middle in the row's.
    else if (lo > hi) to = (lo + hi) / 2;
    else to = Math.min(Math.max(at, lo), hi);
    to = Math.min(Math.max(to, 0), max);
    if (Math.abs(to - at) > 1) el.scrollLeft = to;
  }, [selected]);
  // A page that way, to a tab's edge: the first tab cut by the far end (or the last cut by the near one) lands just inside
  // the fade the arrow leaves on the other side, so no label stops half under it.
  const page = (dir: 1 | -1, e: MouseEvent) => {
    const el = ref.current;
    if (!el) return;
    const tabs = Array.from(el.children) as HTMLElement[];
    const view = { left: el.scrollLeft, right: el.scrollLeft + el.clientWidth };
    // Past the fade (128 px, styles.css .tab-row), so the tab it brings in reads whole.
    const edge = 128;
    // A tab wide beside a phone's row can stand at both fades at once: take the next one that moves the row on.
    const to = (t: HTMLElement) => (dir > 0 ? t.offsetLeft - edge : t.offsetLeft + t.offsetWidth - el.clientWidth + edge);
    const cut =
      dir > 0
        ? tabs.find((t) => t.offsetLeft + t.offsetWidth > view.right - edge && to(t) > view.left + 16)
        : [...tabs].reverse().find((t) => t.offsetLeft < view.left + edge && to(t) < view.left - 16);
    const left = cut ? to(cut) : dir > 0 ? el.scrollWidth : 0;
    setQuiet({ x: e.clientX, y: e.clientY });
    el.scrollTo({ left, behavior: 'smooth' });
  };
  return (
    <div className="tab-row">
      <nav
        ref={ref}
        className={`tabs${more.start ? ' more-start' : ''}${more.end ? ' more-end' : ''}${quiet ? ' quiet' : ''}`}
        role="tablist"
        onPointerMove={quiet ? (e) => Math.abs(e.clientX - quiet.x) + Math.abs(e.clientY - quiet.y) > 2 && setQuiet(null) : undefined}
      >
        {children}
      </nav>
      {more.start && (
        <button type="button" className={`btn btn-ghost btn-icon tab-row-arrow tab-row-start${more.picked < 0 ? ' picked' : ''}`} onClick={(e) => page(-1, e)} title="Earlier tabs" aria-label="Earlier tabs">
          <Icon name="back" size={15} />
        </button>
      )}
      {more.end && (
        <button type="button" className={`btn btn-ghost btn-icon tab-row-arrow tab-row-end${more.picked > 0 ? ' picked' : ''}`} onClick={(e) => page(1, e)} title="More tabs" aria-label="More tabs">
          <Icon name="chevron" size={15} />
        </button>
      )}
    </div>
  );
}
