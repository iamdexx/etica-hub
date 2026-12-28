/**
 * Labs engine registry + fold cascade orchestrator.
 *
 * The registry is model-agnostic: fold, design, docking, and generation
 * backends share `LabsEngine` (id, provenance, requiredEnv, health,
 * invoke). The fold cascade still tries fold-capable engines in order
 * until one returns a valid structure.
 *
 * Reliability layer:
 *   - Each fold call is wrapped by `runEngineWithRetry`, which retries
 *     transient failures up to 3 times with exponential backoff (0s, 5s,
 *     30s) and enforces a hard per-attempt timeout (90s).
 *   - Fold engines stay NVIDIA-ESMFold first; Boltz-2 is an additional
 *     NVIDIA BioNeMo fold/affinity backend beside Replicate Boltz-1.
 *
 * Commercial migration: keep NVIDIA hosted NIM for prototype/test. For
 * production paid Labs, self-host the open-weight models (Boltz-2 MIT,
 * Chai-1 Apache, RFD4-Proteina BSD, ProteinMPNN MIT, etc.) on Modal or
 * RunPod pay-per-second GPUs rather than relying on build.nvidia.com
 * free endpoints, which carry NVIDIA AI Enterprise production limits.
 */

import { createBoltzEngine } from './boltz';
import { createBoltz2Engine } from './boltz-2';
import { createChai1Engine } from './chai1';
import { createDiffDockEngine } from './diffdock';
import { createEsmAtlasEngine } from './esmatlas';
import { createEvo2Engine } from './evo2';
import { createHuggingFaceEsmFoldEngine } from './hf-esmfold';
import { createNvidiaEsmFoldEngine } from './nvidia-esmfold';
import { createProteinMpnnEngine } from './proteinmpnn';
import { createRfd4ProteinaEngine } from './rfd4-proteina';
import { createRfdiffusionEngine } from './rfdiffusion';
import type {
  EngineHealth,
  EngineInvokeRequest,
  EngineInvokeResult,
  EngineTask,
  FoldEngine,
  FoldEngineAttempt,
  FoldEngineDescriptor,
  FoldEngineId,
  FoldOutcome,
  LabsEngine,
  LabsEngineDescriptor,
  LabsEngineId,
} from './types';
import { isFoldEngineId, isLabsEngineId } from './types';

function asFoldLabsEngine(
  engine: FoldEngine,
  extras: { provenance: string; tasks?: LabsEngineDescriptor['tasks'] },
): LabsEngine & FoldEngine {
  const descriptor: LabsEngineDescriptor = {
    ...engine.descriptor,
    tasks: extras.tasks ?? ['fold'],
    provenance: extras.provenance,
  };
  return {
    descriptor,
    fold: (sequence) => engine.fold(sequence),
    async health(): Promise<EngineHealth> {
      if (!descriptor.isConfigured) {
        const env = descriptor.requiredEnv.join(', ') || 'configuration';
        return { ok: false, available: false, error: `not configured (set ${env})` };
      }
      return { ok: true, available: true };
    },
    async invoke(request: EngineInvokeRequest): Promise<EngineInvokeResult> {
      const sequence = request.sequence?.trim() ?? '';
      if (!sequence) {
        return { ok: false, engine: descriptor.id, error: 'fold invoke requires a sequence' };
      }
      const result = await engine.fold(sequence);
      if (!result.ok) return { ok: false, engine: descriptor.id, error: result.error };
      return {
        ok: true,
        engine: descriptor.id,
        task: 'fold',
        pdb: result.pdb,
        sequence,
      };
    },
  };
}

