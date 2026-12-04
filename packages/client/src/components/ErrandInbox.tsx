import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useErrandsStore } from '../stores/errands.js';
import { ErrandCard } from './ErrandCard.js';
import { Plus } from './Icons.js';

export function ErrandInbox() {
  const { t } = useTranslation();
  const pendingCards = useErrandsStore((s) => s.pendingCards);
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <div className="flex items-center justify-end gap-2 py-2">
        <Link
          className="rounded-lg px-3 py-2 text-sm text-ink-secondary hover:bg-dark-hover"
          to="/tasks"
        >
          {t('features.tasks')}
        </Link>
        {pendingCards.length > 0 && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="rounded-lg border border-dark-border px-3 py-2 text-sm text-peer-300"
          >
            {t('errand.inboxTitle')} · {pendingCards.length}
          </button>
        )}
        <Link
          to="/tasks#new-task"
          className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-dark-border bg-dark-card text-sm"
        >
          <Plus className="size-4" />
          {t('errand.createTitle')}
        </Link>
      </div>
      {open && pendingCards.length > 0 && (
        <div className="absolute top-full end-0 z-20 w-80 max-w-full max-h-[55dvh] overflow-y-auto rounded-xl bg-dark-panel p-2 shadow-xl space-y-2">
          {pendingCards.map((card) => (
            <ErrandCard key={card.id} card={card} />
          ))}
        </div>
      )}
    </div>
  );
}
