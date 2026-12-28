/**
 * Semantic search over the Labs / Explorer / SEO corpus.
 *
 * Pipeline: embed query + passages → cosine retrieve → rerank.
 * If NVIDIA_API_KEY is missing or any embedding call fails, fall back to
 * keyword ranking. Rerank failures keep the embedding order. The function
 * never throws for provider errors.
 */

import { createHash } from 'node:crypto';

import { searchArchive } from '@/lib/labs/archive';

import { hasNvidiaRetrievalKey, retrievalProviderOverride } from './config';
import { loadCorpus, labsDocumentFromArchive } from './corpus';
import { rankByKeyword } from './keyword';
import { cosineSimilarity, snippetFrom } from './math';
import { createRetrievalBackend } from './provider';
import type {
  FallbackReason,
  RankedHit,
  RetrievalBackend,
  RetrievalDocument,
  RetrievalScope,
  SemanticSearchHit,
  SemanticSearchResult,
} from './types';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_QUERY_CHARS = 500;
const RETRIEVE_K = 24;
const ALL_SCOPES: RetrievalScope[] = ['labs', 'explorer', 'seo'];

const passageCache = new Map<string, number[]>();
const PASSAGE_CACHE_MAX = 2_000;

export interface SemanticSearchOptions {
  q: string;
  limit?: number;
  scopes?: RetrievalScope[];
  backend?: RetrievalBackend;
  loadDocuments?: (scopes: RetrievalScope[]) => Promise<RetrievalDocument[]>;
  keywordLabsSearch?: typeof searchArchive;
}

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit) || !limit) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(limit), 1), MAX_LIMIT);
}

export function parseScopes(raw: unknown): RetrievalScope[] {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const scopes = values
    .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
    .filter((v): v is RetrievalScope => v === 'labs' || v === 'explorer' || v === 'seo');
  return scopes.length > 0 ? Array.from(new Set(scopes)) : ALL_SCOPES;
}

function cacheKey(model: string, text: string): string {
  const hash = createHash('sha256').update(text).digest('hex');
  return `${model}:${hash}`;
}

function rememberPassage(key: string, vector: number[]): void {
  if (passageCache.size >= PASSAGE_CACHE_MAX) {
    const first = passageCache.keys().next().value;
    if (first) passageCache.delete(first);
  }
  passageCache.set(key, vector);
}

export function clearPassageCache(): void {
  passageCache.clear();
}

function toHits(ranked: RankedHit[]): SemanticSearchHit[] {
  return ranked.map(({ document, score }) => ({
    id: document.id,
    scope: document.scope,
    title: document.title,
    snippet: snippetFrom(document.text),
    url: document.url,
    score,
  }));
}

function fallbackReasonWhenKeyword(): FallbackReason {
  if (retrievalProviderOverride() === 'keyword') return 'provider_disabled';
  if (!hasNvidiaRetrievalKey()) return 'missing_key';
  return 'provider_error';
}

async function keywordFallback(
  query: string,
  docs: RetrievalDocument[],
  scopes: RetrievalScope[],
  limit: number,
  keywordLabsSearch: typeof searchArchive,
): Promise<RankedHit[]> {
  const nonLabs = docs.filter((d) => d.scope !== 'labs');
  const ranked = rankByKeyword(nonLabs, query, limit);

  if (scopes.includes('labs')) {
    try {
      const archive = await keywordLabsSearch({
        q: query,
        status: 'published',
        sort: 'relevance',
        limit,
      });
      archive.results.forEach((entry, index) => {
        ranked.push({
          document: labsDocumentFromArchive(entry),
          // Preserve archive relevance order while remaining comparable to
          // keyword scores on explorer/SEO documents.
          score: Math.max(archive.results.length - index, 1),
        });
      });
    } catch {
      ranked.push(...rankByKeyword(docs.filter((d) => d.scope === 'labs'), query, limit));
    }
  }

  ranked.sort((a, b) => b.score - a.score || a.document.title.localeCompare(b.document.title));
  const seen = new Set<string>();
  const unique: RankedHit[] = [];
  for (const hit of ranked) {
    if (seen.has(hit.document.id)) continue;
    seen.add(hit.document.id);
    unique.push(hit);
    if (unique.length >= limit) break;
  }
  return unique;
}

