import fs from 'node:fs';
import type { Duplex } from 'node:stream';

/**
 * w10825: the most the portal keeps queued for one page. A page this far behind is dropped; it reconnects and gets a fresh
 * state, which is far smaller. Before this the queue had no bound (a stopped page held 207 MB in a test).
 */
export const PAGE_BACKLOG_BYTES = 64 * 1024 * 1024;

/** O_NONBLOCK on Linux (x64 and arm64), as /proc/<pid>/fdinfo prints it (octal). */
const O_NONBLOCK = 0o4000;

/** Whether the descriptor's open file waits in write() instead of answering EAGAIN; undefined when it cannot be read. */
export function isBlocking(fd: number): boolean | undefined {
  try {
    const flags = /^flags:\s*([0-7]+)/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
    return flags === undefined ? undefined : (parseInt(flags, 8) & O_NONBLOCK) === 0;
  } catch {
    return undefined;
  }
}

interface StreamHandle {
  fd?: number;
  setBlocking?: (on: boolean) => number;
}

/**
 * Keeps a socket's writes from holding the event loop (w10825). Node's sockets are non-blocking, but that flag belongs to the
 * open socket, not to the process: whatever clears it (a child given the socket as its stdio does) makes every later write
 * wait in the kernel until the reader takes it. On 2026-12-24 one broadcast held the portal 73.9 s in writev; the way to
 * reproduce that is a blocking socket whose reader stopped. So the flag is read before each write (about 3 us), and a socket
 * found blocking is made non-blocking again and logged, which also names the socket for whoever looks for the cause.
 * Linux only (the portal's host); elsewhere, and on a stream with no descriptor, it does nothing.
 */
export function guardSocket(socket: Duplex, what: string, log: (line: string) => void = console.warn, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'linux') return;
  const openedAt = Date.now();
  let found = 0;
  const check = () => {
    const handle = (socket as Duplex & { _handle?: StreamHandle | null })._handle;
    if (!handle?.setBlocking || handle.fd === undefined || handle.fd < 0 || !isBlocking(handle.fd)) return;
    const rc = handle.setBlocking(false);
    // The 1st, 2nd, 4th, 8th... time: something that keeps clearing the flag does not flood the journal.
    found++;
    if ((found & (found - 1)) === 0) {
      log(`socket guard: ${what} (fd ${handle.fd}, open ${Math.round((Date.now() - openedAt) / 1000)} s) had become blocking, so a write could hold the event loop; ${rc === 0 ? 'made non-blocking again' : `could not be put back (${rc})`}, time ${found} (w10825)`);
    }
  };
  const write = socket.write;
  socket.write = function (this: Duplex, ...args: unknown[]) {
    check();
    return (write as (...a: unknown[]) => boolean).apply(this, args);
  } as Duplex['write'];
}
