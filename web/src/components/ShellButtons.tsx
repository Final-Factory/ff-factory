// The buttons a page header carries where the Waiting on you list is not the right panel: on a phone, open the drawer and
// the bell, which opens the list full screen (w6825); between the phone and a wide window, the orchestrator's header's
// "N waiting on you" button, which opens the list as a page.
import { useAttention } from '../attention';
import { openWait, setDrawer, useStore } from '../store';
import { navigate } from '../util';
import { Icon } from './ui';

export function DrawerButton() {
  const count = useAttention(useStore((s) => s.app)).length;
  return (
    <button className="btn btn-ghost btn-icon drawer-btn show-phone" onClick={() => setDrawer(true)} aria-label="Menu" title="Sandboxes, computers and agents">
      <Icon name="menu" />
      {count > 0 && <span className="drawer-dot" aria-hidden />}
    </button>
  );
}

export function AttentionButton({ portal }: { portal?: boolean } = {}) {
  const items = useAttention(useStore((s) => s.app));
  if (!items.length) return null;
  return (
    <button
      className="needs-you show-phone"
      onClick={() => {
        openWait(null);
        navigate(portal ? { view: 'waiting', portal: true } : { view: 'waiting' });
      }}
      title={items.length === 1 ? `${items[0].title}: ${items[0].detail}` : `${items.length} things wait on you`}
      data-testid="needs-you-bell"
      aria-label={`${items.length} waiting on you`}
    >
      <Icon name="bell" size={15} /> {items.length}
    </button>
  );
}

/** Between 861 and 1279 px: the orchestrator's header's "N waiting on you", which opens the list as a page (w6825). */
export function WaitingButton({ portal }: { portal?: boolean } = {}) {
  const items = useAttention(useStore((s) => s.app));
  if (!items.length) return null;
  return (
    <button
      className="needs-you show-mid"
      data-testid="waiting-button"
      onClick={() => {
        openWait(null);
        navigate(portal ? { view: 'waiting', portal: true } : { view: 'waiting' });
      }}
      title={`${items.length} ${items.length === 1 ? 'thing waits' : 'things wait'} on you: open the list`}
    >
      <Icon name="bell" size={15} /> {items.length} waiting on you
    </button>
  );
}
