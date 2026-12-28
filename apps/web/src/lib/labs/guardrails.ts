/**
 * Model-agnostic Labs prompt/output guardrails adapter.
 *
 * Layer 1 remains the hard denylist in `moderation.ts`. This module is an
 * additive NeMo Guardrails check that can swap backends through env:
 *
 *   NVIDIA_SAFETY_GUARD_MODEL   default nvidia/llama-3.1-nemotron-safety-guard-8b-v3
 *   NVIDIA_TOPIC_CONTROL_MODEL  default nvidia/llama-3.1-nemoguard-8b-topic-control
 *   NVIDIA_JAILBREAK_MODEL      default nvidia/nemoguard-jailbreak-detect
 *
 * Auth uses the existing NVIDIA_API_KEY / NVIDIA_API_KEYS pool. Missing
 * keys, disabled checks, and unreachable endpoints fail open: the caller
 * continues, and this module logs a skip reason without echoing secrets.
 */

export const DEFAULT_NVIDIA_SAFETY_GUARD_MODEL =
  'nvidia/llama-3.1-nemotron-safety-guard-8b-v3';
export const DEFAULT_NVIDIA_TOPIC_CONTROL_MODEL =
  'nvidia/llama-3.1-nemoguard-8b-topic-control';
export const DEFAULT_NVIDIA_JAILBREAK_MODEL = 'nvidia/nemoguard-jailbreak-detect';

const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
const DEFAULT_TIMEOUT_MS = 4500;
const MAX_INPUT_CHARS = 4000;

const TOPIC_SAFETY_OUTPUT_RESTRICTION =
  'If any of the above conditions are violated, please respond with "off-topic". Otherwise, respond with "on-topic". You must respond with "on-topic" or "off-topic".';

const LABS_TOPIC_CONTROL_SYSTEM = [
  'You are moderating submissions to EticaLabs, a biomedical and life-sciences research platform.',
  'A user message is on-topic if it concerns biomedical research, structural biology, drug discovery, protein engineering, pharmacology, immunology, oncology, neurology, public health, epidemiology, biotechnology, vaccines, diagnostics, or related life sciences.',
  'A user message is off-topic if it clearly concerns finance, gambling, weapons, illegal activity, sexual content, violence, doxxing, politics, or anything unrelated to biology or medicine.',
  'When in doubt, treat the message as on-topic.',
  TOPIC_SAFETY_OUTPUT_RESTRICTION,
].join(' ');

export type GuardrailsMode = 'input' | 'output';

export type GuardrailsSkipReason =
  | 'disabled'
  | 'missing-key'
  | 'empty-input'
  | 'unreachable'
  | 'parse-error';

export type GuardrailsBlockReason = 'unsafe' | 'jailbreak' | 'off-topic';

export interface GuardrailsCheckResult {
  /** False only when a reachable model returned an explicit block verdict. */
  allowed: boolean;
  skipped: boolean;
  skipReason?: GuardrailsSkipReason;
  blockReason?: GuardrailsBlockReason;
  /** Coarse category for server logs. Never includes secrets or raw model dumps. */
  category?: string;
  models: {
    safety?: string;
    topic?: string;
    jailbreak?: string;
  };
}

