import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL,
  DEFAULT_NVIDIA_DECISION_MODEL,
  classifyLabsAutopilotRetry,
  decisionConfidence,
  heuristicBridgeStuckTransfer,
  heuristicLabsAutopilotRetry,
  nvidiaDecisionFallbackModel,
  nvidiaDecisionModel,
  nvidiaDecisionModelChain,
  routeDecision,
  scoreChoice,
  triageBridgeStuckTransfer,
} from '@/lib/ai/decision-router';

const ORIGINAL_ENV = { ...process.env };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function choiceAnswer(
  id: string,
  choice: string,
  probabilities: Record<string, number>,
): Record<string, unknown> {
  return {
    model: DEFAULT_NVIDIA_DECISION_MODEL,
    answers: {
      [id]: {
        type: 'choice',
        choice,
        probabilities,
        confidence: Math.max(...Object.values(probabilities)),
      },
    },
    usage: { input_tokens: 12, output_tokens: 1 },
  };
}

describe('decision router scoring', () => {
  it('picks the highest-probability option and normalises confidence', () => {
    const scored = scoreChoice(
      ['retry', 'terminal-fail'] as const,
      { retry: 0.2, 'terminal-fail': 0.8 },
    );
    expect(scored.choice).toBe('terminal-fail');
    expect(scored.scores.retry).toBe(0.2);
    expect(scored.scores['terminal-fail']).toBe(0.8);
    expect(scored.confidence).toBeCloseTo(0.8);
  });

  it('breaks ties by input order and treats a bare selected label as a win', () => {
    expect(scoreChoice(['wait', 'self-relay', 'alert-ops'] as const, { wait: 0.4, 'self-relay': 0.4 }).choice).toBe(
      'wait',
    );
    expect(scoreChoice(['retry', 'terminal-fail'] as const, undefined, 'retry').choice).toBe('retry');
  });
});

describe('decision router env and missing key', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_API_KEYS;
    delete process.env.NVIDIA_DECISION_MODEL;
    delete process.env.NVIDIA_DECISION_FALLBACK_MODEL;
    delete process.env.NVIDIA_DECISION_BASE_URL;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('defaults to the Nemotron decision primary and pplx-decider fallback', () => {
    expect(nvidiaDecisionModel()).toBe(DEFAULT_NVIDIA_DECISION_MODEL);
    expect(nvidiaDecisionFallbackModel()).toBe(DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL);
    expect(nvidiaDecisionModelChain()).toEqual([
      'nvidia/nemotron-3.5-decision-8b',
      'perplexity-ai/pplx-decider-v1.3',
    ]);
  });

  it('lets NVIDIA_DECISION_MODEL and NVIDIA_DECISION_FALLBACK_MODEL override the defaults', () => {
    process.env.NVIDIA_DECISION_MODEL = ' custom/decision-primary ';
    process.env.NVIDIA_DECISION_FALLBACK_MODEL = 'custom/decision-fallback';
    expect(nvidiaDecisionModel()).toBe('custom/decision-primary');
    expect(nvidiaDecisionFallbackModel()).toBe('custom/decision-fallback');
    expect(nvidiaDecisionModelChain()).toEqual(['custom/decision-primary', 'custom/decision-fallback']);
  });

  it('does not call the API when NVIDIA_API_KEY is missing', async () => {
    const fetchImpl = vi.fn();
    const result = await classifyLabsAutopilotRetry(
      { status: 429, error: 'rate limited' },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.source).toBe('heuristic');
    expect(result.model).toBeNull();
    expect(result.decision).toBe('retry');
  });

  it('uses the heuristic for bridge triage when the key is missing', async () => {
    const fetchImpl = vi.fn();
    const result = await triageBridgeStuckTransfer(
      { state: 'stuck', ageSeconds: 20 * 60, delivered: false },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.source).toBe('heuristic');
    expect(result.decision).toBe('self-relay');
  });
});

