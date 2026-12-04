import { permissionRequestEventSchema } from '@confer/shared';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import { z } from 'zod';
import { useIsNarrow } from '../hooks/use-is-narrow.js';
import type { TranslationKey } from '../i18n/index.js';
import { setOnTokenRefreshed } from '../lib/api.js';
import { FOCUS_RING } from '../lib/styles.js';
import {
  connectWs,
  disconnectWs,
  onWsMessage,
  reconnectWs,
  subscribeConversation,
  unsubscribeConversation,
} from '../lib/ws.js';
import { useAuthStore } from '../stores/auth.js';
import { useChatStore } from '../stores/chat.js';
import { useErrandsStore } from '../stores/errands.js';
import { usePermissionsStore } from '../stores/permissions.js';
import { AccountMenu, type AccountUser } from './AccountMenu.js';
import { AddContactDialog } from './AddContactDialog.js';
import { EmptyState } from './EmptyState.js';
import { ErrandInbox } from './ErrandInbox.js';
import { BookOpen, Database, Menu, MessageCircle, Settings, Shield, Users } from './Icons.js';
import { LanguageSwitcherCompact } from './LanguageSwitcher.js';
import { MessageView } from './MessageView.js';
import { NewConversationButton } from './NewConversationButton.js';
import { PermissionInbox } from './PermissionInbox.js';
import { Sidebar } from './Sidebar.js';

export type Tab = 'conversations' | 'contacts' | 'memory' | 'knowledge';

const wsCitationSchema = z.object({
  doc_id: z.string().optional(),
  kb_id: z.string().optional(),
  source: z.string(),
  url: z.string().optional(),
  page: z.number().optional(),
  passage: z.string().optional(),
  trust_level: z.string().optional(),
});

const wsMessageSchema = z.object({
  id: z.string(),
  conversation_id: z.string(),
  sender_type: z.string(),
  sender_id: z.string(),
  content: z.string().nullable(),
  content_type: z.string().default('text'),
  citations: z.array(wsCitationSchema).optional(),
  in_reply_to: z.string().optional(),
  content_json: z.unknown().optional(),
});

const wsAgentStatusSchema = z.object({
  conversation_id: z.string(),
  state: z.enum(['thinking', 'tool', 'idle']),
  tool: z.string().optional(),
});

const wsConversationUpdatedSchema = z.object({ conversation_id: z.string() });

const NAV_ITEMS = [
  { id: 'conversations' as Tab, Icon: MessageCircle, labelKey: 'nav.conversations' },
  { id: 'contacts' as Tab, Icon: Users, labelKey: 'nav.contacts' },
  { id: 'memory' as Tab, Icon: BookOpen, labelKey: 'nav.memory' },
  { id: 'knowledge' as Tab, Icon: Database, labelKey: 'nav.knowledge' },
] as const satisfies { id: Tab; Icon: typeof MessageCircle; labelKey: TranslationKey }[];

function NavRail({
  tab,
  setTab,
  initials,
  isAdmin,
  onAdmin,
  onSettings,
  user,
  onLogout,
}: {
  tab: Tab;
  setTab: (t: Tab) => void;
  initials: string;
  isAdmin: boolean;
  onAdmin: () => void;
  onSettings: () => void;
  user: AccountUser | null;
  onLogout: () => void;
}) {
  const { t } = useTranslation();
  return (
    <nav className="w-[52px] lg:w-44 lg:px-3 shrink-0 flex flex-col items-center py-3 gap-0.5 bg-dark-nav border-r border-dark-border">
      {/* Logo */}
      <div className="w-8 h-8 rounded-lg bg-primary-600 flex items-center justify-center lg:self-start lg:ms-2 mb-4 shadow-lg shadow-primary-900/60">
        <span className="text-white text-xs font-bold font-mono tracking-wider">C</span>
      </div>

      {/* Navigation */}
      {NAV_ITEMS.map(({ id, Icon, labelKey }) => {
        const active = tab === id;
        return (
          <button
            type="button"
            key={id}
            onClick={() => setTab(id)}
            title={t(labelKey)}
            aria-current={active ? 'page' : undefined}
            className={`relative w-10 h-11 lg:w-full lg:justify-start lg:px-3 gap-2 flex items-center justify-center rounded-lg transition-all duration-150 group ${FOCUS_RING}
              ${
                active
                  ? 'bg-primary-600/15 text-primary-400'
                  : 'text-ink-muted hover:text-ink-secondary hover:bg-dark-hover'
              }`}
          >
            {active && (
              <span className="absolute start-0 top-1/2 -translate-y-1/2 w-[2px] h-5 bg-primary-500 rounded-e-full" />
            )}
            <Icon className="w-[18px] h-[18px] shrink-0" />
            <span className="hidden lg:inline text-sm text-start">{t(labelKey)}</span>
          </button>
        );
      })}

      <div className="flex-1" />

      {/* Language */}
      <LanguageSwitcherCompact />

      {/* Admin (admins only) */}
      {isAdmin && (
        <button
          type="button"
          onClick={onAdmin}
          title={t('nav.admin')}
          className={`w-9 h-9 flex items-center justify-center rounded-lg text-ink-muted hover:text-ink-secondary hover:bg-dark-hover transition-colors ${FOCUS_RING}`}
        >
          <Shield className="w-[18px] h-[18px]" />
        </button>
      )}

      {/* Settings */}
      <button
        type="button"
        onClick={onSettings}
        title={t('nav.settings')}
        className={`w-9 h-9 flex items-center justify-center rounded-lg text-ink-muted hover:text-ink-secondary hover:bg-dark-hover transition-colors ${FOCUS_RING}`}
      >
        <Settings className="w-[18px] h-[18px]" />
      </button>

      {/* Account menu */}
      <AccountMenu user={user} initials={initials} onLogout={onLogout} />
    </nav>
  );
}

