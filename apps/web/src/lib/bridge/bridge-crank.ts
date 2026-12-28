/**
 * Bridge crank monitor for the live Hyperlane USDC <-> USDC.e warp route.
 *
 * Finds every warp-route message dispatched on either side within the
 * lookback window and asks the destination Mailbox whether it has been
 * delivered (`Mailbox.delivered(messageId)`). Undelivered messages older
 * than the delayed threshold are reported as stuck.
 *
 * Monitor-only by design: delivering a Hyperlane message needs the signed
 * validator metadata, which only the relayer/validator on the agent host
 * holds. This module never signs or submits a transaction and holds no key.
 *
 * Ethereum log sources are ordered so archive ranges work on keyless RPCs:
 * mevblocker allows 10k-block ranges into history, publicnode only serves
 * roughly the latest 10k blocks without a token, drpc caps free ranges at
 * 100 blocks, and tenderly rejected the filtered queries tried in the audit.
 * Etica logs use the server RPC list (rpc.etica-stats.org, then
 * rpc2.etica-stats.org), so Etica RPC failover is preserved.
 */

import {
  createPublicClient,
  decodeEventLog,
  fallback,
  getAddress,
  http,
  keccak256,
  parseAbi,
  sliceHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { mainnet } from 'viem/chains';
import { USDC_WARP_ROUTE, eticaMainnet, eticaMainnetRpcUrls } from '@etica-hub/shared';

export const ETHEREUM_MAILBOX: Address = '0xc005dc82818d67AF737725bD4bf75435d065D239';
export const ETICA_MAILBOX: Address = '0x9E0aFCF74FF2B0E9F7b6318ad6Ab0DC929Ef22ec';
export const ETHEREUM_DOMAIN = 1;
export const ETICA_DOMAIN = 61803;

/** Keyless Ethereum RPCs ordered for archive eth_getLogs (see file comment). */
export const BRIDGE_CRANK_ETHEREUM_LOG_RPCS = [
  'https://rpc.mevblocker.io',
  'https://ethereum-rpc.publicnode.com',
  'https://eth.drpc.org',
  'https://gateway.tenderly.co/public/mainnet',
] as const;

export const ETH_LOG_CHUNK_BLOCKS = 9_000n;
export const ETICA_LOG_CHUNK_BLOCKS = 200_000n;
/** Ethereum ~12 s blocks: 7,200 blocks/day. */
export const ETH_BLOCKS_PER_DAY = 7_200n;
/** Etica ~5 s blocks: 17,280 blocks/day. */
export const ETICA_BLOCKS_PER_DAY = 17_280n;
export const DEFAULT_LOOKBACK_DAYS = 30;
export const MAX_LOOKBACK_DAYS = 90;
/** Normal settlement is ~2-5 minutes; 15 minutes matches the /bridge tracker (PR #416). */
export const DELAYED_THRESHOLD_SECONDS = 15 * 60;
/** Blocks held back from the head so a reorg cannot hide or invent a dispatch. */
export const REORG_SAFETY_BLOCKS = 3n;
export const LOG_SCAN_CONCURRENCY = 4;
export const STATUS_CONCURRENCY = 6;

const MAILBOX_ABI = parseAbi([
  'event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)',
  'function delivered(bytes32 messageId) view returns (bool)',
]);

export type BridgeDirection = 'ethereum-to-etica' | 'etica-to-ethereum';
export type MessageState = 'delivered' | 'pending' | 'stuck' | 'unknown';

export interface BridgeMessageStatus {
  messageId: Hex;
  direction: BridgeDirection;
  originTx: Hex;
  originBlock: string;
  dispatchedAt: string | null;
  ageSeconds: number | null;
  recipient: Address | null;
  amount: string | null;
  delivered: boolean | null;
  state: MessageState;
}

export interface DirectionReport {
  direction: BridgeDirection;
  scannedFromBlock: string;
  scannedToBlock: string;
  dispatched: number;
  delivered: number;
  pending: number;
  stuck: number;
  unknown: number;
  messages: BridgeMessageStatus[];
  errors: string[];
}

export interface BridgeCrankReport {
  ok: boolean;
  mode: 'monitor-only';
  crank: {
    automatedDelivery: false;
    reason: string;
  };
  checkedAt: string;
  lookbackDays: number;
  delayedThresholdSeconds: number;
  stuckTotal: number;
  directions: DirectionReport[];
}

export function lookbackDaysFromEnv(raw: string | undefined = process.env.BRIDGE_CRANK_LOOKBACK_DAYS): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LOOKBACK_DAYS;
  return Math.min(Math.floor(n), MAX_LOOKBACK_DAYS);
}