describe('decision router API cascade and fallback', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.NVIDIA_API_KEYS;
    delete process.env.NVIDIA_DECISION_MODEL;
    delete process.env.NVIDIA_DECISION_FALLBACK_MODEL;
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('posts /v1/decisions and scores the primary model answer', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe('https://integrate.api.nvidia.com/v1/decisions');
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; input?: unknown };
      expect(body.model).toBe(DEFAULT_NVIDIA_DECISION_MODEL);
      expect(body.input).toBeTruthy();
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer test-nvidia-key');
      return jsonResponse(
        choiceAnswer('team', 'operations', { billing: 0.1, operations: 0.9 }),
      );
    });

    const result = await routeDecision(
      {
        state: 'The service is down.',
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team should handle this?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
      'billing',
    );

    expect(result.source).toBe('model');
    expect(result.model).toBe(DEFAULT_NVIDIA_DECISION_MODEL);
    expect(result.choice).toBe('operations');
    expect(result.confidence).toBeCloseTo(0.9);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries /v1/decisions with the System One body after HTTP 400', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { state?: string; input?: unknown };
      if (body.input) return new Response('bad shape', { status: 400 });
      expect(typeof body.state).toBe('string');
      return jsonResponse(choiceAnswer('team', 'billing', { billing: 0.85, operations: 0.15 }));
    });

    const result = await routeDecision(
      {
        state: 'Invoice mismatch',
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
      'operations',
    );

    expect(result.choice).toBe('billing');
    expect(result.source).toBe('model');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('tries the fallback model when the primary returns 404', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (body.model === DEFAULT_NVIDIA_DECISION_MODEL) {
        return new Response('missing', { status: 404 });
      }
      expect(body.model).toBe(DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL);
      return jsonResponse({
        model: DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL,
        answers: {
          team: { type: 'choice', choice: 'operations', probabilities: { billing: 0.05, operations: 0.95 } },
        },
      });
    });

    const result = await routeDecision(
      {
        state: 'outage',
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
      'billing',
    );

    expect(result.model).toBe(DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL);
    expect(result.choice).toBe('operations');
    const models = fetchImpl.mock.calls.map((call) => {
      const init = call[1] as RequestInit;
      return (JSON.parse(String(init.body)) as { model: string }).model;
    });
    expect(models[0]).toBe(DEFAULT_NVIDIA_DECISION_MODEL);
    expect(models.at(-1)).toBe(DEFAULT_NVIDIA_DECISION_FALLBACK_MODEL);
  });

  it('falls back to the heuristic when the API errors', async () => {
    const fetchImpl = vi.fn(async () => new Response('upstream', { status: 503 }));
    const result = await routeDecision(
      {
        state: 'outage',
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
      'operations',
    );
    expect(result.source).toBe('heuristic');
    expect(result.choice).toBe('operations');
    expect(result.model).toBeNull();
  });

  it('honours explicit model confidence and treats a label-only answer as uncertain', async () => {
    expect(decisionConfidence({ choice: 'billing', confidence: 0.2 }, 1)).toBe(0.2);
    expect(decisionConfidence({ choice: 'billing' }, 1)).toBe(0);
    expect(decisionConfidence({ choice: 'billing', probabilities: { billing: 0.9, operations: 0.1 } }, 0.9)).toBe(0.9);

    const lowConfidence = vi.fn(async () =>
      jsonResponse({
        model: DEFAULT_NVIDIA_DECISION_MODEL,
        answers: { team: { type: 'choice', choice: 'billing', confidence: 0.2 } },
      }),
    );
    const low = await routeDecision(
      {
        state: 'unclear',
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: lowConfidence as unknown as typeof fetch,
      },
      'operations',
    );
    expect(low.source).toBe('heuristic');
    expect(low.choice).toBe('operations');

    const labelOnly = vi.fn(async () =>
      jsonResponse({
        model: DEFAULT_NVIDIA_DECISION_MODEL,
        answers: { team: { type: 'choice', choice: 'billing' } },
      }),
    );
    const bare = await routeDecision(
      {
        state: 'unclear',
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: labelOnly as unknown as typeof fetch,
      },
      'operations',
    );
    expect(bare.source).toBe('heuristic');
    expect(bare.choice).toBe('operations');
  });

  it('falls back to the heuristic when the winning score is below the confidence floor', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(choiceAnswer('team', 'billing', { billing: 0.51, operations: 0.49 })),
    );
    const result = await routeDecision(
      {
        state: 'unclear',
        minConfidence: 0.7,
        questions: [
          {
            id: 'team',
            type: 'choice',
            question: 'Which team?',
            options: [
              { name: 'billing', description: 'Payments' },
              { name: 'operations', description: 'Outages' },
            ],
          },
        ],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
      'operations',
    );
    expect(result.source).toBe('heuristic');
    expect(result.choice).toBe('operations');
  });
});

