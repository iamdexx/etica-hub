/**
 * Retrieval env config. Model ids are overridable without a code change.
 *
 * Never log, return, or persist the API key. Callers that need to know
 * whether retrieval is configured should use {@link hasNvidiaRetrievalKey}.
 */

export const DEFAULT_EMBED_MODEL = 'nvidia/nemotron-3.5-embed-1b';
export const DEFAULT_RERANK_MODEL = 'nvidia/nemotron-3.5-rerank-1b';

export const DEFAULT_EMBED_URL = 'https://integrate.api.nvidia.com/v1/embeddings';

const EMBED_ALIASES: Record<string, string> = {
  'embed-qa-4': 'nvidia/embed-qa-4',
  'nvidia/embed-qa-4': 'nvidia/embed-qa-4',
  '8b': 'nvidia/nemotron-3.5-embed-8b',
  'embed-8b': 'nvidia/nemotron-3.5-embed-8b',
  'nemotron-3.5-embed-8b': 'nvidia/nemotron-3.5-embed-8b',
  'nvidia/nemotron-3.5-embed-8b': 'nvidia/nemotron-3.5-embed-8b',
  '1b': DEFAULT_EMBED_MODEL,
  'nvidia/nemotron-3.5-embed-1b': DEFAULT_EMBED_MODEL,
};

const RERANK_ALIASES: Record<string, string> = {
  '8b': 'nvidia/nemotron-3.5-rerank-8b',
  'rerank-8b': 'nvidia/nemotron-3.5-rerank-8b',
  'nemotron-3.5-rerank-8b': 'nvidia/nemotron-3.5-rerank-8b',
  'nvidia/nemotron-3.5-rerank-8b': 'nvidia/nemotron-3.5-rerank-8b',
  '1b': DEFAULT_RERANK_MODEL,
  'nvidia/nemotron-3.5-rerank-1b': DEFAULT_RERANK_MODEL,
};

function firstNonEmpty(values: Array<string | undefined>): string | null {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/**
 * Resolve the NVIDIA key from NVIDIA_API_KEY, then the first entry of
 * NVIDIA_API_KEYS. Returns null when neither is set. The value is for
 * outbound Authorization headers only.
 */
export function readNvidiaRetrievalKey(): string | null {
  const single = firstNonEmpty([process.env.NVIDIA_API_KEY]);
  if (single) return single;
  const pool = process.env.NVIDIA_API_KEYS;
  if (!pool) return null;
  for (const piece of pool.split(',')) {
    const key = piece.trim();
    if (key) return key;
  }
  return null;
}

export function hasNvidiaRetrievalKey(): boolean {
  return readNvidiaRetrievalKey() !== null;
}

export function resolveEmbedModel(raw = process.env.NVIDIA_EMBED_MODEL): string {
  const value = raw?.trim();
  if (!value) return DEFAULT_EMBED_MODEL;
  return EMBED_ALIASES[value] ?? EMBED_ALIASES[value.toLowerCase()] ?? value;
}

export function resolveRerankModel(raw = process.env.NVIDIA_RERANK_MODEL): string {
  const value = raw?.trim();
  if (!value) return DEFAULT_RERANK_MODEL;
  return RERANK_ALIASES[value] ?? RERANK_ALIASES[value.toLowerCase()] ?? value;
}

export function embedEndpoint(): string {
  return firstNonEmpty([process.env.NVIDIA_EMBED_URL]) ?? DEFAULT_EMBED_URL;
}

/**
 * Hosted NVIDIA rerankers are model-scoped. Self-hosted NIM uses
 * `/v1/ranking` on the container; set NVIDIA_RERANK_URL to that base.
 */
export function rerankEndpoint(model = resolveRerankModel()): string {
  const override = firstNonEmpty([process.env.NVIDIA_RERANK_URL]);
  if (override) return override;
  return `https://ai.api.nvidia.com/v1/retrieval/${model}/reranking`;
}

export function retrievalProviderOverride(): string | null {
  const value = process.env.RETRIEVAL_PROVIDER?.trim().toLowerCase();
  return value || null;
}
