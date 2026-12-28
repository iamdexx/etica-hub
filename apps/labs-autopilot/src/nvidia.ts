/**
 * Nvidia LLM client for the labs-autopilot worker.
 *
 * All LLM calls are proxied through the Vercel `/api/labs/llm` endpoint
 * because Nvidia's API is unreachable from GitHub Actions runners.
 *
 * Default models: Nemotron 3.5 Super VL (primary) with Lightning 30B
 * fallback. Override without a code deploy via NVIDIA_MODEL_PRIMARY and
 * NVIDIA_MODEL_FALLBACK.
 *
 * Rate limiting: enforces 1.6s minimum gap between calls (~37.5 RPM).
 * Env: LABS_AUTOPILOT_BASE_URL, LABS_AUTOPILOT_TOKEN
 *
 * NOTE: the worker no longer needs NVIDIA_API_KEY to reach the LLM — that
 * lives on the Vercel proxy. NVIDIA_API_KEY is still required locally for the
 * direct biology-NIM fold calls in fold.ts. LLM-dependent steps therefore gate
 * on {@link hasLLMProxy} (proxy token), not on the Nvidia key pool.
 *
 * BioNeMo / biology / safety models remain available on the same NVIDIA
 * key for future Labs engine registry work: Boltz-2, RFD4-Proteina,
 * ProteinMPNN, RFdiffusion, Evo2, and NeMo Guardrails / safety-guard
 * models. This client only selects chat LLMs.
 */

export const DEFAULT_NVIDIA_MODEL_PRIMARY = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const DEFAULT_NVIDIA_MODEL_FALLBACK = 'nvidia/nemotron-3.5-lightning-30b-a3b';

function readModelEnv(name: 'NVIDIA_MODEL_PRIMARY' | 'NVIDIA_MODEL_FALLBACK', fallback: string): string {
  const override = process.env[name]?.trim();
  return override || fallback;
}

export function nvidiaModelPrimary(): string {
  return readModelEnv('NVIDIA_MODEL_PRIMARY', DEFAULT_NVIDIA_MODEL_PRIMARY);
}

export function nvidiaModelFallback(): string {
  return readModelEnv('NVIDIA_MODEL_FALLBACK', DEFAULT_NVIDIA_MODEL_FALLBACK);
}

export const NVIDIA_MODEL_PRIMARY = nvidiaModelPrimary();
export const NVIDIA_MODEL_FALLBACK = nvidiaModelFallback();

export interface NvidiaMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface NvidiaChatRequest {
  messages: NvidiaMessage[];
  models?: string[];
  temperature?: number;
  max_tokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxRetriesPerKey?: number;
}

export interface NvidiaChatResult {
  content: string;
  model: string;
  keyIndex: number;
  attempts: number;
}

export class NvidiaLLMError extends Error {
  status: number;
  detail?: string;
  attempts: number;
  constructor(message: string, opts: { status?: number; detail?: string; attempts: number }) {
    super(message);
    this.name = 'NvidiaLLMError';
    this.status = opts.status ?? 0;
    this.detail = opts.detail;
    this.attempts = opts.attempts;
  }
}

/** Read the Nvidia key pool — kept for compatibility with fold.ts which calls Nvidia directly. */
export function readNvidiaLLMKeyPool(): string[] {
  const pool = new Set<string>();
  const multi = process.env.NVIDIA_API_KEYS;
  if (multi) {
    for (const piece of multi.split(',')) {
      const k = piece.trim();
      if (k) pool.add(k);
    }
  }
  const single = process.env.NVIDIA_API_KEY ?? '';
  if (single) pool.add(single.trim());
  return [...pool];
}

function uniqueModels(models: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of models) {
    const model = raw?.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    out.push(model);
  }
  return out;
}

export function resolveNvidiaModelChain(requested?: string[]): string[] {
  const primary = nvidiaModelPrimary();
  const fallback = nvidiaModelFallback();
  const base = requested && requested.length > 0 ? requested : [primary];
  return uniqueModels([...base, fallback]);
}

function isModelUnavailable(status: number, detail: string): boolean {
  if (status === 404) return true;
  const text = detail.toLowerCase();
  return (
    text.includes('function not found') ||
    text.includes('not found for account') ||
    text.includes('degraded function')
  );
}

// ─── Rate limiting ───
// Nvidia LLM (integrate.api.nvidia.com) is capped at 40 RPM. A 1.6s gap
// holds us at ~37.5 RPM, leaving headroom so timing jitter can't push us
// over the limit. The worker runs as a single process (the workflow's
// concurrency group prevents overlapping ticks), so this module-level
// pacing globally bounds the LLM request rate.
const MIN_INTERVAL_MS = 1600;

