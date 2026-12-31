import { useCallback, useEffect, useRef, useState } from 'react';
import { reportStill, watchStill } from '../mediaTrouble';
import { Icon } from './ui';

export interface CompareItem {
  src: string;
  name: string;
  alt?: string;
}

export interface ImageCompareProps {
  items: CompareItem[];
  stillKind: 'text' | 'card';
  className?: string;
  buttonClassName?: string;
  buttonTestId?: string;
  onOpen: (index: number, from: Element) => void;
  onBroken?: (src: string) => void;
}

const WHEEL_COOLDOWN_MS = 180;
const SWIPE_MIN_PX = 40;

/**
 * Inline scrollable/flip-able image comparison viewer (w11869): shows the active preview/comparison image large at the
 * top with compact filmstrip previews below, instead of stacking full-size images vertically. Supports prev/next
 * buttons, indicator dots, mouse-wheel flipping (vertical or horizontal), touch swipe, Left/Right arrow keys, caption
 * display (`sides` / `look_at` / alt text), and click or expand button to open full-size in the Lightbox.
 */
export function ImageCompare({ items, stillKind, className, buttonClassName = 'md-img', buttonTestId, onOpen, onBroken }: ImageCompareProps) {
  const [index, setIndex] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastWheelRef = useRef(0);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const indexRef = useRef(0);

  const safeIndex = Math.min(index, Math.max(0, items.length - 1));
  indexRef.current = safeIndex;

  const goTo = useCallback(
    (next: number) => {
      setIndex(Math.max(0, Math.min(items.length - 1, next)));
    },
    [items.length],
  );

  // Mouse-wheel (vertical or horizontal) flips between comparison slides while within bounds; at ends, normal page scroll resumes.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || items.length < 2) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta === 0) return;
      const cur = indexRef.current;
      const dir = delta > 0 ? 1 : -1;
      const target = cur + dir;
      if (target < 0 || target >= items.length) return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastWheelRef.current < WHEEL_COOLDOWN_MS) return;
      lastWheelRef.current = now;
      goTo(target);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [items.length, goTo]);

  if (!items.length) return null;
  const current = items[safeIndex];
  const caption = current.alt || current.name;

  return (
    <div
      className={`img-compare${className ? ` ${className}` : ''}`}
      data-testid="img-compare"
      tabIndex={0}
      role="region"
      aria-roledescription="carousel"
      aria-label={`Image comparison (${safeIndex + 1} of ${items.length}): ${caption}`}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          goTo(safeIndex + 1);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          goTo(safeIndex - 1);
        }
      }}
    >
      <div
        className="img-compare-stage"
        ref={stageRef}
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
        }}
        onTouchEnd={(e) => {
          const start = touchStartRef.current;
          touchStartRef.current = null;
          const t = e.changedTouches[0];
          if (!start || !t) return;
          const dx = t.clientX - start.x;
          const dy = t.clientY - start.y;
          if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy)) {
            goTo(safeIndex + (dx < 0 ? 1 : -1));
          }
        }}
      >
        {items.map((it, i) => {
          const label = it.alt || it.name;
          const active = i === safeIndex;
          return (
            <div key={`${it.src}-${i}`} className={`img-compare-slide${active ? ' active' : ''}`} data-testid="img-compare-slide" data-active={active ? '1' : undefined}>
              <button
                ref={(el) => {
                  btnRefs.current[i] = el;
                }}
                type="button"
                className={buttonClassName}
                data-testid={buttonTestId}
                title={`${label}: open full size`}
                aria-label={`Open ${label} full size`}
                data-lb-src={it.src}
                data-lb-name={it.name}
                onClick={(e) => onOpen(i, e.currentTarget)}
              >
                <img
                  ref={watchStill(stillKind)}
                  src={it.src}
                  alt={label}
                  loading="eager"
                  onError={(e) => {
                    reportStill(e.currentTarget, stillKind, 'error');
                    onBroken?.(it.src);
                  }}
                />
              </button>
            </div>
          );
        })}
      </div>

      <div className="img-compare-bar">
        <div className="img-compare-controls">
          <button
            type="button"
            className="btn btn-ghost btn-sm img-compare-nav"
            data-testid="img-compare-prev"
            disabled={safeIndex === 0}
            aria-label="Previous image"
            title="Previous image (←)"
            onClick={() => goTo(safeIndex - 1)}
          >
            <Icon name="back" size={14} />
          </button>
          <span className="dim small mono img-compare-pos" data-testid="img-compare-pos">
            {safeIndex + 1} / {items.length}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm img-compare-nav"
            data-testid="img-compare-next"
            disabled={safeIndex === items.length - 1}
            aria-label="Next image"
            title="Next image (→)"
            onClick={() => goTo(safeIndex + 1)}
          >
            <Icon name="chevron" size={14} />
          </button>
          <span className="img-compare-dots" role="tablist" aria-label="Choose comparison image">
            {items.map((it, i) => (
              <button
                key={`${it.src}-dot-${i}`}
                type="button"
                role="tab"
                aria-selected={i === safeIndex}
                aria-label={`Show image ${i + 1}: ${it.alt || it.name}`}
                title={it.alt || it.name}
                className={`img-compare-dot${i === safeIndex ? ' active' : ''}`}
                onClick={() => goTo(i)}
              />
            ))}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm img-compare-expand"
            data-testid="img-compare-expand"
            aria-label="Open full size"
            title="Open full size in Lightbox"
            onClick={() => {
              const target = btnRefs.current[safeIndex] ?? stageRef.current;
              if (target) onOpen(safeIndex, target);
            }}
          >
            <Icon name="expand" size={13} />
          </button>
        </div>
        <div className="img-compare-cap small dim" data-testid="img-compare-caption" title={caption}>
          {caption}
        </div>
      </div>
    </div>
  );
}
