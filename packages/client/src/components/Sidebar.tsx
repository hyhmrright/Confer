import { useTranslation } from 'react-i18next';
import { useContactsStore } from '../stores/contacts.js';
import type { Tab } from './ChatLayout.js';
import { ContactList } from './ContactList.js';
import { ConversationsPanel } from './ConversationsPanel.js';
import { KnowledgePage } from './KnowledgePage.js';
import { MemoryPage } from './MemoryPage.js';
import { PanelHeader } from './PanelHeader.js';

/* ── Contacts panel ── */
function ContactsPanel({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation();
  const openDialog = useContactsStore((s) => s.openDialog);
  return (
    <div className="flex flex-col h-full min-h-0">
      <PanelHeader
        title={t('contacts.title')}
        actionLabel={t('contacts.add')}
        onAction={openDialog}
      />
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        <ContactList onNavigate={onNavigate} />
      </div>
    </div>
  );
}

/* ── Root sidebar ── */
export function Sidebar({
  tab,
  onNavigate,
}: {
  tab: Tab;
  /** Called when a panel selection should dismiss the narrow-viewport drawer. */
  onNavigate?: () => void;
}) {
  return (
    <aside
      className={
        tab === 'conversations'
          ? 'w-[calc(100vw-52px)] max-w-[320px] md:w-64 lg:w-72 shrink-0 flex flex-col bg-dark-panel border-e border-dark-border overflow-hidden'
          : 'flex flex-col w-full min-h-0 bg-dark-panel overflow-hidden'
      }
    >
      {tab === 'conversations' ? (
        <ConversationsPanel onNavigate={onNavigate} />
      ) : tab === 'contacts' ? (
        <ContactsPanel onNavigate={onNavigate} />
      ) : tab === 'memory' ? (
        <MemoryPage />
      ) : (
        <KnowledgePage />
      )}
    </aside>
  );
}
