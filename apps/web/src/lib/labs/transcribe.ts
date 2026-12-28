/**
 * Model-agnostic speech-to-text adapter for EticaLabs research goals.
 *
 * Turns a short voice note into plain text that can populate a Labs prompt
 * (max 400 characters on /labs). The adapter speaks the shared NVIDIA NIM
 * HTTP contract used by both:
 *   - Nemotron Transcribe (`POST /v1/audio/transcriptions`)
 *   - Riva ASR NIMs (same multipart route, `{ text }` JSON)
 *
 * Hosted prototyping uses `NVIDIA_API_KEY` against NVIDIA Cloud Functions
 * (NVCF) HTTP endpoints. `nemotron-transcribe` itself is a downloadable NIM
 * with no free hosted API, so when that slug has no ACTIVE NVCF function the
 * adapter falls back to a hosted Riva ASR model on the same key.
 *
 * Self-host / production: set `NVIDIA_ASR_BASE_URL` to the NIM origin
 * (for example `http://127.0.0.1:9000/v1`) and `NVIDIA_ASR_MODEL` to the
 * served slug.
 *
 * This module does not import `nvidia.ts` or the fold engine registry.
 *
 * Env:
 *   NVIDIA_API_KEY / NVIDIA_API_KEYS  — required for hosted NVIDIA calls
 *   NVIDIA_ASR_MODEL                  — default `nvidia/nemotron-transcribe`
 *   NVIDIA_ASR_BASE_URL               — optional self-hosted NIM `/v1` origin
 *   NVIDIA_ASR_INVOKE_URL             — optional full transcriptions URL
 *   NVIDIA_ASR_LANGUAGE               — default `en-US`
 *   NVIDIA_ASR_HOSTED_FALLBACK        — default `nvidia/parakeet-tdt-0.6b`
 */

export const NVIDIA_ASR_MODEL_DEFAULT = 'nvidia/nemotron-transcribe';
export const NVIDIA_ASR_HOSTED_FALLBACK_DEFAULT = 'nvidia/parakeet-tdt-0.6b';
export const NVIDIA_ASR_LANGUAGE_DEFAULT = 'en-US';
export const LABS_RESEARCH_PROMPT_MAX_CHARS = 400;
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const ASR_TIMEOUT_MS = 25_000;

const NVCF_FUNCTIONS_URL =
  'https://api.nvcf.nvidia.com/v2/nvcf/functions?visibility=public,authorized';
const NVCF_CACHE_TTL_MS = 5 * 60 * 1000;

/** Last-resort NVCF HTTP ids from the public build.nvidia.com API pages.
 *  Function ids rotate; runtime lookup is preferred. */
const NVCF_HTTP_FALLBACK_IDS: Record<string, string> = {
  'nvidia/parakeet-tdt-0.6b': '2b940e91-a70e-4483-a958-d50408b96589',
  'nvidia/parakeet-ctc-1.1b-asr': '1598d209-5e27-4d3c-8079-4751568b1081',
};

const ALLOWED_MIME = new Set([
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/vnd.wave',
  'audio/flac',
  'audio/x-flac',
  'audio/ogg',
  'audio/opus',
  'application/ogg',
  'audio/webm',
]);

const EXT_TO_MIME: Record<string, string> = {
  wav: 'audio/wav',
  wave: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  oga: 'audio/ogg',
  webm: 'audio/webm',
};

export type TranscribeEnv = {
  NVIDIA_API_KEY?: string;
  NVIDIA_API_KEYS?: string;
  NVIDIA_ASR_MODEL?: string;
  NVIDIA_ASR_BASE_URL?: string;
  NVIDIA_ASR_INVOKE_URL?: string;
  NVIDIA_ASR_LANGUAGE?: string;
  NVIDIA_ASR_HOSTED_FALLBACK?: string;
};

export type AudioUploadInput = {
  mimeType?: string | null;
  byteLength: number;
  filename?: string | null;
};

export type AudioValidation =
  | { ok: true; mimeType: string }
  | { ok: false; status: 400 | 413 | 415; error: string };

export type TranscribeSuccess = {
  ok: true;
  text: string;
  prompt: string;
  model: string;
  language: string;
};

export type TranscribeFailure = {
  ok: false;
  status: number;
  error: string;
  unavailable?: boolean;
};

export type TranscribeResult = TranscribeSuccess | TranscribeFailure;

export type TranscribeDeps = {
  fetchImpl?: typeof fetch;
  env?: TranscribeEnv;
  now?: () => number;
  timeoutMs?: number;
};

