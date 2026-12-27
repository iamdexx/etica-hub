import { fallback, http, type Transport } from 'viem';
import { eticaMainnetRpcUrls } from '@etica-hub/shared/chains';

/** Server-side Etica transport: preferred URL first, then primary + rpc2. */
export function eticaTransport(preferred?: string | null): Transport {
  const urls = eticaMainnetRpcUrls({ preferred, browser: false });
  return fallback(
    urls.map((url) => http(url, { timeout: 8_000, retryCount: 1 })),
    { rank: false },
  );
}
