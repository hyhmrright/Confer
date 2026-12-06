import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useChatStore } from '../stores/chat.js';
import { Plus } from './Icons.js';

export function NewConversationButton({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const start = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const chat = useChatStore.getState();
      if (chat.showArchived) await chat.setShowArchived(false);
      await chat.selectConversation(await chat.createConversation());
      onNavigate?.();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={start}
        className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-60"
      >
        <Plus className="size-4" />
        {t('conversations.new')}
      </button>
      {failed && (
        <p role="alert" className="text-xs text-red-300">
          {t('features.failed')}
        </p>
      )}
    </div>
  );
}
