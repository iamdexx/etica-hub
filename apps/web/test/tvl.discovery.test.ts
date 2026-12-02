import { describe, expect, it, vi } from 'vitest';
import { type Address, type PublicClient } from 'viem';
import { fetchAllDirectTokenPairs } from '../src/lib/priceApi';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;

describe('Direct TVL discovery', () => {
  it('reads real pools, never double-counts meta windows, and retains retired token-holding pools', async () => {
    // allPairs retains retired pools: they still lock real tokens even when swaps are disabled.
    const readContract = vi.fn(
      async ({
        functionName,
        args,
        address,
      }: {
        functionName: string;
        args?: unknown[];
        address: Address;
      }) => {
        if (functionName === 'allPairsLength') return 3n;
        if (functionName === 'allPairs') return addr(Number(args![0]) + 10);
        if (functionName === 'isMetaPair') return args![0] === addr(11);
        if (address === addr(11)) throw new Error('Must not read reserves of hub-backed windows');
        if (functionName === 'token0') return addr(1);
        if (functionName === 'token1') return addr(2);
        if (functionName === 'getReserves') return [100n, 200n, 1];
        if (functionName === 'totalSupply') return 50n;
        throw new Error(`Unexpected read ${functionName}`);
      },
    );
    const pools = await fetchAllDirectTokenPairs({ readContract } as unknown as PublicClient);
    expect(pools.map((p) => p.address)).toEqual([addr(10), addr(12)]);
    expect(pools.map((p) => p.reserve0)).toEqual([100n, 100n]);
    expect(
      readContract.mock.calls.filter(([call]) => call.functionName === 'isMetaPair'),
    ).toHaveLength(3);
  });

  it('does not silently include a window when classification fails', async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'allPairsLength') return 1n;
      if (functionName === 'allPairs') return addr(11);
      throw new Error('Classification RPC failed');
    });
    await expect(
      fetchAllDirectTokenPairs({ readContract } as unknown as PublicClient),
    ).rejects.toThrow('Classification RPC failed');
  });
});
