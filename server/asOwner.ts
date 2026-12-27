import fs from 'node:fs';

/**
 * Runs a function as the owner of `dir` when this is root and the owner is not: root writes nothing in a folder another
 * account could put a link in. For synchronous code only: the account is the whole process's until the function returns.
 */
export function ownerOf(dir: string): <T>(fn: () => T) => T {
  const { uid, gid } = fs.statSync(dir);
  if (process.geteuid?.() !== 0 || uid === 0) return (fn) => fn();
  return (fn) => {
    process.setegid!(gid);
    process.seteuid!(uid);
    try {
      return fn();
    } finally {
      process.seteuid!(0);
      process.setegid!(0);
    }
  };
}
