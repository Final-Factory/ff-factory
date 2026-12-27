/** Large files on the computers the 30-day rule covers (w11680, docs/retention.md): what a daemon and its portal say of them. */

export interface ComputerFile {
  /** `inbox`: a copy of an attachment in a worker's folder. `fixture`: a save of the nightly lab. */
  place: 'inbox' | 'fixture';
  /** The sandbox or light folder it is in; empty for a fixture. */
  folder: string;
  name: string;
  bytes: number;
  /** The later of its last change and its arrival here. */
  changedMs: number;
  /** It has another name on this disk: deleting this one frees nothing. */
  linked?: true;
  /** A fixture's content. */
  sha256?: string;
  /** Whether a test script in the game's repository names this fixture. Left out: could not be told. */
  named?: boolean;
}

/** One file to remove, as it was listed; `sha256` is what its content must be. */
export type ComputerFileOrder = ComputerFile;

export interface ComputerFilesAnswer {
  files: ComputerFile[];
  /** What could not be looked at, and why. */
  unread: string[];
  /** The answer to a removal: the bytes the disk got back, or why the file stays. */
  removed?: { freed: number } | { kept: string };
}