type NvcfFunction = {
  id: string;
  name: string;
  status: string;
};

let nvcfCache: { expiresAt: number; functions: NvcfFunction[] } | null = null;

export function resetTranscribeCaches(): void {
  nvcfCache = null;
}

function readEnv(deps?: TranscribeDeps): TranscribeEnv {
  return deps?.env ?? (process.env as TranscribeEnv);
}

function trimEnv(value: string | undefined): string {
  return (value ?? '').trim();
}

function startTimeout(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return {
    signal: ctrl.signal,
    clear: () => clearTimeout(timer),
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function readNvidiaAsrKey(env: TranscribeEnv = process.env as TranscribeEnv): string {
  const single = trimEnv(env.NVIDIA_API_KEY);
  if (single) return single;
  const multi = trimEnv(env.NVIDIA_API_KEYS);
  if (!multi) return '';
  for (const piece of multi.split(',')) {
    const key = piece.trim();
    if (key) return key;
  }
  return '';
}

export function hasNvidiaAsrKey(env?: TranscribeEnv): boolean {
  return readNvidiaAsrKey(env).length > 0;
}

export function readAsrModel(env: TranscribeEnv = process.env as TranscribeEnv): string {
  return trimEnv(env.NVIDIA_ASR_MODEL) || NVIDIA_ASR_MODEL_DEFAULT;
}

export function readAsrLanguage(env: TranscribeEnv = process.env as TranscribeEnv): string {
  return trimEnv(env.NVIDIA_ASR_LANGUAGE) || NVIDIA_ASR_LANGUAGE_DEFAULT;
}

export function readHostedFallbackModel(env: TranscribeEnv = process.env as TranscribeEnv): string {
  return trimEnv(env.NVIDIA_ASR_HOSTED_FALLBACK) || NVIDIA_ASR_HOSTED_FALLBACK_DEFAULT;
}

export function isSelfHostedAsr(env: TranscribeEnv = process.env as TranscribeEnv): boolean {
  return Boolean(trimEnv(env.NVIDIA_ASR_BASE_URL) || trimEnv(env.NVIDIA_ASR_INVOKE_URL));
}

function extensionOf(filename: string | null | undefined): string {
  if (!filename) return '';
  const base = filename.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function normalizeAudioMime(mimeType: string | null | undefined, filename?: string | null): string {
  const raw = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (raw && raw !== 'application/octet-stream') return raw;
  const ext = extensionOf(filename);
  return EXT_TO_MIME[ext] ?? raw;
}

export function validateAudioUpload(input: AudioUploadInput): AudioValidation {
  if (!Number.isFinite(input.byteLength) || input.byteLength <= 0) {
    return { ok: false, status: 400, error: 'Audio file is empty.' };
  }
  if (input.byteLength > MAX_AUDIO_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `Audio too large (${input.byteLength} bytes). Max ${MAX_AUDIO_BYTES} bytes.`,
    };
  }
  const mimeType = normalizeAudioMime(input.mimeType, input.filename);
  if (!mimeType || !ALLOWED_MIME.has(mimeType)) {
    return {
      ok: false,
      status: 415,
      error: `Unsupported audio type "${mimeType || 'unknown'}". Use WAV, FLAC, OGG/Opus, or WebM.`,
    };
  }
  return { ok: true, mimeType };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * Extract transcript text from NVIDIA / OpenAI-compatible ASR payloads.
 * Accepts Riva `{ text }`, Nemotron `{ text }` / `{ transcription }`,
 * chat-completions, and classic Riva `results[].alternatives[].transcript`.
 */
export function parseTranscriptionPayload(payload: unknown): string {
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return parseTranscriptionPayload(JSON.parse(trimmed) as unknown);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  const root = asRecord(payload);
  if (!root) return '';

  const direct = firstNonEmptyString(root.text, root.transcript, root.transcription);
  if (direct) return direct;

  const transcription = asRecord(root.transcription);
  if (transcription) {
    const nested = firstNonEmptyString(transcription.text, transcription.transcript);
    if (nested) return nested;
  }

  if (Array.isArray(root.choices) && root.choices[0]) {
    const choice = asRecord(root.choices[0]);
    const message = choice ? asRecord(choice.message) : null;
    const content = message?.content;
    if (typeof content === 'string' && content.trim()) return content.trim();
  }

  if (Array.isArray(root.results)) {
    const parts: string[] = [];
    for (const result of root.results) {
      const rec = asRecord(result);
      if (!rec || !Array.isArray(rec.alternatives) || !rec.alternatives[0]) continue;
      const alt = asRecord(rec.alternatives[0]);
      const piece = alt ? firstNonEmptyString(alt.transcript, alt.text) : '';
      if (piece) parts.push(piece);
    }
    if (parts.length > 0) return parts.join(' ').trim();
  }

  return '';
}

export function toLabsResearchPrompt(
  text: string,
  maxChars: number = LABS_RESEARCH_PROMPT_MAX_CHARS,
): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd();
  return `${sliced}\u2026`;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

export function resolveSelfHostedInvokeUrl(env: TranscribeEnv): string | null {
  const invoke = trimEnv(env.NVIDIA_ASR_INVOKE_URL);
  if (invoke) return invoke;
  const base = trimEnv(env.NVIDIA_ASR_BASE_URL);
  if (!base) return null;
  if (/\/audio\/transcriptions\/?$/i.test(base)) return base.replace(/\/+$/, '');
  if (/\/v1\/?$/i.test(base)) return joinUrl(base, 'audio/transcriptions');
  return joinUrl(base, 'v1/audio/transcriptions');
}

function nvcfInvokeUrl(functionId: string): string {
  return `https://${functionId}.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions`;
}

function canon(value: string): string {
  return value.toLowerCase().replace(/[_./]+/g, '-');
}

export function nvcfFunctionMatchesModel(functionName: string, modelSlug: string): boolean {
  const haystack = canon(functionName);
  const slug = canon(modelSlug.replace(/^nvidia\//, ''));
  if (!slug) return false;
  if (haystack.includes(slug)) return true;
  const tokens = slug.split('-').filter((token) => token.length > 1);
  return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
}

function parseNvcfFunctions(payload: unknown): NvcfFunction[] {
  const root = asRecord(payload);
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.functions)
      ? root!.functions
      : [];
  const out: NvcfFunction[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = firstNonEmptyString(rec.id, rec.functionId);
    const name = firstNonEmptyString(rec.name, rec.functionName);
    const status = firstNonEmptyString(rec.status, 'ACTIVE') || 'ACTIVE';
    if (id && name) out.push({ id, name, status });
  }
  return out;
}

async function listNvcfFunctions(
  apiKey: string,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number,
): Promise<NvcfFunction[]> {
  if (nvcfCache && nvcfCache.expiresAt > now()) return nvcfCache.functions;
  const timeout = startTimeout(timeoutMs);
  try {
    const res = await fetchImpl(NVCF_FUNCTIONS_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: timeout.signal,
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const payload = await res.json().catch((err: unknown) => {
      if (isAbortError(err)) throw err;
      return null;
    });
    const functions = parseNvcfFunctions(payload).filter(
      (fn) => fn.status.toUpperCase() === 'ACTIVE' || fn.status === '',
    );
    nvcfCache = { expiresAt: now() + NVCF_CACHE_TTL_MS, functions };
    return functions;
  } finally {
    timeout.clear();
  }
}

async function resolveHostedInvokeUrl(
  model: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const functions = await listNvcfFunctions(apiKey, fetchImpl, now, timeoutMs);
    const match = functions.find((fn) => nvcfFunctionMatchesModel(fn.name, model));
    if (match) return nvcfInvokeUrl(match.id);
  } catch {
    // Fall through to the documented last-resort id, if any.
  }
  const fallbackId = NVCF_HTTP_FALLBACK_IDS[model];
  return fallbackId ? nvcfInvokeUrl(fallbackId) : null;
}

function filenameForMime(mimeType: string, filename?: string | null): string {
  if (filename && filename.trim()) return filename.trim();
  if (mimeType.includes('flac')) return 'voice-note.flac';
  if (mimeType.includes('ogg') || mimeType.includes('opus')) return 'voice-note.ogg';
  if (mimeType.includes('webm')) return 'voice-note.webm';
  return 'voice-note.wav';
}

async function readUpstreamText(res: Response): Promise<{ text: string; raw: string }> {
  let raw = '';
  try {
    raw = await res.text();
  } catch (err) {
    if (isAbortError(err)) throw err;
    raw = '';
  }
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json') || raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
    try {
      return { text: parseTranscriptionPayload(JSON.parse(raw) as unknown), raw };
    } catch {
      return { text: parseTranscriptionPayload(raw), raw };
    }
  }
  return { text: parseTranscriptionPayload(raw), raw };
}

function sanitizeUpstreamDetail(detail: string): string {
  return detail.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 200);
}

async function invokeTranscription(opts: {
  url: string;
  apiKey: string;
  audio: Blob;
  filename: string;
  mimeType: string;
  language: string;
  model?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<TranscribeResult> {
  const form = new FormData();
  const file =
    opts.audio instanceof File
      ? opts.audio
      : new File([opts.audio], opts.filename, { type: opts.mimeType });
  form.append('file', file, opts.filename);
  form.append('language', opts.language);
  form.append('response_format', 'json');
  if (opts.model) form.append('model', opts.model);

  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

  const timeout = startTimeout(opts.timeoutMs);
  let res: Response;
  let parsed: { text: string; raw: string };
  try {
    res = await opts.fetchImpl(opts.url, {
      method: 'POST',
      headers,
      body: form,
      signal: timeout.signal,
      cache: 'no-store',
    });
    parsed = await readUpstreamText(res);
  } catch (err) {
    const aborted = isAbortError(err) || timeout.signal.aborted;
    return {
      ok: false,
      status: aborted ? 504 : 502,
      error: aborted ? 'Speech transcription timed out.' : 'Speech transcription request failed.',
    };
  } finally {
    timeout.clear();
  }
  if (!res.ok) {
    const httpStatus = res.status >= 400 && res.status <= 599 ? res.status : 502;
    return {
      ok: false,
      status: httpStatus === 401 || httpStatus === 403 ? 502 : httpStatus,
      error: `NVIDIA ASR returned ${res.status}${parsed.raw ? `: ${sanitizeUpstreamDetail(parsed.raw)}` : '.'}`,
    };
  }
  if (!parsed.text) {
    return { ok: false, status: 502, error: 'NVIDIA ASR returned an empty transcript.' };
  }
  return {
    ok: true,
    text: parsed.text,
    prompt: toLabsResearchPrompt(parsed.text),
    model: opts.model ?? '',
    language: opts.language,
  };
}

export async function transcribeAudio(
  input: {
    audio: Blob;
    mimeType?: string | null;
    filename?: string | null;
    language?: string | null;
  },
  deps: TranscribeDeps = {},
): Promise<TranscribeResult> {
  const env = readEnv(deps);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? ASR_TIMEOUT_MS;
  const apiKey = readNvidiaAsrKey(env);

  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      unavailable: true,
      error: 'Speech transcription is unavailable because NVIDIA_API_KEY is not configured.',
    };
  }

  const validation = validateAudioUpload({
    mimeType: input.mimeType ?? input.audio.type,
    byteLength: input.audio.size,
    filename: input.filename,
  });
  if (!validation.ok) {
    return { ok: false, status: validation.status, error: validation.error };
  }

  const language = trimEnv(input.language ?? undefined) || readAsrLanguage(env);
  const requestedModel = readAsrModel(env);
  const filename = filenameForMime(validation.mimeType, input.filename);
  const selfHostedUrl = resolveSelfHostedInvokeUrl(env);

  if (selfHostedUrl) {
    const result = await invokeTranscription({
      url: selfHostedUrl,
      apiKey,
      audio: input.audio,
      filename,
      mimeType: validation.mimeType,
      language,
      model: requestedModel,
      fetchImpl,
      timeoutMs,
    });
    if (result.ok) return { ...result, model: requestedModel };
    return result;
  }

  const candidates = [requestedModel];
  const hostedFallback = readHostedFallbackModel(env);
  if (hostedFallback && hostedFallback !== requestedModel) candidates.push(hostedFallback);
  if (!candidates.includes('nvidia/parakeet-ctc-1.1b-asr')) {
    candidates.push('nvidia/parakeet-ctc-1.1b-asr');
  }

  let lastFailure: TranscribeFailure | null = null;
  for (const model of candidates) {
    const url = await resolveHostedInvokeUrl(model, apiKey, fetchImpl, now, timeoutMs);
    if (!url) {
      lastFailure = {
        ok: false,
        status: 503,
        unavailable: true,
        error: `No hosted NVIDIA ASR endpoint is available for model "${model}".`,
      };
      continue;
    }
    const result = await invokeTranscription({
      url,
      apiKey,
      audio: input.audio,
      filename,
      mimeType: validation.mimeType,
      language,
      fetchImpl,
      timeoutMs,
    });
    if (result.ok) return { ...result, model };
    lastFailure = result;
    if (result.status === 400 || result.status === 413 || result.status === 415 || result.status === 422) {
      return result;
    }
  }

  return (
    lastFailure ?? {
      ok: false,
      status: 503,
      unavailable: true,
      error: 'Speech transcription is unavailable.',
    }
  );
}
