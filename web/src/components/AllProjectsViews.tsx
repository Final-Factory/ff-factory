// w8997: the All projects view's three views, Chat, Dispatcher and Workers, as one switch. Chat is the All projects chat
// (MasterView, over the page); Dispatcher and Workers are the hub's own Dispatcher page and Workers board scoped to the
// portal's ledger (`#/portal/dispatcher`, `#/portal/workers`, shared/ledgerScope.ts), on the hub's page, which the tab
// bar keeps as All projects'. The same switch stands at the top of each, on a desktop and on a phone.
import { setMasterOpen } from '../master';
import { switchProject } from '../store';
import { portalHash, type PortalView } from '../../../shared/ledgerScope';

export type AllProjectsView = 'chat' | PortalView['view'];

/** Opens one of the All projects view's views. Dispatcher and Workers are the hub's page at their portal route. */
export function openAllProjects(view: AllProjectsView) {
  if (view === 'chat') {
    setMasterOpen(true);
    return;
  }
  setMasterOpen(false);
  switchProject('/', false, portalHash({ view }));
}

const LABEL: Record<AllProjectsView, string> = { chat: 'Chat', dispatcher: 'Dispatcher', workers: 'Workers', computers: 'Computers' };
const HINT: Record<AllProjectsView, string> = {
  chat: 'One chat and one Waiting list across every project',
  dispatcher: 'Ryding Factory’s own requests (the portal’s ledger) and what the dispatcher decided',
  workers: 'The workers on Ryding Factory’s own requests',
  computers: 'Enrolled computers and fleet overview',
};

/** The switch, with `current` lit. */
export function AllProjectsViews({ current }: { current: AllProjectsView }) {
  return (
    <nav className="all-views" aria-label="All projects views" data-testid="all-views">
      {(['chat', 'dispatcher', 'workers', 'computers'] as const).map((v) => (
        <button
          key={v}
          type="button"
          className={`all-view${v === current ? ' on' : ''}`}
          aria-current={v === current ? 'page' : undefined}
          title={HINT[v]}
          data-testid={`all-view-${v}`}
          onClick={() => v !== current && openAllProjects(v)}
        >
          {LABEL[v]}
        </button>
      ))}
    </nav>
  );
}