// Serialize the gate through a promise chain so that even concurrent
// callers (e.g. Promise.all of several LLM calls) are spaced apart and
// can never burst past the limit by all reading the timestamp at once.
let gate: Promise<void> = Promise.resolve();

function enforceRateLimit(): Promise<void> {
  const prev = gate;
  gate = (async () => {
    await prev;
    await new Promise((r) => setTimeout(r, MIN_INTERVAL_MS));
  })();
  return prev;
}

// ─── Proxy-based nvidiaChat ───

const BASE_URL = (process.env.LABS_AUTOPILOT_BASE_URL ?? 'https://eticahub.com').replace(/\/$/, '');
const TOKEN = process.env.LABS_AUTOPILOT_TOKEN || '';

/**
 * True when the worker can reach the LLM proxy (LABS_AUTOPILOT_TOKEN set).
 * LLM-dependent steps gate on this instead of the Nvidia key pool, since the
 * actual Nvidia LLM credentials live server-side on the Vercel proxy.
 */
export function hasLLMProxy(): boolean {
  return TOKEN.length > 0;
}

export async function nvidiaChat(req: NvidiaChatRequest): Promise<NvidiaChatResult> {
  if (!TOKEN) {
    throw new NvidiaLLMError('LABS_AUTOPILOT_TOKEN not set — cannot proxy LLM calls.', { attempts: 0 });
  }

  const models = resolveNvidiaModelChain(req.models);
  const maxRetries = Math.max(1, req.maxRetriesPerKey ?? 3);

  let lastError = '';
  let lastStatus = 0;
  let attempts = 0;

  // The Vercel proxy (/api/labs/llm) runs on the Pro plan with a 300s
  // function ceiling, so we let a single 550B call use up to ~280s. The
  // worker waits a touch longer than the budget we hand the proxy so the
  // proxy can always respond first (clean error/JSON) before our own abort.
  const proxyBudget = Math.min(req.timeoutMs ?? 120_000, 280_000);
  const clientAbortMs = proxyBudget + 15_000;

  for (const model of models) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      await enforceRateLimit();
      attempts++;

      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), clientAbortMs);
      const onExternalAbort = () => { ctrl.abort(); };
      if (req.signal) {
        if (req.signal.aborted) ctrl.abort();
        else req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      try {
        const res = await fetch(`${BASE_URL}/api/labs/llm`, {
          method: 'POST',
          headers: {
            'x-labs-worker-token': TOKEN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            messages: req.messages,
            model,
            temperature: req.temperature ?? 0.4,
            max_tokens: req.max_tokens ?? 800,
            jsonMode: req.jsonMode ?? false,
            timeoutMs: proxyBudget,
          }),
          signal: ctrl.signal,
        });

        const data = (await res.json()) as {
          ok: boolean;
          content?: string;
          model?: string;
          attempts?: number;
          error?: string;
          status?: number;
        };

        if (data.ok && data.content) {
          return {
            content: data.content,
            model: data.model || model,
            keyIndex: 0,
            attempts,
          };
        }

        lastError = data.error || `HTTP ${res.status}`;
        lastStatus = typeof data.status === 'number' ? data.status : res.status;

        // The proxy wraps the underlying Nvidia status in the JSON body
        // (`data.status`) even when its own HTTP status differs. Use that to
        // decide retryability so genuine 400/401s aren't retried needlessly.
        if (lastStatus === 400 || lastStatus === 401) break;

        // A missing/retired function will not recover on retry — try the
        // next distinct model instead of burning the remaining attempts.
        if (isModelUnavailable(lastStatus, lastError)) break;

        // Retry on 429, 5xx, or proxy errors
        if (attempt < maxRetries - 1) {
          const backoff = Math.min(15_000, 2000 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, backoff));
        }
      } catch (err) {
        if (req.signal?.aborted) {
          throw new NvidiaLLMError('Request aborted by caller.', { status: 408, attempts });
        }
        lastError = err instanceof Error ? err.message : String(err);
        lastStatus = 0;
        if (attempt < maxRetries - 1) {
          const backoff = Math.min(15_000, 2000 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, backoff));
        }
      } finally {
        clearTimeout(timeout);
        req.signal?.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  throw new NvidiaLLMError(`Nvidia LLM proxy failed: ${lastError}`, {
    status: 502,
    detail: lastError,
    attempts,
  });
}
