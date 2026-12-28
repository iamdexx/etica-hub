import type { RankedHit, RetrievalDocument } from './types';

const TOKEN_SPLIT = /[\s,;:.!?/\\|()[\]{}<>"'`~@#$%^&*_+=]+/;

export function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .map((t) => t.trim())
    .filter((t) => t.length > 1);
}

/**
 * Keyword ranking used when NVIDIA is unavailable. Title hits weigh more
 * than body hits; exact token matches beat substring matches.
 */
export function keywordScore(doc: RetrievalDocument, tokens: string[]): number {
  if (tokens.length === 0) return 0;
  const title = doc.title.toLowerCase();
  const body = doc.text.toLowerCase();
  const titleTokens = new Set(tokenize(doc.title));
  const bodyTokens = new Set(tokenize(doc.text));
  let score = 0;
  for (const token of tokens) {
    if (titleTokens.has(token)) score += 5;
    else if (title.includes(token)) score += 3;
    if (bodyTokens.has(token)) score += 2;
    else if (body.includes(token)) score += 1;
  }
  return score;
}

export function rankByKeyword(docs: RetrievalDocument[], query: string, limit: number): RankedHit[] {
  const tokens = tokenize(query);
  const scored: RankedHit[] = [];
  for (const document of docs) {
    const score = keywordScore(document, tokens);
    if (score > 0) scored.push({ document, score });
  }
  scored.sort((a, b) => b.score - a.score || a.document.title.localeCompare(b.document.title));
  return scored.slice(0, limit);
}
