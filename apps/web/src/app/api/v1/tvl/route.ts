/**
 * GET /api/v1/tvl — unique token-holding liquidity across all swap factories
 * plus the standalone stableswap. Direct router windows wrap hub LP and are
 * already represented by their underlying pools, never added a second time.
 * Partial reads / unpriceable pools are exposed as warnings, not "live" totals.
 */

import { formatUnits, getAddress, type Address } from 'viem';
import { DEPLOYMENTS, EXTERNAL_ADDRESSES, abis, USDC_WARP_ROUTE } from '@etica-hub/shared';
import {
  fetchAllPairs,
  fetchAllV2Pairs,
  fetchAllDirectTokenPairs,
  jsonResponse,
  priceClient,
} from '@/lib/priceApi';
import { fetchAnchorEtxUsd } from '@/lib/buybot/scan';
import { fetchUsdAnchors } from '@/lib/buybot/oracle';
import { valueTvlPairs } from '@/lib/tvl';

export const runtime = 'nodejs';
export const revalidate = 15;
export const dynamic = 'force-dynamic';

const MAINNET_CHAIN_ID = 61803;
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
const PRECISION = 10n ** 18n;

interface PoolTvl {
  pool: Address;
  etx: number | null;
  usd: number | null;
  /** Pool category — V2 constant-product or rate-aware stableswap. */
  kind: 'v2' | 'stableswap';
  source: 'hub' | 'standalone' | 'direct' | 'stableswap';
}

export async function GET(): Promise<Response> {
  const d = DEPLOYMENTS[MAINNET_CHAIN_ID];
  const ext = EXTERNAL_ADDRESSES[MAINNET_CHAIN_ID];
  if (!d || !ext) {
    return jsonResponse({ error: 'mainnet deployments unavailable' }, { status: 500 });
  }

  const client = priceClient();

  const warnings: string[] = [];
  const [hubResult, standaloneResult, directResult] = await Promise.allSettled([
    fetchAllPairs(client),
    fetchAllV2Pairs(client),
    fetchAllDirectTokenPairs(client),
  ]);
  const hubPairs = hubResult.status === 'fulfilled' ? hubResult.value : [];
  const standalonePairs = standaloneResult.status === 'fulfilled' ? standaloneResult.value : [];
  const directPairs = directResult.status === 'fulfilled' ? directResult.value : [];
  if (directResult.status === 'rejected') warnings.push('Direct factory pool data unavailable.');
  if (hubResult.status === 'rejected') warnings.push('Hub factory pool data unavailable.');
  if (standaloneResult.status === 'rejected')
    warnings.push('Standalone factory pool data unavailable.');
  if (
    hubResult.status === 'rejected' &&
    standaloneResult.status === 'rejected' &&
    directResult.status === 'rejected'
  ) {
    return jsonResponse(
      { error: 'Pool data unavailable', complete: false, warnings },
      { status: 503 },
    );
  }

  const etxUsd = await fetchAnchorEtxUsd(
    client,
    {
      factory: d.swapFactory,
      etx: d.etx,
      eti: ext.eti,
      wegaz: d.wegaz,
      usdce: USDC_WARP_ROUTE.syntheticToken,
    },
    () => fetchUsdAnchors({ nonkycApiUrl: 'https://api.nonkyc.io' }),
  ).catch(() => null);

  const valued = valueTvlPairs(
    [
      ...hubPairs.map((p) => ({ ...p, source: 'hub' as const })),
      ...standalonePairs.map((p) => ({ ...p, source: 'standalone' as const })),
      ...directPairs.map((p) => ({ ...p, source: 'direct' as const })),
    ],
    d.etx,
  );
  const poolBreakdown: PoolTvl[] = valued.map((p) => ({
    ...p,
    usd: p.etx !== null && etxUsd !== null ? p.etx * etxUsd : null,
  }));
  for (const p of valued) {
    if (p.etx === null) warnings.push(`No ETX valuation available for pool ${p.pool}.`);
  }
  let tvlEtx = valued.reduce((sum, p) => sum + (p.etx ?? 0), 0);

  // Stableswap pool isn't in the V2 factory — it's a standalone contract.
  // Read its reserves + live NAV directly so the TVL banner reflects the
  // ~30M ETX-equivalent seed (and any subsequent public LP additions).
  // ETX-equivalent of stETX = reserveStEtx · rate / 1e18, where
  //   rate = stETX.convertToAssets(1e18). Total stableswap TVL in ETX is
  // reserveEtx + ETX-equivalent(reserveStEtx). No constant-product ×2
  // shortcut here: the pool is not at 50/50 by reserves, the two legs are
  // priced 1:1 in ETX-equivalent terms only after applying the live rate.
  if (d.eticaStableSwap !== ZERO_ADDRESS) {
    try {
      const [reserveEtxRaw, reserveStEtxRaw, rate] = await Promise.all([
        client.readContract({
          abi: abis.eticaStableSwapAbi,
          address: d.eticaStableSwap,
          functionName: 'reserveEtx',
        }) as Promise<bigint>,
        client.readContract({
          abi: abis.eticaStableSwapAbi,
          address: d.eticaStableSwap,
          functionName: 'reserveStEtx',
        }) as Promise<bigint>,
        client.readContract({
          abi: abis.eticaStableSwapAbi,
          address: d.eticaStableSwap,
          functionName: 'getRate',
        }) as Promise<bigint>,
      ]);
      if (reserveStEtxRaw > 0n && rate === 0n) throw new Error('Stableswap rate unavailable');
      const stEtxInEtx = (reserveStEtxRaw * rate) / PRECISION;
      const totalEtxWei = reserveEtxRaw + stEtxInEtx;
      const poolEtx = Number(formatUnits(totalEtxWei, 18));
      if (poolEtx > 0) {
        tvlEtx += poolEtx;
        poolBreakdown.push({
          pool: getAddress(d.eticaStableSwap),
          etx: poolEtx,
          usd: etxUsd !== null ? poolEtx * etxUsd : null,
          kind: 'stableswap',
          source: 'stableswap',
        });
      }
    } catch {
      warnings.push('Stableswap pool data unavailable.');
    }
  }

  return jsonResponse(
    {
      chainId: MAINNET_CHAIN_ID,
      chain: 'etica-mainnet',
      asOf: new Date().toISOString(),
      complete: warnings.length === 0,
      warnings,
      methodology:
        'Unique underlying pools across hub, standalone and Direct factories plus stableswap; Direct windows are backed by already-counted hub LP.',
      etxUsd,
      tvl: {
        etx: tvlEtx,
        usd: etxUsd !== null ? tvlEtx * etxUsd : null,
      },
      poolCount: poolBreakdown.length,
      pools: poolBreakdown,
    },
    {
      // Align downstream cache-control with the route's 15s revalidate so
      // CDNs serving aggregator polls don't outlive the ISR window and
      // return data twice as stale as intended.
      headers: {
        'cache-control':
          warnings.length > 0
            ? 'no-store'
            : `public, s-maxage=${revalidate}, stale-while-revalidate=${revalidate * 2}`,
      },
    },
  );
}
