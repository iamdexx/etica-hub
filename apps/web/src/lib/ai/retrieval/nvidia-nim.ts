/**
 * NVIDIA NIM embeddings + reranking client.
 *
 * Hosted defaults:
 *   POST https://integrate.api.nvidia.com/v1/embeddings
 *   POST https://ai.api.nvidia.com/v1/retrieval/<model>/reranking
 *
 * Point NVIDIA_EMBED_URL / NVIDIA_RERANK_URL at a self-hosted NIM to swap
 * backends without code changes. The API key is read at call time and is
 * never included in thrown errors.
 */

import {
  embedEndpoint,
  readNvidiaRetrievalKey,
  rerankEndpoint,
  resolveEmbedModel,
  resolveRerankModel,
} from './config';
import type { EmbedInputType, EmbeddingProvider, RerankProvider } from './types';

export class RetrievalProviderError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'RetrievalProviderError';
    this.status = status;
  }
}

export interface NvidiaNimClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  embedModel?: string;
  rerankModel?: string;
  embedUrl?: string;
  rerankUrl?: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const EMBED_BATCH = 16;

function sanitizeDetail(detail: string): string {
  return detail.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 240);
}

async function postJson(
  url: string,
  body: unknown,
  opts: { fetchImpl: typeof fetch; timeoutMs: number; signal?: AbortSignal },
): Promise<unknown> {
  const key = readNvidiaRetrievalKey();
  if (!key) {
    throw new RetrievalProviderError('NVIDIA retrieval key is not configured', 0);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  const onAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const res = await opts.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      const detail = sanitizeDetail(await res.text().catch(() => ''));
      throw new RetrievalProviderError(
        `NVIDIA retrieval HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
        res.status,
      );
    }
    return await res.json().catch(() => {
      throw new RetrievalProviderError('NVIDIA retrieval returned non-JSON', res.status);
    });
  } catch (err) {
    if (err instanceof RetrievalProviderError) throw err;
    if (ctrl.signal.aborted) {
      throw new RetrievalProviderError('NVIDIA retrieval request timed out', 408);
    }
    const message = err instanceof Error ? err.message : 'NVIDIA retrieval request failed';
    throw new RetrievalProviderError(sanitizeDetail(message), 0);
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }
}

function parseEmbeddings(payload: unknown, expected: number): number[][] {
  const data = (payload as { data?: Array<{ embedding?: unknown; index?: unknown }> }).data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new RetrievalProviderError('NVIDIA embeddings response missing vectors');
  }
  const ordered = new Array<number[] | undefined>(expected);
  for (const row of data) {
    const index = typeof row.index === 'number' ? row.index : ordered.findIndex((v) => v === undefined);
    if (index < 0 || index >= expected) {
      throw new RetrievalProviderError('NVIDIA embeddings response has an out-of-range index');
    }
    if (!Array.isArray(row.embedding) || row.embedding.some((n) => typeof n !== 'number')) {
      throw new RetrievalProviderError('NVIDIA embeddings response contained a non-numeric vector');
    }
    ordered[index] = row.embedding as number[];
  }
  if (ordered.some((v) => !v)) {
    throw new RetrievalProviderError('NVIDIA embeddings response was incomplete');
  }
  return ordered as number[][];
}

function parseRankings(payload: unknown, expected: number): Array<{ index: number; score: number }> {
  const rankings = (payload as { rankings?: Array<{ index?: unknown; logit?: unknown }> }).rankings;
  if (!Array.isArray(rankings) || rankings.length === 0) {
    throw new RetrievalProviderError('NVIDIA rerank response missing rankings');
  }
  const out: Array<{ index: number; score: number }> = [];
  for (const row of rankings) {
    if (typeof row.index !== 'number' || row.index < 0 || row.index >= expected) {
      throw new RetrievalProviderError('NVIDIA rerank response has an out-of-range index');
    }
    if (typeof row.logit !== 'number' || !Number.isFinite(row.logit)) {
      throw new RetrievalProviderError('NVIDIA rerank response contained a non-numeric logit');
    }
    out.push({ index: row.index, score: row.logit });
  }
  out.sort((a, b) => b.score - a.score || a.index - b.index);
  return out;
}

export function createNvidiaEmbeddingProvider(opts: NvidiaNimClientOptions = {}): EmbeddingProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const model = opts.embedModel ?? resolveEmbedModel();
  const url = opts.embedUrl ?? embedEndpoint();

  return {
    id: 'nvidia-nim-embed',
    model,
    async embed(texts, inputType: EmbedInputType, signal) {
      if (texts.length === 0) return [];
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const batch = texts.slice(i, i + EMBED_BATCH);
        const payload = await postJson(
          url,
          {
            model,
            input: batch,
            input_type: inputType,
            encoding_format: 'float',
            truncate: 'END',
          },
          { fetchImpl, timeoutMs, signal },
        );
        vectors.push(...parseEmbeddings(payload, batch.length));
      }
      return vectors;
    },
  };
}

export function createNvidiaRerankProvider(opts: NvidiaNimClientOptions = {}): RerankProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const model = opts.rerankModel ?? resolveRerankModel();
  const url = opts.rerankUrl ?? rerankEndpoint(model);

  return {
    id: 'nvidia-nim-rerank',
    model,
    async rerank(query, passages, signal) {
      if (passages.length === 0) return [];
      const payload = await postJson(
        url,
        {
          model,
          query: { text: query },
          passages: passages.map((text) => ({ text })),
          truncate: 'END',
        },
        { fetchImpl, timeoutMs, signal },
      );
      return parseRankings(payload, passages.length);
    },
  };
}
