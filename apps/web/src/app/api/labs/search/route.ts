/**
 * GET/POST /api/labs/search — semantic search across the Labs archive,
 * Explorer surfaces, and SEO pages.
 *
 * Uses NVIDIA NIM embeddings + reranking when NVIDIA_API_KEY is set.
 * Missing keys or provider failures fall back to keyword search and still
 * return HTTP 200. Read-only; never writes archive state.
 *
 * GET  ?q=…&limit=10&scope=labs,explorer,seo
 * POST { q, limit?, scopes? }
 */

import { NextRequest } from 'next/server';

import { parseScopes, semanticSearch } from '@/lib/ai/retrieval';
import { consumeLabsRateLimit } from '@/lib/labs/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SEARCH_LIMIT = 30;
const SEARCH_WINDOW_MS = 60 * 60 * 1000;

async function rateLimit(req: NextRequest): Promise<Response | { headers: HeadersInit }> {
  try {
    const result = await consumeLabsRateLimit(req, {
      scope: 'search',
      limit: SEARCH_LIMIT,
      windowMs: SEARCH_WINDOW_MS,
    });
    if (!result.ok) {
      return Response.json(result.body, { status: result.status, headers: result.headers });
    }
    return { headers: result.headers };
  } catch {
    return { headers: {} };
  }
}

function json(body: unknown, status: number, headers: HeadersInit): Response {
  return Response.json(body, { status, headers });
}

async function runSearch(
  req: NextRequest,
  input: { q?: unknown; limit?: unknown; scopes?: unknown },
): Promise<Response> {
  const limited = await rateLimit(req);
  if (limited instanceof Response) return limited;

  const q = typeof input.q === 'string' ? input.q.trim() : '';
  if (!q) {
    return json({ error: 'q is required' }, 400, limited.headers);
  }

  const limit = typeof input.limit === 'number' ? input.limit : Number(input.limit);
  try {
    const result = await semanticSearch({
      q,
      limit: Number.isFinite(limit) ? limit : undefined,
      scopes: parseScopes(input.scopes),
    });
    return json(result, 200, limited.headers);
  } catch {
    return json(
      {
        query: q,
        mode: 'keyword',
        provider: 'keyword',
        embedModel: null,
        rerankModel: null,
        fallbackReason: 'provider_error',
        results: [],
      },
      200,
      limited.headers,
    );
  }
}

export async function GET(req: NextRequest): Promise<Response> {
  const url = new URL(req.url);
  return runSearch(req, {
    q: url.searchParams.get('q') ?? '',
    limit: url.searchParams.get('limit') ?? undefined,
    scopes: url.searchParams.get('scope') ?? url.searchParams.get('scopes') ?? undefined,
  });
}

export async function POST(req: NextRequest): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return Response.json({ error: 'JSON object body required' }, { status: 400 });
  }
  const body = parsed as {
    q?: unknown;
    query?: unknown;
    limit?: unknown;
    scopes?: unknown;
    scope?: unknown;
  };
  return runSearch(req, {
    q: typeof body.q === 'string' ? body.q : body.query,
    limit: body.limit,
    scopes: body.scopes ?? body.scope,
  });
}
