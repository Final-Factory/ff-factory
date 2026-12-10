import type { ReactNode, Ref } from 'react';
import { Icon } from './ui';

import { NOTHING_WAITS, NOTHING_WAITS_NOTE } from '../../../shared/masterChat';

/**
 * One empty state for the three places that list what waits on you (w8983 item 8): the same title and the same green check,
 * so "nothing waits" reads the same wherever a person looks. `mark` swaps the check for All projects' other states (a
 * spinner while reading, an alert when no project answered).
 */
export function NothingWaits({
  title = NOTHING_WAITS,
  note = NOTHING_WAITS_NOTE,
  mark,
  className = '',
  testId,
  titleTestId,
  rootRef,
}: {
  title?: string;
  note?: ReactNode;
  mark?: ReactNode;
  className?: string;
  testId?: string;
  titleTestId?: string;
  rootRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div className={`wp-empty ${className}`.trim()} data-testid={testId} ref={rootRef}>
      <div className="wp-empty-icon">{mark ?? <Icon name="check" size={22} />}</div>
      <strong data-testid={titleTestId}>{title}</strong>
      {note ? <p className="dim small">{note}</p> : null}
    </div>
  );
}
