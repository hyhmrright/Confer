import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type MessageHit, useMessageSearch } from '../hooks/use-message-search.js';
import { formatShortDateTime } from '../lib/format-date.js';
import { snippetAround } from '../lib/snippet.js';
import { FOCUS_RING } from '../lib/styles.js';
import { useChatStore } from '../stores/chat.js';
import { Archive, Bot, Pencil, Trash } from './Icons.js';
import { NewConversationButton } from './NewConversationButton.js';
import { SearchField } from './SearchField.js';

type Conversation = ReturnType<typeof useChatStore.getState>['conversations'][number];

const ROW_ACTION = `p-2 rounded text-ink-muted transition-colors ${FOCUS_RING}`;

// `onNavigate` fires once a conversation becomes the active one. On a narrow
// viewport the panel is inside the drawer covering the messages, so picking a
// conversation has to dismiss it or the user never sees what they picked.
export function ConversationsPanel({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  // Per-field selectors: this panel is always mounted alongside the message
  // view, so subscribing to the whole chat store would re-render the entire
  // conversation list on every streamed token.
  const conversations = useChatStore((s) => s.conversations);
  const showArchived = useChatStore((s) => s.showArchived);
  const setShowArchived = useChatStore((s) => s.setShowArchived);
  const selectConversation = useChatStore((s) => s.selectConversation);

  const activeId = useChatStore((s) => s.activeConversationId);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const showUnread = unreadOnly && !showArchived && !query.trim();
  const filtered = conversations.filter(
    (c) =>
      (!showUnread || (c.id !== activeId && (c.unread_count ?? 0) > 0)) &&
      (c.name ?? '').toLowerCase().includes(query.trim().toLowerCase()),
  );
  // Names are matched on the list in hand; message text only the server has.
  const { hits, searching } = useMessageSearch(query);

  const handleSelect = async (id: string, name?: string) => {
    await selectConversation(id, name);
    onNavigate?.();
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-dark-border px-4 py-4">
        <h2 className="font-semibold text-ink-primary">
          {showArchived ? t('conversations.showArchived') : t('conversations.title')}
        </h2>
        <NewConversationButton onNavigate={onNavigate} />
      </header>
      <SearchField
        name="conversation-search"
        value={query}
        onChange={setQuery}
        placeholder={t('conversations.searchPlaceholder')}
      />

      {!showArchived && !query.trim() && (
        <label className="flex items-center gap-2 px-4 py-2 text-xs text-ink-secondary">
          <input
            type="checkbox"
            checked={unreadOnly}
            onChange={(e) => setUnreadOnly(e.target.checked)}
          />
          {t('conversations.unreadOnly')}
        </label>
      )}
      {/* List */}
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {filtered.length === 0 && !query.trim() ? (
          <div className="flex flex-col items-center justify-center h-full py-12 text-ink-muted">
            <p className="text-xs">
              {showUnread
                ? t('conversations.noUnread')
                : showArchived
                  ? t('conversations.archivedEmpty')
                  : t('conversations.empty')}
            </p>
          </div>
        ) : (
          filtered.map((conv) => (
            <ConversationRow
              key={conv.id}
              conv={conv}
              archived={showArchived}
              onSelect={() => handleSelect(conv.id)}
            />
          ))
        )}
        {query.trim() && (
          <MessageResults
            hits={hits}
            searching={searching}
            query={query.trim()}
            onSelect={(hit) =>
              handleSelect(hit.conversation_id, hit.conversation_name ?? undefined)
            }
          />
        )}
      </div>

      <button
        type="button"
        onClick={() => setShowArchived(!showArchived)}
        className={`shrink-0 flex items-center gap-2 px-4 py-2.5 border-t border-dark-border eyebrow text-ink-muted hover:text-ink-secondary hover:bg-dark-hover ${FOCUS_RING}`}
      >
        <Archive className="w-3.5 h-3.5" />
        {showArchived ? t('conversations.showActive') : t('conversations.showArchived')}
      </button>
    </div>
  );
}

function ConversationRow({
  conv,
  archived,
  onSelect,
}: {
  conv: Conversation;
  archived: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const active = useChatStore((s) => s.activeConversationId === conv.id);
  const renameConversation = useChatStore((s) => s.renameConversation);
  const setArchived = useChatStore((s) => s.setArchived);
  const deleteConversation = useChatStore((s) => s.deleteConversation);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const actionFailed = () => setFailed(true);
  // The draft name while renaming; null when not.
  const [draft, setDraft] = useState<string | null>(null);

  const title = conv.name ?? t('conversations.untitled', { id: conv.id.slice(0, 6) });
  // The open thread is being read as it arrives, whatever the last list said.
  const unread = active ? 0 : (conv.unread_count ?? 0);

  const commitRename = () => {
    const name = draft?.trim();
    setDraft(null);
    if (name && name !== conv.name) void renameConversation(conv.id, name).catch(actionFailed);
  };

  return (
    <div
      className={`relative group transition-colors duration-100
        ${active ? 'bg-dark-active' : 'hover:bg-dark-hover'}`}
    >
      {active && (
        <span className="absolute start-0 top-1/2 -translate-y-1/2 w-[2px] h-7 bg-primary-500 rounded-e-full" />
      )}
      <div className="w-full flex items-center gap-3 px-4 py-3">
        <div
          className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-colors
          ${active ? 'bg-primary-600/20' : 'bg-dark-border'}`}
        >
          <Bot className={`w-[15px] h-[15px] ${active ? 'text-primary-400' : 'text-ink-muted'}`} />
        </div>
        {draft !== null ? (
          <input
            // biome-ignore lint/a11y/noAutofocus: opened by an explicit Rename click, so focus is where the user asked for it
            autoFocus
            aria-label={t('conversations.renameLabel')}
            value={draft}
            maxLength={255}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') setDraft(null);
            }}
            className="flex-1 min-w-0 bg-dark-input border border-dark-border rounded px-2 py-1 text-xs text-ink-primary focus:outline-hidden focus:border-primary-500"
          />
        ) : (
          <button
            type="button"
            onClick={onSelect}
            className="flex-1 min-w-0 text-start cursor-pointer"
          >
            <p
              className={`text-xs font-medium truncate transition-colors
              ${active || unread > 0 ? 'text-ink-primary' : 'text-ink-secondary'}`}
            >
              {title}
            </p>
            <p className="eyebrow text-ink-muted mt-0.5">{formatShortDateTime(conv.updated_at)}</p>
          </button>
        )}
        {unread > 0 && draft === null && (
          <span
            role="status"
            aria-label={t('conversations.unread', { count: unread })}
            className="shrink-0 min-w-5 h-5 px-1.5 rounded-full bg-primary-600 text-white text-[10px] font-medium flex items-center justify-center"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
        {draft === null && (
          <button
            type="button"
            aria-label={t('conversations.actions', { title })}
            aria-expanded={actionsOpen}
            onClick={() => {
              setActionsOpen(!actionsOpen);
              setFailed(false);
            }}
            className="size-9 shrink-0 rounded-lg text-ink-secondary hover:bg-dark-active"
          >
            •••
          </button>
        )}
      </div>
      {failed && (
        <p className="px-3 text-xs text-red-300" role="alert">
          {t('features.failed')}
        </p>
      )}
      {actionsOpen && draft === null && (
        <div className="flex justify-end items-center gap-2 px-3 pb-2">
          <button
            type="button"
            onClick={() => setDraft(conv.name ?? '')}
            className={`${ROW_ACTION} hover:text-ink-primary`}
            title={t('conversations.rename')}
            aria-label={t('conversations.rename')}
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setArchived(conv.id, !archived).catch(actionFailed)}
            className={`${ROW_ACTION} hover:text-ink-primary`}
            title={archived ? t('conversations.unarchive') : t('conversations.archive')}
            aria-label={archived ? t('conversations.unarchive') : t('conversations.archive')}
          >
            <Archive className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => deleteConversation(conv.id).catch(actionFailed)}
            className={`${ROW_ACTION} hover:text-red-400 hover:bg-red-900/20`}
            title={t('conversations.delete')}
            aria-label={t('conversations.delete')}
          >
            <Trash className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

function MessageResults({
  hits,
  searching,
  query,
  onSelect,
}: {
  hits: MessageHit[];
  searching: boolean;
  query: string;
  onSelect: (hit: MessageHit) => void;
}) {
  const { t } = useTranslation();
  return (
    <section aria-label={t('conversations.messageResults')} className="border-t border-dark-border">
      <h2 className="px-4 pt-3 pb-1 eyebrow text-ink-muted">{t('conversations.messageResults')}</h2>
      {hits.length === 0 ? (
        <p className="px-4 py-3 text-xs text-ink-muted">
          {searching ? t('common.loading') : t('conversations.noMessageResults')}
        </p>
      ) : (
        hits.map((hit) => (
          <button
            key={hit.message_id}
            type="button"
            onClick={() => onSelect(hit)}
            className={`w-full text-start px-4 py-2.5 hover:bg-dark-hover ${FOCUS_RING}`}
          >
            <p className="text-xs text-ink-secondary truncate">
              {hit.conversation_name ??
                t('conversations.untitled', { id: hit.conversation_id.slice(0, 6) })}
            </p>
            <p className="text-xs text-ink-primary line-clamp-2 mt-0.5">
              {snippetAround(hit.content, query)}
            </p>
            <p className="eyebrow text-ink-muted mt-0.5">{formatShortDateTime(hit.created_at)}</p>
          </button>
        ))
      )}
    </section>
  );
}