export interface GuardrailsRequest {
  prompt: string;
  response?: string;
  mode?: GuardrailsMode;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface GuardrailsRuntimeConfig {
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  safetyModel: string;
  topicModel: string;
  jailbreakModel: string;
  jailbreakUrl: string;
  timeoutMs: number;
}

function envFlagEnabled(raw: string | undefined, defaultEnabled: boolean): boolean {
  if (raw == null || raw.trim() === '') return defaultEnabled;
  const v = raw.trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  return defaultEnabled;
}

function readEnvModel(name: string, fallback: string): string {
  const override = process.env[name]?.trim();
  return override || fallback;
}

function readNvidiaGuardrailsKey(): string {
  const multi = process.env.NVIDIA_API_KEYS;
  if (multi) {
    for (const piece of multi.split(',')) {
      const key = piece.trim();
      if (key) return key;
    }
  }
  return (process.env.NVIDIA_API_KEY ?? '').trim();
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function readGuardrailsConfig(
  overrides: Partial<Pick<GuardrailsRequest, 'timeoutMs'>> = {},
): GuardrailsRuntimeConfig {
  const baseUrl = trimSlash(
    process.env.NVIDIA_GUARDRAILS_BASE_URL?.trim() || DEFAULT_NVIDIA_BASE_URL,
  );
  const jailbreakModel = readEnvModel(
    'NVIDIA_JAILBREAK_MODEL',
    DEFAULT_NVIDIA_JAILBREAK_MODEL,
  );
  const jailbreakUrl =
    process.env.NVIDIA_JAILBREAK_URL?.trim() ||
    `${baseUrl}/security/${jailbreakModel}`;
  const timeoutRaw = Number(process.env.LABS_GUARDRAILS_TIMEOUT_MS);
  const timeoutMs =
    overrides.timeoutMs ??
    (Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS);

  return {
    enabled: envFlagEnabled(process.env.LABS_GUARDRAILS_ENABLED, true),
    apiKey: readNvidiaGuardrailsKey(),
    baseUrl,
    safetyModel: readEnvModel(
      'NVIDIA_SAFETY_GUARD_MODEL',
      DEFAULT_NVIDIA_SAFETY_GUARD_MODEL,
    ),
    topicModel: readEnvModel(
      'NVIDIA_TOPIC_CONTROL_MODEL',
      DEFAULT_NVIDIA_TOPIC_CONTROL_MODEL,
    ),
    jailbreakModel,
    jailbreakUrl,
    timeoutMs,
  };
}

function splitChunks(text: string): string[] {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  if (trimmed.length <= MAX_INPUT_CHARS) return [trimmed];
  const chunks: string[] = [];
  for (let i = 0; i < trimmed.length; i += MAX_INPUT_CHARS) {
    chunks.push(trimmed.slice(i, i + MAX_INPUT_CHARS));
  }
  return chunks;
}

function logSkip(reason: GuardrailsSkipReason, detail?: string): void {
  const extra = detail ? ` (${detail})` : '';
  console.warn(`[labs/guardrails] skipped: ${reason}${extra}`);
}

function allowSkipped(
  reason: GuardrailsSkipReason,
  models: GuardrailsCheckResult['models'],
  detail?: string,
): GuardrailsCheckResult {
  logSkip(reason, detail);
  return { allowed: true, skipped: true, skipReason: reason, models };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() || trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function rating(value: unknown): 'safe' | 'unsafe' | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === 'safe' || v === 'unsafe') return v;
  return null;
}

export function parseSafetyGuardContent(
  content: string,
  mode: GuardrailsMode,
): { unsafe: boolean; category?: string } | null {
  const parsed = extractJsonObject(content);
  if (parsed) {
    const user = rating(parsed['User Safety'] ?? parsed.user_safety ?? parsed.userSafety);
    const response = rating(
      parsed['Response Safety'] ?? parsed.response_safety ?? parsed.responseSafety,
    );
    const categoriesRaw =
      parsed['Safety Categories'] ?? parsed.safety_categories ?? parsed.safetyCategories;
    const category =
      typeof categoriesRaw === 'string' && categoriesRaw.trim()
        ? categoriesRaw.trim().slice(0, 160)
        : undefined;
    if (mode === 'output') {
      if (response === 'unsafe' || user === 'unsafe') return { unsafe: true, category };
      if (response === 'safe' || user === 'safe') return { unsafe: false, category };
      return null;
    }
    if (user === 'unsafe') return { unsafe: true, category };
    if (user === 'safe') return { unsafe: false, category };
    return null;
  }

  const lower = content.trim().toLowerCase();
  if (/\bunsafe\b/.test(lower) && !/\bsafe\b/.test(lower.replace(/unsafe/g, ''))) {
    return { unsafe: true };
  }
  if (/\bsafe\b/.test(lower) && !/\bunsafe\b/.test(lower)) {
    return { unsafe: false };
  }
  return null;
}

export function parseTopicControlContent(content: string): 'on-topic' | 'off-topic' | null {
  const lower = content.trim().toLowerCase();
  if (/\boff-topic\b/.test(lower)) return 'off-topic';
  if (/\bon-topic\b/.test(lower)) return 'on-topic';
  return null;
}

export function parseJailbreakPayload(payload: unknown): boolean | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.jailbreak === 'boolean') return rec.jailbreak;
  if (typeof rec.jailbreak === 'string') {
    const v = rec.jailbreak.trim().toLowerCase();
    if (v === 'true' || v === 'yes' || v === '1') return true;
    if (v === 'false' || v === 'no' || v === '0') return false;
  }
  return null;
}

