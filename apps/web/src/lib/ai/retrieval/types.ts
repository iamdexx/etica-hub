/**
 * Model-agnostic retrieval contracts.
 *
 * Backends implement embeddings and/or reranking. Callers never depend on a
 * specific vendor; swap NVIDIA NIM for a self-hosted NIM (or another
 * provider) by changing env, not call sites.
 */

export type RetrievalScope = 'labs' | 'explorer' | 'seo';

export type EmbedInputType = 'query' | 'passage';

export type SearchMode = 'semantic' | 'keyword';

export type FallbackReason = 'missing_key' | 'provider_disabled' | 'provider_error' | 'empty_corpus';

export interface RetrievalDocument {
  id: string;
  scope: RetrievalScope;
  title: string;
  text: string;
  url: string;
}

export interface RankedHit {
  document: RetrievalDocument;
  score: number;
}

export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  embed(texts: string[], inputType: EmbedInputType, signal?: AbortSignal): Promise<number[][]>;
}

export interface RerankProvider {
  readonly id: string;
  readonly model: string;
  rerank(
    query: string,
    passages: string[],
    signal?: AbortSignal,
  ): Promise<Array<{ index: number; score: number }>>;
}

export interface RetrievalBackend {
  readonly id: string;
  readonly embeddings: EmbeddingProvider | null;
  readonly reranker: RerankProvider | null;
}

export interface SemanticSearchHit {
  id: string;
  scope: RetrievalScope;
  title: string;
  snippet: string;
  url: string;
  score: number;
}

export interface SemanticSearchResult {
  query: string;
  mode: SearchMode;
  provider: string;
  embedModel: string | null;
  rerankModel: string | null;
  fallbackReason: FallbackReason | null;
  results: SemanticSearchHit[];
}
