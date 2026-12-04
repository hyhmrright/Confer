// Drive the built React app and its actual responsive CSS in desktop Chrome
// at a phone viewport. Only the authenticated API/socket boundary is stubbed.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
  const user = { id: 'keyboard-user', username: 'keyboard', role: 'user' };
  await page.addInitScript((user) => {
    localStorage.setItem(
      'confer_auth',
      JSON.stringify({ user, access_token: 'fixture', refresh_token: 'fixture' }),
    );
  }, user);
  await page.routeWebSocket('**/ws**', () => {});
  const responses = {
    '/users/me': { user },
    '/conversations': { conversations: [] },
    '/permissions/pending': { permissions: [] },
    '/errands/cards/pending': { cards: [] },
    '/contacts': { contacts: [] },
  };
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.slice('/api/v1'.length);
    return route.fulfill({ status: path in responses ? 200 : 404, json: responses[path] ?? {} });
  });
  await page.goto(server.resolvedUrls.local[0]);
  const open = page.getByRole('button', { name: 'Open navigation' });
  const drawer = page.locator('#app-drawer');
  const content = page.getByText('Pick a conversation', { exact: true });
  // Give the otherwise empty conversation pane a keyboard destination.
  await content.evaluate((element) => {
    element.tabIndex = 0;
  });
  await open.focus();
  await page.keyboard.press('Tab');
  assert(
    await content.evaluate((el) => el === document.activeElement),
    'closed drawer intercepted Tab',
  );
  await open.focus();
  await page.keyboard.press('Enter');
  await drawer.waitFor({ state: 'visible' });
  const close = page.getByRole('button', { name: 'Close navigation' });
  await close.focus();
  await page.keyboard.press('Tab');
  assert(
    await drawer.evaluate((el) => el.contains(document.activeElement)),
    'Tab must enter open navigation',
  );
  // Walk a complete focus cycle, including Chrome's own address-bar stop.
  for (let step = 0; ; step++) {
    await page.keyboard.press('Tab');
    if (await close.evaluate((el) => el === document.activeElement)) break;
    assert(step < 50, 'focus failed to cycle back to the overlay');
    assert(
      await drawer.evaluate(
        (el) => el.contains(document.activeElement) || document.activeElement === document.body,
      ),
      `focus escaped into the background: ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 250))}`,
    );
  }
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  console.log('Drawer keyboard navigation passed');
} finally {
  await browser?.close();
  await server.close();
}
