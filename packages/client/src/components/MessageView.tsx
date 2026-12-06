import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ATTACHMENT_ACCEPT,
  MAX_ATTACHMENTS,
  useAttachmentUploads,
} from '../hooks/use-attachment-uploads.js';
import { DISABLED, DISABLED_FILLED, FOCUS_RING } from '../lib/styles.js';
import { useChatStore } from '../stores/chat.js';
import { ExportMenu } from './ExportMenu.js';
import { Bot, Paperclip, Send, X } from './Icons.js';
import { LoadingDots } from './LoadingDots.js';
import { MessageBubble } from './MessageBubble.js';
import { StreamingMessage } from './StreamingMessage.js';

export function MessageView() {
  const { t } = useTranslation();
  // Per-field selectors. `useChatStore()` returns the whole state object, whose
  // identity changes on every set — including the per-token stream updates,
  // which would re-render this entire list. Note what is *absent*: streamContent
  // and streamCitations are subscribed to by StreamingMessage alone.
  const messages = useChatStore((s) => s.messages);
  const messagesLoading = useChatStore((s) => s.messagesLoading);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const streaming = useChatStore((s) => s.streaming);
  const agentStatus = useChatStore((s) => s.agentStatus);
  const activeConversationId = useChatStore((s) => s.activeConversationId);
  // Only this thread's peer turn; one running in another thread is not news here.
  const peerTurn = useChatStore((s) =>
    s.peerTurn?.conversation_id === s.activeConversationId ? s.peerTurn : null,
  );
  const hasOlderMessages = useChatStore((s) => s.hasOlderMessages);
  const loadingOlder = useChatStore((s) => s.loadingOlder);
  const loadOlderMessages = useChatStore((s) => s.loadOlderMessages);
  // Selecting the name itself, rather than the conversations array, keeps this
  // to a string comparison — the header does not re-render when an unrelated
  // conversation's unread count changes.
  const conversationName = useChatStore(
    (s) =>
      s.conversations.find((c) => c.id === s.activeConversationId)?.name ??
      s.activeConversationName,
  );
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const files = useAttachmentUploads();
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRaf = useRef(0);

  // Keyed on the *last* message rather than the array: loading older history
  // prepends, and depending on `messages` would yank the reader to the bottom
  // the moment they asked to see further back. Scrolling to follow the stream
  // lives in StreamingMessage, the only subscriber left to it.
  const lastMessageId = messages[messages.length - 1]?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll trigger
  useEffect(() => {
    cancelAnimationFrame(scrollRaf.current);
    scrollRaf.current = requestAnimationFrame(() => {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(scrollRaf.current);
  }, [lastMessageId]);

  useEffect(() => {
    if (!streaming && textareaRef.current) textareaRef.current.focus();
  }, [streaming]);

  const handleSend = async () => {
    const text = input.trim();
    const attachments = files.ready;
    if ((!text && attachments.length === 0) || sending || files.uploading) return;

    setSendFailed(false);
    setSending(true);
    try {
      await sendMessage(text, attachments);
      setInput('');
      files.clear();
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    } catch {
      setSendFailed(true);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.nativeEvent.isComposing &&
      e.nativeEvent.keyCode !== 229
    ) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };

  const canSend =
    (input.trim().length > 0 || files.ready.length > 0) &&
    !files.uploading &&
    !sending &&
    !streaming;

  // The owner's own reply wins the header; a peer turn shows only when idle.
  let activity: string | null = null;
  if (streaming) activity = agentStatus ?? t('message.thinking');
  else if (peerTurn?.state === 'tool' && peerTurn.tool)
    activity = t('message.statusCallingTool', { tool: peerTurn.tool });
  else if (peerTurn) activity = t('message.statusAnsweringPeer');

  return (
    <div className="flex-1 flex flex-col bg-dark-base min-w-0 overflow-hidden">
      {/* Chat header */}
      <div className="h-[52px] shrink-0 flex items-center gap-3 px-6 border-b border-dark-border bg-dark-panel/40">
        <h1 className="font-display text-base text-ink-primary truncate min-w-0">
          {conversationName ?? t('message.title')}
        </h1>
        <div className="ms-auto shrink-0 flex items-center gap-3">
          {activity && (
            <div className="flex items-center gap-1.5 eyebrow text-primary-400">
              <span className="w-1.5 h-1.5 rounded-full bg-primary-400 animate-pulse" />
              {activity}
            </div>
          )}
          {activeConversationId && <ExportMenu conversationId={activeConversationId} />}
        </div>
      </div>

      {/*
        The measure is capped and centred. Entries run the full width of their
        column now that the bubbles are gone, and on a 1440px window that put a
        140-character line in front of the reader — unreadable for prose, while
        the tables that need the width still get 860px.
      */}
      <div className="flex-1 overflow-y-auto scrollbar-thin px-4 md:px-6 py-6">
        <div className="mx-auto w-full max-w-[860px] space-y-6">
          {messagesLoading && messages.length === 0 ? (
            <div className="flex items-center justify-center py-20">
              <LoadingDots size="md" />
            </div>
          ) : messages.length === 0 && !streaming ? (
            <div className="flex flex-col items-center justify-center py-24 gap-2 text-center">
              <Bot className="w-7 h-7 text-ink-muted opacity-40" />
              <p className="font-display text-lg text-ink-secondary">{t('message.start')}</p>
            </div>
          ) : null}

          {hasOlderMessages && (
            <button
              type="button"
              onClick={loadOlderMessages}
              disabled={loadingOlder}
              className={`w-full py-2 eyebrow text-ink-muted hover:text-ink-secondary hover:bg-dark-hover rounded-lg ${DISABLED} transition-colors ${FOCUS_RING}`}
            >
              {loadingOlder ? t('common.loading') : t('message.loadOlder')}
            </button>
          )}

          {messages.map((msg) => (
            <MessageBubble key={msg.id} message={msg} />
          ))}

          {/* The in-flight reply, and the typing indicator that precedes its first
              token. Both live behind this one boundary so the per-token state
              never reaches the list above. */}
          {streaming && <StreamingMessage scrollAnchor={bottomRef} />}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Input */}
      <div className="px-3 md:px-6 pb-4 pt-1 shrink-0 mx-auto w-full max-w-[908px]">
        {/* The composer's focus indicator lives here rather than on the textarea:
            the bordered wrapper is what reads as the control, and the textarea
            inside it keeps `outline-hidden` so the two don't both draw.

            A border change, not a ring. The composer takes focus programmatically
            whenever a reply finishes, and a textarea always matches
            `:focus-visible` while focused, so the old 2px seal ring was in
            practice permanently lit around the widest element on screen — the
            loudest thing in the window, signalling something that is almost
            always true. primary-500 as a border measures 4.57:1 against the page
            and 4.39:1 against the field, both well past the 3:1 WCAG 2.4.11 asks
            of a focus indicator, so the quiet version is the compliant one too. */}
        <div className="rounded-xl border border-dark-border bg-dark-input transition-colors focus-within:border-primary-500">
          {sendFailed && (
            <p role="alert" className="px-3 pt-3 text-sm text-red-300">
              {t('features.failed')}
            </p>
          )}
          {files.uploads.length > 0 && (
            <ul className="flex flex-wrap items-center gap-2 px-3 pt-3 pb-0">
              {files.uploads.map((u) => (
                <li
                  key={u.key}
                  className={`flex items-center gap-2 px-2.5 py-1 rounded-md border text-xs min-w-0 ${
                    u.status === 'error'
                      ? 'bg-red-900/20 border-red-800/40 text-red-300'
                      : 'bg-primary-600/10 border-primary-600/20 text-primary-300'
                  }`}
                >
                  <Paperclip className="w-3 h-3 shrink-0" />
                  <span className="truncate max-w-48">{u.name}</span>
                  {u.status === 'uploading' && (
                    <span className="shrink-0">{t('message.uploading')}</span>
                  )}
                  {u.status === 'error' && (
                    <span role="alert">{t(`message.${u.errorKey ?? 'uploadFailed'}`)}</span>
                  )}
                  <button
                    type="button"
                    onClick={() => files.remove(u.key)}
                    aria-label={t('message.removeAttachment', { name: u.name })}
                    className="shrink-0 hover:text-red-400 transition-colors ms-1"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="flex items-end gap-1 px-2 py-2">
            <input
              ref={files.fileInputRef}
              type="file"
              multiple
              accept={ATTACHMENT_ACCEPT}
              className="hidden"
              onChange={files.handleFileChange}
            />
            <button
              type="button"
              onClick={files.openFilePicker}
              disabled={sending || streaming || files.uploads.length >= MAX_ATTACHMENTS}
              className={`p-2 text-ink-muted hover:text-primary-400 hover:bg-primary-600/10 rounded-lg ${DISABLED} transition-colors shrink-0`}
              title={t('message.uploadFile')}
            >
              <Paperclip className="w-4 h-4" />
            </button>

            <textarea
              ref={textareaRef}
              name="message-input"
              aria-label={t('message.composerPlaceholder')}
              value={input}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              placeholder={t('message.composerPlaceholder')}
              rows={1}
              className="flex-1 bg-transparent text-ink-primary text-sm leading-relaxed resize-none
                min-w-0 focus:outline-hidden placeholder:text-ink-muted py-1.5 px-1 max-h-40 scrollbar-thin"
              disabled={sending || streaming}
            />

            <button
              type="button"
              onClick={handleSend}
              aria-label={t('message.send')}
              disabled={!canSend}
              className={`p-2 rounded-lg bg-primary-600 text-white hover:bg-primary-500
                ${DISABLED_FILLED} transition-all shrink-0`}
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