function foldCascade(): Array<LabsEngine & FoldEngine> {
  return [
    asFoldLabsEngine(createNvidiaEsmFoldEngine(), {
      provenance: 'facebook/esmfold_v1 hosted on NVIDIA NIM',
    }),
    asFoldLabsEngine(createHuggingFaceEsmFoldEngine(), {
      provenance: 'facebook/esmfold_v1 hosted on Hugging Face Inference',
    }),
    // Keyless floor: NVIDIA retired its ESMFold NIM function (404 "Not found
    // for account") and HF deprovisioned esmfold_v1, which left the cascade
    // with no reachable engine and every candidate unfolded.
    asFoldLabsEngine(createEsmAtlasEngine(), {
      provenance: 'Meta ESM Atlas public ESMFold endpoint',
    }),
    createBoltz2Engine(),
    asFoldLabsEngine(createChai1Engine(), {
      provenance: 'Chai Discovery Chai-1 via Replicate (open weights: Apache-2.0)',
    }),
    asFoldLabsEngine(createBoltzEngine(), {
      provenance: 'MIT CSAIL Boltz-1 via Replicate',
    }),
  ];
}

function designCatalog(): LabsEngine[] {
  return [
    createRfd4ProteinaEngine(),
    createProteinMpnnEngine(),
    createRfdiffusionEngine(),
    createEvo2Engine(),
    createDiffDockEngine(),
  ];
}

function allEngines(): LabsEngine[] {
  return [...foldCascade(), ...designCatalog()];
}

/** Max attempts per engine within a single cascade pass. */
const PER_ENGINE_MAX_ATTEMPTS = 3;
/** Per-attempt hard timeout. Engines wider than this are aborted. */
const PER_ATTEMPT_TIMEOUT_MS = 90_000;
/** Exponential backoff schedule between attempts (length === MAX-1). */
const BACKOFF_SCHEDULE_MS: readonly number[] = [0, 5_000, 30_000];

/** Fold-capable engines, in cascade order. Used by the Labs fold UI. */
export function listEngines(): FoldEngineDescriptor[] {
  return foldCascade().map((engine) => engine.descriptor);
}

/** Full planner catalog: fold + BioNeMo design / dock / generate backends. */
export function listLabsEngines(): LabsEngineDescriptor[] {
  return allEngines().map((engine) => engine.descriptor);
}

export function listEnginesForTask(task: EngineTask): LabsEngineDescriptor[] {
  return listLabsEngines().filter((engine) => engine.tasks.includes(task));
}

export function findEngine(id: FoldEngineId): FoldEngine | undefined {
  return foldCascade().find((engine) => engine.descriptor.id === id);
}

export function findLabsEngine(id: LabsEngineId): LabsEngine | undefined {
  return allEngines().find((engine) => engine.descriptor.id === id);
}

export async function healthCheckEngine(id: string): Promise<EngineHealth> {
  if (!isLabsEngineId(id)) return { ok: false, available: false, error: `unknown engine ${id}` };
  const engine = findLabsEngine(id);
  if (!engine) return { ok: false, available: false, error: `unknown engine ${id}` };
  try {
    return await engine.health();
  } catch (err) {
    return {
      ok: false,
      available: false,
      error: err instanceof Error ? err.message : 'health check failed',
    };
  }
}

