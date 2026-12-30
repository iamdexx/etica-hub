/**
 * Nvidia NIM LLM client for EticaHub web API routes.
 *
 * OpenAI-compatible chat completions against integrate.api.nvidia.com.
 * Retry + backoff on a single key, then a distinct fallback model.
 *
 * Env: NVIDIA_API_KEY (shared with ESMFold).
 * Optional model overrides (no code deploy): NVIDIA_MODEL_PRIMARY,
 * NVIDIA_MODEL_FALLBACK.
 */

const NVIDIA_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const NVIDIA_STATUS_URL = 'https://integrate.api.nvidia.com/v1/status';

/**
 * Live hosted Nemotron defaults (catalog-checked Dec 2026).
 *
 * BioNeMo / biology / safety models remain available on the same NVIDIA
 * key for future Labs engine registry work: Boltz-2, RFD4-Proteina,
 * ProteinMPNN, RFdiffusion, Evo2, and NeMo Guardrails / safety-guard
 * models. This client only selects chat LLMs.
 */
export const DEFAULT_NVIDIA_MODEL_PRIMARY = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const DEFAULT_NVIDIA_MODEL_FALLBACK = 'nvidia/nemotron-3.5-lightning-30b-a3b';

/**
 * Extra hosted chat models on the free NVIDIA prototyping catalog.
 * Appended after the configured primary/fallback so a retired or hanging
 * slug still reaches a live text model. Non-chat catalog entries (embed,
 * parse, OCR, decision, Ultra 550B with retired hosted inference) are
 * omitted on purpose.
 */
export const NVIDIA_CATALOG_CHAT_FALLBACKS = [
  DEFAULT_NVIDIA_MODEL_FALLBACK,
  'nvidia/nemotron-3.5-bolt-e4b',
  DEFAULT_NVIDIA_MODEL_PRIMARY,
] as const;

function readModelEnv(name: 'NVIDIA_MODEL_PRIMARY' | 'NVIDIA_MODEL_FALLBACK', fallback: string): string {
  const override = process.env[name]?.trim();
  return override || fallback;
}

/** Strong reasoning / agentic Nemotron. Override with NVIDIA_MODEL_PRIMARY. */
export function nvidiaModelPrimary(): string {
  return readModelEnv('NVIDIA_MODEL_PRIMARY', DEFAULT_NVIDIA_MODEL_PRIMARY);
}

/** Cheaper / faster Nemotron. Override with NVIDIA_MODEL_FALLBACK. */
export function nvidiaModelFallback(): string {
  return readModelEnv('NVIDIA_MODEL_FALLBACK', DEFAULT_NVIDIA_MODEL_FALLBACK);
}

/**
 * Snapshot of the current primary/fallback slugs. Prefer
 * {@link nvidiaModelPrimary} / {@link nvidiaModelFallback} when the value
 * must reflect env overrides after module load.
 */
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

export class NvidiaError extends Error {
  status: number;
  detail?: string;
  attempts: number;
  constructor(message: string, opts: { status?: number; detail?: string; attempts: number }) {
    super(message);
    this.name = 'NvidiaError';
    this.status = opts.status ?? 0;
    this.detail = opts.detail;
    this.attempts = opts.attempts;
  }
}

export function hasNvidiaKey(): boolean {
  return readNvidiaKeyPool().length > 0;
}

