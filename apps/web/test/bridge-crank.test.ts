import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';

import { checkCronSecret } from '@/lib/cron-secret';
import {
  classifyMessage,
  decodeWarpBody,
  lookbackDaysFromEnv,
} from '@/lib/bridge/bridge-crank';
import { GET } from '@/app/api/cron/bridge-crank/route';

const ORIGINAL = process.env.CRON_SECRET;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

function req(auth?: string): NextRequest {
  return new NextRequest('https://eticahub.com/api/cron/bridge-crank', {
    headers: auth ? { authorization: auth } : {},
  });
}

describe('checkCronSecret (fail-closed)', () => {
  it('rejects when CRON_SECRET is unset', () => {
    expect(checkCronSecret('Bearer anything', undefined)).toMatchObject({ ok: false, status: 503 });
  });

  it('rejects when CRON_SECRET is empty or whitespace', () => {
    expect(checkCronSecret('Bearer ', '')).toMatchObject({ ok: false, status: 503 });
    expect(checkCronSecret('Bearer    ', '   ')).toMatchObject({ ok: false, status: 503 });
  });

  it('rejects a missing or wrong Authorization header', () => {
    expect(checkCronSecret(null, 's3cret')).toMatchObject({ ok: false, status: 401 });
    expect(checkCronSecret('Bearer wrong', 's3cret')).toMatchObject({ ok: false, status: 401 });
    expect(checkCronSecret('s3cret', 's3cret')).toMatchObject({ ok: false, status: 401 });
    expect(checkCronSecret('Bearer s3cret-longer', 's3cret')).toMatchObject({ ok: false, status: 401 });
  });

  it('accepts the exact bearer secret', () => {
    expect(checkCronSecret('Bearer s3cret', 's3cret')).toEqual({ ok: true });
  });
});

describe('GET /api/cron/bridge-crank auth', () => {
  it('returns 503 when CRON_SECRET is not configured, even with cron-looking headers', async () => {
    delete process.env.CRON_SECRET;
    const spoof = new NextRequest('https://eticahub.com/api/cron/bridge-crank', {
      headers: { 'x-vercel-cron': '1', 'user-agent': 'vercel-cron/1.0' },
    });
    const res = await GET(spoof);
    expect(res.status).toBe(503);
  });

  it('returns 401 for a wrong bearer token', async () => {
    process.env.CRON_SECRET = 'unit-test-secret';
    const res = await GET(req('Bearer nope'));
    expect(res.status).toBe(401);
  });

  it('returns 401 when the header is missing', async () => {
    process.env.CRON_SECRET = 'unit-test-secret';
    const res = await GET(req());
    expect(res.status).toBe(401);
  });
});

describe('bridge crank helpers', () => {
  it('classifies delivery state', () => {
    expect(classifyMessage(true, 10_000)).toBe('delivered');
    expect(classifyMessage(false, 60)).toBe('pending');
    expect(classifyMessage(false, 15 * 60)).toBe('stuck');
    expect(classifyMessage(false, null)).toBe('pending');
    expect(classifyMessage(null, 10_000)).toBe('unknown');
  });

  it('clamps the lookback window', () => {
    expect(lookbackDaysFromEnv(undefined)).toBe(30);
    expect(lookbackDaysFromEnv('abc')).toBe(30);
    expect(lookbackDaysFromEnv('7')).toBe(7);
    expect(lookbackDaysFromEnv('500')).toBe(90);
  });

  it('decodes recipient and amount from a warp message body', () => {
    const header = '03' + '00'.repeat(76);
    const recipient = '00'.repeat(12) + '68807c78bc150fe544bbe8028bbff6979a83798a';
    const amount = (37724872).toString(16).padStart(64, '0');
    const decoded = decodeWarpBody(`0x${header}${recipient}${amount}`);
    expect(decoded.recipient?.toLowerCase()).toBe('0x68807c78bc150fe544bbe8028bbff6979a83798a');
    expect(decoded.amount).toBe('37724872');
    expect(decodeWarpBody('0x1234')).toEqual({ recipient: null, amount: null });
  });
});
