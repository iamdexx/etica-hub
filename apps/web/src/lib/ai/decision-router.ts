/**
 * Model-agnostic decision / classification router.
 *
 * Cheap typed answers (choice, yes/no, score) from NVIDIA NIM decision
 * models, without a full chat-completion call. Callers plug this into
 * Labs Autopilot retry handling and bridge stuck-transfer triage.
 *
 * Cascade:
 *   1. NVIDIA_DECISION_MODEL (default nvidia/nemotron-3.5-decision-8b)
 *   2. NVIDIA_DECISION_FALLBACK_MODEL (default perplexity-ai/pplx-decider-v1.3)
 *   3. Deterministic heuristic
 *
 * Hosted POST /v1/decisions accepts two body shapes. This client tries
 * the decisions-v2 body (`input` + question list) first, then the System
 * One body (`state` + named questions) on HTTP 400/422.
 *
 * Env:
 *   NVIDIA_API_KEY / NVIDIA_API_KEYS — existing NVIDIA credentials
 *   NVIDIA_DECISION_MODEL, NVIDIA_DECISION_FALLBACK_MODEL — slug overrides
 *   NVIDIA_DECISION_BASE_URL — optional self-host origin
 *
 * Missing credentials, timeouts, and API errors all fall through to the
 * heuristic. This module never logs credential values.
 */

export const DEFAULT_NVIDIA_DECISION_MODEL = 'nvidia/nemotron-3.5-decision-8b';
export const DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL = 'perplexity-ai/pplx-decider-v1.3';
export const DEFAULT_NVIDIA_DECISION_BASE_URL = 'https://integrate.api.nvidia.com';
export const DEFAULT_DECISION_TIMEOUT_MS = 8_000;
/** Below this winning-option probability the heuristic wins. */
export const DEFAULT_DECISION_MIN_CONFIDENCE = 0.45;

export const BRIDGE_WAIT_SECONDS = 15 * 60;
export const BRIDGE_ALERT_OPS_SECONDS = 2 * 60 * 60;

export type DecisionSource = 'model' | 'heuristic';

export type LabsAutopilotRetryDecision = 'retry' | 'terminal-fail';
export type BridgeTriageDecision = 'wait' | 'self-relay' | 'alert-ops';

export interface DecisionOption<T extends string = string> {
  name: T;
  description: string;
}

export interface ChoiceQuestion<T extends string = string> {
  id: string;
  type: 'choice';
  question: string;
  options: Array<DecisionOption<T>>;
}

export interface YesNoQuestion {
  id: string;
  type: 'yes_no';
  question: string;
}

export interface ScoreQuestion {
  id: string;
  type: 'score';
  question: string;
  levels: string[];
}

export type DecisionQuestion<T extends string = string> =
  | ChoiceQuestion<T>
  | YesNoQuestion
  | ScoreQuestion;

