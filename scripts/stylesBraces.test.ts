import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * w8984: a merge once left `.request-not-found b {` open in web/src/styles.css. CSS nesting then read every rule after it
 * as `.request-not-found b <rule>`, so they silently matched nothing (the Spend tab's fold, then a phone's project tabs).
 * Each brace in the sheet closes, and none closes what was never opened.
 */
test('web/src/styles.css: every brace closes, at its own level', () => {
  const file = path.join(import.meta.dirname, '..', 'web', 'src', 'styles.css');
  const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  let depth = 0;
  let line = 1;
  const open: number[] = [];
  for (const ch of css) {
    if (ch === '\n') line++;
    else if (ch === '{') {
      depth++;
      open.push(line);
    } else if (ch === '}') {
      assert.ok(depth > 0, `styles.css:${line}: a } that closes nothing`);
      depth--;
      open.pop();
    }
  }
  assert.equal(depth, 0, `styles.css: the { at line ${open.at(-1)} never closes, so every rule after it is nested in it`);
});