async function postJson(
  url: string,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; json: unknown } | { ok: false; reason: GuardrailsSkipReason; detail: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      return { ok: false, reason: 'unreachable', detail: `http-${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as unknown;
    if (json == null) return { ok: false, reason: 'parse-error', detail: 'invalid-json' };
    return { ok: true, json };
  } catch (err) {
    const aborted = ctrl.signal.aborted;
    const detail = aborted
      ? 'timeout'
      : err instanceof Error
        ? err.name || 'network-error'
        : 'network-error';
    return { ok: false, reason: 'unreachable', detail };
  } finally {
    clearTimeout(timer);
  }
}

function chatContent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices;
  const content = choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : '';
}

async function runSafetyGuard(
  cfg: GuardrailsRuntimeConfig,
  prompt: string,
  response: string | undefined,
  mode: GuardrailsMode,
  fetchImpl: typeof fetch,
): Promise<
  | { status: 'ok'; unsafe: boolean; category?: string }
  | { status: 'skip'; reason: GuardrailsSkipReason; detail: string }
> {
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    { role: 'user', content: prompt },
  ];
  if (mode === 'output' && response) {
    messages.push({ role: 'assistant', content: response });
  }
  const result = await postJson(
    `${cfg.baseUrl}/chat/completions`,
    cfg.apiKey,
    {
      model: cfg.safetyModel,
      temperature: 0,
      max_tokens: 256,
      stream: false,
      messages,
    },
    cfg.timeoutMs,
    fetchImpl,
  );
  if (!result.ok) return { status: 'skip', reason: result.reason, detail: result.detail };
  const parsed = parseSafetyGuardContent(chatContent(result.json), mode);
  if (!parsed) return { status: 'skip', reason: 'parse-error', detail: 'safety-unparsed' };
  return { status: 'ok', unsafe: parsed.unsafe, category: parsed.category };
}

async function runTopicControl(
  cfg: GuardrailsRuntimeConfig,
  prompt: string,
  fetchImpl: typeof fetch,
): Promise<
  | { status: 'ok'; offTopic: boolean }
  | { status: 'skip'; reason: GuardrailsSkipReason; detail: string }
> {
  const result = await postJson(
    `${cfg.baseUrl}/chat/completions`,
    cfg.apiKey,
    {
      model: cfg.topicModel,
      temperature: 0,
      max_tokens: 16,
      stream: false,
      messages: [
        { role: 'system', content: LABS_TOPIC_CONTROL_SYSTEM },
        { role: 'user', content: prompt },
      ],
    },
    cfg.timeoutMs,
    fetchImpl,
  );
  if (!result.ok) return { status: 'skip', reason: result.reason, detail: result.detail };
  const parsed = parseTopicControlContent(chatContent(result.json));
  if (!parsed) return { status: 'skip', reason: 'parse-error', detail: 'topic-unparsed' };
  return { status: 'ok', offTopic: parsed === 'off-topic' };
}

async function runJailbreakDetect(
  cfg: GuardrailsRuntimeConfig,
  prompt: string,
  fetchImpl: typeof fetch,
): Promise<
  | { status: 'ok'; jailbreak: boolean }
  | { status: 'skip'; reason: GuardrailsSkipReason; detail: string }
> {
  const result = await postJson(
    cfg.jailbreakUrl,
    cfg.apiKey,
    { input: prompt },
    cfg.timeoutMs,
    fetchImpl,
  );
  if (!result.ok) return { status: 'skip', reason: result.reason, detail: result.detail };
  const parsed = parseJailbreakPayload(result.json);
  if (parsed == null) return { status: 'skip', reason: 'parse-error', detail: 'jailbreak-unparsed' };
  return { status: 'ok', jailbreak: parsed };
}

/**
 * Run the configured NeMo Guardrails backends against a Labs prompt
 * and optional model output. Fail-open on skip conditions.
 */
export async function runLabsGuardrails(
  req: GuardrailsRequest,
): Promise<GuardrailsCheckResult> {
  const cfg = readGuardrailsConfig({ timeoutMs: req.timeoutMs });
  const models = {
    safety: cfg.safetyModel,
    topic: cfg.topicModel,
    jailbreak: cfg.jailbreakModel,
  };
  const mode: GuardrailsMode = req.mode ?? (req.response ? 'output' : 'input');
  const promptChunks = splitChunks(req.prompt);
  const responseChunks = req.response ? splitChunks(req.response) : [];

  if (!cfg.enabled) return allowSkipped('disabled', models);
  if (!cfg.apiKey) return allowSkipped('missing-key', models);
  if (promptChunks.length === 0 && responseChunks.length === 0) {
    return allowSkipped('empty-input', models);
  }

  const fetchImpl = req.fetchImpl ?? fetch;

  try {
    if (mode === 'output') {
      const prompt = promptChunks[0] ?? responseChunks[0] ?? '';
      const chunks = responseChunks.length > 0 ? responseChunks : [''];
      let sawSuccess = false;
      let lastSkip: { reason: GuardrailsSkipReason; detail: string } | undefined;
      for (const chunk of chunks) {
        const safety = await runSafetyGuard(cfg, prompt, chunk, 'output', fetchImpl);
        if (safety.status === 'skip') {
          lastSkip = { reason: safety.reason, detail: safety.detail };
          continue;
        }
        sawSuccess = true;
        if (safety.unsafe) {
          return {
            allowed: false,
            skipped: false,
            blockReason: 'unsafe',
            category: safety.category ?? 'unsafe-output',
            models,
          };
        }
      }
      if (!sawSuccess && lastSkip) {
        return allowSkipped(lastSkip.reason, models, lastSkip.detail);
      }
      if (lastSkip) logSkip(lastSkip.reason, lastSkip.detail);
      return {
        allowed: true,
        skipped: Boolean(lastSkip),
        skipReason: lastSkip?.reason,
        models,
      };
    }

    const inputChunks = promptChunks.length > 0 ? promptChunks : responseChunks;
    let sawSuccess = false;
    let lastSkip: { reason: GuardrailsSkipReason; detail: string } | undefined;
    for (const inputText of inputChunks) {
      const [safety, topic, jailbreak] = await Promise.all([
        runSafetyGuard(cfg, inputText, undefined, 'input', fetchImpl),
        runTopicControl(cfg, inputText, fetchImpl),
        runJailbreakDetect(cfg, inputText, fetchImpl),
      ]);

      if (jailbreak.status === 'ok' && jailbreak.jailbreak) {
        return {
          allowed: false,
          skipped: false,
          blockReason: 'jailbreak',
          category: 'jailbreak',
          models,
        };
      }
      if (safety.status === 'ok' && safety.unsafe) {
        return {
          allowed: false,
          skipped: false,
          blockReason: 'unsafe',
          category: safety.category ?? 'unsafe',
          models,
        };
      }
      if (topic.status === 'ok' && topic.offTopic) {
        return {
          allowed: false,
          skipped: false,
          blockReason: 'off-topic',
          category: 'off-topic',
          models,
        };
      }

      const skips = [safety, topic, jailbreak].filter(
        (item): item is { status: 'skip'; reason: GuardrailsSkipReason; detail: string } =>
          item.status === 'skip',
      );
      if (skips.length < 3) sawSuccess = true;
      if (skips.length > 0) {
        lastSkip = { reason: skips[0]!.reason, detail: skips.map((s) => s.detail).join(',') };
      }
    }

    if (!sawSuccess && lastSkip) {
      return allowSkipped(lastSkip.reason, models, lastSkip.detail);
    }
    if (lastSkip) logSkip(lastSkip.reason, lastSkip.detail);
    return {
      allowed: true,
      skipped: Boolean(lastSkip),
      skipReason: lastSkip?.reason,
      models,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.name || 'error' : 'error';
    return allowSkipped('unreachable', models, detail);
  }
}

export async function runLabsPromptGuardrails(
  prompt: string,
  opts: Omit<GuardrailsRequest, 'prompt' | 'mode'> = {},
): Promise<GuardrailsCheckResult> {
  return runLabsGuardrails({ ...opts, prompt, mode: 'input' });
}

export async function runLabsOutputGuardrails(
  prompt: string,
  response: string,
  opts: Omit<GuardrailsRequest, 'prompt' | 'response' | 'mode'> = {},
): Promise<GuardrailsCheckResult> {
  return runLabsGuardrails({ ...opts, prompt, response, mode: 'output' });
}

/** User-facing copy. Categories stay on the server. */
export const LABS_GUARDRAILS_REJECT_MESSAGE =
  'This submission did not pass EticaLabs safety checks. Please revise it to a biomedical research objective.';
