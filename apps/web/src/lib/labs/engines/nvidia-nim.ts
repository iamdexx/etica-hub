/**
 * Shared NVIDIA BioNeMo / biology NIM client for Labs engines.
 *
 * Hosted biology models live on `health.api.nvidia.com` (same host as
 * nvidia-esmfold). Chat LLMs stay on `integrate.api.nvidia.com` and are
 * out of scope here.
 *
 * Keys: `NVIDIA_API_KEYS` (comma-separated pool) plus `NVIDIA_API_KEY`.
 * Missing keys fail soft — callers get `{ ok: false }` and Autopilot
 * continues with other backends.
 */

const STATUS_URL = 'https://health.api.nvidia.com/v1/status';
const POLL_INTERVAL_MS = 1_500;
const DEFAULT_POLL_BUDGET_MS = 90_000;

export const NVIDIA_BIOLOGY_REQUIRED_ENV = ['NVIDIA_API_KEY'] as const;

export function readNvidiaBiologyKeyPool(): string[] {
  const pool = new Set<string>();
  const multi = process.env.NVIDIA_API_KEYS;
  if (multi) {
    for (const piece of multi.split(',')) {
      const key = piece.trim();
      if (key) pool.add(key);
    }
  }
  const single = process.env.NVIDIA_API_KEY ?? '';
  if (single.trim()) pool.add(single.trim());
  return [...pool];
}

export function hasNvidiaBiologyKey(): boolean {
  return readNvidiaBiologyKeyPool().length > 0;
}

export function nvidiaBiologyUnavailableReason(): string {
  return 'NVIDIA_API_KEY not set';
}

let roundRobin = 0;

export function nextNvidiaBiologyKey(): string | null {
  const keys = readNvidiaBiologyKeyPool();
  if (keys.length === 0) return null;
  const key = keys[roundRobin % keys.length]!;
  roundRobin += 1;
  return key;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateError(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export type NvidiaNimJsonResult =
  | { ok: true; payload: unknown }
  | { ok: false; error: string };

/**
 * POST a biology NIM endpoint and follow the NVCF 202 poll path used by
 * ESMFold. Never includes the API key in returned error strings.
 */
export async function invokeNvidiaBiologyNim(
  url: string,
  body: unknown,
  options: { timeoutMs?: number; pollBudgetMs?: number } = {},
): Promise<NvidiaNimJsonResult> {
  const apiKey = nextNvidiaBiologyKey();
  if (!apiKey) return { ok: false, error: nvidiaBiologyUnavailableReason() };

  const timeoutMs = options.timeoutMs ?? 90_000;
  const pollBudgetMs = options.pollBudgetMs ?? DEFAULT_POLL_BUDGET_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'nvcf-poll-seconds': '300',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: `NVIDIA timed out after ${Math.round(timeoutMs / 1000)}s` };
    }
    return { ok: false, error: err instanceof Error ? err.message : 'network error' };
  }
  clearTimeout(timer);

  if (response.status === 200) {
    try {
      return { ok: true, payload: await response.json() };
    } catch {
      return { ok: false, error: 'NVIDIA returned non-JSON 200' };
    }
  }

  if (response.status === 202) {
    const reqId = response.headers.get('nvcf-reqid') ?? response.headers.get('NVCF-REQID');
    if (!reqId) return { ok: false, error: 'NVIDIA 202 missing nvcf-reqid' };

    const deadline = Date.now() + pollBudgetMs;
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      let poll: Response;
      try {
        poll = await fetch(`${STATUS_URL}/${reqId}`, {
          headers: {
            authorization: `Bearer ${apiKey}`,
            accept: 'application/json',
          },
          cache: 'no-store',
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'poll error' };
      }
      if (poll.status === 202) continue;
      if (poll.status === 200) {
        try {
          return { ok: true, payload: await poll.json() };
        } catch {
          return { ok: false, error: 'NVIDIA poll returned non-JSON 200' };
        }
      }
      const text = await poll.text().catch(() => '');
      return { ok: false, error: `NVIDIA poll ${poll.status}: ${truncateError(text)}` };
    }
    return { ok: false, error: 'NVIDIA poll timed out' };
  }

  const text = await response.text().catch(() => '');
  return { ok: false, error: `NVIDIA ${response.status}: ${truncateError(text)}` };
}

export function asRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return payload as Record<string, unknown>;
}