/** Warp message body: bytes32 recipient + uint256 amount after the 77-byte header. */
export function decodeWarpBody(message: Hex): { recipient: Address | null; amount: string | null } {
  if (message.length < 2 + 141 * 2) return { recipient: null, amount: null };
  try {
    const recipient = getAddress(`0x${sliceHex(message, 77, 109).slice(-40)}`);
    const amount = BigInt(sliceHex(message, 109, 141)).toString();
    return { recipient, amount };
  } catch {
    return { recipient: null, amount: null };
  }
}

export function classifyMessage(delivered: boolean | null, ageSeconds: number | null): MessageState {
  if (delivered === null) return 'unknown';
  if (delivered) return 'delivered';
  if (ageSeconds !== null && ageSeconds >= DELAYED_THRESHOLD_SECONDS) return 'stuck';
  return 'pending';
}

export function ethereumLogClient(): PublicClient {
  return createPublicClient({
    chain: mainnet,
    transport: fallback(
      BRIDGE_CRANK_ETHEREUM_LOG_RPCS.map((url) => http(url, { timeout: 12_000, retryCount: 1 })),
      { rank: false },
    ),
  }) as PublicClient;
}

export function eticaServerClient(): PublicClient {
  const urls = eticaMainnetRpcUrls({
    preferred: process.env.ETICA_MAINNET_RPC_URL,
    browser: false,
  });
  return createPublicClient({
    chain: eticaMainnet,
    transport: fallback(
      urls.map((url) => http(url, { timeout: 8_000, retryCount: 1 })),
      { rank: false },
    ),
  }) as PublicClient;
}

interface DispatchRecord {
  messageId: Hex;
  message: Hex;
  txHash: Hex;
  blockNumber: bigint;
}

async function scanDispatches(
  client: PublicClient,
  mailbox: Address,
  sender: Address,
  destination: number,
  fromBlock: bigint,
  toBlock: bigint,
  chunk: bigint,
): Promise<DispatchRecord[]> {
  const out: DispatchRecord[] = [];
  const ranges: Array<[bigint, bigint]> = [];
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    const end = start + chunk - 1n < toBlock ? start + chunk - 1n : toBlock;
    ranges.push([start, end]);
  }
  // Bounded concurrency keeps the scan inside the function time limit
  // without hammering the keyless public RPCs.
  const results: Array<Awaited<ReturnType<typeof client.getLogs>>> = new Array(ranges.length);
  let next = 0;
  async function worker() {
    while (next < ranges.length) {
      const i = next++;
      const [from, to] = ranges[i];
      results[i] = await client.getLogs({
        address: mailbox,
        event: MAILBOX_ABI[0],
        args: { sender, destination },
        fromBlock: from,
        toBlock: to,
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(LOG_SCAN_CONCURRENCY, ranges.length) }, worker));
  for (const logs of results) {
    for (const log of logs) {
      const decoded = decodeEventLog({ abi: MAILBOX_ABI, data: log.data, topics: log.topics });
      if (decoded.eventName !== 'Dispatch') continue;
      const message = decoded.args.message;
      if (log.transactionHash === null || log.blockNumber === null) continue;
      out.push({
        messageId: keccak256(message),
        message,
        txHash: log.transactionHash,
        blockNumber: log.blockNumber,
      });
    }
  }
  return out;
}

async function blockTimestamp(client: PublicClient, blockNumber: bigint, cache: Map<bigint, number>): Promise<number | null> {
  const hit = cache.get(blockNumber);
  if (hit !== undefined) return hit;
  try {
    const block = await client.getBlock({ blockNumber });
    const ts = Number(block.timestamp);
    cache.set(blockNumber, ts);
    return ts;
  } catch {
    return null;
  }
}