export function readNvidiaKeyPool(): string[] {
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

const BACKOFF_BASE_MS = 2000;
function backoffMs(attempt: number): number {
  return Math.min(15_000, BACKOFF_BASE_MS * 2 ** attempt);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status < 600);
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

/**
 * Build the model cascade. An explicit `models` array is honoured first;
 * the env/default fallback and remaining hosted catalog chat models are
 * appended when they are not already present so a 404 or gateway HTML
 * timeout on the primary still reaches a distinct live model.
 */
export function resolveNvidiaModelChain(requested?: string[]): string[] {
  const primary = nvidiaModelPrimary();
  const fallback = nvidiaModelFallback();
  const base = requested && requested.length > 0 ? requested : [primary];
  return uniqueModels([...base, fallback, ...NVIDIA_CATALOG_CHAT_FALLBACKS]);
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => { clearTimeout(t); resolve(); };
      if (signal.aborted) { clearTimeout(t); resolve(); }
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function composeSignal(external: AbortSignal | undefined, timeoutMs: number) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  let cleared = false;
  const onExternal = () => { if (!cleared) ctrl.abort(); };
  if (external) {
    if (external.aborted) ctrl.abort();
    else external.addEventListener('abort', onExternal, { once: true });
  }
  return {
    signal: ctrl.signal,
    clear: () => { cleared = true; clearTimeout(t); if (external) external.removeEventListener('abort', onExternal); },
  };
}

export function looksLikeHtml(text: string): boolean {
  const head = text.trimStart().slice(0, 32).toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html');
}

function clipDetail(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function messageContent(payload: unknown, trim = true): string {
  if (!payload || typeof payload !== 'object') return '';
  const choices = (payload as { choices?: Array<{ message?: { content?: unknown }; delta?: { content?: unknown } }> }).choices;
  const message = choices?.[0]?.message?.content ?? choices?.[0]?.delta?.content;
  if (typeof message !== 'string') return '';
  return trim ? message.trim() : message;
}

/** Parse a JSON chat completion or an SSE stream into assistant text. */
export function parseNvidiaChatContent(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  if (text.startsWith('data:')) {
    let assembled = '';
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        assembled += messageContent(JSON.parse(data), false);
      } catch {
        // Skip malformed SSE chunks; later chunks may still complete.
      }
    }
    return assembled.trim();
  }
  try {
    return messageContent(JSON.parse(text));
  } catch {
    return '';
  }
}

function chatRequestBody(
  model: string,
  req: NvidiaChatRequest,
  useJsonMode: boolean,
  disableThinking: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    temperature: req.temperature ?? 0.4,
    max_tokens: req.max_tokens ?? 800,
    messages: req.messages,
    // Hosted Nemotron 3.5 defaults stream=true. A JSON client that omits
    // this waits on an SSE body (or a reasoning trace) until the gateway
    // returns an HTML 502.
    stream: false,
  };
  if (disableThinking) {
    body.reasoning_effort = 'none';
    body.chat_template_kwargs = { enable_thinking: false };
  }
  if (useJsonMode) body.response_format = { type: 'json_object' };
  return body;
}

function rejectsThinkingControls(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const text = detail.toLowerCase();
  return (
    text.includes('reasoning_effort') ||
    text.includes('chat_template_kwargs') ||
    text.includes('enable_thinking') ||
    text.includes('additionalproperties') ||
    text.includes('unknown field') ||
    text.includes('unexpected')
  );
}

