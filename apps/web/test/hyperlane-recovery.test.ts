import { describe, expect, it } from 'vitest';
import { concatHex, encodeEventTopics, encodeAbiParameters, keccak256, pad, toHex, type Hex } from 'viem';
import { USDC_WARP_ROUTE } from '@etica-hub/shared';
import { ETHEREUM_DOMAIN, ETICA_DOMAIN } from '@/lib/bridge/usdc-transfer';
import {
  DELAYED_THRESHOLD_MS,
  HYPERLANE_MAILBOX,
  HYPERLANE_MAILBOX_ABI,
  classifyRecoveryStatus,
  decodeWarpMessagePayload,
  extractDispatchedMessages,
  hyperlaneMessageUrl,
  hyperlaneSearchUrl,
  isHexBytes,
  isTxHash,
} from '@/lib/bridge/hyperlane-recovery';

function buildHyperlaneWarpMessage(recipient: `0x${string}`, amount: bigint): Hex {
  // 77-byte Hyperlane v3 header + 32-byte recipient + 32-byte amount
  const header = `0x${'00'.repeat(77)}` as Hex;
  const recipientBytes32 = pad(recipient, { size: 32 });
  const amountBytes32 = pad(toHex(amount), { size: 32 });
  return concatHex([header, recipientBytes32, amountBytes32]);
}

describe('hyperlane-recovery helpers', () => {
  it('builds direct Hyperlane Explorer message and search URLs', () => {
    const id = `0x${'ab'.repeat(32)}` as Hex;
    expect(hyperlaneMessageUrl(id)).toBe(`https://explorer.hyperlane.xyz/message/${id}`);
    expect(hyperlaneSearchUrl(id)).toBe(`https://explorer.hyperlane.xyz/?search=${encodeURIComponent(id)}`);
  });

  it('validates tx hashes and hex metadata bytes', () => {
    expect(isTxHash(`0x${'12'.repeat(32)}`)).toBe(true);
    expect(isTxHash('0x1234')).toBe(false);
    expect(isHexBytes('0xabcd')).toBe(true);
    expect(isHexBytes('0xabc')).toBe(false);
    expect(isHexBytes('0x')).toBe(false);
  });

  it('decodes recipient and amount from a Hyperlane v3 warp route message', () => {
    const recipient = '0xB2B4bC9d02970A55efF64C2D84c622c87967C19D';
    const message = buildHyperlaneWarpMessage(recipient, 25_500_000n);
    const decoded = decodeWarpMessagePayload(message);
    expect(decoded.tokenRecipient).toBe(recipient);
    expect(decoded.amount).toBe(25_500_000n);
  });

  it('extracts Dispatch + DispatchId logs for Ethereum -> Etica and falls back to keccak256(message)', () => {
    const recipient = '0xB2B4bC9d02970A55efF64C2D84c622c87967C19D';
    const message = buildHyperlaneWarpMessage(recipient, 100_000_000n);
    const recipientRouter = pad(USDC_WARP_ROUTE.syntheticToken, { size: 32 });

    const dispatchTopics = encodeEventTopics({
      abi: HYPERLANE_MAILBOX_ABI,
      eventName: 'Dispatch',
      args: {
        sender: USDC_WARP_ROUTE.collateralRouter,
        destination: ETICA_DOMAIN,
        recipient: recipientRouter,
      },
    });
    const dispatchData = encodeAbiParameters([{ type: 'bytes' }], [message]);

    const extracted = extractDispatchedMessages(
      [
        {
          address: HYPERLANE_MAILBOX.toEtica.origin,
          topics: dispatchTopics,
          data: dispatchData,
        },
      ],
      'toEtica',
    );

    expect(extracted).toHaveLength(1);
    expect(extracted[0].messageId).toBe(keccak256(message));
    expect(extracted[0].tokenRecipient).toBe(recipient);
    expect(extracted[0].amount).toBe(100_000_000n);
    expect(extracted[0].destinationDomain).toBe(ETICA_DOMAIN);
  });

  it('ignores Dispatch logs from unrelated routers or destinations', () => {
    const message = buildHyperlaneWarpMessage('0xB2B4bC9d02970A55efF64C2D84c622c87967C19D', 5_000_000n);
    const topics = encodeEventTopics({
      abi: HYPERLANE_MAILBOX_ABI,
      eventName: 'Dispatch',
      args: {
        sender: '0x1111111111111111111111111111111111111111',
        destination: ETHEREUM_DOMAIN,
        recipient: pad(USDC_WARP_ROUTE.collateralRouter, { size: 32 }),
      },
    });
    const data = encodeAbiParameters([{ type: 'bytes' }], [message]);
    const extracted = extractDispatchedMessages(
      [{ address: HYPERLANE_MAILBOX.toEtica.origin, topics, data }],
      'toEtica',
    );
    expect(extracted).toHaveLength(0);
  });

  it('classifies recovery states honestly', () => {
    expect(classifyRecoveryStatus({ receiptStatus: 'reverted', delivered: false, ageMs: 0 })).toBe(
      'reverted',
    );
    expect(classifyRecoveryStatus({ receiptStatus: 'success', delivered: true, ageMs: 60_000 })).toBe(
      'delivered',
    );
    expect(
      classifyRecoveryStatus({
        receiptStatus: 'success',
        delivered: false,
        ageMs: DELAYED_THRESHOLD_MS - 1,
      }),
    ).toBe('pending');
    expect(
      classifyRecoveryStatus({
        receiptStatus: 'success',
        delivered: false,
        ageMs: DELAYED_THRESHOLD_MS,
      }),
    ).toBe('delayed');
  });
});
