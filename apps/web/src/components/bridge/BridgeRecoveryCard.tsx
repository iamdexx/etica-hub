'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BaseError,
  UserRejectedRequestError,
  createPublicClient,
  fallback,
  formatUnits,
  http,
  type Address,
  type Hex,
} from 'viem';
import { mainnet } from 'viem/chains';
import { useAccount, useChainId, useSwitchChain, useWriteContract } from 'wagmi';
import { eticaMainnet, USDC_WARP_ROUTE } from '@etica-hub/shared';
import { ETHEREUM_BROWSER_RPCS } from '@/lib/bridge/ethereum-rpcs';
import { failoverTransport } from '@/lib/rpc';
import { USDC_LEGS, type UsdcDirection } from '@/lib/bridge/usdc-transfer';
import {
  HYPERLANE_MAILBOX,
  HYPERLANE_MAILBOX_ABI,
  TRACKED_TRANSFER_EVENT,
  classifyRecoveryStatus,
  destinationChainId,
  destinationExplorerAddressUrl,
  extractDispatchedMessages,
  hyperlaneMessageUrl,
  hyperlaneSearchUrl,
  isHexBytes,
  isTxHash,
  loadTrackedTransfers,
  saveTrackedTransfer,
  type DispatchedBridgeMessage,
  type RecoveryStatus,
  type TrackedTransfer,
} from '@/lib/bridge/hyperlane-recovery';

interface LookupResult {
  txHash: Hex;
  direction: UsdcDirection;
  blockNumber: bigint;
  blockTimestampMs: number | null;
  receiptStatus: 'success' | 'reverted';
  message: DispatchedBridgeMessage | null;
  delivered: boolean;
  status: RecoveryStatus;
  checkedAt: number;
}

