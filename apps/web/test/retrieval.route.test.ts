import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  rate: vi.fn(),
}));

vi.mock('@/lib/ai/retrieval', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/retrieval')>('@/lib/ai/retrieval');
  return { ...actual, semanticSearch: mocks.search };
});

vi.mock('@/lib/labs/rate-limit', () => ({
  consumeLabsRateLimit: mocks.rate,
}));

const { GET, POST } = await import('@/app/api/labs/search/route');

beforeEach(() => {
  mocks.search.mockReset();
  mocks.rate.mockReset();
  mocks.rate.mockResolvedValue({ ok: true, headers: {} });
  mocks.search.mockResolvedValue({
    query: 'kras',
    mode: 'keyword',
    provider: 'keyword',
    embedModel: null,
    rerankModel: null,
    fallbackReason: 'missing_key',
    results: [],
  });
});

describe('/api/labs/search', () => {
  it('rejects a missing query with 400', async () => {
    const res = await GET(new NextRequest('http://localhost/api/labs/search'));
    expect(res.status).toBe(400);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('returns keyword fallback payloads with HTTP 200', async () => {
    const res = await GET(new NextRequest('http://localhost/api/labs/search?q=kras&scope=labs'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mode).toBe('keyword');
    expect(body.fallbackReason).toBe('missing_key');
    expect(mocks.search).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'kras', scopes: ['labs'] }),
    );
  });

  it('rejects a JSON null POST body with 400 instead of throwing', async () => {
    const res = await POST(
      new NextRequest('http://localhost/api/labs/search', {
        method: 'POST',
        body: 'null',
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(res.status).toBe(400);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('accepts POST bodies and never 500s when search throws', async () => {
    mocks.search.mockRejectedValueOnce(new Error('unexpected'));
    const res = await POST(
      new NextRequest('http://localhost/api/labs/search', {
        method: 'POST',
        body: JSON.stringify({ q: 'explorer contracts' }),
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mode).toBe('keyword');
    expect(body.results).toEqual([]);
  });
});
