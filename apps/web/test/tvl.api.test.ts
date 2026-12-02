import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseUnits, type Address } from 'viem';
import { DEPLOYMENTS } from '@etica-hub/shared';
import { GET } from '../src/app/api/v1/tvl/route';

const mocks = vi.hoisted(() => ({
  hub: vi.fn(),
  standalone: vi.fn(),
  direct: vi.fn(),
  read: vi.fn(),
  usd: vi.fn(),
}));
vi.mock('@/lib/priceApi', () => ({
  fetchAllPairs: mocks.hub,
  fetchAllV2Pairs: mocks.standalone,
  fetchAllDirectTokenPairs: mocks.direct,
  priceClient: () => ({ readContract: mocks.read }),
  jsonResponse: (body: unknown, init?: ResponseInit) => Response.json(body, init),
}));
vi.mock('@/lib/buybot/scan', () => ({ fetchAnchorEtxUsd: mocks.usd }));
vi.mock('@/lib/buybot/oracle', () => ({ fetchUsdAnchors: vi.fn() }));
const d = DEPLOYMENTS[61803]!;
const token = '0x0000000000000000000000000000000000000001' as Address;
const unknown = '0x0000000000000000000000000000000000000002' as Address;
const address = '0x0000000000000000000000000000000000000010' as Address;
const pool = {
  address,
  token0: d.etx,
  token1: token,
  reserve0: parseUnits('100', 18),
  reserve1: 200n,
  totalSupply: 1n,
  blockTimestampLast: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.hub.mockResolvedValue([pool]);
  mocks.standalone.mockResolvedValue([
    {
      ...pool,
      address: '0x0000000000000000000000000000000000000011',
      reserve0: parseUnits('50', 18),
      reserve1: 100n,
    },
  ]);
  mocks.direct.mockResolvedValue([]);
  mocks.usd.mockResolvedValue(0.1);
  mocks.read.mockImplementation(async ({ functionName }: { functionName: string }) => {
    if (functionName === 'reserveEtx') return parseUnits('10', 18);
    if (functionName === 'reserveStEtx') return parseUnits('20', 18);
    if (functionName === 'getRate') return parseUnits('1.1', 18);
    throw new Error(`Unexpected read ${functionName}`);
  });
});

describe('GET /api/v1/tvl', () => {
  it('sums hub, standalone and rate-aware stableswap without adding Direct windows', async () => {
    const res = await GET();
    const body = await res.json();
    expect(mocks.standalone).toHaveBeenCalledOnce();
    expect(body.poolCount).toBe(3);
    expect(body.tvl.etx).toBeCloseTo(332);
    expect(body.tvl.usd).toBeCloseTo(33.2);
    expect(body.complete).toBe(true);
    expect(body.warnings).toEqual([]);
    expect(body.pools.map((p: { source: string }) => p.source)).toEqual([
      'hub',
      'standalone',
      'stableswap',
    ]);
  });

  it('includes real Direct pools but counts duplicate addresses only once', async () => {
    mocks.direct.mockResolvedValue([
      pool,
      { ...pool, address: '0x0000000000000000000000000000000000000012' },
    ]);
    const body = await (await GET()).json();
    expect(body.poolCount).toBe(4);
    expect(body.tvl.etx).toBeCloseTo(532);
    expect(
      body.pools.filter((p: { source: string }) => p.source === 'direct').length,
    ).toBeGreaterThan(0);
  });

  it('exposes stableswap failures as incomplete, non-cacheable totals', async () => {
    mocks.read.mockRejectedValue(new Error('RPC unavailable'));
    const res = await GET();
    const body = await res.json();
    expect(body.tvl.etx).toBeCloseTo(300);
    expect(body.complete).toBe(false);
    expect(body.warnings).toContain('Stableswap pool data unavailable.');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['hub', 'standalone', 'direct'] as const)(
    'warns if the %s factory fails instead of silently dropping its pools',
    async (source) => {
      mocks[source].mockRejectedValue(new Error('RPC unavailable'));
      const body = await (await GET()).json();
      expect(body.complete).toBe(false);
      expect(body.warnings.join(' ')).toMatch(/factory pool data unavailable/);
      expect(body.poolCount).toBe(source === 'direct' ? 3 : 2);
    },
  );

  it('fails explicitly when neither factory can be read', async () => {
    mocks.hub.mockRejectedValue(new Error('RPC unavailable'));
    mocks.standalone.mockRejectedValue(new Error('RPC unavailable'));
    mocks.direct.mockRejectedValue(new Error('RPC unavailable'));
    expect((await GET()).status).toBe(503);
  });

  it('lists unpriceable pools and marks the sum partial', async () => {
    mocks.standalone.mockResolvedValue([
      {
        ...pool,
        address: '0x0000000000000000000000000000000000000011',
        token0: unknown,
        token1: '0x0000000000000000000000000000000000000003',
      },
    ]);
    const body = await (await GET()).json();
    expect(body.poolCount).toBe(3);
    expect(body.pools[1].etx).toBeNull();
    expect(body.complete).toBe(false);
    expect(body.warnings.join(' ')).toContain('No ETX valuation');
  });

  it('keeps ETX totals if the USD oracle is unavailable', async () => {
    mocks.usd.mockRejectedValue(new Error('Oracle unavailable'));
    const body = await (await GET()).json();
    expect(body.tvl.etx).toBeCloseTo(332);
    expect(body.tvl.usd).toBeNull();
    expect(body.complete).toBe(true);
  });
});
