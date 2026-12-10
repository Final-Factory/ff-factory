import type { ReactNode, Ref } from 'react';
import { Icon } from './ui';

/** The words every "nothing waits on you" state says (w8983 item 8): the panel, the dispatcher's Waiting tab and All projects. */
export const NOTHING_WAITS = 'Nothing waits on you';
export const NOTHING_WAITS_NOTE = 'Questions, approvals and permission prompts land here the moment an agent asks.';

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
