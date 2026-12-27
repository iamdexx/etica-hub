/**
 * POST /api/rpc
 *
 * Same-origin JSON-RPC proxy for Etica Mainnet. Browser clients use this as
 * a failover when `https://rpc.etica-stats.org` is unreachable, without
 * calling `https://rpc2.etica-stats.org` directly (that host currently
 * sends a duplicate CORS header that browsers reject).
 *
 * The proxy tries the server-side endpoint list in order and returns the
 * first valid JSON-RPC response. It is intentionally unauthenticated, like
 * a public RPC, and only forwards to the configured Etica upstreams.
 */

import { NextResponse } from 'next/server';
import {
  ETICA_RPC_PROXY_MAX_BODY_BYTES,
  proxyEticaRpc,
} from '@/lib/rpc-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

export async function POST(request: Request): Promise<Response> {
  const raw = await request.text();
  if (raw.length === 0) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { status: 400, headers: JSON_HEADERS },
    );
  }
  if (raw.length > ETICA_RPC_PROXY_MAX_BODY_BYTES) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } },
      { status: 413, headers: JSON_HEADERS },
    );
  }
  try {
    JSON.parse(raw);
  } catch {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { status: 400, headers: JSON_HEADERS },
    );
  }

  const result = await proxyEticaRpc(raw);
  return new NextResponse(result.body, { status: result.status, headers: JSON_HEADERS });
}

export async function GET(): Promise<Response> {
  return NextResponse.json(
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'POST JSON-RPC only' } },
    { status: 405, headers: JSON_HEADERS },
  );
}
