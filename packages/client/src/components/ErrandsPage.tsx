import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import type { TranslationKey } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { INPUT_FIELD_CLS } from '../lib/styles.js';
import { type ErrandCard as Card, useErrandsStore } from '../stores/errands.js';
import { ErrandCard } from './ErrandCard.js';

interface Errand {
  id: string;
  title: string;
  status: string;
}
interface Event {
  id: string;
  status: string;
  note: string;
  created_at: string;
}
const labels: Record<string, TranslationKey> = {
  in_progress: 'features.running',
  waiting_peer: 'features.waitingPeer',
  waiting_input: 'features.waitingInput',
  human_control: 'features.humanControl',
  completed: 'features.completed',
  cancelled: 'features.cancelled',
};
export function ErrandsPage() {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Errand[]>([]);
  const [title, setTitle] = useState('');
  const createErrand = useErrandsStore((s) => s.createErrand);
  const creating = useErrandsStore((s) => s.creating);
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (location.hash === '#new-task') titleInput.current?.focus();
  }, []);
  const [id, setId] = useState('');
  const [detail, setDetail] = useState<{ errand: Errand; events: Event[]; cards: Card[] } | null>(
    null,
  );
  const [note, setNote] = useState('');
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const updating = useRef(false);
  const detailRequest = useRef(0);
  const load = useCallback(async () => {
    const result = await api.get<{ errands: Errand[] }>('/errands');
    setRows(result.errands);
    setId((current) => current || result.errands[0]?.id || '');
  }, []);
  useEffect(() => {
    void load().catch(() => setError(true));
  }, [load]);
  useEffect(() => {
    setDetail(null);
    setNote('');
    detailRequest.current++;
    if (!id) return;
    let current = true;
    const refresh = () => {
      const ticket = ++detailRequest.current;
      if (!document.hidden && !updating.current)
        void api
          .get<typeof detail>(`/errands/${id}`)
          .then((d) => {
            if (current && ticket === detailRequest.current) setDetail(d);
          })
          .catch(() => {
            if (current && ticket === detailRequest.current) setError(true);
          });
    };
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [id]);
  const update = async (status: string) => {
    setBusy(true);
    updating.current = true;
    detailRequest.current++;
    setError(false);
    try {
      await api.post(`/errands/${id}/progress`, { status, note });
      setNote('');
      setDetail(await api.get(`/errands/${id}`));
      await load();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      updating.current = false;
    }
  };
  return (
    <main className="max-w-3xl mx-auto p-6 space-y-5 text-ink-primary">
      <Link to="/">{t('features.back')}</Link>
      <h1 className="font-display text-3xl">{t('features.tasks')}</h1>
      <p className="text-xs text-ink-secondary">{t('features.taskHint')}</p>
      <form
        className="rounded-xl border border-dark-border bg-dark-panel p-4 space-y-3"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!title.trim() || creating) return;
          setError(false);
          if (!(await createErrand(title.trim()))) {
            setError(true);
            return;
          }
          setTitle('');
          await load().catch(() => setError(true));
        }}
      >
        <label className="block font-medium" htmlFor="new-task">
          {t('errand.createTitle')}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={titleInput}
            id="new-task"
            maxLength={255}
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('errand.titlePlaceholder')}
            className={`${INPUT_FIELD_CLS} flex-1 min-w-36`}
          />
          <button
            type="submit"
            disabled={!title.trim() || creating}
            className="rounded-lg px-4 py-2 bg-primary-600 text-white disabled:opacity-50"
          >
            {t(creating ? 'errand.creating' : 'errand.create')}
          </button>
        </div>
      </form>
      {rows.length > 0 && (
        <nav aria-label={t('features.tasks')} className="grid gap-2 sm:grid-cols-2">
          {rows.map((row) => (
            <button
              key={row.id}
              type="button"
              disabled={busy}
              aria-current={id === row.id ? 'true' : undefined}
              onClick={() => setId(row.id)}
              className={`flex min-w-0 items-center justify-between gap-3 text-start rounded-xl border p-3 ${id === row.id ? 'border-primary-500 bg-dark-active' : 'border-dark-border bg-dark-panel hover:bg-dark-hover'}`}
            >
              <span className="truncate">{row.title}</span>
              <span className="shrink-0 text-xs text-ink-secondary">
                {t(labels[row.status] ?? 'features.running')}
              </span>
            </button>
          ))}
        </nav>
      )}
      {detail && (
        <section className="space-y-4 rounded-xl border border-dark-border bg-dark-panel p-5">
          <h2>
            {detail.errand.title} · {t(labels[detail.errand.status] ?? 'features.running')}
          </h2>
          {!['completed', 'cancelled'].includes(detail.errand.status) && (
            <>
              <label className="block text-sm">
                {t('features.note')}
                <textarea
                  maxLength={4000}
                  className={INPUT_FIELD_CLS}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <div className="flex gap-4 flex-wrap">
                {(
                  [
                    'in_progress',
                    'waiting_peer',
                    'waiting_input',
                    'human_control',
                    'completed',
                    'cancelled',
                  ] as const
                ).map((status) => (
                  <button
                    key={status}
                    type="button"
                    disabled={busy}
                    className="border border-dark-border rounded-lg px-3 py-2 text-xs"
                    onClick={() => update(status)}
                  >
                    {t(labels[status] ?? 'features.running')}
                  </button>
                ))}
              </div>
            </>
          )}
          {detail.errand.status !== 'human_control' &&
            !['completed', 'cancelled'].includes(detail.errand.status) &&
            detail.cards
              .filter((c) => c.decision === undefined || c.decision === 'pending')
              .map((card) => (
                <ErrandCard key={card.id} card={{ ...card, errand_title: detail.errand.title }} />
              ))}
          <ol className="space-y-3">
            {detail.events.map((event) => (
              <li key={event.id} className="border-s-2 border-dark-border ps-4 text-sm">
                <p>
                  {t(labels[event.status] ?? 'features.running')} ·{' '}
                  {new Date(event.created_at).toLocaleString()}
                </p>
                <p className="whitespace-pre-wrap text-ink-secondary">{event.note}</p>
              </li>
            ))}
          </ol>
        </section>
      )}
      {error && <p role="alert">{t('features.failed')}</p>}
    </main>
  );
}
