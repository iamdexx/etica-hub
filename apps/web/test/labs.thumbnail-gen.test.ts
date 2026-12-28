import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_NVIDIA_IMAGE_BASE_URL,
  DEFAULT_NVIDIA_IMAGE_MODEL,
  LABS_OG_FALLBACK_CACHE_CONTROL,
  LABS_OG_HEIGHT,
  LABS_OG_SUCCESS_CACHE_CONTROL,
  LABS_OG_WIDTH,
  buildLabsThumbnailPrompt,
  generateLabsThumbnail,
  hasNvidiaImageKey,
  labsOgImagePath,
  labsThumbnailCacheKey,
  nvidiaImageInvokeUrl,
  nvidiaImageModel,
  resetLabsThumbnailCache,
  sanitizeThumbnailText,
} from '@/lib/labs/thumbnail-gen';

const ORIGINAL_ENV = { ...process.env };
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Array(32).fill(1)]);
const JPEG_B64 = Buffer.from(JPEG_BYTES).toString('base64');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const fallback = async () => ({
  bytes: new TextEncoder().encode('<svg fallback="1"/>'),
  contentType: 'image/svg+xml',
});

describe('labs thumbnail generation', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_API_KEYS;
    delete process.env.NVIDIA_IMAGE_MODEL;
    delete process.env.NVIDIA_IMAGE_BASE_URL;
    resetLabsThumbnailCache();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetLabsThumbnailCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds a deterministic brand-consistent prompt from title and topic', () => {
    const a = buildLabsThumbnailPrompt({
      title: '  Design a nanobody for KRAS G12D  ',
      topic: 'Pancreatic cancer',
    });
    const b = buildLabsThumbnailPrompt({
      title: 'Design a nanobody for KRAS G12D',
      topic: 'Pancreatic cancer',
    });
    expect(a).toBe(b);
    expect(a).toContain('EticaHub Labs');
    expect(a).toContain('Design a nanobody for KRAS G12D');
    expect(a).toContain('Pancreatic cancer');
    expect(a).toContain('no readable text');
    expect(a.length).toBeLessThanOrEqual(2000);
  });

  it('strips control characters and caps prompt inputs', () => {
    expect(sanitizeThumbnailText('a\u0000b\n\nc', 160)).toBe('a b c');
    const prompt = buildLabsThumbnailPrompt({ title: 'x'.repeat(400), topic: 'y'.repeat(200) });
    expect(prompt).toContain('x'.repeat(160));
    expect(prompt).not.toContain('x'.repeat(161));
    expect(prompt.length).toBeLessThanOrEqual(2000);
  });

  it('defaults the NIM invoke path to flux-3-image-klein and honours env overrides', () => {
    expect(nvidiaImageModel()).toBe(DEFAULT_NVIDIA_IMAGE_MODEL);
    expect(nvidiaImageInvokeUrl()).toBe(
      `${DEFAULT_NVIDIA_IMAGE_BASE_URL}/${DEFAULT_NVIDIA_IMAGE_MODEL}`,
    );
    process.env.NVIDIA_IMAGE_MODEL = 'black-forest-labs/flux.1-schnell';
    process.env.NVIDIA_IMAGE_BASE_URL = 'https://nim.example.test/v1/genai/';
    expect(nvidiaImageModel()).toBe('black-forest-labs/flux.1-schnell');
    expect(nvidiaImageInvokeUrl()).toBe(
      'https://nim.example.test/v1/genai/black-forest-labs/flux.1-schnell',
    );
  });

  it('rejects unsafe model slugs and non-https base URLs', () => {
    process.env.NVIDIA_IMAGE_MODEL = '../etc/passwd';
    process.env.NVIDIA_IMAGE_BASE_URL = 'http://evil.example/v1/genai';
    expect(nvidiaImageModel()).toBe(DEFAULT_NVIDIA_IMAGE_MODEL);
    expect(nvidiaImageInvokeUrl()).toBe(
      `${DEFAULT_NVIDIA_IMAGE_BASE_URL}/${DEFAULT_NVIDIA_IMAGE_MODEL}`,
    );
  });

  it('falls back without calling NVIDIA when the API key is missing', async () => {
    const fetchImpl = vi.fn();
    expect(hasNvidiaImageKey()).toBe(false);
    const image = await generateLabsThumbnail(
      { title: 'KRAS binder', topic: 'oncology' },
      { fetchImpl: fetchImpl as unknown as typeof fetch, readFallback: fallback, skipCache: true },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(image.source).toBe('fallback');
    expect(image.contentType).toBe('image/svg+xml');
    expect(image.cacheControl).toBe(LABS_OG_FALLBACK_CACHE_CONTROL);
    expect(image.cacheControl).toContain('s-maxage=');
  });

  it('posts the documented NIM payload and returns the JPEG artifact', async () => {
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({ artifacts: [{ base64: JPEG_B64, finishReason: 'SUCCESS' }] }),
    );
    const image = await generateLabsThumbnail(
      { title: 'KRAS binder', topic: 'oncology' },
      { fetchImpl: fetchImpl as unknown as typeof fetch, readFallback: fallback, skipCache: true },
    );
    expect(image.source).toBe('nvidia');
    expect(image.contentType).toBe('image/jpeg');
    expect(image.cacheControl).toBe(LABS_OG_SUCCESS_CACHE_CONTROL);
    expect(Array.from(image.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_NVIDIA_IMAGE_BASE_URL}/${DEFAULT_NVIDIA_IMAGE_MODEL}`);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer test-nvidia-key');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.prompt).toBe(buildLabsThumbnailPrompt({ title: 'KRAS binder', topic: 'oncology' }));
    expect(body.width).toBe(LABS_OG_WIDTH);
    expect(body.height).toBe(LABS_OG_HEIGHT);
    expect(body.samples).toBe(1);
  });

  it('falls back on HTTP 429 without throwing', async () => {
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ error: 'rate limited' }, 429));
    const image = await generateLabsThumbnail(
      { title: 'KRAS binder' },
      { fetchImpl: fetchImpl as unknown as typeof fetch, readFallback: fallback, skipCache: true },
    );
    expect(image.source).toBe('fallback');
    expect(image.cacheControl).toContain('s-maxage=');
  });

  it('falls back on upstream 5xx, content filtering, and malformed payloads', async () => {
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
    const cases: Response[] = [
      jsonResponse({ error: 'boom' }, 503),
      jsonResponse({ artifacts: [{ base64: JPEG_B64, finishReason: 'CONTENT_FILTERED' }] }),
      jsonResponse({ artifacts: [] }),
      new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
    ];
    for (const res of cases) {
      const fetchImpl = vi.fn().mockResolvedValue(res);
      const image = await generateLabsThumbnail(
        { title: 'KRAS binder', topic: String(Math.random()) },
        { fetchImpl: fetchImpl as unknown as typeof fetch, readFallback: fallback, skipCache: true },
      );
      expect(image.source).toBe('fallback');
    }
  });

  it('falls back when the NVIDIA request throws or times out', async () => {
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network down'));
    const image = await generateLabsThumbnail(
      { title: 'KRAS binder' },
      { fetchImpl: fetchImpl as unknown as typeof fetch, readFallback: fallback, skipCache: true },
    );
    expect(image.source).toBe('fallback');
  });

  it('does not put API key material into cache keys or OG paths', () => {
    process.env.NVIDIA_API_KEY = 'super-secret-test-key';
    const key = labsThumbnailCacheKey({ title: 'KRAS binder', topic: 'oncology' }, DEFAULT_NVIDIA_IMAGE_MODEL);
    const path = labsOgImagePath({ title: 'KRAS binder', topic: 'oncology' });
    expect(key).not.toContain('super-secret-test-key');
    expect(path).not.toContain('super-secret-test-key');
    expect(path).toContain('/api/labs/og?');
    expect(labsOgImagePath({ page: 'labs' })).toBe('/api/labs/og?page=labs');
    expect(labsOgImagePath({ id: 'job-1' })).toBe('/api/labs/og?id=job-1');
  });
});
