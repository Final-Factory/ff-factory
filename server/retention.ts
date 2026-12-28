/**
 * The one retention rule for large files (w11647, docs/retention.md): pictures, videos, attachments, recordings and other large
 * files nothing uses go after `retention.days` (30). Text (chats, requests, reports) is never this rule's.
 *
 * Installing it deletes nothing: `retention.delete` is false until a person's go, and then the rule only lists what would go. The two
 * older settings are this portal's own values for a kind of file and win over the one default, with deleting on too: a
 * `hostGuard.cleanup.mediaDays` of 0 keeps every picture, video and recording, an `attachments.retentionDays` of 3650 every attachment.
 */
export interface RetentionConfig {
  days?: number;
  delete?: boolean;
  /** The main portal of a split one: remove files the project's portal has and keeps too (largeFiles.ts, `batchCopies`). */
  deleteCopies?: boolean;
  /** w11680: the same for the two places on the computers (server/computerFiles.ts). */
  deleteOnComputers?: boolean;
  batchMB?: number;
  batchFiles?: number;
}

/**
 * The batch: at most this much each hour, oldest first. 250 MB an hour is 6 GB a day, several times what a portal stores in a day, so
 * the rule keeps up, while one pass is a few seconds of work on a disk that also serves the page; and an hour is long enough to read a
 * batch's log and stop the next one. A single file larger than the cap goes in a batch of its own.
 */
export const RETENTION_DEFAULTS = { days: 30, delete: false, deleteCopies: false, deleteOnComputers: false, batchMB: 250, batchFiles: 200 } as const;

export interface RetentionSettings {
  days: number;
  delete: boolean;
  deleteCopies: boolean;
  deleteOnComputers: boolean;
  batchBytes: number;
  batchFiles: number;
  /** This portal's own days for pictures, videos and recordings (0: never), when it has any. */
  mediaDays?: number;
  /** Its own for attachments. */
  attachmentDays?: number;
}

type Cfg = {
  retention?: RetentionConfig;
  attachments?: { retentionDays?: number };
  hostGuard?: { cleanup?: { mediaDays?: number } };
};

const whole = (v: unknown, min: number, max: number): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

/** An own value written by hand that is not a number of days keeps everything: what it meant is not known. */
const own = (v: unknown): number | undefined => (v === undefined || v === null ? undefined : (whole(v, 0, 1_000_000) ?? 0));

/** Left out, or a number this code took. */
const readable = (v: unknown, taken: number | undefined) => v === undefined || v === null || taken !== undefined;

export function retentionSettings(cfg: Cfg | undefined): RetentionSettings {
  const r = cfg?.retention;
  const days = whole(r?.days, 1, 3650);
  // a cap of 0 removes nothing
  const batchMB = whole(r?.batchMB, 0, 100_000);
  const batchFiles = whole(r?.batchFiles, 0, 100_000);
  const media = own(cfg?.hostGuard?.cleanup?.mediaDays);
  const attachments = own(cfg?.attachments?.retentionDays);
  const sure = readable(r?.days, days) && readable(r?.batchMB, batchMB) && readable(r?.batchFiles, batchFiles);
  return {
    days: days ?? RETENTION_DEFAULTS.days,
    // only a real `true` deletes, and never on days or a cap that cannot be read
    delete: r?.delete === true && sure,
    deleteCopies: r?.deleteCopies === true && sure,
    deleteOnComputers: r?.deleteOnComputers === true && sure,
    batchBytes: (batchMB ?? RETENTION_DEFAULTS.batchMB) * 1024 * 1024,
    batchFiles: batchFiles ?? RETENTION_DEFAULTS.batchFiles,
    ...(media === undefined ? {} : { mediaDays: media }),
    ...(attachments === undefined ? {} : { attachmentDays: attachments }),
  };
}
