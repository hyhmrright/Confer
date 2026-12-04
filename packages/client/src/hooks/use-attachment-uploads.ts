import { type ChangeEvent, type RefObject, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { CHAT_IMAGE_LIMIT, prepareChatImage } from '../lib/prepare-chat-image.js';
import type { AttachmentMeta } from '../stores/chat.js';

/** The gateway's limit per message. */
export const MAX_ATTACHMENTS = 5;

/** What the file picker offers: the images and documents the gateway reads. */
export const ATTACHMENT_ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,.pdf,.docx,.xlsx,.txt,.md,.csv,.json,.yaml,.yml,.toml,.xml,.html,.css,.js,.ts,.tsx,.py,.go,.rs,.java,.c,.cpp,.sh';

export interface PendingUpload {
  key: string;
  name: string;
  status: 'uploading' | 'done' | 'error';
  errorKey?: 'uploadImageLimit' | 'uploadDocumentLimit' | 'uploadFormat';
  meta?: AttachmentMeta;
}

export interface AttachmentUploads {
  uploads: PendingUpload[];
  /** The uploads ready to send with the next message. */
  ready: AttachmentMeta[];
  uploading: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  handleFileChange: (e: ChangeEvent<HTMLInputElement>) => void;
  openFilePicker: () => void;
  remove: (key: string) => void;
  clear: () => void;
}

// Files the composer will send with the next message. Each is uploaded as soon
// as it is picked, so sending is just naming them; the gateway reads documents
// and checks images at upload, and a refusal shows on the chip that caused it.
export function useAttachmentUploads(): AttachmentUploads {
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const patch = (key: string, change: Partial<PendingUpload>) =>
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...change } : u)));

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])].slice(0, MAX_ATTACHMENTS - uploads.length);
    e.target.value = '';
    for (const file of files) {
      const key = `${file.name}:${file.size}:${Math.random()}`;
      setUploads((list) => [...list, { key, name: file.name, status: 'uploading' }]);
      const upload = async () => {
        const image = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type);
        let prepared: File;
        try {
          prepared = await prepareChatImage(file);
        } catch {
          patch(key, { status: 'error', errorKey: 'uploadImageLimit' });
          return;
        }
        const limitKey = image ? 'uploadImageLimit' : 'uploadDocumentLimit';
        if (prepared.size > (image ? CHAT_IMAGE_LIMIT : 10 * 1024 * 1024)) {
          patch(key, { status: 'error', errorKey: limitKey });
          return;
        }
        const form = new FormData();
        form.append('file', prepared);
        try {
          const { attachment } = await api.postForm<{ attachment: AttachmentMeta }>(
            '/attachments',
            form,
          );
          patch(key, { status: 'done', meta: attachment });
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
          const errorKey =
            code === 'unsupported_format'
              ? 'uploadFormat'
              : code === 'file_too_large'
                ? limitKey
                : undefined;
          patch(key, { status: 'error', errorKey });
        }
      };
      void upload();
    }
  };

  return {
    uploads,
    ready: uploads.flatMap((u) => (u.status === 'done' && u.meta ? [u.meta] : [])),
    uploading: uploads.some((u) => u.status === 'uploading'),
    fileInputRef,
    handleFileChange,
    openFilePicker: () => fileInputRef.current?.click(),
    remove: (key) => setUploads((list) => list.filter((u) => u.key !== key)),
    clear: () => setUploads([]),
  };
}
