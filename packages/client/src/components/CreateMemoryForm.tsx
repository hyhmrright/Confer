import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../lib/api.js';
import { INPUT_CLS } from '../lib/styles.js';
import { useMemoriesStore } from '../stores/memories.js';
import { PanelForm } from './PanelForm.js';

export function CreateMemoryForm({
  content = '',
  onCancel,
  onSaved,
}: {
  content?: string;
  onCancel: () => void;
  onSaved: (queued: boolean) => void;
}) {
  const { t } = useTranslation();
  const createMemory = useMemoriesStore((s) => s.createMemory);
  const [newTitle, setNewTitle] = useState(content.trim().split('\n')[0]?.slice(0, 80) ?? '');
  const [newContent, setNewContent] = useState(content);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleCreate = async () => {
    if (!newTitle.trim() || !newContent.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      await createMemory(newTitle.trim(), newContent.trim());
      onSaved(false);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      if (code === 'memory_index_unavailable') {
        onSaved(true);
        return;
      }
      setSaveError(
        code === 'embedding_unavailable' ? t('memory.noEmbedding') : t('memory.saveFailed'),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <PanelForm
      error={saveError}
      onCancel={onCancel}
      onSubmit={handleCreate}
      submitDisabled={saving || !newTitle.trim() || !newContent.trim()}
      submitLabel={saving ? t('common.saving') : t('common.save')}
    >
      <input
        value={newTitle}
        onChange={(e) => setNewTitle(e.target.value)}
        maxLength={255}
        aria-label={t('memory.titlePlaceholder')}
        placeholder={t('memory.titlePlaceholder')}
        className={INPUT_CLS}
      />
      <textarea
        value={newContent}
        onChange={(e) => setNewContent(e.target.value)}
        aria-label={t('memory.contentPlaceholder')}
        placeholder={t('memory.contentPlaceholder')}
        rows={3}
        className={`${INPUT_CLS} resize-none`}
      />
    </PanelForm>
  );
}