async function embedPassages(
  backend: RetrievalBackend,
  docs: RetrievalDocument[],
): Promise<number[][]> {
  const embeddings = backend.embeddings;
  if (!embeddings) throw new Error('embeddings unavailable');

  const vectors: Array<number[] | undefined> = new Array(docs.length);
  const missingIdx: number[] = [];
  const missingText: string[] = [];

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]!;
    const key = cacheKey(embeddings.model, doc.text);
    const cached = passageCache.get(key);
    if (cached) vectors[i] = cached;
    else {
      missingIdx.push(i);
      missingText.push(doc.text);
    }
  }

  if (missingText.length > 0) {
    const fresh = await embeddings.embed(missingText, 'passage');
    for (let j = 0; j < missingIdx.length; j++) {
      const idx = missingIdx[j]!;
      const vector = fresh[j];
      if (!vector) throw new Error('embedding batch was incomplete');
      vectors[idx] = vector;
      rememberPassage(cacheKey(embeddings.model, docs[idx]!.text), vector);
    }
  }

  return vectors as number[][];
}

async function semanticRank(
  backend: RetrievalBackend,
  query: string,
  docs: RetrievalDocument[],
  limit: number,
): Promise<RankedHit[]> {
  const embeddings = backend.embeddings;
  if (!embeddings) throw new Error('embeddings unavailable');

  const [queryVecs, passageVecs] = await Promise.all([
    embeddings.embed([query], 'query'),
    embedPassages(backend, docs),
  ]);
  const queryVec = queryVecs[0];
  if (!queryVec) throw new Error('query embedding missing');

  const retrieved: RankedHit[] = docs
    .map((document, i) => ({
      document,
      score: cosineSimilarity(queryVec, passageVecs[i] ?? []),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit, RETRIEVE_K));

  if (!backend.reranker || retrieved.length === 0) {
    return retrieved.slice(0, limit);
  }

  try {
    const rankings = await backend.reranker.rerank(
      query,
      retrieved.map((hit) => hit.document.text),
    );
    const reranked: RankedHit[] = [];
    const used = new Set<number>();
    for (const row of rankings) {
      const hit = retrieved[row.index];
      if (!hit || used.has(row.index)) continue;
      used.add(row.index);
      reranked.push({ document: hit.document, score: row.score });
    }
    for (let i = 0; i < retrieved.length; i++) {
      if (!used.has(i)) reranked.push(retrieved[i]!);
    }
    return reranked.slice(0, limit);
  } catch {
    return retrieved.slice(0, limit);
  }
}

export async function semanticSearch(opts: SemanticSearchOptions): Promise<SemanticSearchResult> {
  const query = opts.q.trim().slice(0, MAX_QUERY_CHARS);
  const limit = clampLimit(opts.limit);
  const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : ALL_SCOPES;
  const backend = opts.backend ?? createRetrievalBackend();
  const loadDocuments = opts.loadDocuments ?? loadCorpus;
  const keywordLabsSearch = opts.keywordLabsSearch ?? searchArchive;

  const empty = (reason: FallbackReason | null, mode: SemanticSearchResult['mode']): SemanticSearchResult => ({
    query,
    mode,
    provider: mode === 'semantic' ? backend.id : 'keyword',
    embedModel: backend.embeddings?.model ?? null,
    rerankModel: backend.reranker?.model ?? null,
    fallbackReason: reason,
    results: [],
  });

  if (!query) return empty(null, 'keyword');

  let docs: RetrievalDocument[] = [];
  try {
    docs = await loadDocuments(scopes);
  } catch {
    docs = [];
  }

  if (docs.length === 0 && !scopes.includes('labs')) {
    return empty('empty_corpus', 'keyword');
  }

  const canSemantic = Boolean(backend.embeddings) && docs.length > 0;
  if (canSemantic) {
    try {
      const ranked = await semanticRank(backend, query, docs, limit);
      return {
        query,
        mode: 'semantic',
        provider: backend.id,
        embedModel: backend.embeddings?.model ?? null,
        rerankModel: backend.reranker?.model ?? null,
        fallbackReason: null,
        results: toHits(ranked),
      };
    } catch {
      // Fall through to keyword search.
    }
  }

  const ranked = await keywordFallback(query, docs, scopes, limit, keywordLabsSearch);
  return {
    query,
    mode: 'keyword',
    provider: 'keyword',
    embedModel: backend.embeddings?.model ?? null,
    rerankModel: backend.reranker?.model ?? null,
    fallbackReason: canSemantic ? 'provider_error' : fallbackReasonWhenKeyword(),
    results: toHits(ranked),
  };
}
