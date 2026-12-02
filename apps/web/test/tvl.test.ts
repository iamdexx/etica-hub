import { describe, expect, it } from 'vitest';
import { parseUnits, type Address } from 'viem';
import { valueTvlPairs, type TvlPair } from '../src/lib/tvl';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const ETX = addr(1),
  USD = addr(2),
  ETI = addr(3),
  NEW = addr(4);
function pair(
  id: number,
  token0: Address,
  token1: Address,
  reserve0: bigint,
  reserve1: bigint,
  source: TvlPair['source'] = 'hub',
): TvlPair {
  return {
    address: addr(id),
    token0,
    token1,
    reserve0,
    reserve1,
    source,
    totalSupply: 1n,
    blockTimestampLast: 0,
  };
}
const units = (n: string) => parseUnits(n, 18);

describe('platform TVL valuation', () => {
  const hub = [
    pair(10, USD, ETX, parseUnits('100', 6), units('1000')),
    pair(11, ETX, ETI, units('500'), units('50')),
  ];

  it('includes both standalone reserve legs with 6/18-decimal tokens', () => {
    const pools = valueTvlPairs(
      [...hub, pair(12, USD, ETI, parseUnits('10', 6), units('20'), 'standalone')],
      ETX,
    );
    [2000, 1000, 300].forEach((value, i) => expect(pools[i].etx).toBeCloseTo(value, 8));
    expect(pools[2].source).toBe('standalone');
  });

  it('counts each pool address once, not once per router', () => {
    expect(valueTvlPairs([...hub, ...hub], ETX)).toHaveLength(2);
    expect(valueTvlPairs([...hub, ...hub], ETX).reduce((n, p) => n + p.etx!, 0)).toBeCloseTo(
      3000,
      8,
    );
  });

  it('discovers pricing for tokens outside the UI registry through funded pools', () => {
    const pools = valueTvlPairs(
      [pair(13, NEW, USD, 2n, parseUnits('5', 6), 'standalone'), ...hub],
      ETX,
    );
    expect(pools[0].etx).toBeCloseTo(100);
  });

  it('keeps disconnected liquidity explicitly unpriced instead of hiding it', () => {
    const pools = valueTvlPairs([pair(14, NEW, ETI, 10n, units('20'), 'standalone')], ETX);
    expect(pools).toHaveLength(1);
    expect(pools[0].etx).toBeNull();
  });

  it('skips empty pools but does not hide single-sided balances', () => {
    const pools = valueTvlPairs(
      [...hub, pair(12, ETX, NEW, units('3'), 0n), pair(13, ETX, NEW, 0n, 0n)],
      ETX,
    );
    expect(pools).toHaveLength(3);
    expect(pools[2].etx).toBeCloseTo(3);
  });
});
