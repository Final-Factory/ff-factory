// w11634: a computer's CI runners are its main daemon's (ciRunnerOwner.ts), so a project's daemon has no state of its own to
// report. It passes on what the main daemon says in each answer to its report (childAdmission.ts), so the project's portal
// shows the runners as they are and not a copy from before the project had its own portal. It only shows: nothing here acts
// on a runner.

import { CI_READING_OLD_MS, type CiRunnersReport } from '../shared/ciRunnerCounts.ts';
import type { RunnerHoldReport } from '../shared/runnerHold.ts';
import type { ChildReportReply } from './childAdmission.ts';

/** An unchanged state is sent again this often, so its time on the portal stays that of a recent look. */
export const PASS_ON_EVERY_MS = 5 * 60_000;

export class MainRunners {
  private last?: CiRunnersReport;
  private held: RunnerHoldReport | null = null;
  private heardAt = 0;
  private sent?: { key: string; at: string; when: number };

  take(reply: Pick<ChildReportReply, 'ciRunners' | 'runnerHold'>, now: number): void {
    if (reply.ciRunners) this.last = { ...reply.ciRunners, via: 'main' };
    if (reply.runnerHold === undefined) return;
    this.held = reply.runnerHold;
    this.heardAt = now;
  }

  /** The report to send the portal now, or undefined: nothing heard, or nothing new to say. */
  next(now: number): CiRunnersReport | undefined {
    const r = this.last;
    if (!r) return undefined;
    const key = JSON.stringify({ ...r, at: '' });
    if (this.sent?.key === key && (this.sent.at === r.at || now - this.sent.when < PASS_ON_EVERY_MS)) return undefined;
    this.sent = { key, at: r.at, when: now };
    return r;
  }

  /** The hold on the runners; none once the main daemon has been silent too long to say (the report then reads as old). */
  hold(now: number): RunnerHoldReport | null {
    return now - this.heardAt <= CI_READING_OLD_MS ? this.held : null;
  }

  /** A new link to the portal: it is told again. */
  relinked(): void {
    this.sent = undefined;
  }
}
