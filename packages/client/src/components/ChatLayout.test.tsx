import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { stubApiMethods } from '../test/api-methods.js';

// The drawer's most important property — that a closed drawer is out of the tab
// order — comes from `display: none`, and CSS does not apply in these tests. It
// is verified in a real browser instead. What is covered here is the JavaScript
// half: that `inert` lands on the main content only while the drawer actually
// covers it, and that the drawer gets out of the way once it has been used.

// Without the cards arm the store lands `undefined`, which ErrandInbox reads
// without a guard.
const get = mock(async (path: string) => {
  if (path.startsWith('/errands/cards/pending')) return { cards: [] };
  if (path.startsWith('/conversations')) return { conversations: [], messages: [] };
  if (path.startsWith('/permissions')) return { permissions: [] };
  if (path.startsWith('/contacts')) return { contacts: [] };
  return {};
});

stubApiMethods(
  {
    get,
    post: mock(async () => ({})),
    put: mock(async () => ({})),
    patch: mock(async () => ({})),
    delete: mock(async () => ({})),
  },
  'test-token',
);

// ChatLayout opens a socket on mount; stub every entry point it reaches for.
mock.module('../lib/ws.js', () => ({
  connectWs: mock(() => {}),
  disconnectWs: mock(() => {}),
  reconnectWs: mock(() => {}),
  onWsMessage: mock(() => () => {}),
  subscribeConversation: mock(() => {}),
  unsubscribeConversation: mock(() => {}),
}));

// useIsNarrow reads matchMedia, which happy-dom answers from a viewport this
// test has no other way to set.
let narrow = false;
const listeners = new Set<() => void>();
window.matchMedia = ((query: string) =>
  ({
    media: query,
    get matches() {
      return narrow;
    },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList) as typeof window.matchMedia;

const setNarrow = (value: boolean) => {
  narrow = value;
  for (const fn of listeners) fn();
};

const { ChatLayout } = await import('./ChatLayout.js');
const { changeLanguage } = await import('../i18n/index.js');

await changeLanguage('en');

const draw = () =>
  render(
    <MemoryRouter>
      <ChatLayout />
    </MemoryRouter>,
  );
const hamburger = () => screen.queryByRole('button', { name: 'Open navigation' });
function expectBackgroundInert(expected: boolean) {
  const emptyTitle = screen.getByText('Pick a conversation');
  const opener = document.querySelector('[aria-controls="app-drawer"]');
  expect(opener).not.toBeNull();
  expect(emptyTitle.closest('[inert]') !== null).toBe(expected);
  expect(opener?.closest('[inert]') !== null).toBe(expected);
}

beforeEach(() => {
  narrow = false;
  listeners.clear();
});
afterEach(cleanup);

describe('ChatLayout responsive shell', () => {
  // Whether the hamburger and the drawer are *visible* is decided by `md:`
  // classes, and CSS does not apply here — both are in the DOM at every width.
  // These tests cover the part that is JavaScript: when the drawer behaves as an
  // overlay. The visibility half is verified in a real browser.
  test('the hamburger is wired to the drawer it controls', async () => {
    setNarrow(true);
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());

    expect(hamburger()?.getAttribute('aria-controls')).toBe('app-drawer');
    expect(hamburger()?.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById('app-drawer')).not.toBeNull();
  });

  test('on a wide viewport the drawer never becomes an overlay', async () => {
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());

    fireEvent.click(hamburger() as HTMLElement);

    // No backdrop, and nothing inert: at this width the rail and sidebar are
    // ordinary layout, so there is nothing for them to cover.
    expectBackgroundInert(false);
    expect(screen.queryByRole('button', { name: 'Close navigation' })).toBeNull();
  });

  test('opening the drawer makes the content behind it inert', async () => {
    setNarrow(true);
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());
    expectBackgroundInert(false);

    fireEvent.click(hamburger() as HTMLElement);

    expect(hamburger()?.getAttribute('aria-expanded')).toBe('true');
    expectBackgroundInert(true);
  });

  test('Escape closes the drawer and releases the content', async () => {
    setNarrow(true);
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());
    fireEvent.click(hamburger() as HTMLElement);
    expectBackgroundInert(true);

    fireEvent.keyDown(document, { key: 'Escape' });

    expectBackgroundInert(false);
    expect(hamburger()?.getAttribute('aria-expanded')).toBe('false');
  });

  test('the backdrop closes the drawer', async () => {
    setNarrow(true);
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());
    fireEvent.click(hamburger() as HTMLElement);

    fireEvent.click(screen.getByRole('button', { name: 'Close navigation' }));

    expectBackgroundInert(false);
  });

  // Widening the viewport turns the drawer back into ordinary layout. If the
  // open flag survived that, the main content would stay inert on a desktop —
  // every control on the page dead with nothing on screen to explain why.
  test('growing past the breakpoint releases a drawer left open', async () => {
    setNarrow(true);
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());
    fireEvent.click(hamburger() as HTMLElement);
    expectBackgroundInert(true);

    setNarrow(false);

    await waitFor(() => expectBackgroundInert(false));
    expect(hamburger()?.getAttribute('aria-expanded')).toBe('false');
  });

  test('contacts stay visible while opening the add contact dialog', async () => {
    setNarrow(true);
    draw();
    await waitFor(() => expect(get).toHaveBeenCalled());
    fireEvent.click(hamburger() as HTMLElement);

    fireEvent.click(screen.getByTitle('Contacts'));
    expect(screen.queryByRole('button', { name: 'Close navigation' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('dialog')).toBeDefined();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDefined();
  });
});