function getClientForChain(chainId: number) {
  if (chainId === mainnet.id) {
    return createPublicClient({
      chain: mainnet,
      transport: fallback(
        ETHEREUM_BROWSER_RPCS.map((url) => http(url, { timeout: 8_000, retryCount: 1 })),
        { rank: true },
      ),
    });
  }
  return createPublicClient({
    chain: eticaMainnet,
    transport: failoverTransport(eticaMainnet),
  });
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

function shortError(err: unknown): string {
  if (err instanceof UserRejectedRequestError) return 'Rejected in the wallet.';
  if (err instanceof BaseError) return err.shortMessage;
  return err instanceof Error ? err.message : String(err);
}

function formatAge(timestampMs: number | null): string {
  if (!timestampMs) return 'Unknown age';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatUsdc(amount: bigint | null, direction: UsdcDirection): string | null {
  if (amount === null) return null;
  const formatted = Number(formatUnits(amount, USDC_WARP_ROUTE.decimals)).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  return `${formatted} ${direction === 'toEtica' ? 'USDC.e' : 'USDC'}`;
}

async function fetchBridgeTransferStatus(
  txHash: Hex,
  preferredDirection: UsdcDirection,
): Promise<LookupResult> {
  const order: UsdcDirection[] =
    preferredDirection === 'toEtica' ? ['toEtica', 'toEthereum'] : ['toEthereum', 'toEtica'];

  let matchedDirection: UsdcDirection | null = null;
  let receipt: Awaited<ReturnType<ReturnType<typeof getClientForChain>['getTransactionReceipt']>> | null = null;
  let originClient: ReturnType<typeof getClientForChain> | null = null;

  for (const dir of order) {
    const leg = USDC_LEGS[dir];
    const client = getClientForChain(leg.sourceChainId);
    try {
      const r = await client.getTransactionReceipt({ hash: txHash });
      if (r) {
        matchedDirection = dir;
        receipt = r;
        originClient = client;
        break;
      }
    } catch {
      // Try the opposite origin chain before failing.
    }
  }

  if (!matchedDirection || !receipt || !originClient) {
    throw new Error(
      'Transaction receipt not found on Ethereum or Etica. Check the hash or wait for the origin transaction to confirm.',
    );
  }

  let blockTimestampMs: number | null = null;
  try {
    const block = await originClient.getBlock({ blockNumber: receipt.blockNumber });
    blockTimestampMs = Number(block.timestamp) * 1000;
  } catch {
    blockTimestampMs = null;
  }

  const receiptStatus: 'success' | 'reverted' =
    receipt.status === 'success' ? 'success' : 'reverted';

  if (receiptStatus === 'reverted') {
    return {
      txHash,
      direction: matchedDirection,
      blockNumber: receipt.blockNumber,
      blockTimestampMs,
      receiptStatus,
      message: null,
      delivered: false,
      status: 'reverted',
      checkedAt: Date.now(),
    };
  }

  const dispatched = extractDispatchedMessages(receipt.logs, matchedDirection);
  const message = dispatched[0] ?? null;
  if (!message) {
    throw new Error(
      `Found transaction on ${USDC_LEGS[matchedDirection].sourceName} (block #${receipt.blockNumber.toString()}), but it did not emit a USDC ⇄ USDC.e Hyperlane warp dispatch.`,
    );
  }

  const destClient = getClientForChain(destinationChainId(matchedDirection));
  const delivered = await destClient.readContract({
    abi: HYPERLANE_MAILBOX_ABI,
    address: HYPERLANE_MAILBOX[matchedDirection].destination,
    functionName: 'delivered',
    args: [message.messageId],
  });

  const ageMs = blockTimestampMs ? Math.max(0, Date.now() - blockTimestampMs) : 0;
  const status = classifyRecoveryStatus({
    receiptStatus,
    delivered,
    ageMs,
  });

  return {
    txHash,
    direction: matchedDirection,
    blockNumber: receipt.blockNumber,
    blockTimestampMs,
    receiptStatus,
    message,
    delivered,
    status,
    checkedAt: Date.now(),
  };
}

const STATUS_BADGE: Record<
  RecoveryStatus,
  { label: string; className: string; summary: string }
> = {
  delivered: {
    label: 'Delivered',
    className: 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200',
    summary: 'Confirmed on the destination Hyperlane Mailbox. Funds are minted/released to the recipient.',
  },
  pending: {
    label: 'Waiting on Hyperlane relay',
    className: 'border-amber-400/30 bg-amber-500/15 text-amber-200',
    summary:
      'Origin transfer confirmed. The validator and relayer typically deliver within 2–5 minutes (up to ~15 minutes for Ethereum finality).',
  },
  delayed: {
    label: 'Delayed / needs relay',
    className: 'border-rose-400/35 bg-rose-500/15 text-rose-200',
    summary:
      'Still undelivered on the destination Mailbox after 15+ minutes. Open Hyperlane Explorer to inspect checkpoints or self-relay, or submit Mailbox.process below if you have validator metadata.',
  },
  reverted: {
    label: 'Origin tx reverted',
    className: 'border-rose-400/35 bg-rose-500/15 text-rose-200',
    summary: 'The origin transaction reverted on-chain. No cross-chain message was dispatched.',
  },
};

/**
 * Permissionless transfer tracker & recovery panel for the live Hyperlane USDC ⇄ USDC.e
 * warp route. Looks up any historical transaction directly by hash (no block-range cutoff),
 * checks `Mailbox.delivered(messageId)` on the destination chain, links directly to
 * Hyperlane Explorer for self-relay, and lets any connected wallet submit
 * `Mailbox.process(metadata, message)` with signed validator metadata.
 */
export function BridgeRecoveryCard() {
  const { isConnected } = useAccount();
  const chainId = useChainId();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();

  const [txInput, setTxInput] = useState('');
  const [direction, setDirection] = useState<UsdcDirection>('toEtica');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LookupResult | null>(null);
  const [tracked, setTracked] = useState<TrackedTransfer[]>([]);

  const [showManual, setShowManual] = useState(false);
  const [metadataInput, setMetadataInput] = useState('');
  const [relayStage, setRelayStage] = useState<'idle' | 'switching' | 'submitting'>('idle');
  const [relayError, setRelayError] = useState<string | null>(null);
  const [relayHash, setRelayHash] = useState<Hex | null>(null);
  const [copiedId, setCopiedId] = useState(false);

  const inspectHash = useCallback(async (hash: Hex, preferredDir: UsdcDirection) => {
    setLoading(true);
    setError(null);
    setRelayError(null);
    setRelayHash(null);
    try {
      const next = await fetchBridgeTransferStatus(hash, preferredDir);
      setResult(next);
      setDirection(next.direction);
      const updated = saveTrackedTransfer({
        txHash: hash,
        direction: next.direction,
        createdAt: next.blockTimestampMs ?? Date.now(),
        amountLabel: formatUsdc(next.message?.amount ?? null, next.direction) ?? undefined,
      });
      setTracked(updated);
    } catch (err) {
      setResult(null);
      setError(shortError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setTracked(loadTrackedTransfers());
    const onNewTransfer = (evt: Event) => {
      const detail = (evt as CustomEvent<TrackedTransfer>).detail;
      setTracked(loadTrackedTransfers());
      if (detail && isTxHash(detail.txHash)) {
        setTxInput(detail.txHash);
        setDirection(detail.direction);
      }
    };
    window.addEventListener(TRACKED_TRANSFER_EVENT, onNewTransfer);
    return () => window.removeEventListener(TRACKED_TRANSFER_EVENT, onNewTransfer);
  }, []);

  const canLookup = isTxHash(txInput) && !loading;
  const badge = result ? STATUS_BADGE[result.status] : null;
  const destLeg = result ? USDC_LEGS[result.direction] : null;
  const destChainId = result ? destinationChainId(result.direction) : null;
  const metadataValid = isHexBytes(metadataInput);

  const relayBusy = relayStage !== 'idle';
  const relayBlocker = useMemo(() => {
    if (!result?.message || result.delivered) return 'Message is already delivered.';
    if (!isConnected) return 'Connect any wallet to submit Mailbox.process (permissionless).';
    if (!metadataInput.trim()) return 'Paste the 0x-prefixed validator metadata bytes.';
    if (!metadataValid) return 'Metadata must be valid 0x-prefixed even-length hex bytes.';
    return null;
  }, [result, isConnected, metadataInput, metadataValid]);

  async function handleSubmitLookup(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = txInput.trim();
    if (!isTxHash(cleaned)) {
      setError('Enter a valid 66-character 0x transaction hash.');
      return;
    }
    await inspectHash(cleaned, direction);
  }

  async function handleManualRelay() {
    if (!result?.message || !destChainId || relayBlocker) return;
    setRelayError(null);
    setRelayHash(null);
    try {
      if (chainId !== destChainId) {
        setRelayStage('switching');
        await switchChainAsync({ chainId: destChainId });
      }
      setRelayStage('submitting');
      const hash = await writeContractAsync({
        abi: HYPERLANE_MAILBOX_ABI,
        address: HYPERLANE_MAILBOX[result.direction].destination,
        functionName: 'process',
        args: [metadataInput.trim() as Hex, result.message.message],
        chainId: destChainId,
      });
      setRelayHash(hash);
    } catch (err) {
      setRelayError(shortError(err));
    } finally {
      setRelayStage('idle');
    }
  }

  async function copyMessageId(id: Hex) {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1800);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }

  return (
    <div className="surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs uppercase tracking-widest text-white/50">
            Transfer status &amp; recovery
          </div>
          <h2 className="mt-1 text-lg font-semibold text-white">
            Track or recover any bridge transfer
          </h2>
          <p className="mt-1 text-xs leading-5 text-white/65">
            Look up any historical Ethereum or Etica bridge transaction by hash (no block-age
            cutoff), verify delivery on the destination Hyperlane Mailbox, or jump straight to
            Hyperlane Explorer to self-relay a stuck message.
          </p>
        </div>
      </div>

      <form onSubmit={(e) => void handleSubmitLookup(e)} className="mt-4 space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setDirection('toEtica')}
            className={`min-h-[44px] rounded-lg border px-3 py-2 text-xs font-medium transition ${
              direction === 'toEtica'
                ? 'border-fuchsia-400/50 bg-fuchsia-500/15 text-fuchsia-100'
                : 'border-white/10 bg-white/[0.03] text-white/70 hover:bg-white/[0.06]'
            }`}
          >
            Origin: Ethereum
          </button>
          <button
            type="button"
            onClick={() => setDirection('toEthereum')}
            className={`min-h-[44px] rounded-lg border px-3 py-2 text-xs font-medium transition ${
              direction === 'toEthereum'
                ? 'border-fuchsia-400/50 bg-fuchsia-500/15 text-fuchsia-100'
                : 'border-white/10 bg-white/[0.03] text-white/70 hover:bg-white/[0.06]'
            }`}
          >
            Origin: Etica
          </button>
        </div>

        <label className="block text-xs text-white/65">
          Origin transaction hash
          <input
            value={txInput}
            onChange={(e) => setTxInput(e.target.value.trim())}
            placeholder="0x…"
            spellCheck={false}
            autoComplete="off"
            className="mt-1 min-h-[44px] w-full rounded-lg border border-white/10 bg-black/25 px-3 py-2 font-mono text-xs text-white outline-none placeholder:text-white/35 focus:border-fuchsia-400/50"
          />
        </label>

        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={!canLookup}
            className="min-h-[44px] flex-1 rounded-lg bg-brand-accent px-4 py-2.5 text-sm font-medium text-brand-ink hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {loading ? 'Checking both chains…' : 'Check delivery status'}
          </button>
          {isTxHash(txInput) && (
            <a
              href={hyperlaneSearchUrl(txInput)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-white/15 bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-white/85 hover:bg-white/10"
            >
              Hyperlane Explorer ↗
            </a>
          )}
        </div>
      </form>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-rose-400/30 bg-rose-500/10 p-3 text-xs text-rose-200"
        >
          <div>{error}</div>
          {isTxHash(txInput) && (
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void inspectHash(txInput.trim() as Hex, direction)}
                className="min-h-[44px] rounded-md border border-rose-300/30 bg-rose-500/15 px-3 py-2 text-xs font-medium text-rose-100 hover:bg-rose-500/25"
              >
                Retry check
              </button>
              <a
                href={hyperlaneSearchUrl(txInput)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center rounded-md border border-white/15 bg-white/[0.04] px-3 py-2 text-xs font-medium text-white/85 hover:bg-white/10"
              >
                Search on Hyperlane Explorer ↗
              </a>
            </div>
          )}
        </div>
      )}

      {result && badge && destLeg && (
        <div className="mt-4 space-y-3 rounded-xl border border-white/10 bg-black/25 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${badge.className}`}
            >
              {badge.label}
            </span>
            <button
              type="button"
              onClick={() => void inspectHash(result.txHash, result.direction)}
              disabled={loading}
              className="min-h-[44px] rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-white/80 hover:bg-white/10 disabled:opacity-50"
            >
              {loading ? 'Refreshing…' : 'Refresh status'}
            </button>
          </div>

          <p className="text-xs leading-5 text-white/75">{badge.summary}</p>

          <dl className="grid grid-cols-1 gap-2 rounded-lg border border-white/5 bg-white/[0.02] p-3 text-xs sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-white/50">Route</dt>
              <dd className="mt-0.5 font-medium text-white">
                {destLeg.sourceName} → {destLeg.destinationName}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-white/50">Origin block</dt>
              <dd className="mt-0.5 font-mono text-white/90">
                #{result.blockNumber.toString()} · {formatAge(result.blockTimestampMs)}
              </dd>
            </div>
            {result.message?.amount !== null && result.message && (
              <div className="min-w-0">
                <dt className="text-white/50">Amount</dt>
                <dd className="mt-0.5 font-mono text-white">
                  {formatUsdc(result.message.amount, result.direction)}
                </dd>
              </div>
            )}
            {result.message?.tokenRecipient && (
              <div className="min-w-0">
                <dt className="text-white/50">Recipient on {destLeg.destinationName}</dt>
                <dd className="mt-0.5 truncate font-mono text-fuchsia-200">
                  <a
                    href={destinationExplorerAddressUrl(
                      result.direction,
                      result.message.tokenRecipient as Address,
                    )}
                    target={result.direction === 'toEthereum' ? '_blank' : undefined}
                    rel={result.direction === 'toEthereum' ? 'noopener noreferrer' : undefined}
                    className="hover:underline"
                  >
                    {shortHash(result.message.tokenRecipient)}
                  </a>
                </dd>
              </div>
            )}
            {result.message && (
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-white/50">Hyperlane Message ID</dt>
                <dd className="mt-1 flex flex-wrap items-center gap-2">
                  <code className="break-all font-mono text-[11px] text-white/85">
                    {result.message.messageId}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyMessageId(result.message!.messageId)}
                    className="min-h-[44px] rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10"
                  >
                    {copiedId ? 'Copied' : 'Copy ID'}
                  </button>
                </dd>
              </div>
            )}
          </dl>

          {result.message && (
            <div className="flex flex-wrap gap-2">
              <a
                href={hyperlaneMessageUrl(result.message.messageId)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-lg border border-fuchsia-400/40 bg-fuchsia-500/15 px-3.5 py-2 text-xs font-medium text-fuchsia-100 hover:bg-fuchsia-500/25"
              >
                {result.delivered
                  ? 'View on Hyperlane Explorer ↗'
                  : 'Self-relay on Hyperlane Explorer ↗'}
              </a>
              <a
                href={destLeg.explorerTx(result.txHash)}
                target={result.direction === 'toEtica' ? '_blank' : undefined}
                rel={result.direction === 'toEtica' ? 'noopener noreferrer' : undefined}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-white/15 bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-white/85 hover:bg-white/10"
              >
                Origin tx ↗
              </a>
            </div>
          )}

          {result.message && !result.delivered && (
            <div className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
              <button
                type="button"
                onClick={() => setShowManual((v) => !v)}
                className="flex min-h-[44px] w-full items-center justify-between gap-2 text-left text-xs font-medium text-white/85"
              >
                <span>Permissionless manual delivery (Mailbox.process)</span>
                <span className="text-white/50">{showManual ? 'Hide' : 'Expand'}</span>
              </button>

              {showManual && (
                <div className="mt-2 space-y-2.5 border-t border-white/5 pt-3 text-xs text-white/65">
                  <p className="leading-5">
                    Any wallet can deliver an undelivered Hyperlane message on{' '}
                    <span className="text-white">{destLeg.destinationName}</span> by calling{' '}
                    <code className="font-mono text-white/85">Mailbox.process(metadata, message)</code>{' '}
                    once the validator checkpoint signature is available. Paste the signed{' '}
                    <code className="font-mono text-white/85">metadata</code> hex below to submit
                    directly from your wallet.
                  </p>
                  <label className="block text-xs text-white/65">
                    Validator metadata (0x hex)
                    <textarea
                      rows={3}
                      value={metadataInput}
                      onChange={(e) => setMetadataInput(e.target.value)}
                      placeholder="0x…"
                      spellCheck={false}
                      className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 p-2.5 font-mono text-[11px] text-white outline-none placeholder:text-white/35 focus:border-fuchsia-400/50"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleManualRelay()}
                    disabled={relayBusy || !!relayBlocker}
                    className="min-h-[44px] w-full rounded-lg bg-brand-accent px-4 py-2.5 text-xs font-medium text-brand-ink hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {relayStage === 'switching'
                      ? `Switching to ${destLeg.destinationName}…`
                      : relayStage === 'submitting'
                        ? 'Confirm Mailbox.process in wallet…'
                        : `Deliver on ${destLeg.destinationName} (Mailbox.process)`}
                  </button>
                  {relayBlocker && <div className="text-[11px] text-amber-200/85">{relayBlocker}</div>}
                  {relayError && <div className="text-[11px] text-rose-300">{relayError}</div>}
                  {relayHash && (
                    <div className="text-[11px] text-emerald-200">
                      Delivery tx submitted:{' '}
                      <code className="break-all font-mono">{shortHash(relayHash)}</code>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tracked.length > 0 && (
        <div className="mt-4 border-t border-white/5 pt-4">
          <div className="text-xs font-medium text-white/65">Recent transfers in this browser</div>
          <div className="mt-2 space-y-2">
            {tracked.map((item) => (
              <div
                key={item.txHash}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-mono text-white/85">{shortHash(item.txHash)}</div>
                  <div className="text-[11px] text-white/50">
                    {item.direction === 'toEtica' ? 'Ethereum → Etica' : 'Etica → Ethereum'}
                    {item.amountLabel ? ` · ${item.amountLabel}` : ''} · {formatAge(item.createdAt)}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setTxInput(item.txHash);
                      setDirection(item.direction);
                      void inspectHash(item.txHash, item.direction);
                    }}
                    className="min-h-[44px] rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-white/85 hover:bg-white/10"
                  >
                    Check
                  </button>
                  <a
                    href={hyperlaneSearchUrl(item.txHash)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-fuchsia-200 hover:bg-white/10"
                  >
                    Hyperlane ↗
                  </a>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