describe('Labs Autopilot retry heuristic', () => {
  it('retries transient 429/5xx and timeout failures', () => {
    expect(heuristicLabsAutopilotRetry({ status: 429 })).toBe('retry');
    expect(heuristicLabsAutopilotRetry({ status: 503 })).toBe('retry');
    expect(heuristicLabsAutopilotRetry({ error: 'Nvidia LLM request timed out' })).toBe('retry');
    expect(heuristicLabsAutopilotRetry({ error: 'upstream 502 from planner' })).toBe('retry');
  });

  it('terminal-fails permanent invalid input, 404, and exhausted attempts', () => {
    expect(heuristicLabsAutopilotRetry({ status: 404 })).toBe('terminal-fail');
    expect(heuristicLabsAutopilotRetry({ status: 400, error: 'invalid sequence' })).toBe('terminal-fail');
    expect(heuristicLabsAutopilotRetry({ error: 'Function not found for account' })).toBe('terminal-fail');
    expect(heuristicLabsAutopilotRetry({ status: 503, attempt: 3, maxAttempts: 3 })).toBe('terminal-fail');
  });
});

describe('Labs Autopilot retry helper with a decision model', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.NVIDIA_API_KEYS;
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('lets a confident model classify an ambiguous error, then clamps hard HTTP signals', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        choiceAnswer('labs_retry', 'terminal-fail', { retry: 0.1, 'terminal-fail': 0.9 }),
      ),
    );

    const ambiguous = await classifyLabsAutopilotRetry(
      { error: 'planner produced an empty candidate list' },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(ambiguous.source).toBe('model');
    expect(ambiguous.decision).toBe('terminal-fail');

    const rateLimited = await classifyLabsAutopilotRetry(
      { status: 429, error: 'rate limited' },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(rateLimited.decision).toBe('retry');
    expect(rateLimited.source).toBe('heuristic');
  });
});

describe('bridge stuck-transfer heuristic', () => {
  it('waits while pending or still inside the 15 minute window', () => {
    expect(heuristicBridgeStuckTransfer({ state: 'delivered', ageSeconds: 10_000, delivered: true })).toBe(
      'wait',
    );
    expect(heuristicBridgeStuckTransfer({ state: 'pending', ageSeconds: 60, delivered: false })).toBe('wait');
    expect(heuristicBridgeStuckTransfer({ state: 'stuck', ageSeconds: 60, delivered: false })).toBe('wait');
  });

  it('asks for self-relay after the delay threshold and alert-ops when stale', () => {
    expect(heuristicBridgeStuckTransfer({ state: 'stuck', ageSeconds: 20 * 60, delivered: false })).toBe(
      'self-relay',
    );
    expect(heuristicBridgeStuckTransfer({ state: 'stuck', ageSeconds: 3 * 60 * 60, delivered: false })).toBe(
      'alert-ops',
    );
    expect(heuristicBridgeStuckTransfer({ state: 'unknown', ageSeconds: 3 * 60 * 60, delivered: null })).toBe(
      'alert-ops',
    );
  });
});

describe('bridge triage helper with a decision model', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.NVIDIA_API_KEYS;
    process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('uses a confident model answer for a stuck transfer and still waits when delivered', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        choiceAnswer('bridge_triage', 'alert-ops', {
          wait: 0.05,
          'self-relay': 0.1,
          'alert-ops': 0.85,
        }),
      ),
    );

    const stuck = await triageBridgeStuckTransfer(
      { state: 'stuck', ageSeconds: 25 * 60, delivered: false, direction: 'ethereum-to-etica' },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(stuck.source).toBe('model');
    expect(stuck.decision).toBe('alert-ops');

    const delivered = await triageBridgeStuckTransfer(
      { state: 'delivered', ageSeconds: 25 * 60, delivered: true },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(delivered.decision).toBe('wait');
  });
});
