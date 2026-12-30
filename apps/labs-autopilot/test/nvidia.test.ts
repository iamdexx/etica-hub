import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  DEFAULT_NVIDIA_MODEL_FALLBACK,
  DEFAULT_NVIDIA_MODEL_PRIMARY,
  nvidiaChat,
  parseProxyBody,
  resolveNvidiaModelChain,
} from '../src/nvidia.ts';

const ORIGINAL_ENV = { ...process.env };
const BOLT_MODEL = 'nvidia/nemotron-3.5-bolt-e4b';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('labs-autopilot nvidia proxy client', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.LABS_AUTOPILOT_TOKEN = 'test-worker-token';
    process.env.LABS_AUTOPILOT_BASE_URL = 'https://labs.test';
    process.env.NVIDIA_LLM_MIN_INTERVAL_MS = '0';
    delete process.env.NVIDIA_MODEL_PRIMARY;
    delete process.env.NVIDIA_MODEL_FALLBACK;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('treats a 502 HTML proxy page as a structured error instead of throwing JSON.parse', () => {
    const parsed = parseProxyBody('<!DOCTYPE html><html><body>Bad Gateway</body></html>', 502);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.status, 502);
      assert.match(parsed.error, /HTML HTTP 502/);
    }
  });

  it('falls back to the next catalog model after a 502 HTML proxy response', async () => {
    const calledModels: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      calledModels.push(body.model ?? '');
      if (body.model === DEFAULT_NVIDIA_MODEL_PRIMARY) {
        return new Response('<!DOCTYPE html><html><body>Gateway Timeout</body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (body.model === DEFAULT_NVIDIA_MODEL_FALLBACK) {
        return jsonResponse({ ok: true, content: 'fallback-plan', model: body.model });
      }
      return jsonResponse({ ok: false, error: 'unexpected model' }, 500);
    }) as typeof fetch;

    try {
      const result = await nvidiaChat({
        models: [DEFAULT_NVIDIA_MODEL_PRIMARY],
        messages: [{ role: 'user', content: 'plan' }],
        maxRetriesPerKey: 3,
        timeoutMs: 5_000,
      });
      assert.equal(result.content, 'fallback-plan');
      assert.equal(result.model, DEFAULT_NVIDIA_MODEL_FALLBACK);
      assert.deepEqual(calledModels, [DEFAULT_NVIDIA_MODEL_PRIMARY, DEFAULT_NVIDIA_MODEL_FALLBACK]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('appends hosted catalog chat fallbacks after the configured pair', () => {
    assert.deepEqual(resolveNvidiaModelChain([DEFAULT_NVIDIA_MODEL_PRIMARY]), [
      DEFAULT_NVIDIA_MODEL_PRIMARY,
      DEFAULT_NVIDIA_MODEL_FALLBACK,
      BOLT_MODEL,
    ]);
  });
});
