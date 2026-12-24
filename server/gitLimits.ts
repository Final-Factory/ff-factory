/**
 * What a download FF Factory's own git makes may take of a computer (w11172), for git and the helpers it starts on this side:
 * two threads for index-pack (git picks up to half the cores, 20 at most), and 1 GiB of pack files mapped at once per program
 * (git's own limit is 32 TiB). On BEAST on 2026-12-24 two index-packs and a rev-list of light folder checks held 19 to 25 GB,
 * most of it mapped packs, for 50 minutes, and a CI run ran out of time.
 *
 * It bounds, it does not refuse: a large download is slower, so one with a short time limit can meet it sooner, which its
 * caller handles as any failed fetch. Not bounded: the lists of objects index-pack and rev-list keep of their own and pack
 * indexes, which git maps whole (they grow with the repository and have no setting), and the sending side of a fetch from a
 * folder on this computer, which git starts without these settings. A caller's own -c wins, as git takes the last one; a git
 * config file does not. Maintenance a fetch starts gets the same limits.
 */
export const DOWNLOAD_LIMITS = ['-c', 'pack.threads=2', '-c', 'core.packedGitLimit=1g', '-c', 'core.packedGitWindowSize=64m'];
const DOWNLOADS = new Set(['fetch', 'clone', 'pull']);

/** git's arguments with the limits first when one of them is a downloading command; else as they are. On any other command they are harmless. */
export const limitDownload = (args: string[]): string[] => (args.some((a) => DOWNLOADS.has(a)) ? [...DOWNLOAD_LIMITS, ...args] : args);
