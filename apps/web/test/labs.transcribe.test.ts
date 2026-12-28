import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/labs/transcribe/route';
import {
  MAX_AUDIO_BYTES,
  NVIDIA_ASR_MODEL_DEFAULT,
  hasNvidiaAsrKey,
  nvcfFunctionMatchesModel,
  parseTranscriptionPayload,
  readAsrModel,
  resetTranscribeCaches,
  resolveSelfHostedInvokeUrl,
  toLabsResearchPrompt,
  transcribeAudio,
  validateAudioUpload,
} from '@/lib/labs/transcribe';

const ENV_KEYS = [
  'NVIDIA_API_KEY',
  'NVIDIA_API_KEYS',
  'NVIDIA_ASR_MODEL',
  'NVIDIA_ASR_BASE_URL',
  'NVIDIA_ASR_INVOKE_URL',
  'NVIDIA_ASR_LANGUAGE',
  'NVIDIA_ASR_HOSTED_FALLBACK',
] as const;

const ORIGINAL_ENV: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key];

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = ORIGINAL_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetTranscribeCaches();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function wavBlob(bytes = 64): Blob {
  return new Blob([new Uint8Array(bytes)], { type: 'audio/wav' });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('validateAudioUpload', () => {
  it('accepts wav by MIME type', () => {
    expect(validateAudioUpload({ mimeType: 'audio/wav', byteLength: 128, filename: 'note.wav' })).toEqual({
      ok: true,
      mimeType: 'audio/wav',
    });
  });

  it('infers MIME type from the filename when the browser sends octet-stream', () => {
    expect(
      validateAudioUpload({
        mimeType: 'application/octet-stream',
        byteLength: 128,
        filename: 'clip.flac',
      }),
    ).toEqual({ ok: true, mimeType: 'audio/flac' });
  });

  it('rejects empty, oversized, and unsupported uploads', () => {
    expect(validateAudioUpload({ mimeType: 'audio/wav', byteLength: 0 })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(validateAudioUpload({ mimeType: 'audio/wav', byteLength: MAX_AUDIO_BYTES + 1 })).toMatchObject({
      ok: false,
      status: 413,
    });
    expect(validateAudioUpload({ mimeType: 'audio/mpeg', byteLength: 128, filename: 'note.mp3' })).toMatchObject({
      ok: false,
      status: 415,
    });
  });
});

describe('parseTranscriptionPayload', () => {
  it('reads Riva / Nemotron `{ text }` JSON', () => {
    expect(parseTranscriptionPayload({ text: '  Design a KRAS peptide.  ' })).toBe('Design a KRAS peptide.');
  });

  it('reads nested transcription objects, chat completions, and Riva alternatives', () => {
    expect(parseTranscriptionPayload({ transcription: { text: 'from nested' } })).toBe('from nested');
    expect(
      parseTranscriptionPayload({
        choices: [{ message: { content: 'from chat' } }],
      }),
    ).toBe('from chat');
    expect(
      parseTranscriptionPayload({
        results: [{ alternatives: [{ transcript: 'hello' }] }, { alternatives: [{ transcript: 'world' }] }],
      }),
    ).toBe('hello world');
  });

  it('returns empty string for unusable payloads', () => {
    expect(parseTranscriptionPayload(null)).toBe('');
    expect(parseTranscriptionPayload({ usage: { seconds: 1 } })).toBe('');
  });
});

describe('prompt + model helpers', () => {
  it('clamps transcripts to a Labs research prompt', () => {
    const long = 'a'.repeat(420);
    const prompt = toLabsResearchPrompt(long);
    expect(prompt.length).toBe(400);
    expect(prompt.endsWith('\u2026')).toBe(true);
    expect(toLabsResearchPrompt('  fold   this peptide  ')).toBe('fold this peptide');
  });

  it('defaults and env-overrides the ASR model slug', () => {
    expect(readAsrModel({})).toBe(NVIDIA_ASR_MODEL_DEFAULT);
    expect(readAsrModel({ NVIDIA_ASR_MODEL: ' nvidia/parakeet-tdt-0.6b ' })).toBe('nvidia/parakeet-tdt-0.6b');
  });

  it('normalizes a self-hosted NIM base URL', () => {
    expect(resolveSelfHostedInvokeUrl({ NVIDIA_ASR_BASE_URL: 'http://127.0.0.1:9000' })).toBe(
      'http://127.0.0.1:9000/v1/audio/transcriptions',
    );
    expect(resolveSelfHostedInvokeUrl({ NVIDIA_ASR_BASE_URL: 'http://127.0.0.1:9000/v1/' })).toBe(
      'http://127.0.0.1:9000/v1/audio/transcriptions',
    );
  });

  it('matches NVCF function names to model slugs across naming styles', () => {
    expect(nvcfFunctionMatchesModel('ai-parakeet-tdt-0_6b', 'nvidia/parakeet-tdt-0.6b')).toBe(true);
    expect(nvcfFunctionMatchesModel('ai-canary-1b', 'nvidia/parakeet-tdt-0.6b')).toBe(false);
  });
});

describe('missing NVIDIA_API_KEY', () => {
  it('reports that the adapter is unconfigured', () => {
    expect(hasNvidiaAsrKey({})).toBe(false);
    expect(hasNvidiaAsrKey({ NVIDIA_API_KEYS: ' , pool-key ' })).toBe(true);
  });

  it('fails soft without calling NVIDIA', async () => {
    const fetchImpl = vi.fn();
    const result = await transcribeAudio(
      { audio: wavBlob(), mimeType: 'audio/wav', filename: 'note.wav' },
      { fetchImpl: fetchImpl as unknown as typeof fetch, env: {} },
    );
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      unavailable: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 503 from the API route when the key is unset', async () => {
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_API_KEYS;
    const form = new FormData();
    form.append('file', new File([new Uint8Array(32)], 'note.wav', { type: 'audio/wav' }));
    const req = new Request('http://localhost/api/labs/transcribe', { method: 'POST', body: form });
    const res = await POST(req as never);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; unavailable?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.unavailable).toBe(true);
    expect(body.error).toMatch(/NVIDIA_API_KEY/);
  });
});

describe('transcribeAudio hosted path', () => {
  it('looks up an NVCF function and parses the transcript', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.nvcf.nvidia.com/')) {
        return jsonResponse({
          functions: [
            { id: 'fn-parakeet', name: 'ai-parakeet-tdt-0_6b', status: 'ACTIVE' },
          ],
        });
      }
      if (url.includes('fn-parakeet.invocation.api.nvcf.nvidia.com')) {
        return jsonResponse({ text: 'Investigate KRAS G12D peptide binders.' });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });

    const result = await transcribeAudio(
      { audio: wavBlob(), mimeType: 'audio/wav', filename: 'note.wav' },
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {
          NVIDIA_API_KEY: 'test-nvidia-key',
          NVIDIA_ASR_MODEL: 'nvidia/parakeet-tdt-0.6b',
        },
      },
    );

    expect(result).toMatchObject({
      ok: true,
      text: 'Investigate KRAS G12D peptide binders.',
      prompt: 'Investigate KRAS G12D peptide binders.',
      model: 'nvidia/parakeet-tdt-0.6b',
    });
    expect(fetchImpl).toHaveBeenCalled();
    const invoke = fetchImpl.mock.calls.find((call) => String(call[0]).includes('invocation.api.nvcf'));
    expect(invoke).toBeTruthy();
    const init = invoke?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ authorization: 'Bearer test-nvidia-key' });
  });

  it('posts to a self-hosted NIM when NVIDIA_ASR_BASE_URL is set', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://nim.local:9000/v1/audio/transcriptions');
      const form = init?.body as FormData;
      expect(form.get('model')).toBe('nvidia/nemotron-transcribe');
      return jsonResponse({ text: 'Self-hosted transcript' });
    });

    const result = await transcribeAudio(
      { audio: wavBlob(), mimeType: 'audio/wav', filename: 'note.wav' },
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {
          NVIDIA_API_KEY: 'test-nvidia-key',
          NVIDIA_ASR_BASE_URL: 'http://nim.local:9000/v1',
        },
      },
    );

    expect(result).toMatchObject({
      ok: true,
      text: 'Self-hosted transcript',
      model: 'nvidia/nemotron-transcribe',
    });
  });

  it('returns 504 when the upstream body stalls past the timeout', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            const abort = () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal?.aborted) abort();
            else signal?.addEventListener('abort', abort, { once: true });
          }),
      } as unknown as Response;
    });

    const result = await transcribeAudio(
      { audio: wavBlob(), mimeType: 'audio/wav', filename: 'note.wav' },
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 20,
        env: {
          NVIDIA_API_KEY: 'test-nvidia-key',
          NVIDIA_ASR_BASE_URL: 'http://nim.local:9000/v1',
        },
      },
    );

    expect(result).toMatchObject({
      ok: false,
      status: 504,
    });
  });
});

describe('API route validation', () => {
  it('rejects an unsupported MIME type before calling NVIDIA', async () => {
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const form = new FormData();
    form.append('file', new File([new Uint8Array(32)], 'note.mp3', { type: 'audio/mpeg' }));
    const req = new Request('http://localhost/api/labs/transcribe', { method: 'POST', body: form });
    const res = await POST(req as never);
    expect(res.status).toBe(415);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