export function ChatLayout() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const tab = NAV_ITEMS.find((item) => item.id === params.get('view'))?.id ?? 'conversations';
  const setTab = (view: Tab) => setParams(view === 'conversations' ? {} : { view });
  // Per-field selectors, not `useXStore()`. Zustand's setState replaces the
  // state object wholesale, so subscribing to the whole store re-renders this
  // component — and with it NavRail, Sidebar, both inboxes and the entire
  // message list — on every single streamed LLM token.
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const loadConversations = useChatStore((s) => s.loadConversations);
  const activeConversationId = useChatStore((s) => s.activeConversationId);
  const addMessage = useChatStore((s) => s.addMessage);
  const setPeerTurn = useChatStore((s) => s.setPeerTurn);
  const markRead = useChatStore((s) => s.markRead);
  const addPermissionRequest = usePermissionsStore((s) => s.addRequest);
  const loadPending = usePermissionsStore((s) => s.loadPending);
  const loadPendingCards = useErrandsStore((s) => s.loadPendingCards);
  const navigate = useNavigate();

  // Errand decision cards arrive by polling (not WebSocket): pull the pending
  // inbox on mount and on a fixed interval while the layout is open.
  useEffect(() => {
    // Skip the poll while the tab is hidden — this is a desktop app people
    // leave open, and an unguarded 15s timer is 5,760 requests a day per user
    // for a two-table join nobody is looking at. visibilitychange also fires
    // the fetch on return, so coming back is immediate rather than up to 15s stale.
    const tick = () => {
      if (!document.hidden) void loadPendingCards();
    };
    tick();
    const timer = setInterval(tick, 15_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [loadPendingCards]);

  useEffect(() => {
    loadConversations();
    loadPending();
    connectWs();
    // A boot-time connection may use an expired stored token; reconnect with the
    // fresh one once the first API call triggers a refresh.
    setOnTokenRefreshed(reconnectWs);

    const onValid = <T,>(type: string, schema: z.ZodType<T>, fn: (data: T) => void) =>
      onWsMessage(type, (data) => {
        const parsed = schema.safeParse(data);
        if (!parsed.success) {
          console.warn(`[ws] ${type} validation failed:`, parsed.error.issues);
          return;
        }
        fn(parsed.data);
      });

    const unsubs = [
      onValid('message.new', wsMessageSchema, (msg) => {
        addMessage({ ...msg, created_at: new Date().toISOString() });
        // Only the open thread is subscribed, so the owner is looking at this.
        if (msg.conversation_id === useChatStore.getState().activeConversationId) {
          markRead(msg.conversation_id).catch(() => {});
        }
      }),
      onValid('permission.request', permissionRequestEventSchema, addPermissionRequest),
      onValid('agent.status', wsAgentStatusSchema, ({ state, ...turn }) =>
        setPeerTurn(state === 'idle' ? null : { ...turn, state }),
      ),
      // A peer wrote somewhere — possibly a thread this list has never seen.
      onValid('conversation.updated', wsConversationUpdatedSchema, () => {
        void loadConversations();
      }),
    ];

    return () => {
      setOnTokenRefreshed(null);
      disconnectWs();
      for (const fn of unsubs) fn();
    };
  }, [loadConversations, addMessage, addPermissionRequest, setPeerTurn, markRead, loadPending]);

  // Subscribe the socket to the active conversation so its gateway broadcasts
  // (inbound peer messages, agent auto-replies) arrive in real time; unsubscribe
  // on switch/unmount. Kept separate from the socket-lifecycle effect above so
  // switching conversations never tears down the socket. ws.ts remembers the
  // desired subscription and replays it on reconnect.
  useEffect(() => {
    if (!activeConversationId) return;
    subscribeConversation(activeConversationId);
    return () => unsubscribeConversation(activeConversationId);
  }, [activeConversationId]);

  const initials = (user?.display_name ?? user?.username ?? '?').charAt(0).toUpperCase();

  const handleLogout = () => {
    disconnectWs();
    logout();
  };

  // The 52px rail plus the 260px sidebar are 312px of fixed chrome, which leaves
  // nothing for content on a phone. Below `md` they become one overlay drawer.
  const narrow = useIsNarrow();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerShown = narrow && drawerOpen;

  // Growing past the breakpoint turns the drawer back into ordinary layout, so
  // the "open" flag has to stop meaning anything or main would stay inert.
  useEffect(() => {
    if (!narrow) setDrawerOpen(false);
  }, [narrow]);

  useEffect(() => {
    if (!drawerShown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[aria-modal="true"]'))
        setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerShown]);

  const activeNavLabel = NAV_ITEMS.find((item) => item.id === tab)?.labelKey ?? 'nav.conversations';

  return (
    <div className="h-dvh flex flex-col md:flex-row bg-dark-base text-ink-primary overflow-hidden">
      {/* Below md this bar is the only way to reach navigation at all. It goes
          inert alongside the content once the drawer is open, so the hamburger
          can't be focused while claiming to be expanded and doing nothing. */}
      <header
        className="md:hidden shrink-0 h-12 flex items-center gap-2 px-3 bg-dark-nav border-b border-dark-border"
        inert={drawerShown}
      >
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          aria-label={t('nav.openMenu')}
          aria-expanded={drawerShown}
          aria-controls="app-drawer"
          className={`p-1.5 -ms-1 rounded-lg text-ink-secondary hover:text-ink-primary hover:bg-dark-hover transition-colors ${FOCUS_RING}`}
        >
          <Menu className="w-5 h-5" />
        </button>
        <span className="text-sm font-medium text-ink-primary">{t(activeNavLabel)}</span>
      </header>

      {drawerShown && (
        <button
          type="button"
          onClick={() => setDrawerOpen(false)}
          aria-label={t('nav.closeMenu')}
          className="md:hidden fixed inset-0 z-30 bg-black/50 backdrop-blur-xs"
        />
      )}

      {/*
        `md:contents` dissolves this wrapper at desktop widths, so the rail and
        sidebar stay direct flex children of the row and the wide layout is
        byte-for-byte what it was. Below md the wrapper becomes the drawer, and
        `hidden` — rather than a transform parked off-screen — is what keeps its
        controls out of the tab order while it is closed.
      */}
      <div
        id="app-drawer"
        className={`md:contents ${
          drawerShown
            ? 'fixed inset-y-0 start-0 z-40 flex animate-slide-in-start shadow-2xl shadow-black/50'
            : 'hidden'
        }`}
      >
        <NavRail
          tab={tab}
          setTab={(next) => {
            setTab(next);
            if (next !== 'conversations') setDrawerOpen(false);
          }}
          initials={initials}
          isAdmin={user?.role === 'admin'}
          onAdmin={() => navigate('/admin')}
          onSettings={() => navigate('/settings')}
          user={user}
          onLogout={handleLogout}
        />

        {(tab === 'conversations' || drawerShown) && (
          <Sidebar
            tab="conversations"
            onNavigate={() => {
              setTab('conversations');
              setDrawerOpen(false);
            }}
          />
        )}
      </div>

      {/* Inert while the drawer covers it, so Tab stays in the drawer without a
          hand-rolled focus trap. */}
      <main className="flex-1 flex flex-col min-h-0 min-w-0" inert={drawerShown}>
        <div className="flex flex-1 min-h-0 min-w-0">
          {tab !== 'conversations' ? (
            <div className="flex w-full min-w-0 p-2 md:p-6 lg:p-8">
              <div className="mx-auto flex w-full max-w-4xl min-h-0 overflow-hidden rounded-2xl border border-dark-border">
                <Sidebar
                  tab={tab}
                  onNavigate={() => {
                    setTab('conversations');
                    setDrawerOpen(false);
                  }}
                />
              </div>
            </div>
          ) : activeConversationId ? (
            <MessageView key={activeConversationId} />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6">
              <EmptyState
                icon={MessageCircle}
                title={t('nav.emptyTitle')}
                hint={t('nav.emptyHint')}
              />
              <NewConversationButton />
            </div>
          )}
        </div>

        <div className="order-first shrink-0 border-b border-dark-border bg-dark-panel px-3 md:px-6">
          <ErrandInbox />
        </div>
      </main>
      <div hidden={drawerShown} className={drawerShown ? undefined : 'contents'}>
        <PermissionInbox />
      </div>
      <AddContactDialog />
    </div>
  );
}
