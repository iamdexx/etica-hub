import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_RERANK_MODEL,
  resolveEmbedModel,
  resolveRerankModel,
} from '@/lib/ai/retrieval/config';
import { createNvidiaEmbeddingProvider, createNvidiaRerankProvider } from '@/lib/ai/retrieval/nvidia-nim';
import { createRetrievalBackend } from '@/lib/ai/retrieval/provider';

const ENV_KEYS = [
  'NVIDIA_API_KEY',
  'NVIDIA_API_KEYS',
  'NVIDIA_EMBED_MODEL',
  'NVIDIA_RERANK_MODEL',
  'NVIDIA_EMBED_URL',
  'NVIDIA_RERANK_URL',
  'RETRIEVAL_PROVIDER',
] as const;

const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('retrieval provider selection', () => {
  it('falls back to the keyword backend when NVIDIA_API_KEY is missing', () => {
    const backend = createRetrievalBackend();
    expect(backend.id).toBe('keyword');
    expect(backend.embeddings).toBeNull();
    expect(backend.reranker).toBeNull();
  });

  it('selects NVIDIA NIM when a key is present', () => {
    process.env.NVIDIA_API_KEY = 'test-key-not-a-secret';
    const backend = createRetrievalBackend({ fetchImpl: vi.fn() as unknown as typeof fetch });
    expect(backend.id).toBe('nvidia');
    expect(backend.embeddings?.model).toBe(DEFAULT_EMBED_MODEL);
    expect(backend.reranker?.model).toBe(DEFAULT_RERANK_MODEL);
  });

  it('honours RETRIEVAL_PROVIDER=keyword even when a key is set', () => {
    process.env.NVIDIA_API_KEY = 'test-key-not-a-secret';
    process.env.RETRIEVAL_PROVIDER = 'keyword';
    expect(createRetrievalBackend().id).toBe('keyword');
  });

  it('resolves embed-qa-4 and 8b aliases without a code change', () => {
    expect(resolveEmbedModel('embed-qa-4')).toBe('nvidia/embed-qa-4');
    expect(resolveEmbedModel('8b')).toBe('nvidia/nemotron-3.5-embed-8b');
    expect(resolveRerankModel('8b')).toBe('nvidia/nemotron-3.5-rerank-8b');
    process.env.NVIDIA_EMBED_MODEL = 'embed-qa-4';
    process.env.NVIDIA_RERANK_MODEL = '8b';
    process.env.NVIDIA_API_KEY = 'test-key-not-a-secret';
    const backend = createRetrievalBackend({ fetchImpl: vi.fn() as unknown as typeof fetch });
    expect(backend.embeddings?.model).toBe('nvidia/embed-qa-4');
    expect(backend.reranker?.model).toBe('nvidia/nemotron-3.5-rerank-8b');
  });
});

describe('NVIDIA NIM client errors', () => {
  it('throws a provider error on HTTP failure without echoing the key', async () => {
    process.env.NVIDIA_API_KEY = 'super-secret-test-key';
    const fetchImpl = vi.fn().mockResolvedValue(new Response('upstream boom', { status: 503 }));
    const embed = createNvidiaEmbeddingProvider({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(embed.embed(['hello'], 'query')).rejects.toMatchObject({
      name: 'RetrievalProviderError',
      status: 503,
    });
    try {
      await embed.embed(['hello'], 'query');
    } catch (err) {
      expect(String(err)).not.toContain('super-secret-test-key');
    }
    const rerank = createNvidiaRerankProvider({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(rerank.rerank('q', ['passage'])).rejects.toMatchObject({ status: 503 });
  });

  it('throws when the key is missing rather than calling the network', async () => {
    const fetchImpl = vi.fn();
    const embed = createNvidiaEmbeddingProvider({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(embed.embed(['hello'], 'query')).rejects.toThrow(/not configured/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
