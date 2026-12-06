import type { EmbeddingProvider } from './embedding.js';
import type { MemorySource } from './memory-store.js';

interface Fields {
  title?: string;
  tags?: string[];
  pinned?: boolean;
}
interface IndexedText {
  content: string;
  vector: number[];
  provider: EmbeddingProvider;
}
export type MemoryChange =
  | ({ kind: 'create'; title: string; source: MemorySource } & Fields & IndexedText)
  | ({ kind: 'edit' } & Fields & IndexedText)
  | { kind: 'delete' };
