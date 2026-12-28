/**
 * Retrieval backend factory. NVIDIA NIM is used when a key is present;
 * otherwise the keyword backend is selected. Force a backend with
 * RETRIEVAL_PROVIDER=nvidia|keyword.
 */

import { hasNvidiaRetrievalKey, retrievalProviderOverride } from './config';
import {
  createNvidiaEmbeddingProvider,
  createNvidiaRerankProvider,
  type NvidiaNimClientOptions,
} from './nvidia-nim';
import type { RetrievalBackend } from './types';

export const KEYWORD_BACKEND: RetrievalBackend = {
  id: 'keyword',
  embeddings: null,
  reranker: null,
};

export function createRetrievalBackend(opts: NvidiaNimClientOptions = {}): RetrievalBackend {
  const override = retrievalProviderOverride();
  if (override === 'keyword') return KEYWORD_BACKEND;
  if (!hasNvidiaRetrievalKey()) return KEYWORD_BACKEND;
  if (override && override !== 'nvidia') return KEYWORD_BACKEND;

  return {
    id: 'nvidia',
    embeddings: createNvidiaEmbeddingProvider(opts),
    reranker: createNvidiaRerankProvider(opts),
  };
}
