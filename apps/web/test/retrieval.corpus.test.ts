import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  searchArchive: vi.fn(),
}));

vi.mock('@/lib/labs/archive', () => ({
  searchArchive: mocks.searchArchive,
}));

vi.mock('@/lib/seo/labs', () => ({
  diseasePath: (slug: string) => `/labs/diseases/${slug}`,
  listDiseases: vi.fn().mockResolvedValue([]),
}));

const { loadLabsDocuments } = await import('@/lib/ai/retrieval/corpus');

function entry(id: string) {
  return {
    id,
    jobId: id,
    prompt: `prompt ${id}`,
    completedAt: 1,
    hypothesis: `hypothesis ${id}`,
    approach: 'design',
    bestCandidate: { index: 0, sequence: 'AAA', rationale: `rationale ${id}`, folded: true },
    candidates: [],
    iterations: 1,
    summary: `summary ${id}`,
    references: [],
    minted: false,
  };
}

beforeEach(() => {
  mocks.searchArchive.mockReset();
});

describe('loadLabsDocuments', () => {
  it('pages past the first archive window so older published records stay searchable', async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => entry(`new-${i}`));
    const page2 = [entry('older-kras')];
    mocks.searchArchive
      .mockResolvedValueOnce({ results: page1, total: 201, facets: { diseases: [], sources: [], topScores: [] } })
      .mockResolvedValueOnce({ results: page2, total: 201, facets: { diseases: [], sources: [], topScores: [] } });

    const docs = await loadLabsDocuments();
    expect(docs).toHaveLength(201);
    expect(docs.at(-1)?.id).toBe('labs:older-kras');
    expect(mocks.searchArchive).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 200, status: 'published' }),
    );
  });
});
