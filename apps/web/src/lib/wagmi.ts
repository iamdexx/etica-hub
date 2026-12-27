import { fallback, http } from 'viem';
import { createConfig, type CreateConnectorFn } from 'wagmi';
import { injected, walletConnect } from 'wagmi/connectors';
import { mainnet } from 'wagmi/chains';
import {
  ETICA_MAINNET_SERVER_RPCS,
  eticaLocalFork,
  eticaMainnet,
} from '@etica-hub/shared/chains';
import { ETHEREUM_BROWSER_RPCS } from '@/lib/bridge/ethereum-rpcs';
import { withLegacyTxs } from '@/lib/legacyTx';
import { browserRpcEndpoints } from '@/lib/rpc';

/**
 * Single source of truth for the wallet/RPC config.
 *
 * Two connectors are registered:
 *
 *   1. **`injected`** — the standard in-browser EIP-1193 path. Covers desktop
 *      MetaMask / Rabby / Brave Wallet, and anything opened inside a wallet
 *      app's in-app browser (MetaMask mobile, Trust, etc.).
 *
 *   2. **`walletConnect`** — WalletConnect v2 pairing via Reown's relay. This
 *      is what unblocks mobile browsers that DON'T inject `window.ethereum`
 *      (Brave mobile, Vanadium on GrapheneOS, plain mobile Safari/Chrome).
 *      Those users scan a QR on desktop or tap a "Connect wallet app" link
 *      on mobile to pair with MetaMask / Rainbow / Trust / Coinbase Wallet
 *      / etc. via WalletConnect.
 *
 * The WalletConnect project id is a **public** identifier — it ships in the
 * web bundle and is safe to commit. It only gates relay usage; the relay
 * operator (Reown) rate-limits abuse. It can be overridden at deploy time
 * via `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` for rotation.
 *
 * Etica mainnet is the only live Etica chain; Ethereum mainnet is registered
 * for the USDC → USDC.e bridge leg only (keyless public RPCs, failover). The
 * local anvil fork is registered so devs can run the UI against a local dev
 * node; it's gated at the UI layer so production builds treat only mainnet
 * as supported.
 */

// Public, non-secret identifier. Overridable via env for rotation.
const DEFAULT_WALLETCONNECT_PROJECT_ID = '62e7452dd44d83bbfe12c92ef0da6bf6';
const WALLETCONNECT_PROJECT_ID =
  process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || DEFAULT_WALLETCONNECT_PROJECT_ID;

// WalletConnect's provider eagerly opens IndexedDB in `setup()`, which
// `createConfig` runs immediately. The connector is still registered on the
// server so SSR and browser render the same wallet list (no hydration
// mismatch), but its setup is skipped there — nothing can pair during SSR.
const isBrowser = typeof window !== 'undefined';

const walletConnectConnector: CreateConnectorFn = (config) => {
  const connector = walletConnect({
    projectId: WALLETCONNECT_PROJECT_ID,
    showQrModal: true,
    metadata: {
      name: 'EticaHub',
      description: 'Non-custodial trading + liquidity on the Etica network',
      url: 'https://eticahub.com',
      icons: ['https://eticahub.com/favicon.ico'],
    },
  })(config);
  return isBrowser ? connector : { ...connector, setup: undefined };
};

// Every wallet tx on Etica is sent as a legacy tx with explicit gasPrice/gas
// (see lib/legacyTx.ts); applied at the provider so all connectors get it.
const legacyTxs =
  (create: CreateConnectorFn): CreateConnectorFn =>
  (config) => {
    const connector = create(config);
    const getProvider = connector.getProvider.bind(connector);
    return {
      ...connector,
      getProvider: async (parameters?: { chainId?: number }) =>
        withLegacyTxs(await getProvider(parameters)),
    };
  };

export const wagmiConfig = createConfig({
  chains: [eticaMainnet, mainnet, eticaLocalFork],
  connectors: [legacyTxs(injected({ shimDisconnect: true })), legacyTxs(walletConnectConnector)],
  transports: {
    [eticaMainnet.id]: fallback(
      (isBrowser ? browserRpcEndpoints(eticaMainnet) : [...ETICA_MAINNET_SERVER_RPCS]).map((url) =>
        http(url, {
          timeout: url === '/api/rpc' ? 10_000 : 5_000,
          retryCount: 1,
          batch: { batchSize: 20, wait: 50 },
        }),
      ),
      { rank: false },
    ),
    [mainnet.id]: fallback(
      ETHEREUM_BROWSER_RPCS.map((url) => http(url, { timeout: 8_000, retryCount: 1 })),
      { rank: true },
    ),
    [eticaLocalFork.id]: http(),
  },
  pollingInterval: 15_000,
  ssr: true,
});

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig;
  }
}