export interface DecisionRequest<T extends string = string> {
  /** Text or JSON-serialisable context the model scores against. */
  state: string | Record<string, unknown>;
  questions: Array<DecisionQuestion<T>>;
  timeoutMs?: number;
  minConfidence?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ScoredChoice<T extends string = string> {
  choice: T;
  scores: Record<T, number>;
  confidence: number;
}

export interface DecisionAnswer {
  id: string;
  type: 'choice' | 'yes_no' | 'score';
  choice?: string;
  noul?: number;
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface DecisionResult<T extends string = string> {
  source: DecisionSource;
  model: string | null;
  answers: Record<string, DecisionAnswer>;
  choice: T | null;
  scores: Record<string, number>;
  confidence: number;
}

export interface LabsAutopilotRetryInput {
  status?: number | null;
  error?: string | null;
  attempt?: number;
  maxAttempts?: number;
  step?: string;
}

export interface LabsAutopilotRetryResult {
  decision: LabsAutopilotRetryDecision;
  source: DecisionSource;
  model: string | null;
  confidence: number;
  scores: Record<LabsAutopilotRetryDecision, number>;
}

export type BridgeTransferState = 'delivered' | 'pending' | 'stuck' | 'unknown' | (string & {});

export interface BridgeStuckTransferInput {
  state: BridgeTransferState;
  ageSeconds: number | null;
  delivered?: boolean | null;
  direction?: string;
  amount?: string | null;
}

export interface BridgeStuckTransferResult {
  decision: BridgeTriageDecision;
  source: DecisionSource;
  model: string | null;
  confidence: number;
  scores: Record<BridgeTriageDecision, number>;
}

export interface DecisionRouterOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  minConfidence?: number;
  signal?: AbortSignal;
}

const TRANSIENT_STATUSES = new Set([408, 425, 429]);
const TERMINAL_STATUSES = new Set([400, 401, 403, 404, 405, 409, 410, 413, 415, 422]);

function readTrimmedEnv(name: string): string {
  return process.env[name]?.trim() ?? '';
}

export function nvidiaDecisionModel(): string {
  return readTrimmedEnv('NVIDIA_DECISION_MODEL') || DEFAULT_NVIDIA_DECISION_MODEL;
}

export function nvidiaDecisionFallbackModel(): string {
  return readTrimmedEnv('NVIDIA_DECISION_FALLBACK_MODEL') || DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL;
}

export function nvidiaDecisionBaseUrl(): string {
  const override = readTrimmedEnv('NVIDIA_DECISION_BASE_URL').replace(/\/+$/, '');
  return override || DEFAULT_NVIDIA_DECISION_BASE_URL;
}

export function nvidiaDecisionModelChain(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const model of [nvidiaDecisionModel(), nvidiaDecisionFallbackModel()]) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    out.push(model);
  }
  return out;
}

/** True when at least one NVIDIA credential is configured. Never returns the key. */
export function hasNvidiaDecisionKey(): boolean {
  return readNvidiaDecisionKey() !== null;
}

function readNvidiaDecisionKey(): string | null {
  const multi = process.env.NVIDIA_API_KEYS;
  if (multi) {
    for (const piece of multi.split(',')) {
      const key = piece.trim();
      if (key) return key;
    }
  }
  const single = process.env.NVIDIA_API_KEY?.trim() ?? '';
  return single || null;
}

