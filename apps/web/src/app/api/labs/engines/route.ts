import { NextRequest } from 'next/server';
import { invokeEngine, listEngines, listEnginesForTask, listLabsEngines } from '@/lib/labs/engines/registry';
import { selectEnginesForPlanner } from '@/lib/labs/engines/select';
import type { EngineInvokeRequest, EngineTask } from '@/lib/labs/engines/types';
import { isLabsEngineId } from '@/lib/labs/engines/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const TASKS = new Set<EngineTask>(['fold', 'design', 'dock', 'generate']);

/**
 * Engine catalog for the Labs UI and Autopilot planner.
 *
 * `engines` stays fold-capable so the existing folding selector keeps
 * working. `catalog` is the full model-agnostic registry, including
 * BioNeMo design / dock / generate backends. Pass `?prompt=` to get the
 * planner's selected subset; missing NVIDIA keys show up as unavailable
 * rather than failing the request.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const url = new URL(req.url);
  const taskParam = url.searchParams.get('task');
  const prompt = url.searchParams.get('prompt')?.trim() ?? '';
  const task = taskParam && TASKS.has(taskParam as EngineTask) ? (taskParam as EngineTask) : null;

  const catalog = task ? listEnginesForTask(task) : listLabsEngines();
  const body: Record<string, unknown> = {
    engines: listEngines(),
    catalog,
  };
  if (prompt) {
    body.selection = selectEnginesForPlanner(prompt);
  }
  return Response.json(body);
}

/** Invoke a registered backend. Unavailable engines fail soft with 503. */
export async function POST(req: NextRequest): Promise<Response> {
  let body: { engine?: unknown } & EngineInvokeRequest;
  try {
    body = (await req.json()) as { engine?: unknown } & EngineInvokeRequest;
  } catch {
    return Response.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }

  const engine = typeof body.engine === 'string' ? body.engine : '';
  if (!engine || !isLabsEngineId(engine)) {
    return Response.json({ error: 'A registered engine id is required.' }, { status: 400 });
  }

  const { engine: _ignored, ...request } = body;
  const result = await invokeEngine(engine, request);
  if (!result.ok) {
    const unavailable = /not set|not configured|unavailable/i.test(result.error);
    return Response.json(result, { status: unavailable ? 503 : 502 });
  }
  return Response.json(result);
}
