import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGY_PAGE_PATH, afterLogin } from '../shared/afterLogin.ts';
import { agySignInPage } from './agySignInPage.ts';
import { setPasswordPage } from './setPasswordPage.ts';

test('afterLogin: a login goes back to the Antigravity sign-in page that sent it, and nowhere else (w8938)', () => {
  assert.equal(afterLogin('?next=%2Fagy-sign-in%2Fabcdef012345'), '/agy-sign-in/abcdef012345');
  assert.equal(afterLogin('?x=1&next=/agy-sign-in/0123456789ab'), '/agy-sign-in/0123456789ab');
  // No `next`, or an empty one: the portal itself.
  assert.equal(afterLogin(''), null);
  assert.equal(afterLogin('?next='), null);
  // Another site, another page of this one, a path that only starts like the sign-in's, an id that is not one.
  for (const next of [
    'https://evil.example/agy-sign-in/abcdef012345',
    '//evil.example/agy-sign-in/abcdef012345',
    '/p/wingman/',
    '/agy-sign-in/abcdef012345/../../api/logout',
    '/agy-sign-in/abcdef012345?x=1',
    '/agy-sign-in/ABCDEF012345',
    '/agy-sign-in/abc',
    '/agy-sign-in/abcdef012345\n/evil',
    'javascript:alert(1)',
  ])
    assert.equal(afterLogin(`?next=${encodeURIComponent(next)}`), null, next);
});

test('the sign-in page asks the login to come back with its own path, which afterLogin takes (w8938)', () => {
  const { html } = agySignInPage();
  // The page builds the link from its own address: what the server routes as the page is what the login honours.
  assert.match(html, /a\.href = '\/\?next=' \+ encodeURIComponent\(location\.pathname\)/);
  assert.ok(AGY_PAGE_PATH.test('/agy-sign-in/abcdef012345'));
  assert.equal(afterLogin(`?next=${encodeURIComponent('/agy-sign-in/abcdef012345')}`), '/agy-sign-in/abcdef012345');
});

test('the pages outside the app size their card with its padding inside, under one nonce (w8938)', () => {
  for (const page of [agySignInPage(), setPasswordPage()]) {
    const { nonce, html } = page;
    // A content-box card as wide as the screen plus its padding was wider than a phone.
    assert.match(html, /\*, \*::before, \*::after \{ box-sizing: border-box; \}/);
    assert.doesNotMatch(html, /width: min\(\d+px, \d+vw\)/);
    // Every style and script is the page's own, under the nonce its Content-Security-Policy names: no inline style.
    assert.equal(html.split(`<style nonce="${nonce}">`).length, 2);
    assert.equal(html.split(`<script nonce="${nonce}">`).length, 2);
    assert.doesNotMatch(html, / style="/);
  }
});
