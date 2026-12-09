import { MACHINE_ID } from './machineTokens.ts';

/**
 * w8913 S3 (docs/multi-project.md §4.5, §5): a cell's machine credentials. The hub, over its signed channel only
 * (POST /internal/machine-credential, server/cellIdentity.ts cellInternal), asks the cell to issue a credential for a machine
 * it assigns to this project, or to revoke it at unassign. The cell keeps the machine credential code it always had
 * (server/machineTokens.ts): it knows the credentials of the machines assigned to it and no other.
 */
export interface CellMachineDeps {
  /** Whether this cell has a record of the machine. */
  has(id: string): boolean;
  /** Make the machine's record (its child daemon fills in the rest with its hello) and stage its first credential. */
  register(id: string, cap: number): string;
  /** A new credential for a machine this cell has a record of; the old one stops working. */
  issue(id: string): string;
  /** Revoke the machine's credential: its child daemon is refused from now on and a live link is dropped. Its record stays. */
  revoke(id: string): boolean;
  log(line: string): void;
}

const CAP_MAX = 64;

/** The answer to POST /internal/machine-credential {machine, action: "issue" | "revoke", cap?}. The token is in `token`, never logged. */
export function machineCredential(d: CellMachineDeps, project: string, body: unknown): { status: number; body: Record<string, unknown> } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const id = typeof b.machine === 'string' ? b.machine : '';
  if (!MACHINE_ID.test(id)) return { status: 400, body: { error: 'machine is a machine id: lower-case letters, digits and dashes, at most 24' } };
  if (b.action === 'revoke') {
    const had = d.revoke(id);
    d.log(`cell ${project}: the hub revoked machine ${id}'s credential${had ? '' : ' (it had none)'}`);
    return { status: 200, body: { ok: true, revoked: had } };
  }
  if (b.action !== 'issue') return { status: 400, body: { error: 'action is "issue" or "revoke"' } };
  const cap = b.cap === undefined ? 2 : b.cap;
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > CAP_MAX) return { status: 400, body: { error: `cap is a whole number from 1 to ${CAP_MAX}` } };
  const known = d.has(id);
  const token = known ? d.issue(id) : d.register(id, cap);
  d.log(`cell ${project}: the hub assigned machine ${id}; ${known ? 'a new credential replaces its old one' : 'its record is made, with its first credential'}`);
  return { status: 200, body: { ok: true, token } };
}
