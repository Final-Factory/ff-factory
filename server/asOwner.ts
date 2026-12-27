import fs from 'node:fs';

/**
 * Runs `fn` as the account that owns `dir`: root reads one portal's files, but writes into the other's folders,
 * which that account could have put links in, only with that account's rights.
 * For synchronous code only: the account is the whole process's until `fn` returns.
 */
export function ownerOf(dir: string): <T>(fn: () => T) => T {
  const { uid, gid } = fs.statSync(dir);
  if (process.geteuid?.() !== 0 || uid === 0) return (fn) => fn();
  return (fn) => {
    // Root's other groups too: with them a file could be read that the account itself cannot.
    const groups = process.getgroups!();
    process.setgroups!([gid]);
    process.setegid!(gid);
    process.seteuid!(uid);
    try {
      return fn();
    } finally {
      process.seteuid!(0);
      process.setegid!(0);
      process.setgroups!(groups);
    }
  };
}