function stateText(state: string | Record<string, unknown>): string {
  return typeof state === 'string' ? state : JSON.stringify(state);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asProbabilityMap(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const n = asFiniteNumber(raw);
    if (n !== null) out[key] = n;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Score a choice question from option probabilities. Missing mass is
 * treated as zero; the highest score wins, with input order as the
 * tie-break so results stay deterministic.
 */
export function scoreChoice<T extends string>(
  options: readonly T[],
  probabilities: Partial<Record<string, number>> | undefined,
  selected?: string | null,
): ScoredChoice<T> {
  if (options.length === 0) {
    throw new Error('scoreChoice requires at least one option');
  }
  const scores = {} as Record<T, number>;
  let assigned = 0;
  for (const option of options) {
    const raw = probabilities?.[option];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 0;
    scores[option] = value;
    assigned += value;
  }
  if (assigned === 0 && selected && (options as readonly string[]).includes(selected)) {
    scores[selected as T] = 1;
  }
  let winner = options[0]!;
  let best = scores[winner];
  for (const option of options) {
    if (scores[option] > best) {
      winner = option;
      best = scores[option];
    }
  }
  const total = options.reduce((sum, option) => sum + scores[option], 0);
  const confidence = total > 0 ? best / total : 0;
  return { choice: winner, scores, confidence };
}

export function extractHttpStatus(error: string | null | undefined): number | null {
  if (!error) return null;
  const match = error.match(/\b([45]\d{2})\b/);
  if (!match) return null;
  return Number(match[1]);
}

function resolvedStatus(input: LabsAutopilotRetryInput): number | null {
  if (typeof input.status === 'number' && Number.isFinite(input.status)) return input.status;
  return extractHttpStatus(input.error);
}

function attemptsExhausted(input: LabsAutopilotRetryInput): boolean {
  return (
    typeof input.attempt === 'number' &&
    typeof input.maxAttempts === 'number' &&
    input.attempt >= input.maxAttempts
  );
}

/** Deterministic Labs Autopilot retry vs terminal-fail classifier. */
export function heuristicLabsAutopilotRetry(input: LabsAutopilotRetryInput): LabsAutopilotRetryDecision {
  if (attemptsExhausted(input)) return 'terminal-fail';

  const status = resolvedStatus(input);
  if (status !== null) {
    if (TRANSIENT_STATUSES.has(status) || (status >= 500 && status < 600)) return 'retry';
    if (TERMINAL_STATUSES.has(status) || (status >= 400 && status < 500)) return 'terminal-fail';
  }

  const text = `${input.error ?? ''} ${input.step ?? ''}`.toLowerCase();
  if (
    /timeout|timed out|econnreset|enotfound|eai_again|network|rate[\s-]?limit|temporar|unavailable|overloaded|429|502|503|504/.test(
      text,
    )
  ) {
    return 'retry';
  }
  if (
    /invalid|malformed|not found|unauthorized|forbidden|bad request|unprocessable|unsupported|404|401|403/.test(
      text,
    )
  ) {
    return 'terminal-fail';
  }

  if (
    typeof input.attempt === 'number' &&
    typeof input.maxAttempts === 'number' &&
    input.attempt < input.maxAttempts
  ) {
    return 'retry';
  }
  return 'retry';
}

/** Deterministic wait / self-relay / alert-ops triage for a bridge transfer. */
export function heuristicBridgeStuckTransfer(input: BridgeStuckTransferInput): BridgeTriageDecision {
  if (input.delivered === true || input.state === 'delivered') return 'wait';
  if (input.state === 'pending') return 'wait';

  const age = input.ageSeconds;
  if (input.state === 'unknown') {
    if (age === null || age < BRIDGE_ALERT_OPS_SECONDS) return 'wait';
    return 'alert-ops';
  }

  // stuck, or any other undelivered label
  if (age !== null && age < BRIDGE_WAIT_SECONDS) return 'wait';
  if (age !== null && age < BRIDGE_ALERT_OPS_SECONDS) return 'self-relay';
  return 'alert-ops';
}

function labsState(input: LabsAutopilotRetryInput): string {
  return [
    'Labs Autopilot step failure.',
    `step: ${input.step ?? 'unknown'}`,
    `http_status: ${input.status ?? 'none'}`,
    `attempt: ${input.attempt ?? 'unknown'} / ${input.maxAttempts ?? 'unknown'}`,
    `error: ${input.error ?? 'none'}`,
  ].join('\n');
}

function bridgeState(input: BridgeStuckTransferInput): string {
  return [
    'Hyperlane USDC bridge transfer.',
    `state: ${input.state}`,
    `delivered: ${input.delivered ?? 'unknown'}`,
    `age_seconds: ${input.ageSeconds ?? 'unknown'}`,
    `direction: ${input.direction ?? 'unknown'}`,
    `amount: ${input.amount ?? 'unknown'}`,
    `wait_threshold_seconds: ${BRIDGE_WAIT_SECONDS}`,
    `alert_ops_threshold_seconds: ${BRIDGE_ALERT_OPS_SECONDS}`,
  ].join('\n');
}

const LABS_QUESTION: ChoiceQuestion<LabsAutopilotRetryDecision> = {
  id: 'labs_retry',
  type: 'choice',
  question: 'Should Labs Autopilot retry this failed step, or treat it as a terminal failure?',
  options: [
    {
      name: 'retry',
      description: 'Transient fault such as HTTP 429, timeout, or 5xx that can succeed on another attempt.',
    },
    {
      name: 'terminal-fail',
      description: 'Permanent fault such as invalid input, HTTP 404, auth failure, or exhausted retries.',
    },
  ],
};

const BRIDGE_QUESTION: ChoiceQuestion<BridgeTriageDecision> = {
  id: 'bridge_triage',
  type: 'choice',
  question: 'How should operators handle this bridge transfer given its age and delivery status?',
  options: [
    {
      name: 'wait',
      description: 'Still within the normal settlement window, already delivered, or too early to act.',
    },
    {
      name: 'self-relay',
      description: 'Stuck past the delay threshold but recent enough that a user or relayer can still process it.',
    },
    {
      name: 'alert-ops',
      description: 'Stuck long enough, or unreadably unknown, that operators should investigate the relayer.',
    },
  ],
};

function decisionsV2Body(model: string, req: DecisionRequest): Record<string, unknown> {
  return {
    model,
    input: typeof req.state === 'string' ? { state: req.state } : req.state,
    prompt_format_version: 2,
    questions: req.questions.map((question) => {
      if (question.type === 'choice') {
        return {
          id: question.id,
          type: 'choice',
          question: question.question,
          options: question.options.map((option) => ({
            name: option.name,
            description: option.description,
          })),
        };
      }
      if (question.type === 'yes_no') {
        return { id: question.id, type: 'yes_no', question: question.question };
      }
      return {
        id: question.id,
        type: 'score',
        question: question.question,
        levels: question.levels,
      };
    }),
  };
}

function systemOneBody(model: string, req: DecisionRequest): Record<string, unknown> {
  const questions: Record<string, unknown> = {};
  for (const question of req.questions) {
    if (question.type === 'choice') {
      const criteria: Record<string, string> = {};
      for (const option of question.options) criteria[option.name] = option.description;
      questions[question.id] = {
        type: 'choice',
        instructions: question.question,
        criteria,
      };
    } else if (question.type === 'yes_no') {
      questions[question.id] = {
        type: 'noul',
        instructions: question.question,
      };
    } else {
      questions[question.id] = {
        type: 'score',
        instructions: question.question,
        criteria: question.levels,
      };
    }
  }
  return {
    model,
    state: stateText(req.state),
    questions,
  };
}

function parseAnswer(id: string, raw: unknown): DecisionAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const probabilities = asProbabilityMap(obj.probabilities);
  const noul =
    asFiniteNumber(obj.noul) ??
    probabilities?.yes ??
    probabilities?.true ??
    null;
  const score = asFiniteNumber(obj.score);
  const choice = typeof obj.choice === 'string' ? obj.choice : undefined;
  const confidence = asFiniteNumber(obj.confidence) ?? undefined;
  const declared = typeof obj.type === 'string' ? obj.type : '';

  if (declared === 'noul' || declared === 'yes_no' || noul !== null) {
    return {
      id,
      type: 'yes_no',
      noul: noul ?? undefined,
      probabilities,
      confidence,
    };
  }
  if (declared === 'score' || (score !== null && !choice)) {
    return {
      id,
      type: 'score',
      score: score ?? undefined,
      probabilities,
      confidence,
    };
  }
  return {
    id,
    type: 'choice',
    choice,
    probabilities,
    confidence,
  };
}

function parseAnswers(payload: unknown): Record<string, DecisionAnswer> {
  if (!payload || typeof payload !== 'object') return {};
  const answersRaw = (payload as { answers?: unknown }).answers;
  const out: Record<string, DecisionAnswer> = {};
  if (Array.isArray(answersRaw)) {
    for (const item of answersRaw) {
      if (!item || typeof item !== 'object') continue;
      const id = String((item as { id?: unknown; name?: unknown }).id ?? (item as { name?: unknown }).name ?? '');
      if (!id) continue;
      const parsed = parseAnswer(id, item);
      if (parsed) out[id] = parsed;
    }
    return out;
  }
  if (answersRaw && typeof answersRaw === 'object') {
    for (const [id, value] of Object.entries(answersRaw as Record<string, unknown>)) {
      const parsed = parseAnswer(id, value);
      if (parsed) out[id] = parsed;
    }
  }
  return out;
}

function composeSignal(external: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  clear: () => void;
} {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onExternal = () => ctrl.abort();
  if (external) {
    if (external.aborted) ctrl.abort();
    else external.addEventListener('abort', onExternal, { once: true });
  }
  return {
    signal: ctrl.signal,
    clear: () => {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onExternal);
    },
  };
}

