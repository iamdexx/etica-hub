import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_NVIDIA_MODEL_FALLBACK,
  DEFAULT_NVIDIA_MODEL_PRIMARY,
  nvidiaChat,
  nvidiaModelFallback,
  nvidiaModelPrimary,
  parseNvidiaChatContent,
  resolveNvidiaModelChain,
} from '@/lib/labs/nvidia';

const ORIGINAL_ENV = { ...process.env };
const BOLT_MODEL = 'nvidia/nemotron-3.5-bolt-e4b';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chatOk(content: string): Response {
  return jsonResponse({ choices: [{ message: { content } }] });
}

function html502(): Response {
  return new Response('<!DOCTYPE html><html><body>Bad Gateway</body></html>', {
    status: 502,
    headers: { 'content-type': 'text/html' },
  });
}

describe('labs nvidia model selection', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.NVIDIA_MODEL_PRIMARY;
    delete process.env.NVIDIA_MODEL_FALLBACK;
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
    delete process.env.NVIDIA_API_KEYS;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('defaults to distinct live Nemotron 3.5 primary and fallback slugs', () => {
    expect(DEFAULT_NVIDIA_MODEL_PRIMARY).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(DEFAULT_NVIDIA_MODEL_FALLBACK).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(nvidiaModelPrimary()).toBe(DEFAULT_NVIDIA_MODEL_PRIMARY);
    expect(nvidiaModelFallback()).toBe(DEFAULT_NVIDIA_MODEL_FALLBACK);
    expect(nvidiaModelPrimary()).not.toBe(nvidiaModelFallback());
    expect(nvidiaModelPrimary()).not.toContain('nemotron-3-ultra-550b-a55b');
  });

  it('lets NVIDIA_MODEL_PRIMARY and NVIDIA_MODEL_FALLBACK override the defaults', () => {
    process.env.NVIDIA_MODEL_PRIMARY = ' custom/primary-model ';
    process.env.NVIDIA_MODEL_FALLBACK = 'custom/fallback-model';
    expect(nvidiaModelPrimary()).toBe('custom/primary-model');
    expect(nvidiaModelFallback()).toBe('custom/fallback-model');
    expect(resolveNvidiaModelChain()).toEqual([
      'custom/primary-model',
      'custom/fallback-model',
      DEFAULT_NVIDIA_MODEL_FALLBACK,
      BOLT_MODEL,
      DEFAULT_NVIDIA_MODEL_PRIMARY,
    ]);
  });

  it('honours an explicit models array and still appends catalog chat fallbacks', () => {
    expect(resolveNvidiaModelChain(['caller/one', 'caller/two'])).toEqual([
      'caller/one',
      'caller/two',
      DEFAULT_NVIDIA_MODEL_FALLBACK,
      BOLT_MODEL,
      DEFAULT_NVIDIA_MODEL_PRIMARY,
    ]);
    expect(resolveNvidiaModelChain([DEFAULT_NVIDIA_MODEL_PRIMARY, DEFAULT_NVIDIA_MODEL_PRIMARY])).toEqual([
      DEFAULT_NVIDIA_MODEL_PRIMARY,
      DEFAULT_NVIDIA_MODEL_FALLBACK,
      BOLT_MODEL,
    ]);
  });

  it('requests non-streaming JSON with thinking disabled', async () => {
    const fetchMock = vi.fn(async () => chatOk('planned'));
    vi.stubGlobal('fetch', fetchMock);

    await nvidiaChat({
      models: [DEFAULT_NVIDIA_MODEL_PRIMARY],
      messages: [{ role: 'user', content: 'plan' }],
      maxRetriesPerKey: 1,
      timeoutMs: 5_000,
    });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(headers.accept).toBe('application/json');
    expect(body.stream).toBe(false);
    expect(body.reasoning_effort).toBe('none');
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('tries the fallback model when the primary returns 404', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (body.model === DEFAULT_NVIDIA_MODEL_PRIMARY) {
        return new Response('{"detail":"Function not found for account"}', { status: 404 });
      }
      if (body.model === DEFAULT_NVIDIA_MODEL_FALLBACK) {
        return chatOk('fallback-ok');
      }
      return new Response('unexpected model', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await nvidiaChat({
      models: [DEFAULT_NVIDIA_MODEL_PRIMARY],
      messages: [{ role: 'user', content: 'plan' }],
      maxRetriesPerKey: 3,
      timeoutMs: 5_000,
    });

    expect(result.content).toBe('fallback-ok');
    expect(result.model).toBe(DEFAULT_NVIDIA_MODEL_FALLBACK);
    const calledModels = fetchMock.mock.calls.map((call) => {
      const init = call[1] as RequestInit;
      return (JSON.parse(String(init.body)) as { model: string }).model;
    });
    expect(calledModels).toEqual([DEFAULT_NVIDIA_MODEL_PRIMARY, DEFAULT_NVIDIA_MODEL_FALLBACK]);
    expect(new Set(calledModels).size).toBe(2);
  });

  it('reserves time for a catalog fallback when the primary hangs', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (body.model === DEFAULT_NVIDIA_MODEL_PRIMARY) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 4_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            },
            { once: true },
          );
        });
        return chatOk('too-late');
      }
      if (body.model === DEFAULT_NVIDIA_MODEL_FALLBACK) return chatOk('fallback-after-hang');
      return new Response('unexpected model', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await nvidiaChat({
      models: [DEFAULT_NVIDIA_MODEL_PRIMARY],
      messages: [{ role: 'user', content: 'plan' }],
      maxRetriesPerKey: 1,
      timeoutMs: 5_000,
    });

    expect(result.content).toBe('fallback-after-hang');
    expect(result.model).toBe(DEFAULT_NVIDIA_MODEL_FALLBACK);
  });

  it('falls back after an HTML 502 from the upstream chat API', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (body.model === DEFAULT_NVIDIA_MODEL_PRIMARY) return html502();
      if (body.model === DEFAULT_NVIDIA_MODEL_FALLBACK) return chatOk('lightning-ok');
      return new Response('unexpected model', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await nvidiaChat({
      models: [DEFAULT_NVIDIA_MODEL_PRIMARY],
      messages: [{ role: 'user', content: 'plan' }],
      maxRetriesPerKey: 3,
      timeoutMs: 5_000,
    });

    expect(result.content).toBe('lightning-ok');
    expect(result.model).toBe(DEFAULT_NVIDIA_MODEL_FALLBACK);
  });

  it('parses SSE chat chunks when a model still streams', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"{\\"hypothesis\\":"}}]}',
      'data: {"choices":[{"delta":{"content":"\\"ok\\"}"}}]}',
      'data: [DONE]',
    ].join('\n');
    expect(parseNvidiaChatContent(sse)).toBe('{"hypothesis":"ok"}');
  });

  it('preserves spaces across SSE content deltas', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hello "}}]}',
      'data: {"choices":[{"delta":{"content":"world"}}]}',
      'data: [DONE]',
    ].join('\n');
    expect(parseNvidiaChatContent(sse)).toBe('hello world');
  });

  it('does not retry the same slug twice when primary and fallback match', async () => {
    process.env.NVIDIA_MODEL_PRIMARY = 'same/model';
    process.env.NVIDIA_MODEL_FALLBACK = 'same/model';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (body.model === 'same/model') return new Response('missing', { status: 404 });
      return chatOk('catalog-ok');
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await nvidiaChat({
      messages: [{ role: 'user', content: 'plan' }],
      maxRetriesPerKey: 4,
      timeoutMs: 5_000,
    });

    expect(result.content).toBe('catalog-ok');
    const calledModels = fetchMock.mock.calls.map((call) => {
      const init = call[1] as RequestInit;
      return (JSON.parse(String(init.body)) as { model: string }).model;
    });
    expect(calledModels[0]).toBe('same/model');
    expect(calledModels.filter((model) => model === 'same/model')).toHaveLength(1);
  });
});
