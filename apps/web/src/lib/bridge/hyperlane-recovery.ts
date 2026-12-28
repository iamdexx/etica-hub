import {
  decodeEventLog,
  getAddress,
  keccak256,
  parseAbi,
  sliceHex,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { mainnet } from 'viem/chains';
import { eticaMainnet, USDC_WARP_ROUTE } from '@etica-hub/shared';
import { ETHEREUM_DOMAIN, ETICA_DOMAIN, type UsdcDirection } from '@/lib/bridge/usdc-transfer';

/**
 * Live Hyperlane v3 Mailbox addresses for the USDC ⇄ USDC.e warp route.
 * Source of truth: `infra/hyperlane/registry/chains/{ethereum,etica}/addresses.yaml`.
 */
export const HYPERLANE_MAILBOX: Record<UsdcDirection, { origin: Address; destination: Address }> = {
  toEtica: {
    origin: '0xc005dc82818d67AF737725bD4bf75435d065D239',
    destination: '0x9E0aFCF74FF2B0E9F7b6318ad6Ab0DC929Ef22ec',
  },
  toEthereum: {
    origin: '0x9E0aFCF74FF2B0E9F7b6318ad6Ab0DC929Ef22ec',
    destination: '0xc005dc82818d67AF737725bD4bf75435d065D239',
  },
};

export const HYPERLANE_MAILBOX_ABI = parseAbi([
  'event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)',
  'event DispatchId(bytes32 indexed messageId)',
  'function delivered(bytes32 messageId) view returns (bool)',
  'function process(bytes metadata, bytes message) payable',
]);

/** After 15 minutes (Ethereum finality window), an undelivered message is flagged as delayed. */
export const DELAYED_THRESHOLD_MS = 15 * 60 * 1000;

export type RecoveryStatus = 'pending' | 'delayed' | 'delivered' | 'reverted';

export interface DispatchedBridgeMessage {
  messageId: Hex;
  message: Hex;
  sender: Address;
  destinationDomain: number;
  recipientRouter: Hex;
  tokenRecipient: Address | null;
  amount: bigint | null;
}

export interface TrackedTransfer {
  txHash: Hex;
  direction: UsdcDirection;
  createdAt: number;
  amountLabel?: string;
}

export const TRACKED_TRANSFERS_KEY = 'eticahub:bridge:transfers:v1';
export const TRACKED_TRANSFER_EVENT = 'eticahub:bridge-transfer';
const MAX_TRACKED_TRANSFERS = 10;

export function isTxHash(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(value.trim());
}

export function isHexBytes(value: string): value is Hex {
  const trimmed = value.trim();
  return /^0x([0-9a-fA-F]{2})+$/.test(trimmed);
}

/** Direct Hyperlane Explorer page for a specific cross-chain message (supports self-relay). */
export function hyperlaneMessageUrl(messageId: Hex): string {
  return `https://explorer.hyperlane.xyz/message/${messageId}`;
}

/** Direct Hyperlane Explorer search link by origin transaction hash or message ID. */
export function hyperlaneSearchUrl(query: string): string {
  return `https://explorer.hyperlane.xyz/?search=${encodeURIComponent(query.trim())}`;
}

export function destinationChainId(direction: UsdcDirection): typeof mainnet.id | typeof eticaMainnet.id {
  return direction === 'toEtica' ? eticaMainnet.id : mainnet.id;
}

export function destinationExplorerAddressUrl(direction: UsdcDirection, address: Address): string {
  return direction === 'toEtica'
    ? `/explorer/address/${address}`
    : `https://etherscan.io/address/${address}`;
}

/**
 * Decodes the recipient address and token amount from a Hyperlane v3 warp route message.
 * Hyperlane v3 message layout:
 *   version (1) + nonce (4) + origin (4) + sender (32) + destination (4) + recipient (32) = 77 bytes header
 *   body: bytes32 tokenRecipient (32) + uint256 amount (32) = 64 bytes
 */
export function decodeWarpMessagePayload(message: Hex): {
  tokenRecipient: Address | null;
  amount: bigint | null;
} {
  // 0x + 2 * (77 + 64) = 2 + 282 = 284 hex chars minimum
  if (message.length < 284) {
    return { tokenRecipient: null, amount: null };
  }
  try {
    const recipientBytes32 = sliceHex(message, 77, 109);
    const amountBytes32 = sliceHex(message, 109, 141);
    const rawAddr = `0x${recipientBytes32.slice(-40)}`;
    const tokenRecipient = getAddress(rawAddr);
    const amount = BigInt(amountBytes32);
    return { tokenRecipient, amount };
  } catch {
    return { tokenRecipient: null, amount: null };
  }
}

/**
 * Extracts Hyperlane Dispatch messages for the USDC ⇄ USDC.e warp route from an origin
 * transaction receipt. Works for any historical transaction regardless of block age
 * (no eth_getLogs block-range cutoff).
 */
export function extractDispatchedMessages(
  logs: readonly Pick<Log, 'address' | 'data' | 'topics'>[],
  direction: UsdcDirection,
): DispatchedBridgeMessage[] {
  const expectedMailbox = HYPERLANE_MAILBOX[direction].origin.toLowerCase();
  const expectedSender = (
    direction === 'toEtica' ? USDC_WARP_ROUTE.collateralRouter : USDC_WARP_ROUTE.syntheticToken
  ).toLowerCase();
  const expectedDest = direction === 'toEtica' ? ETICA_DOMAIN : ETHEREUM_DOMAIN;

  const dispatches: Array<{
    sender: Address;
    destination: number;
    recipient: Hex;
    message: Hex;
  }> = [];
  const dispatchIds: Hex[] = [];

  for (const log of logs) {
    if (log.address.toLowerCase() !== expectedMailbox) continue;
    try {
      const decoded = decodeEventLog({
        abi: HYPERLANE_MAILBOX_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName === 'Dispatch') {
        dispatches.push({
          sender: decoded.args.sender,
          destination: Number(decoded.args.destination),
          recipient: decoded.args.recipient,
          message: decoded.args.message,
        });
      } else if (decoded.eventName === 'DispatchId') {
        dispatchIds.push(decoded.args.messageId);
      }
    } catch {
      // Ignore non-Mailbox or unrecognized events on the same address.
    }
  }

  const results: DispatchedBridgeMessage[] = [];
  for (let i = 0; i < dispatches.length; i++) {
    const d = dispatches[i];
    if (d.sender.toLowerCase() !== expectedSender || d.destination !== expectedDest) continue;
    const messageId = dispatchIds[i] ?? keccak256(d.message);
    const { tokenRecipient, amount } = decodeWarpMessagePayload(d.message);
    results.push({
      messageId,
      message: d.message,
      sender: d.sender,
      destinationDomain: d.destination,
      recipientRouter: d.recipient,
      tokenRecipient,
      amount,
    });
  }
  return results;
}

export function classifyRecoveryStatus(input: {
  receiptStatus: 'success' | 'reverted';
  delivered: boolean;
  ageMs: number;
}): RecoveryStatus {
  if (input.receiptStatus === 'reverted') return 'reverted';
  if (input.delivered) return 'delivered';
  if (input.ageMs >= DELAYED_THRESHOLD_MS) return 'delayed';
  return 'pending';
}

export function loadTrackedTransfers(): TrackedTransfer[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(TRACKED_TRANSFERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TrackedTransfer =>
        Boolean(item) &&
        typeof item.txHash === 'string' &&
        isTxHash(item.txHash) &&
        (item.direction === 'toEtica' || item.direction === 'toEthereum') &&
        typeof item.createdAt === 'number',
    );
  } catch {
    return [];
  }
}

export function saveTrackedTransfer(entry: TrackedTransfer): TrackedTransfer[] {
  if (typeof window === 'undefined') return [entry];
  const existing = loadTrackedTransfers().filter(
    (item) => item.txHash.toLowerCase() !== entry.txHash.toLowerCase(),
  );
  const next = [entry, ...existing].slice(0, MAX_TRACKED_TRANSFERS);
  try {
    window.localStorage.setItem(TRACKED_TRANSFERS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(TRACKED_TRANSFER_EVENT, { detail: entry }));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  return next;
}
