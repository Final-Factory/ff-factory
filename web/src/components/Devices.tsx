import { useEffect, useState } from 'react';
import { ApiError, api, type DeviceInfo, type DevicesView } from '../api';
import { toast, toastError } from '../store';
import { fmtRelative } from '../util';

const OUTCOME: Record<DevicesView['log'][number]['outcome'], string> = {
  'would-need-approval': 'would need approval',
  'would-be-refused': 'would be refused',
  held: 'held for approval',
  refused: 'refused',
};

// w8986: plain words for a person (the w8938 walk read the old ones as jargon); how to change the mode is under "How it works".
const MODE: Record<DevicesView['ownerDeviceApproval'], string> = {
  off: 'Every browser that signs in is listed here. An owner needs only the password, from anywhere.',
  advisory: 'Every browser that signs in is listed here. A new one is let in at once and marked new: approve the ones you know, and any still marked new is one to look at.',
  enforce: 'A new browser of an owner that signs in from outside your own network waits here until you approve it from a browser already approved.',
};
const MODE_NAME: Record<DevicesView['ownerDeviceApproval'], string> = { off: 'off', advisory: 'advisory', enforce: 'enforce' };

/**
 * The owners' Devices list (w5524, docs/identity.md "Owner device approval"): every browser approved, waiting or refused
 * for a login, with Revoke, Approve and Deny, and the logins owner device approval held or would have held, so the owners
 * can see over time who enforce would lock out before they turn it on. Members never see it (the route answers 403).
 */
export function DeviceSettings() {
  const [view, setView] = useState<DevicesView | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    api
      .devices()
      .then(setView)
      .catch((e) => {
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setView(null);
        else toastError(e);
      });
  }, []);
  if (!view) return null;
  const decide = async (d: DeviceInfo, action: 'approve' | 'deny' | 'revoke') => {
    if (action === 'revoke' && d.id === view.current && !window.confirm('Revoke this browser? It signs you out here.')) return;
    setBusy(d.id);
    try {
      const r = await api.decideDevice(d.id, action);
      setView({ ...view, devices: r.devices });
      toast(`${action === 'approve' ? 'Approved' : action === 'deny' ? 'Denied' : 'Revoked'}: ${d.displayName} on ${d.label}`);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  const now = Date.now();
  const order = { pending: 0, approved: 1, denied: 2 } as const;
  const devices = [...view.devices].sort((a, b) => order[a.status] - order[b.status] || a.displayName.localeCompare(b.displayName));
  return (
    <div className="field devices" data-testid="devices">
      <span>Devices</span>
      {/* w8986: the intro and its "How it works" are one block, so the link does not read as the first card's caption. */}
      <div className="settings-intro">
      <p className="small dim" data-testid="owner-device-approval">
        {MODE[view.ownerDeviceApproval]}
      </p>
      <details className="small dim" data-testid="owner-device-approval-how">
        <summary>How it works</summary>
        Sign-ins over the tailnet are never held. The mode is <b>{MODE_NAME[view.ownerDeviceApproval]}</b>; the orchestrator changes it on an owner&apos;s word (set_app_config <span className="mono">ownerDeviceApproval</span>, docs/identity.md).
      </details>
      </div>
      {devices.length ? (
        <ul className="vault-list">
          {devices.map((d) => (
            <li key={d.id} className={`vault-row device-row${d.status === 'denied' ? ' dim' : ''}`} data-device-row={d.id}>
              <div title={d.userAgent}>
                <b>{d.displayName}</b> {d.label}
                {d.id === view.current ? <span className="tone-green"> (this browser)</span> : null}{' '}
                <span className="dim small">
                  {d.status === 'approved' ? d.decidedBy === 'tailnet login' ? 'approved: signed in from your own network' : `approved${d.decidedBy ? ` by ${d.decidedBy}` : ''}` : d.status === 'pending' ? (d.advisory ? 'new, let in' : 'waiting for approval') : 'refused'} · from {d.ip} · seen {fmtRelative(d.lastSeenAt ?? d.createdAt, now)}
                </span>
              </div>
              <div className="vault-actions device-actions">
                {d.status !== 'approved' && (
                  <button type="button" className="btn btn-sm btn-primary" disabled={busy === d.id} onClick={() => void decide(d, 'approve')}>
                    Approve
                  </button>
                )}
                {d.status === 'pending' && (
                  <button type="button" className="btn btn-sm" disabled={busy === d.id} onClick={() => void decide(d, 'deny')}>
                    Deny
                  </button>
                )}
                <button type="button" className="btn btn-sm btn-danger-quiet" disabled={busy === d.id} onClick={() => void decide(d, 'revoke')} title="Forget this browser and end its sessions">
                  {d.status === 'approved' ? 'Revoke' : 'Forget'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small dim">No devices yet.</p>
      )}
      <details data-testid="device-log">
        <summary className="small">
          Held or would have been held: {view.log.length} login{view.log.length === 1 ? '' : 's'} in the last 180 days
        </summary>
        {view.log.length ? (
          <ul className="vault-list">
            {view.log.map((e) => (
              <li key={`${e.at}-${e.device}`} className="vault-row small" title={e.userAgent}>
                {fmtRelative(e.at, now)}: <b>{e.displayName}</b> on {e.label} from {e.ip}, {OUTCOME[e.outcome]}
                {e.mode === 'advisory' ? ' (advisory, let in)' : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="small dim">None: nobody would have been locked out.</p>
        )}
      </details>
    </div>
  );
}