async function pollNvcfResult(
  apiKey: string,
  reqId: string,
  signal: AbortSignal,
): Promise<{ ok: true; content: string } | { ok: false; status: number; detail: string }> {
  while (!signal.aborted) {
    await sleep(1500, signal);
    if (signal.aborted) {
      return { ok: false, status: 408, detail: 'NVIDIA poll timed out' };
    }
    const poll = await fetch(`${NVIDIA_STATUS_URL}/${encodeURIComponent(reqId)}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal,
      cache: 'no-store',
    });
    if (poll.status === 202) continue;
    const raw = await poll.text().catch(() => '');
    if (poll.status === 200) {
      const content = parseNvidiaChatContent(raw);
      if (content) return { ok: true, content };
      return { ok: false, status: 200, detail: looksLikeHtml(raw) ? 'NVIDIA poll returned HTML' : 'empty content' };
    }
    return { ok: false, status: poll.status, detail: clipDetail(raw) };
  }
  return { ok: false, status: 408, detail: 'NVIDIA poll timed out' };
}

async function readChatResponse(
  apiKey: string,
  res: Response,
  signal: AbortSignal,
): Promise<{ ok: true; content: string } | { ok: false; status: number; detail: string }> {
  if (res.status === 202) {
    const reqId = res.headers.get('nvcf-reqid') ?? res.headers.get('NVCF-REQID');
    if (!reqId) return { ok: false, status: 202, detail: 'NVIDIA 202 missing nvcf-reqid' };
    return pollNvcfResult(apiKey, reqId, signal);
  }

  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    const detail = looksLikeHtml(raw)
      ? `NVIDIA returned HTML HTTP ${res.status}`
      : clipDetail(raw);
    return { ok: false, status: res.status, detail };
  }
  if (looksLikeHtml(raw)) {
    return { ok: false, status: 502, detail: 'NVIDIA returned HTML instead of JSON' };
  }
  const content = parseNvidiaChatContent(raw);
  return { ok: true, content };
}

async function callOnce(
  apiKey: string,
  model: string,
  req: NvidiaChatRequest,
  useJsonMode: boolean,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ ok: true; content: string } | { ok: false; status: number; detail: string }> {
  const pollSeconds = Math.max(5, Math.min(300, Math.ceil(timeoutMs / 1000)));

  const invoke = async (disableThinking: boolean) => {
    const res = await fetch(NVIDIA_CHAT_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'nvcf-poll-seconds': String(pollSeconds),
      },
      body: JSON.stringify(chatRequestBody(model, req, useJsonMode, disableThinking)),
      signal,
      cache: 'no-store',
    });
    return readChatResponse(apiKey, res, signal);
  };

  const first = await invoke(true);
  if (!first.ok && rejectsThinkingControls(first.status, first.detail)) {
    return invoke(false);
  }
  return first;
}

export async function nvidiaChat(req: NvidiaChatRequest): Promise<NvidiaChatResult> {
  const keys = readNvidiaKeyPool();
  if (keys.length === 0) {
    throw new NvidiaError('No Nvidia API key configured (NVIDIA_API_KEY).', { attempts: 0 });
  }
  const models = resolveNvidiaModelChain(req.models);
  const timeoutMs = req.timeoutMs ?? 22_000;
  const maxRetries = Math.max(1, req.maxRetriesPerKey ?? 4);
  const deadline = Date.now() + timeoutMs;
  const composed = composeSignal(req.signal, timeoutMs);
  const apiKey = keys[0]!;

  let attempts = 0;
  let lastStatus = 0;
  let lastDetail = '';

  try {
    for (const [modelIndex, model] of models.entries()) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 500) break;
      const modelsLeft = models.length - modelIndex;
      // Leave room for a later catalog model if this slug hangs until the
      // gateway would otherwise return HTML to the worker.
      const reservedForFallbacksMs =
        modelsLeft > 1 ? Math.min(30_000, Math.floor(remainingMs / 2)) : 0;
      const modelBudgetMs =
        modelsLeft > 1
          ? Math.min(remainingMs - reservedForFallbacksMs, 120_000)
          : remainingMs;
      const modelSignal = composeSignal(composed.signal, modelBudgetMs);
      const jsonPasses = req.jsonMode ? [true, false] : [false];
      let skipModel = false;
      try {
        for (const useJsonMode of jsonPasses) {
          if (skipModel) break;
          for (let attempt = 0; attempt < maxRetries; attempt++) {
            attempts++;
            try {
              const r = await callOnce(apiKey, model, req, useJsonMode, modelSignal.signal, modelBudgetMs);
              if (r.ok) {
                if (r.content) return { content: r.content, model, keyIndex: 0, attempts };
                lastStatus = 200;
                lastDetail = 'empty content';
              } else {
                lastStatus = r.status;
                lastDetail = r.detail;
                if (isModelUnavailable(r.status, r.detail)) {
                  skipModel = true;
                  break;
                }
                // Gateway HTML / 502 will not recover by hammering the same slug.
                if (r.status === 502 || r.detail.toLowerCase().includes('html')) {
                  skipModel = true;
                  break;
                }
                if (!isRetryableStatus(r.status)) break;
              }
            } catch (err) {
              if (composed.signal.aborted) {
                throw new NvidiaError('Nvidia LLM request timed out.', { status: 408, detail: lastDetail, attempts });
              }
              if (modelSignal.signal.aborted) {
                lastStatus = 408;
                lastDetail = `Nvidia model ${model} timed out`;
                skipModel = true;
                break;
              }
              lastStatus = 0;
              lastDetail = err instanceof Error ? err.message : String(err);
            }
            if (attempt < maxRetries - 1) {
              await sleep(backoffMs(attempt), composed.signal);
              if (composed.signal.aborted) {
                throw new NvidiaError('Nvidia LLM request timed out.', { status: 408, detail: lastDetail, attempts });
              }
            }
          }
        }
      } finally {
        modelSignal.clear();
      }
    }
  } finally {
    composed.clear();
  }

  throw new NvidiaError(`Nvidia LLM exhausted retries (${lastStatus}).`, { status: lastStatus, detail: lastDetail, attempts });
}