async function postDecisions(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ ok: true; payload: unknown } | { ok: false; status: number }> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal,
    cache: 'no-store',
  });
  if (!res.ok) return { ok: false, status: res.status };
  const payload = await res.json().catch(() => null);
  return { ok: true, payload };
}

async function callModel(
  model: string,
  req: DecisionRequest,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<Record<string, DecisionAnswer> | null> {
  const url = `${nvidiaDecisionBaseUrl()}/v1/decisions`;
  const first = await postDecisions(url, apiKey, decisionsV2Body(model, req), fetchImpl, signal);
  if (first.ok) {
    const answers = parseAnswers(first.payload);
    if (Object.keys(answers).length > 0) return answers;
  } else if (first.status !== 400 && first.status !== 422) {
    return null;
  }

  const second = await postDecisions(url, apiKey, systemOneBody(model, req), fetchImpl, signal);
  if (!second.ok) return null;
  const answers = parseAnswers(second.payload);
  return Object.keys(answers).length > 0 ? answers : null;
}

/**
 * Prefer the model's reported confidence. A label-only answer with no
 * probabilities is treated as uncertain unless the API sent confidence,
 * so a bare choice cannot skip the minConfidence heuristic gate.
 */
export function decisionConfidence(
  answer: Pick<DecisionAnswer, 'confidence' | 'probabilities' | 'choice'> | undefined,
  scoredConfidence: number,
): number {
  const reported = answer?.confidence;
  if (typeof reported === 'number' && Number.isFinite(reported)) {
    return Math.max(0, Math.min(1, reported));
  }
  if (answer?.probabilities && Object.keys(answer.probabilities).length > 0) {
    return scoredConfidence;
  }
  return 0;
}

function firstChoiceQuestion<T extends string>(
  questions: Array<DecisionQuestion<T>>,
): ChoiceQuestion<T> | null {
  for (const question of questions) {
    if (question.type === 'choice') return question;
  }
  return null;
}

function heuristicResult<T extends string>(
  questions: Array<DecisionQuestion<T>>,
  fallbackChoice: T | null,
): DecisionResult<T> {
  const choiceQ = firstChoiceQuestion(questions);
  const scores: Record<string, number> = {};
  if (choiceQ && fallbackChoice) {
    for (const option of choiceQ.options) {
      scores[option.name] = option.name === fallbackChoice ? 1 : 0;
    }
  }
  return {
    source: 'heuristic',
    model: null,
    answers: {},
    choice: fallbackChoice,
    scores,
    confidence: fallbackChoice ? 1 : 0,
  };
}

/**
 * Route a typed decision request through the NVIDIA decision-model
 * cascade, then the provided heuristic choice when the API is unavailable
 * or the winning score is below `minConfidence`.
 */
export async function routeDecision<T extends string>(
  req: DecisionRequest<T>,
  heuristicChoice: T | null = null,
): Promise<DecisionResult<T>> {
  const minConfidence = req.minConfidence ?? DEFAULT_DECISION_MIN_CONFIDENCE;
  const timeoutMs = req.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  const fetchImpl = req.fetchImpl ?? fetch;
  const apiKey = readNvidiaDecisionKey();
  const choiceQ = firstChoiceQuestion(req.questions);

  if (!apiKey) {
    return heuristicResult(req.questions, heuristicChoice);
  }

  const composed = composeSignal(req.signal, timeoutMs);
  try {
    for (const model of nvidiaDecisionModelChain()) {
      try {
        const answers = await callModel(model, req, apiKey, fetchImpl, composed.signal);
        if (!answers) continue;
        if (!choiceQ) {
          return {
            source: 'model',
            model,
            answers,
            choice: null,
            scores: {},
            confidence: 0,
          };
        }
        const answer = answers[choiceQ.id];
        const optionNames = choiceQ.options.map((option) => option.name);
        const scored = scoreChoice(optionNames, answer?.probabilities, answer?.choice ?? null);
        const confidence = decisionConfidence(answer, scored.confidence);
        if (confidence < minConfidence) {
          return heuristicResult(req.questions, heuristicChoice);
        }
        return {
          source: 'model',
          model,
          answers,
          choice: scored.choice,
          scores: scored.scores,
          confidence,
        };
      } catch {
        if (composed.signal.aborted) break;
      }
    }
  } finally {
    composed.clear();
  }

  return heuristicResult(req.questions, heuristicChoice);
}

function asLabsScores(
  scores: Record<string, number>,
  decision: LabsAutopilotRetryDecision,
): Record<LabsAutopilotRetryDecision, number> {
  return {
    retry: scores.retry ?? (decision === 'retry' ? 1 : 0),
    'terminal-fail': scores['terminal-fail'] ?? (decision === 'terminal-fail' ? 1 : 0),
  };
}

function asBridgeScores(
  scores: Record<string, number>,
  decision: BridgeTriageDecision,
): Record<BridgeTriageDecision, number> {
  return {
    wait: scores.wait ?? (decision === 'wait' ? 1 : 0),
    'self-relay': scores['self-relay'] ?? (decision === 'self-relay' ? 1 : 0),
    'alert-ops': scores['alert-ops'] ?? (decision === 'alert-ops' ? 1 : 0),
  };
}

function overlayLabsDecision(
  modelDecision: LabsAutopilotRetryDecision,
  input: LabsAutopilotRetryInput,
): LabsAutopilotRetryDecision {
  if (attemptsExhausted(input)) return 'terminal-fail';
  const status = resolvedStatus(input);
  if (status !== null) {
    if (TRANSIENT_STATUSES.has(status) || (status >= 500 && status < 600)) return 'retry';
    if (TERMINAL_STATUSES.has(status) || (status >= 400 && status < 500)) return 'terminal-fail';
  }
  return modelDecision;
}

/**
 * Classify a Labs Autopilot failure as retry vs terminal-fail.
 * Uses the decision-model cascade when a key is present; hard HTTP
 * signals (429/5xx vs 404/invalid input) still win after the model.
 */
export async function classifyLabsAutopilotRetry(
  input: LabsAutopilotRetryInput,
  opts: DecisionRouterOptions = {},
): Promise<LabsAutopilotRetryResult> {
  const heuristic = heuristicLabsAutopilotRetry(input);
  const routed = await routeDecision<LabsAutopilotRetryDecision>(
    {
      state: labsState(input),
      questions: [LABS_QUESTION],
      timeoutMs: opts.timeoutMs,
      minConfidence: opts.minConfidence,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
    heuristic,
  );
  const decision = overlayLabsDecision(routed.choice ?? heuristic, input);
  const source: DecisionSource = decision === routed.choice ? routed.source : 'heuristic';
  return {
    decision,
    source,
    model: source === 'model' ? routed.model : null,
    confidence: source === 'model' ? routed.confidence : 1,
    scores: asLabsScores(source === 'model' ? routed.scores : {}, decision),
  };
}

function overlayBridgeDecision(
  modelDecision: BridgeTriageDecision,
  input: BridgeStuckTransferInput,
): BridgeTriageDecision {
  if (input.delivered === true || input.state === 'delivered' || input.state === 'pending') {
    return 'wait';
  }
  const age = input.ageSeconds;
  if (input.state !== 'unknown' && age !== null && age < BRIDGE_WAIT_SECONDS) {
    return 'wait';
  }
  return modelDecision;
}

/**
 * Triage a bridge transfer as wait / self-relay / alert-ops from age and
 * delivery status. Uses the decision-model cascade when a key is present;
 * delivered, pending, and in-window transfers still resolve to wait.
 */
export async function triageBridgeStuckTransfer(
  input: BridgeStuckTransferInput,
  opts: DecisionRouterOptions = {},
): Promise<BridgeStuckTransferResult> {
  const heuristic = heuristicBridgeStuckTransfer(input);
  const routed = await routeDecision<BridgeTriageDecision>(
    {
      state: bridgeState(input),
      questions: [BRIDGE_QUESTION],
      timeoutMs: opts.timeoutMs,
      minConfidence: opts.minConfidence,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
    heuristic,
  );
  const decision = overlayBridgeDecision(routed.choice ?? heuristic, input);
  const source: DecisionSource = decision === routed.choice ? routed.source : 'heuristic';
  return {
    decision,
    source,
    model: source === 'model' ? routed.model : null,
    confidence: source === 'model' ? routed.confidence : 1,
    scores: asBridgeScores(source === 'model' ? routed.scores : {}, decision),
  };
}
