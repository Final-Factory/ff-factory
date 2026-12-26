/**
 * The portal's own memory in its log (w11540). A cgroup's peak counts the file cache, which the kernel takes back at the
 * limit; the process's peak does not, and it is what gets a portal killed. One line two minutes after a start (the start-up
 * jobs' peak), then one whenever the peak has grown by STEP_MB, looked at every ten minutes.
 */
const FIRST_MS = 2 * 60_000;
const EVERY_MS = 10 * 60_000;
export const STEP_MB = 100;

export interface MemoryLook {
  /** The most resident memory the process has had since it started, MB. */
  peak: number;
  now: number;
  heap: number;
}

export function lookAtMemory(): MemoryLook {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1048576);
  // maxRSS is in kilobytes on every platform
  return { peak: Math.round(process.resourceUsage().maxRSS / 1024), now: mb(m.rss), heap: mb(m.heapUsed) };
}

/** The line to log for `m`, or undefined while the peak is within STEP_MB of the last one logged. */
export function memoryLine(m: MemoryLook, logged: number | undefined, upSec: number): string | undefined {
  if (logged !== undefined && m.peak < logged + STEP_MB) return undefined;
  return `memory: this process peaked at ${m.peak} MB since its start ${Math.round(upSec / 60)} min ago; ${m.now} MB now, ${m.heap} MB of it live heap`;
}

export function logMemory(log: (line: string) => void): void {
  let logged: number | undefined;
  const look = () => {
    const m = lookAtMemory();
    const line = memoryLine(m, logged, process.uptime());
    if (!line) return;
    logged = m.peak;
    log(line);
  };
  setTimeout(() => {
    look();
    setInterval(look, EVERY_MS).unref();
  }, FIRST_MS).unref();
}
