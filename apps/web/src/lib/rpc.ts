import { fallback, http, type Chain, type Transport } from 'viem';
import {
  ETICA_MAINNET_RPC_FALLBACK,
  ETICA_RPC_PROXY_PATH,
  eticaMainnet,
  eticaMainnetRpcUrls,
} from '@etica-hub/shared/chains';

const RPC_TIMEOUT_MS = 5_000;
const PROXY_TIMEOUT_MS = 10_000;

function inBrowser(): boolean {
  return typeof window !== 'undefined';
}

/**
 * Ordered, de-duplicated RPC endpoint list: the explicitly configured URL
 * first (if any), then the chain's failovers.
 *
 * On Etica mainnet, browsers get the CORS-safe primary only. Servers get
 * primary + rpc2. rpc2 is stripped from every browser list because it
 * currently sends a duplicate CORS header that `fetch` rejects.
 */
export function rpcEndpoints(chain: Chain, preferred?: string | null): string[] {
  if (chain.id === eticaMainnet.id) {
    return eticaMainnetRpcUrls({ preferred, browser: inBrowser() });
  }
  return Array.from(
    new Set([preferred, ...chain.rpcUrls.default.http].filter((u): u is string => !!u)),
  );
}

/**
 * Browser transport endpoints: CORS-safe public RPC first, then the
 * same-origin `/api/rpc` proxy so a single dead public node cannot stall
 * swaps or bridge reads. Never includes rpc2.
 */
export function browserRpcEndpoints(chain: Chain, preferred?: string | null): string[] {
  if (chain.id !== eticaMainnet.id) return rpcEndpoints(chain, preferred);
  return Array.from(
    new Set(
      [...eticaMainnetRpcUrls({ preferred, browser: true }), ETICA_RPC_PROXY_PATH].filter(
        (u) => u !== ETICA_MAINNET_RPC_FALLBACK,
      ),
    ),
  );
}

function timeoutFor(url: string): number {
  return url === ETICA_RPC_PROXY_PATH ? PROXY_TIMEOUT_MS : RPC_TIMEOUT_MS;
}

/**
 * Failover transport: tries each endpoint in order with a bounded timeout so
 * one dead or rate-limited node can't 500 the request.
 *
 * Browser callers automatically fail over to `/api/rpc`, which itself tries
 * the server-side primary and rpc2. Rank is disabled so a slow-but-alive
 * primary is preferred over jumping to the fallback on every request.
 */
export function failoverTransport(chain: Chain, preferred?: string | null): Transport {
  const endpoints = inBrowser()
    ? browserRpcEndpoints(chain, preferred)
    : rpcEndpoints(chain, preferred);
  if (endpoints.length === 0) return http();
  return fallback(
    endpoints.map((url) => http(url, { timeout: timeoutFor(url), retryCount: 1 })),
    { rank: false },
  );
}
