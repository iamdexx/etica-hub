/**
 * Boltz-2 folding + affinity engine via NVIDIA BioNeMo NIM.
 *
 * Hosted invoke (build.nvidia.com/mit/boltz2):
 *   POST https://health.api.nvidia.com/v1/biology/mit/boltz2/predict
 *
 * Boltz-1 stays registered as `boltz` (Replicate). This backend is a
 * distinct engine id so the planner can prefer Boltz-2 for complexes
 * and ligand affinity without dropping the older host.
 *
 * Prototype / free-tier use only. Docs currently list the hosted
 * endpoint as download-first; missing keys or a retired function fail
 * soft and the fold cascade continues.
 */

import {
  hasNvidiaBiologyKey,
  invokeNvidiaBiologyNim,
  NVIDIA_BIOLOGY_REQUIRED_ENV,
  nvidiaBiologyUnavailableReason,
  asRecord,
} from './nvidia-nim';
import type {
  EngineInvokeRequest,
  EngineInvokeResult,
  FoldEngine,
  LabsEngine,
  LabsEngineDescriptor,
} from './types';
import { looksLikeStructure } from './types';

export const BOLTZ2_INVOKE_URL = 'https://health.api.nvidia.com/v1/biology/mit/boltz2/predict';

function extractStructure(payload: unknown): { structure: string; affinity?: unknown } | null {
  const record = asRecord(payload);
  if (!record) return null;
  if (Array.isArray(record.structures) && record.structures[0] && typeof record.structures[0] === 'object') {
    const first = record.structures[0] as Record<string, unknown>;
    if (typeof first.structure === 'string' && looksLikeStructure(first.structure)) {
      return { structure: first.structure, affinity: record.affinities };
    }
  }
  if (typeof record.pdb === 'string' && looksLikeStructure(record.pdb)) {
    return { structure: record.pdb, affinity: record.affinities };
  }
  if (typeof record.structure === 'string' && looksLikeStructure(record.structure)) {
    return { structure: record.structure, affinity: record.affinities };
  }
  return null;
}

function buildBody(request: EngineInvokeRequest): Record<string, unknown> | { error: string } {
  if (request.payload) return request.payload;
  const sequence = request.sequence?.trim().toUpperCase() ?? '';
  if (!sequence) return { error: 'Boltz-2 requires a protein sequence' };

  const body: Record<string, unknown> = {
    polymers: [
      {
        id: 'A',
        molecule_type: 'protein',
        sequence,
      },
    ],
    recycling_steps: 1,
    sampling_steps: 50,
    diffusion_samples: 1,
    output_format: 'pdb',
  };

  if (request.smiles) {
    body.ligands = [
      {
        smiles: request.smiles,
        id: 'L1',
        predict_affinity: true,
      },
    ];
  }

  return body;
}

export function createBoltz2Engine(): LabsEngine & FoldEngine {
  const configured = hasNvidiaBiologyKey();
  const descriptor: LabsEngineDescriptor = {
    id: 'boltz-2',
    label: 'Boltz-2 (NVIDIA NIM)',
    model: 'mit/boltz2',
    provenance: 'MIT Boltz-2 hosted on NVIDIA BioNeMo NIM (open weights: MIT)',
    description:
      'Complex structure prediction with optional ligand affinity. Prototype NVIDIA hosted NIM; self-host for commercial Labs.',
    isConfigured: configured,
    requiredEnv: NVIDIA_BIOLOGY_REQUIRED_ENV,
    tasks: ['fold'],
  };

  const engine: LabsEngine & FoldEngine = {
    descriptor,
    async health() {
      if (!hasNvidiaBiologyKey()) {
        return { ok: false, available: false, error: nvidiaBiologyUnavailableReason() };
      }
      return { ok: true, available: true };
    },
    async fold(sequence) {
      const result = await engine.invoke({ task: 'fold', sequence });
      if (result.ok && result.pdb) return { ok: true, pdb: result.pdb };
      return { ok: false, error: result.ok ? 'Boltz-2 payload missing structure' : result.error };
    },
    async invoke(request): Promise<EngineInvokeResult> {
      if (!hasNvidiaBiologyKey()) {
        return { ok: false, engine: 'boltz-2', error: nvidiaBiologyUnavailableReason() };
      }
      const body = buildBody(request);
      if ('error' in body && typeof body.error === 'string' && !('polymers' in body)) {
        return { ok: false, engine: 'boltz-2', error: body.error };
      }
      const nim = await invokeNvidiaBiologyNim(BOLTZ2_INVOKE_URL, body, {
        timeoutMs: 120_000,
        pollBudgetMs: 90_000,
      });
      if (!nim.ok) return { ok: false, engine: 'boltz-2', error: nim.error };
      const extracted = extractStructure(nim.payload);
      if (!extracted) {
        return { ok: false, engine: 'boltz-2', error: 'Boltz-2 payload missing structure' };
      }
      return {
        ok: true,
        engine: 'boltz-2',
        task: 'fold',
        pdb: extracted.structure,
        sequence: request.sequence,
        affinity: extracted.affinity,
        raw: nim.payload,
      };
    },
  };

  return engine;
}
