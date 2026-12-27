import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ETICA_MAINNET_RPC_FALLBACK,
  ETICA_MAINNET_RPC_PRIMARY,
  ETICA_RPC_PROXY_PATH,
  eticaMainnet,
  eticaMainnetRpcUrls,
} from '@etica-hub/shared/chains';
import { browserRpcEndpoints, rpcEndpoints } from '@/lib/rpc';
import { proxyEticaRpc } from '@/lib/rpc-proxy';
import { ETICA_ADD_CHAIN_PARAMS } from '@/components/network/AddNetworkButton';

describe('Etica Mainnet RPC lists', () => {
  it('uses the CORS-safe primary as the chain default', () => {
    expect(eticaMainnet.rpcUrls.default.http).toEqual([ETICA_MAINNET_RPC_PRIMARY]);
    expect(eticaMainnet.rpcUrls.default.http).not.toContain(ETICA_MAINNET_RPC_FALLBACK);
  });

  it('keeps rpc2 on the server list and off the browser list', () => {
    expect(eticaMainnetRpcUrls({ browser: false })).toEqual([
      ETICA_MAINNET_RPC_PRIMARY,
      ETICA_MAINNET_RPC_FALLBACK,
    ]);
    expect(eticaMainnetRpcUrls({ browser: true })).toEqual([ETICA_MAINNET_RPC_PRIMARY]);
    expect(eticaMainnetRpcUrls({ preferred: ETICA_MAINNET_RPC_FALLBACK, browser: true })).toEqual([
      ETICA_MAINNET_RPC_PRIMARY,
    ]);
  });

  it('never advertises rpc2 to wallets', () => {
    expect(ETICA_ADD_CHAIN_PARAMS.rpcUrls).toEqual([ETICA_MAINNET_RPC_PRIMARY]);
  });
});

describe('web RPC helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses server failovers outside the browser', () => {
    expect(rpcEndpoints(eticaMainnet)).toEqual([
      ETICA_MAINNET_RPC_PRIMARY,
      ETICA_MAINNET_RPC_FALLBACK,
    ]);
  });

  it('fails browser clients over to the same-origin proxy, never rpc2', () => {
    vi.stubGlobal('window', {});
    expect(browserRpcEndpoints(eticaMainnet)).toEqual([
      ETICA_MAINNET_RPC_PRIMARY,
      ETICA_RPC_PROXY_PATH,
    ]);
    expect(rpcEndpoints(eticaMainnet, ETICA_MAINNET_RPC_FALLBACK)).toEqual([
      ETICA_MAINNET_RPC_PRIMARY,
    ]);
  });
});

describe('proxyEticaRpc', () => {
  it('returns the first valid JSON-RPC payload', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === ETICA_MAINNET_RPC_PRIMARY) {
        return new Response('nope', { status: 502 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xf16b' }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const result = await proxyEticaRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      [ETICA_MAINNET_RPC_PRIMARY, ETICA_MAINNET_RPC_FALLBACK],
      fetchImpl,
    );
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body).result).toBe('0xf16b');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not fail over on a JSON-RPC application error', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const result = await proxyEticaRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      [ETICA_MAINNET_RPC_PRIMARY, ETICA_MAINNET_RPC_FALLBACK],
      fetchImpl,
    );
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body).error.code).toBe(-32603);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
