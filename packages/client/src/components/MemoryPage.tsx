import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../lib/api.js';
import { formatShortDateTime } from '../lib/format-date.js';
import { useMemoriesStore } from '../stores/memories.js';
import { CreateMemoryForm } from './CreateMemoryForm.js';
import { EmptyState } from './EmptyState.js';
import { Trash } from './Icons.js';
import { LoadingDots } from './LoadingDots.js';
import { MemoryEditor } from './MemoryEditor.js';
import { PanelHeader } from './PanelHeader.js';
import { SearchField } from './SearchField.js';

export function MemoryPage() {
  const { t } = useTranslation();
  const memories = useMemoriesStore((s) => s.memories);
  const loading = useMemoriesStore((s) => s.loading);
  const loadMemories = useMemoriesStore((s) => s.loadMemories);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const updateMemory = useMemoriesStore((s) => s.updateMemory);
  const deleteMemory = useMemoriesStore((s) => s.deleteMemory);
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    loadMemories();
  }, [loadMemories]);

  const filtered = memories.filter(
    (m) =>
      (!pinnedOnly || m.pinned) &&
      (m.title.toLowerCase().includes(query.toLowerCase()) ||
        m.content.toLowerCase().includes(query.toLowerCase())),
  );

  return (
    <div className="flex flex-col h-full min-h-0">
      <PanelHeader
        title={t('memory.title')}
        actionLabel={t('common.new')}
        onAction={() => setShowForm((v) => !v)}
      />
      <SearchField
        name="memory-search"
        value={query}
        onChange={setQuery}
        placeholder={t('memory.searchPlaceholder')}
      />

      <label className="flex items-center gap-2 px-4 py-2 text-xs text-ink-secondary">
        <input
          type="checkbox"
          checked={pinnedOnly}
          onChange={(e) => setPinnedOnly(e.target.checked)}
        />
        {t('memory.pinned')}
      </label>
      {notice && <p role="status">{notice}</p>}

      {/* New memory form */}
      {showForm && (
        <CreateMemoryForm
          onCancel={() => setShowForm(false)}
          onSaved={(queued) => {
            setShowForm(false);
            setNotice(t(queued ? 'memory.changeQueued' : 'memory.saved'));
          }}
        />
      )}

      {/* Memory list */}
      <div className="flex-1 overflow-y-auto scrollbar-thin p-3 space-y-2">
        {loading ? (
          <div className="flex justify-center pt-8">
            <LoadingDots />
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            title={t(query || pinnedOnly ? 'memory.noMatches' : 'memory.empty')}
            hint={query || pinnedOnly ? undefined : t('memory.emptyHint')}
          />
        ) : (
          filtered.map((mem) => (
            <div
              key={mem.id}
              className={`rounded-xl border p-3 group transition-colors
                ${
                  mem.pinned
                    ? 'border-primary-600/25 bg-primary-600/8'
                    : 'border-dark-border bg-dark-card hover:border-dark-border/80'
                }`}
            >
              <div className="flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    {mem.pinned && (
                      <span className="text-[10px] font-medium text-primary-400 bg-primary-600/15 px-1.5 py-0.5 rounded-sm border border-primary-600/20 shrink-0">
                        {t('memory.pinned')}
                      </span>
                    )}
                    {mem.source === 'auto' && (
                      <span
                        className="text-[10px] font-medium text-ink-muted bg-dark-border px-1.5 py-0.5 rounded-sm shrink-0"
                        title={t('memory.autoTitle')}
                      >
                        {t('memory.auto')}
                      </span>
                    )}
                    {/* Warmer than the 'auto' chip on purpose: this one came in
                        over A2A, so it is the one worth a second look. */}
                    {mem.source === 'a2a' && (
                      <span
                        className="text-[10px] font-medium text-amber-300/90 bg-amber-400/10 px-1.5 py-0.5 rounded-sm border border-amber-400/20 shrink-0"
                        title={t('memory.a2aTitle')}
                      >
                        {t('memory.a2a')}
                      </span>
                    )}
                    <h3 className="text-xs font-semibold text-ink-primary truncate">{mem.title}</h3>
                  </div>
                  <p className="text-sm text-ink-secondary mt-1 leading-relaxed whitespace-pre-wrap line-clamp-3">
                    {mem.content}
                  </p>
                  <MemoryEditor id={mem.id} content={mem.content} />
                  {mem.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-2">
                      {mem.tags.map((tag) => (
                        <span
                          key={tag}
                          className="text-[10px] text-ink-muted bg-dark-border px-1.5 py-0.5 rounded-sm font-mono"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="eyebrow text-ink-muted mt-1.5">
                    {formatShortDateTime(mem.updated_at)}
                  </p>
                </div>
                <div className="flex flex-col gap-1 hover:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity shrink-0">
                  <button
                    type="button"
                    onClick={() => updateMemory(mem.id, { pinned: !mem.pinned })}
                    className={`p-1 rounded transition-colors
                      ${
                        mem.pinned
                          ? 'text-primary-400 hover:text-primary-300'
                          : 'text-ink-muted hover:text-primary-400'
                      }`}
                    title={mem.pinned ? t('memory.unpin') : t('memory.pin')}
                  >
                    <svg
                      aria-hidden="true"
                      className="w-3.5 h-3.5"
                      viewBox="0 0 24 24"
                      fill={mem.pinned ? 'currentColor' : 'none'}
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path d="M12 2L8 8H2l5 4-2 9 7-4 7 4-2-9 5-4h-6z" strokeLinejoin="round" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      deleteMemory(mem.id).catch((err: unknown) =>
                        setNotice(
                          t(
                            err instanceof ApiError && err.code === 'memory_delete_unavailable'
                              ? 'memory.changeQueued'
                              : 'features.failed',
                          ),
                        ),
                      )
                    }
                    className="p-1 rounded-sm text-ink-muted hover:text-red-400 hover:bg-red-900/20 transition-colors"
                    title={t('memory.delete')}
                  >
                    <Trash className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
