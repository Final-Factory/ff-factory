/**
 * Work on one thing at a time (w11546): what is asked for `key` starts when what was asked for it before has ended, in the
 * order asked, whether or not that failed. The first starts at once, in the caller's own turn; other keys never wait.
 */
export class Turns {
  private readonly last = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.last.get(key);
    const mine = before ? before.then(work) : work();
    const done: Promise<unknown> = mine.then(
      () => undefined,
      () => undefined,
    );
    this.last.set(key, done);
    void done.then(() => {
      if (this.last.get(key) === done) this.last.delete(key);
    });
    return mine;
  }

  /** Whether work for `key` is running or waiting. */
  busy(key: string): boolean {
    return this.last.has(key);
  }

  /** The keys with work running or waiting. */
  keys(): string[] {
    return [...this.last.keys()];
  }
}
