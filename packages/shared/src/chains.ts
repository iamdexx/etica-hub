import { defineChain, type Client, type Transport } from 'viem';

/**
 * CORS-safe Etica Mainnet JSON-RPC. Browsers, wallets, and wagmi/viem
 * clients should call this URL directly.
 */
export const ETICA_MAINNET_RPC_PRIMARY = 'https://rpc.etica-stats.org';

/**
 * Synced Etica Mainnet fallback. Safe for server-side callers. It currently
 * emits a duplicate `Access-Control-Allow-Origin: *` header, so browsers
 * must not fetch it directly — use the same-origin `/api/rpc` proxy instead.
 */
export const ETICA_MAINNET_RPC_FALLBACK = 'https://rpc2.etica-stats.org';

/** Same-origin JSON-RPC proxy used by browser clients when the primary is down. */
export const ETICA_RPC_PROXY_PATH = '/api/rpc';

/** Endpoints a browser may call without hitting the rpc2 CORS bug. */
export const ETICA_MAINNET_BROWSER_RPCS = [ETICA_MAINNET_RPC_PRIMARY] as const;

/** Ordered server-side endpoints: primary first, then the CORS-broken fallback. */
export const ETICA_MAINNET_SERVER_RPCS = [
  ETICA_MAINNET_RPC_PRIMARY,
  ETICA_MAINNET_RPC_FALLBACK,
] as const;

/**
 * Ordered, de-duplicated Etica Mainnet RPC list.
 *
 * Browser callers never receive {@link ETICA_MAINNET_RPC_FALLBACK}, even if
 * it is passed as `preferred`.
 */
export function eticaMainnetRpcUrls(opts?: {
  preferred?: string | null;
  browser?: boolean;
}): string[] {
  const browser = opts?.browser ?? false;
  const defaults = browser ? ETICA_MAINNET_BROWSER_RPCS : ETICA_MAINNET_SERVER_RPCS;
  const preferred = opts?.preferred?.trim() || null;
  const urls = Array.from(
    new Set([preferred, ...defaults].filter((u): u is string => !!u)),
  );
  if (!browser) return urls;
  return urls.filter((u) => u !== ETICA_MAINNET_RPC_FALLBACK);
}

/**
 * Etica Mainnet (chain ID 61803).
 *
 * Native gas token is EGAZ. ETI is the protocol's research token and lives
 * at {@link ETI_ADDRESS_MAINNET}. See https://www.eticaprotocol.org/.
 *
 * `rpcUrls.default.http` lists only the CORS-safe browser endpoint so wagmi
 * and wallet add-chain flows never target rpc2 directly. Server helpers
 * should use {@link ETICA_MAINNET_SERVER_RPCS} / {@link eticaMainnetRpcUrls}.
 */
export const eticaMainnet = defineChain({
  id: 61803,
  name: 'Etica Mainnet',
  nativeCurrency: { name: 'EGAZ', symbol: 'EGAZ', decimals: 18 },
  rpcUrls: {
    default: {
      http: [...ETICA_MAINNET_BROWSER_RPCS],
    },
  },
  blockExplorers: {
    default: { name: 'Eticascan', url: 'https://eticascan.org' },
    eticaStats: { name: 'Etica Stats', url: 'http://explorer.etica-stats.org' },
  },
  testnet: false,
  fees: {
    estimateFeesPerGas: async ({ client }: { client: Client<Transport> }) => {
      const gasPrice = await client.request({ method: 'eth_gasPrice' });
      return { gasPrice: BigInt(gasPrice as string) } as any;
    },
  },
});

/**
 * Etica Crucible Testnet (chain ID 61888).
 *
 * See https://www.eticaprotocol.org/crucibletestnet.
 */
export const eticaCrucible = defineChain({
  id: 61888,
  name: 'Etica Crucible Testnet',
  nativeCurrency: { name: 'EGAZ', symbol: 'EGAZ', decimals: 18 },
  rpcUrls: {
    default: { http: ['http://173.212.202.226:8545'] },
  },
  blockExplorers: {
    default: { name: 'Crucible Explorer', url: 'http://173.212.202.226:8545' },
  },
  testnet: true,
});

/**
 * Local anvil fork of Etica Mainnet used for development and end-to-end
 * testing. Chain ID is deliberately set to anvil's default (31337) so MetaMask
 * and other wallets treat it as a separate network from mainnet.
 *
 * Start it with:
 *   anvil --fork-url https://rpc.etica-stats.org \
 *         --chain-id 31337 --host 0.0.0.0 --port 8545
 */
export const eticaLocalFork = defineChain({
  id: 31337,
  name: 'EticaHub Dev (forked mainnet)',
  nativeCurrency: { name: 'EGAZ', symbol: 'EGAZ', decimals: 18 },
  rpcUrls: {
    default: { http: ['http://127.0.0.1:8545'] },
  },
  testnet: true,
});

export const supportedChains = [eticaMainnet, eticaCrucible, eticaLocalFork] as const;

export type SupportedChainId = (typeof supportedChains)[number]['id'];

export function isSupportedChainId(id: number): id is SupportedChainId {
  return supportedChains.some((c) => c.id === id);
}
