import { eticaMainnetRpcUrls } from '@etica-hub/shared/chains';

export const ETICA_RPC_PROXY_TIMEOUT_MS = 5_000;
export const ETICA_RPC_PROXY_MAX_BODY_BYTES = 256_000;

export interface RpcProxyResult {
  status: number;
  body: string;
}

function jsonRpcError(message: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message },
  });
}

/**
 * Forward a JSON-RPC payload to the Etica Mainnet server endpoints in order.
 * Application-level JSON-RPC errors are returned as-is; only transport
 * failures (timeout, non-JSON, HTTP error) trigger failover.
 */
export async function proxyEticaRpc(
  body: string,
  urls: string[] = eticaMainnetRpcUrls({
    preferred: process.env.ETICA_MAINNET_RPC_URL,
    browser: false,
  }),
  fetchImpl: typeof fetch = fetch,
): Promise<RpcProxyResult> {
  const errors: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(ETICA_RPC_PROXY_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      JSON.parse(text);
      return { status: 200, body: text };
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    status: 502,
    body: jsonRpcError(`Etica RPC failover exhausted: ${errors.join(' | ') || 'no endpoint configured'}`),
  };
}
