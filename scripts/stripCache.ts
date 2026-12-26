// CI's unit tests strip the types from each TypeScript file once per shard, not once per test file (w11543). Every test
// file is a process of its own, and one that loads the portal's code reads about 640 files (17 MB): node strips their
// types again in each, which was over half of the import (945 ms, 350 ms with this; measured on biscuit). ci.yml loads
// this file first (`node --import ./scripts/stripCache.ts --test ...`; the runner passes it on to each test file's process).
// The stripped text comes from node's own stripper, which puts spaces where the types were, so every line and column,
// and so the coverage and the stack traces, stay as they were. node's compile cache is no replacement: V8 then reports
// coverage less exactly (lines fell from 54.5% to 52.5% on one sample).
// Off unless FF_STRIP_CACHE names a folder. Only this repository's own files are kept there, under their path, size and
// time of last change, so an edited file is stripped again.
import fs from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(import.meta.dirname) + path.sep;

/** The file's source without its types: from `dir`, or stripped now and kept there. */
export function strippedSource(file: string, dir: string, root = ROOT): string {
  const s = fs.statSync(file);
  const kept = path.join(dir, `${file.slice(root.length).replaceAll(path.sep, '__')}.${s.size}.${s.mtimeMs}.js`);
  try {
    return fs.readFileSync(kept, 'utf8');
  } catch {
    // Not kept yet.
  }
  // `sourceUrl` adds the last line node adds to a file it strips itself. Without it the text is shorter than the one a
  // program started without this file loads, node's coverage merge does not match the two whole-file ranges, and it counts
  // every line of the file as run (31,000 lines too many in a sample of 50 test files).
  const source = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { sourceUrl: pathToFileURL(file).href });
  // Written beside it and renamed, so another test file's process never reads half of it.
  const part = `${kept}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(part, source);
    fs.renameSync(part, kept);
  } catch {
    // A cache that cannot be written only costs the time.
  }
  return source;
}

const dir = process.env.FF_STRIP_CACHE;
if (dir) {
  fs.mkdirSync(dir, { recursive: true });
  registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:') || !/\.ts(\?|#|$)/.test(url)) return next(url, context);
      const file = fileURLToPath(url);
      if (!file.startsWith(ROOT) || file.includes(`${path.sep}node_modules${path.sep}`)) return next(url, context);
      return { format: 'module', source: strippedSource(file, dir), shortCircuit: true };
    },
  });
}