async function scanDirection(opts: {
  direction: BridgeDirection;
  origin: PublicClient;
  destinationClient: PublicClient;
  originMailbox: Address;
  destinationMailbox: Address;
  router: Address;
  destinationDomain: number;
  blocksPerDay: bigint;
  chunk: bigint;
  lookbackDays: number;
  nowSeconds: number;
}): Promise<DirectionReport> {
  const errors: string[] = [];
  const report: DirectionReport = {
    direction: opts.direction,
    scannedFromBlock: '0',
    scannedToBlock: '0',
    dispatched: 0,
    delivered: 0,
    pending: 0,
    stuck: 0,
    unknown: 0,
    messages: [],
    errors,
  };

  let dispatches: DispatchRecord[] = [];
  try {
    const head = await opts.origin.getBlockNumber();
    const toBlock = head > REORG_SAFETY_BLOCKS ? head - REORG_SAFETY_BLOCKS : head;
    const span = opts.blocksPerDay * BigInt(opts.lookbackDays);
    const fromBlock = toBlock > span ? toBlock - span : 0n;
    report.scannedFromBlock = fromBlock.toString();
    report.scannedToBlock = toBlock.toString();
    dispatches = await scanDispatches(
      opts.origin,
      opts.originMailbox,
      opts.router,
      opts.destinationDomain,
      fromBlock,
      toBlock,
      opts.chunk,
    );
  } catch (err) {
    errors.push(`origin log scan failed: ${shortError(err)}`);
    return report;
  }

  const tsCache = new Map<bigint, number>();
  const seen = new Set<string>();
  const unique: DispatchRecord[] = [];
  for (const d of dispatches) {
    const key = d.messageId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(d);
  }

  const statuses: BridgeMessageStatus[] = new Array(unique.length);
  let nextStatus = 0;
  async function statusWorker() {
    while (nextStatus < unique.length) {
      const i = nextStatus++;
      statuses[i] = await statusOf(unique[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(STATUS_CONCURRENCY, unique.length) }, statusWorker),
  );
  for (const m of statuses) {
    report.messages.push(m);
    report[m.state] += 1;
  }
  report.dispatched = report.messages.length;
  // Stuck first, then pending, then unknown, then delivered; newest first inside each group.
  const order: Record<MessageState, number> = { stuck: 0, pending: 1, unknown: 2, delivered: 3 };
  report.messages.sort(
    (a, b) => order[a.state] - order[b.state] || Number(b.originBlock) - Number(a.originBlock),
  );
  return report;

  async function statusOf(d: DispatchRecord): Promise<BridgeMessageStatus> {

    let delivered: boolean | null = null;
    try {
      delivered = (await opts.destinationClient.readContract({
        address: opts.destinationMailbox,
        abi: MAILBOX_ABI,
        functionName: 'delivered',
        args: [d.messageId],
      })) as boolean;
    } catch (err) {
      errors.push(`delivered() read failed for ${d.messageId}: ${shortError(err)}`);
    }

    const ts = await blockTimestamp(opts.origin, d.blockNumber, tsCache);
    const ageSeconds = ts === null ? null : Math.max(0, opts.nowSeconds - ts);
    const state = classifyMessage(delivered, ageSeconds);
    const body = decodeWarpBody(d.message);
    return {
      messageId: d.messageId,
      direction: opts.direction,
      originTx: d.txHash,
      originBlock: d.blockNumber.toString(),
      dispatchedAt: ts === null ? null : new Date(ts * 1000).toISOString(),
      ageSeconds,
      recipient: body.recipient,
      amount: body.amount,
      delivered,
      state,
    };
  }
}

function shortError(err: unknown): string {
  const e = err as { shortMessage?: string; message?: string };
  return String(e?.shortMessage ?? e?.message ?? err).slice(0, 200);
}

export async function runBridgeCrankMonitor(opts?: {
  lookbackDays?: number;
  ethereum?: PublicClient;
  etica?: PublicClient;
  nowSeconds?: number;
}): Promise<BridgeCrankReport> {
  const lookbackDays = opts?.lookbackDays ?? lookbackDaysFromEnv();
  const ethereum = opts?.ethereum ?? ethereumLogClient();
  const etica = opts?.etica ?? eticaServerClient();
  const nowSeconds = opts?.nowSeconds ?? Math.floor(Date.now() / 1000);

  const [toEtica, toEthereum] = await Promise.all([
    scanDirection({
      direction: 'ethereum-to-etica',
      origin: ethereum,
      destinationClient: etica,
      originMailbox: ETHEREUM_MAILBOX,
      destinationMailbox: ETICA_MAILBOX,
      router: USDC_WARP_ROUTE.collateralRouter,
      destinationDomain: ETICA_DOMAIN,
      blocksPerDay: ETH_BLOCKS_PER_DAY,
      chunk: ETH_LOG_CHUNK_BLOCKS,
      lookbackDays,
      nowSeconds,
    }),
    scanDirection({
      direction: 'etica-to-ethereum',
      origin: etica,
      destinationClient: ethereum,
      originMailbox: ETICA_MAILBOX,
      destinationMailbox: ETHEREUM_MAILBOX,
      router: USDC_WARP_ROUTE.syntheticToken,
      destinationDomain: ETHEREUM_DOMAIN,
      blocksPerDay: ETICA_BLOCKS_PER_DAY,
      chunk: ETICA_LOG_CHUNK_BLOCKS,
      lookbackDays,
      nowSeconds,
    }),
  ]);

  const directions = [toEtica, toEthereum];
  return {
    ok: directions.every((d) => d.errors.length === 0),
    mode: 'monitor-only',
    crank: {
      automatedDelivery: false,
      reason:
        'Mailbox.process needs signed validator metadata held by the Hyperlane relayer/validator on the agent host. This cron holds no key and submits no transaction; stuck messages need operator recovery (relayer restart or manual process with metadata).',
    },
    checkedAt: new Date(nowSeconds * 1000).toISOString(),
    lookbackDays,
    delayedThresholdSeconds: DELAYED_THRESHOLD_SECONDS,
    stuckTotal: toEtica.stuck + toEthereum.stuck,
    directions,
  };
}