export async function invokeEngine(
  id: string,
  request: EngineInvokeRequest,
): Promise<EngineInvokeResult> {
  if (!isLabsEngineId(id)) {
    return { ok: false, engine: id, error: `unknown engine ${id}` };
  }
  const engine = findLabsEngine(id);
  if (!engine) return { ok: false, engine: id, error: `unknown engine ${id}` };
  try {
    const health = await engine.health();
    if (!health.available) {
      return { ok: false, engine: id, error: health.error ?? 'engine unavailable' };
    }
    return await engine.invoke(request);
  } catch (err) {
    return {
      ok: false,
      engine: id,
      error: err instanceof Error ? err.message : 'invoke failed',
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type EngineCallResult = { ok: true; pdb: string } | { ok: false; error: string };

/**
 * Race an engine call against a hard timeout. Engines today do not accept
 * an AbortSignal — they manage their own internal polling loops — so we
 * bound them externally with Promise.race. A timed-out attempt is
 * reported as a failure but its in-flight network work continues until
 * the engine's own loop wraps up (harmless: NVIDIA polls a request ID,
 * HF holds a single fetch, both stop on completion).
 */
async function callWithTimeout(
  engine: FoldEngine,
  sequence: string,
  timeoutMs: number,
): Promise<EngineCallResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<EngineCallResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
  });
  try {
    return await Promise.race([engine.fold(sequence), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Failures we should never retry — clear signal the engine cannot serve us.
 * Anything else (5xx, timeouts, network blips, 429 throttles, "model is
 * loading" cold starts) is retried with backoff.
 */
function isPermanentFailure(error: string): boolean {
  return (
    /not set$/i.test(error) ||
    /not configured/i.test(error) ||
    /not currently serving/i.test(error) ||
    /not (supported|deployed)/i.test(error) ||
    // A retired/unavailable upstream function never recovers within a pass;
    // retrying it burns 35s of backoff per candidate before failing over.
    /\b(404|410)\b/.test(error) ||
    /not found for account/i.test(error)
  );
}

/**
 * Run a single engine with retries + per-attempt timeout. Returns the
 * final `EngineCallResult` and the cumulative wall-clock spent across
 * all attempts (used for tracing).
 */
async function runEngineWithRetry(
  engine: FoldEngine,
  sequence: string,
): Promise<{ result: EngineCallResult; durationMs: number; attempts: number }> {
  const startedAt = Date.now();
  let last: EngineCallResult = { ok: false, error: 'no attempts run' };

  for (let attempt = 0; attempt < PER_ENGINE_MAX_ATTEMPTS; attempt += 1) {
    const backoff = BACKOFF_SCHEDULE_MS[attempt] ?? 30_000;
    if (backoff > 0) await sleep(backoff);

    last = await callWithTimeout(engine, sequence, PER_ATTEMPT_TIMEOUT_MS);
    if (last.ok) {
      return { result: last, durationMs: Date.now() - startedAt, attempts: attempt + 1 };
    }
    if (isPermanentFailure(last.error)) {
      return { result: last, durationMs: Date.now() - startedAt, attempts: attempt + 1 };
    }
  }

  return {
    result: last,
    durationMs: Date.now() - startedAt,
    attempts: PER_ENGINE_MAX_ATTEMPTS,
  };
}

/**
 * Run the cascade. If `preferred` is supplied AND configured, that engine
 * is tried first (and exclusively, when `exclusive` is true). Otherwise the
 * default cascade order applies.
 *
 * Each engine is given up to 3 attempts with backoff before falling
 * through to the next engine in the cascade.
 */
export async function foldWithCascade(
  sequence: string,
  options: { preferred?: FoldEngineId; exclusive?: boolean } = {},
): Promise<FoldOutcome> {
  const attempts: FoldEngineAttempt[] = [];
  const { preferred, exclusive = false } = options;
  const cascade = foldCascade();

  const order: FoldEngine[] = (() => {
    if (!preferred) return [...cascade];
    const head = cascade.find((engine) => engine.descriptor.id === preferred);
    if (!head) return [...cascade];
    if (exclusive) return [head];
    const rest = cascade.filter((engine) => engine.descriptor.id !== preferred);
    return [head, ...rest];
  })();

  for (const engine of order) {
    if (!engine.descriptor.isConfigured) {
      attempts.push({
        engine: engine.descriptor.id,
        ok: false,
        error: `not configured (set ${engine.descriptor.requiredEnv.join(', ')})`,
        durationMs: 0,
      });
      continue;
    }

    const { result, durationMs } = await runEngineWithRetry(engine, sequence);

    if (result.ok) {
      attempts.push({ engine: engine.descriptor.id, ok: true, durationMs });
      return {
        ok: true,
        pdb: result.pdb,
        sequence,
        engine: engine.descriptor.id,
        attempts,
      };
    }

    attempts.push({
      engine: engine.descriptor.id,
      ok: false,
      error: result.error,
      durationMs,
    });
  }

  const configured = attempts.filter((a) => a.error && !a.error.startsWith('not configured'));
  const summary =
    configured.length === 0
      ? 'No folding engines are reachable.'
      : 'All configured folding engines failed. Please retry in a moment.';

  return { ok: false, error: summary, attempts };
}

export { isFoldEngineId, isLabsEngineId };
