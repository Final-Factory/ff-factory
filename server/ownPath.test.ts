import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ownPath } from './ownPath.ts';

/** The part of the path after `/p/<project>`, as server/index.ts takes it from a request. */
const restOf = (requestPath: string) => {
  const url = new URL(requestPath, 'http://portal.example');
  const m = /^\/p\/([a-z0-9][a-z0-9-]{1,31})(\/.*)?$/.exec(url.pathname);
  assert.ok(m, requestPath);
  return { rest: m[2], search: url.search };
};
/** Where a browser on the portal goes when it follows `location`. */
const hostAfter = (location: string) => new URL(location, 'https://portal.example/p/final-factory/').host;

describe('ownPath (w8916): a redirect built from the request path never leaves the portal', () => {
  it('keeps an ordinary path and its query', () => {
    assert.equal(ownPath('/work', ''), '/work');
    assert.equal(ownPath('/work/w12', '?tab=log'), '/work/w12?tab=log');
    assert.equal(ownPath(undefined, ''), '/');
    assert.equal(ownPath(undefined, '?a=1'), '/?a=1');
    assert.equal(ownPath('/', ''), '/');
  });

  it('never answers a location another host could be read from', () => {
    for (const requestPath of [
      '/p/final-factory//other.example/login',
      '/p/final-factory///other.example/login',
      '/p/final-factory/\\other.example/login',
      '/p/final-factory/\\/other.example/login',
      '/p/final-factory//other.example',
      '/p/final-factory//other.example/?next=1',
    ]) {
      const { rest, search } = restOf(requestPath);
      const location = ownPath(rest, search);
      assert.match(location, /^\/(?![/\\])/, `${requestPath} -> ${location}`);
      assert.equal(hostAfter(location), 'portal.example', `${requestPath} -> ${location}`);
    }
  });
});
