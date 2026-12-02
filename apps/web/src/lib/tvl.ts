import { getAddress, type Address } from 'viem';
import type { ApiPairRaw } from '@/lib/priceApi';

export interface TvlPair extends ApiPairRaw {
  source: 'hub' | 'standalone' | 'direct';
}

/**
 * Value real token-holding pools once, across all factories. Direct windows
 * must NOT be passed here: their reported reserves wrap these same hub LPs.
 *
 * Prices are ETX per raw token unit. Reserve ratios therefore cancel token
 * decimals (including 6-decimal USDC.e), even for newly listed tokens not in
 * the UI registry. Hub prices take priority; standalone pools extend the graph
 * to tokens without an ETX pair. Disconnected liquidity is explicitly unpriced.
 */
export function valueTvlPairs(pairs: TvlPair[], etx: Address) {
  const unique = [...new Map(pairs.map((p) => [p.address.toLowerCase(), p])).values()].filter(
    (p) => p.reserve0 > 0n || p.reserve1 > 0n,
  );
  const prices = new Map<string, number>([[etx.toLowerCase(), 1e-18]]);
  // Seed direct ETX quotes first so discovery order cannot override hub prices.
  for (const p of unique) {
    if (p.reserve0 === 0n || p.reserve1 === 0n) continue;
    const t0 = p.token0.toLowerCase(),
      t1 = p.token1.toLowerCase();
    if (t0 === etx.toLowerCase() && !prices.has(t1)) {
      prices.set(t1, (Number(p.reserve0) / Number(p.reserve1)) * 1e-18);
    } else if (t1 === etx.toLowerCase() && !prices.has(t0)) {
      prices.set(t0, (Number(p.reserve1) / Number(p.reserve0)) * 1e-18);
    }
  }
  for (let pass = 0; pass < unique.length; pass++) {
    let changed = false;
    for (const p of unique) {
      if (p.reserve0 === 0n || p.reserve1 === 0n) continue;
      const t0 = p.token0.toLowerCase();
      const t1 = p.token1.toLowerCase();
      const p0 = prices.get(t0);
      const p1 = prices.get(t1);
      if (p0 !== undefined && p1 === undefined) {
        prices.set(t1, (Number(p.reserve0) / Number(p.reserve1)) * p0);
        changed = true;
      } else if (p1 !== undefined && p0 === undefined) {
        prices.set(t0, (Number(p.reserve1) / Number(p.reserve0)) * p1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return unique.map((p) => {
    const p0 = prices.get(p.token0.toLowerCase());
    const p1 = prices.get(p.token1.toLowerCase());
    const value0 = p.reserve0 === 0n ? 0 : p0 === undefined ? null : Number(p.reserve0) * p0;
    const value1 = p.reserve1 === 0n ? 0 : p1 === undefined ? null : Number(p.reserve1) * p1;
    return {
      pool: getAddress(p.address),
      kind: 'v2' as const,
      source: p.source,
      etx: value0 !== null && value1 !== null ? value0 + value1 : null,
    };
  });
}
