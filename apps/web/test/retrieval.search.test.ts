import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cosineSimilarity } from '@/lib/ai/retrieval/math';
import { clearPassageCache, semanticSearch } from '@/lib/ai/retrieval/search';
import type { RetrievalBackend, RetrievalDocument } from '@/lib/ai/retrieval/types';

const ENV_KEYS = ['NVIDIA_API_KEY', 'NVIDIA_API_KEYS', 'RETRIEVAL_PROVIDER'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const docs: RetrievalDocument[] = [
  {
    id: 'labs:alpha',
    scope: 'labs',
    title: 'Unrelated membrane peptide',
    text: 'A short helical peptide designed against an unrelated membrane target.',
    url: '/labs/archive/alpha',
  },
  {
    id: 'labs:kras',
    scope: 'labs',
    title: 'KRAS G12D binder',
    text: 'Designed binder for pancreatic KRAS G12D with PubMed grounding.',
    url: '/labs/archive/kras',
  },
  {
    id: 'seo:diseases',
    scope: 'seo',
    title: 'Diseases researched by EticaHub Labs',
    text: 'Index of diseases with archived protein-design research.',
    url: '/labs/diseases',
  },
];

function backend(opts: {
  embed?: RetrievalBackend['embeddings'];
  rerank?: RetrievalBackend['reranker'];
}): RetrievalBackend {
  return {
    id: 'nvidia',
    embeddings: opts.embed ?? null,
    reranker: opts.rerank ?? null,
  };
}

beforeEach(() => {
  clearPassageCache();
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

describe('semantic ranking', () => {
  it('orders hits by cosine similarity of the embeddings', async () => {
    const embed = {
      id: 'fake-embed',
      model: 'fake-embed',
      embed: vi.fn(async (texts: string[], inputType: 'query' | 'passage') => {
        if (inputType === 'query') return [[1, 0, 0]];
        return texts.map((text) => (text.includes('KRAS') ? [0.9, 0.1, 0] : [0, 1, 0]));
      }),
    };

    const result = await semanticSearch({
      q: 'KRAS pancreatic binder',
      limit: 3,
      scopes: ['labs', 'seo'],
      backend: backend({ embed }),
      loadDocuments: async () => docs,
    });

    expect(result.mode).toBe('semantic');
    expect(result.results[0]?.id).toBe('labs:kras');
    expect(result.results.map((r) => r.id)).toContain('labs:alpha');
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
  });

  it('lets the reranker override embedding order', async () => {
    const embed = {
      id: 'fake-embed',
      model: 'fake-embed',
      embed: vi.fn(async (texts: string[], inputType: 'query' | 'passage') => {
        if (inputType === 'query') return [[1, 0]];
        // Embedding ranks alpha first.
        return texts.map((text) => (text.includes('membrane') ? [1, 0] : [0.2, 0.8]));
      }),
    };
    const rerank = {
      id: 'fake-rerank',
      model: 'fake-rerank',
      rerank: vi.fn(async (_query: string, passages: string[]) => {
        const ranked = passages
          .map((text, index) => ({ index, score: text.includes('KRAS') ? 5 : -1 }))
          .sort((a, b) => b.score - a.score);
        return ranked;
      }),
    };

    const result = await semanticSearch({
      q: 'KRAS',
      limit: 2,
      scopes: ['labs'],
      backend: backend({ embed, rerank }),
      loadDocuments: async () => docs.filter((d) => d.scope === 'labs'),
    });

    expect(result.mode).toBe('semantic');
    expect(result.results.map((r) => r.id)).toEqual(['labs:kras', 'labs:alpha']);
    expect(rerank.rerank).toHaveBeenCalledOnce();
  });
});

describe('keyword fallback', () => {
  it('uses keyword ranking when the NVIDIA key is missing', async () => {
    const keywordLabsSearch = vi.fn().mockResolvedValue({
      results: [
        {
          id: 'kras',
          jobId: 'j',
          prompt: 'KRAS',
          completedAt: 1,
          hypothesis: 'bind KRAS',
          approach: 'design',
          bestCandidate: { index: 0, sequence: 'AAA', rationale: 'kras binder', folded: true },
          candidates: [],
          iterations: 1,
          summary: 'KRAS summary',
          references: [],
          minted: false,
        },
      ],
      total: 1,
      facets: { diseases: [], sources: [], topScores: [] },
    });

    const result = await semanticSearch({
      q: 'KRAS binder',
      scopes: ['labs', 'seo'],
      loadDocuments: async () => docs,
      keywordLabsSearch: keywordLabsSearch as never,
    });

    expect(result.mode).toBe('keyword');
    expect(result.provider).toBe('keyword');
    expect(result.fallbackReason).toBe('missing_key');
    expect(result.results.some((r) => r.id === 'labs:kras')).toBe(true);
    expect(keywordLabsSearch).toHaveBeenCalled();
  });

  it('falls back to keyword search when embeddings fail', async () => {
    process.env.NVIDIA_API_KEY = 'test-key-not-a-secret';
    const embed = {
      id: 'fake-embed',
      model: 'fake-embed',
      embed: vi.fn(async () => {
        throw new Error('nim unavailable');
      }),
    };
    const keywordLabsSearch = vi.fn().mockResolvedValue({
      results: [],
      total: 0,
      facets: { diseases: [], sources: [], topScores: [] },
    });

    const result = await semanticSearch({
      q: 'diseases archive',
      scopes: ['seo'],
      backend: backend({ embed }),
      loadDocuments: async () => docs.filter((d) => d.scope === 'seo'),
      keywordLabsSearch: keywordLabsSearch as never,
    });

    expect(result.mode).toBe('keyword');
    expect(result.fallbackReason).toBe('provider_error');
    expect(result.results[0]?.id).toBe('seo:diseases');
  });

  it('keeps embedding order when rerank fails', async () => {
    const embed = {
      id: 'fake-embed',
      model: 'fake-embed',
      embed: vi.fn(async (texts: string[], inputType: 'query' | 'passage') => {
        if (inputType === 'query') return [[1, 0]];
        return texts.map((text) => (text.includes('KRAS') ? [1, 0] : [0, 1]));
      }),
    };
    const rerank = {
      id: 'fake-rerank',
      model: 'fake-rerank',
      rerank: vi.fn(async () => {
        throw new Error('rerank down');
      }),
    };

    const result = await semanticSearch({
      q: 'KRAS',
      limit: 2,
      scopes: ['labs'],
      backend: backend({ embed, rerank }),
      loadDocuments: async () => docs.filter((d) => d.scope === 'labs'),
    });

    expect(result.mode).toBe('semantic');
    expect(result.results[0]?.id).toBe('labs:kras');
  });
});
