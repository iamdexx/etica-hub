/**
 * Worker LLM proxy: forwards Nvidia chat requests from the GH Actions
 * worker through Vercel, where Nvidia's API is reachable.
 *
 * POST /api/labs/llm
 *   headers: { x-labs-worker-token: <LABS_AUTOPILOT_TOKEN> }
 *   body: { messages, model?, temperature?, max_tokens?, jsonMode?, timeoutMs? }
 *   returns: { ok: true, content, model, attempts } | { ok: false, error, status? }
 *
 * The worker paces its own calls (1.5s gap = 40 RPM) before hitting this.
 */

import { NextRequest } from 'next/server';

import { nvidiaChat, hasNvidiaKey, nvidiaModelPrimary } from '@/lib/labs/nvidia';
import { runNemoGuardrails } from '@/lib/labs/moderation';
import { requireWorkerAuth } from '@/lib/labs/worker-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Vercel Pro plan ceiling. Nemotron 550B emits ~12 tokens/s, so a full
// research-plan completion can take 60-120s; the old 60s cap guaranteed a
// timeout on every plan call. 300s gives 550B room to finish.
export const maxDuration = 300;

interface LLMRequestBody {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  model?: string;
  temperature?: number;
  max_tokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

function jsonError(error: string, status: number, extra?: Record<string, unknown>): Response {
  return Response.json({ ok: false, error, status, ...extra }, { status });
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    return await handleLlmPost(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(message || 'LLM proxy crashed', 502);
  }
}

async function handleLlmPost(req: NextRequest): Promise<Response> {
  const auth = requireWorkerAuth(req);
  if (!auth.ok) return Response.json(auth.body, { status: auth.status });

  if (!hasNvidiaKey()) {
    return Response.json({ ok: false, error: 'No NVIDIA_API_KEY configured' }, { status: 500 });
  }

  let body: LLMRequestBody;
  try {
    body = (await req.json()) as LLMRequestBody;
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return Response.json({ ok: false, error: 'messages array required' }, { status: 400 });
  }

  const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  if (lastUser) {
    const promptRails = await runNemoGuardrails(lastUser);
    if (!promptRails.allowed) {
      return Response.json(
        { ok: false, error: 'Prompt failed Labs safety checks', reason: promptRails.blockReason },
        { status: 422 },
      );
    }
  }

  const model = body.model || nvidiaModelPrimary();
  // Keep a little headroom below the 300s function wall so we return a
  // clean JSON error instead of being hard-killed mid-request.
  const timeoutMs = Math.min(body.timeoutMs ?? 120_000, 285_000);

  try {
    const result = await nvidiaChat({
      models: [model],
      messages: body.messages,
      temperature: body.temperature ?? 0.4,
      max_tokens: body.max_tokens ?? 800,
      jsonMode: body.jsonMode ?? false,
      timeoutMs,
      // Retries are owned by the rate-limited worker layer; doing a single
      // attempt here avoids multiplicative retry amplification (worker
      // retries × server retries) against the 40 RPM Nvidia budget.
      maxRetriesPerKey: 1,
    });

    const outputRails = await runNemoGuardrails(lastUser || 'labs-llm-output', {
      response: result.content,
    });
    if (!outputRails.allowed) {
      return Response.json(
        { ok: false, error: 'Model output failed Labs safety checks', reason: outputRails.blockReason },
        { status: 422 },
      );
    }

    return Response.json({
      ok: true,
      content: result.content,
      model: result.model,
      attempts: result.attempts,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const underlying = (err as { status?: number }).status ?? 0;
    // Surface the real Nvidia status in the body AND mirror it as the HTTP
    // status (clamped to a valid 4xx/5xx) so the worker can distinguish
    // non-retryable 400/401 from retryable 429/5xx instead of always seeing 502.
    const httpStatus = underlying >= 400 && underlying <= 599 ? underlying : 502;
    return Response.json({ ok: false, error: message, status: underlying || httpStatus }, { status: httpStatus });
  }
}
