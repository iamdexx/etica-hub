/**
 * GET /api/cron/bridge-crank
 *
 * Vercel Cron monitor for stuck or pending USDC <-> USDC.e bridge transfers
 * on the Hyperlane warp route. Scans both directions over the lookback
 * window (BRIDGE_CRANK_LOOKBACK_DAYS, default 30, max 90) and reports each
 * dispatched message as delivered, pending, stuck (> 15 min undelivered) or
 * unknown (destination read failed).
 *
 * Auth: strictly fail-closed. Requires `Authorization: Bearer <CRON_SECRET>`.
 * If CRON_SECRET is unset or empty the route answers 503 and does nothing.
 * The spoofable `x-vercel-cron` header and User-Agent are never trusted.
 *
 * Monitor-only: no signer, no transaction. Delivery needs validator
 * metadata held by the relayer on the agent host.
 *
 * Idempotent: read-only chain queries, no stored cursor, so repeated or
 * overlapping runs are safe. An in-flight run on the same instance is
 * reused instead of starting a second scan.
 *
 * Required env: CRON_SECRET.
 * Optional env: BRIDGE_CRANK_LOOKBACK_DAYS, ETICA_MAINNET_RPC_URL.
 */

import { NextRequest } from 'next/server';

import { checkCronSecret } from '@/lib/cron-secret';
import {
  lookbackDaysFromEnv,
  runBridgeCrankMonitor,
  type BridgeCrankReport,
} from '@/lib/bridge/bridge-crank';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE = { 'cache-control': 'no-store' };

let inFlight: Promise<BridgeCrankReport> | null = null;

function runOnce(): Promise<BridgeCrankReport> {
  if (!inFlight) {
    inFlight = runBridgeCrankMonitor({ lookbackDays: lookbackDaysFromEnv() }).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

export async function GET(req: NextRequest): Promise<Response> {
  const auth = checkCronSecret(req.headers.get('authorization'));
  if (!auth.ok) {
    return Response.json({ ok: false, error: auth.error }, { status: auth.status, headers: NO_STORE });
  }

  try {
    const report = await runOnce();
    if (report.stuckTotal > 0) {
      const stuck = report.directions.flatMap((d) =>
        d.messages.filter((m) => m.state === 'stuck').map((m) => `${m.direction} ${m.messageId} tx ${m.originTx}`),
      );
      console.warn(`[bridge-crank] ${report.stuckTotal} stuck bridge message(s): ${stuck.join('; ')}`);
    }
    return Response.json(report, { status: report.ok ? 200 : 502, headers: NO_STORE });
  } catch (err) {
    console.error('[bridge-crank] monitor failed:', err instanceof Error ? err.message : err);
    return Response.json(
      { ok: false, error: 'bridge crank monitor failed' },
      { status: 500, headers: NO_STORE },
    );
  }
}
