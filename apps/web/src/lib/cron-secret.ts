import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Strictly fail-closed check for Vercel Cron requests.
 *
 * Unlike `isVercelCron` in `lib/cron-auth.ts` (which falls back to the
 * spoofable `x-vercel-cron` header / User-Agent when no secret is set), this
 * check never allows a request unless:
 *   1. `CRON_SECRET` is set and non-empty, AND
 *   2. the request carries `Authorization: Bearer <CRON_SECRET>`.
 *
 * The comparison hashes both values first so `timingSafeEqual` always runs on
 * equal-length buffers and the secret length is not leaked by an early exit.
 */
export type CronAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

export function checkCronSecret(
  authorization: string | null | undefined,
  secret: string | undefined = process.env.CRON_SECRET,
): CronAuthResult {
  if (typeof secret !== 'string' || secret.trim() === '') {
    return { ok: false, status: 503, error: 'CRON_SECRET is not configured' };
  }
  if (typeof authorization !== 'string' || authorization === '') {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  const actual = createHash('sha256').update(authorization).digest();
  if (!timingSafeEqual(actual, expected)) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  return { ok: true };
}
