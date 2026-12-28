/**
 * DiffDock molecule–protein docking via NVIDIA BioNeMo NIM.
 *
 * Hosted invoke (build.nvidia.com/mit/diffdock prototype curl):
 *   POST https://health.api.nvidia.com/v1/biology/mit/diffdock
 *
 * The downloadable NIM container uses `/molecular-docking/diffdock/generate`;
 * the hosted catalog endpoint used by Labs is the `/v1/biology/mit/diffdock`
 * path already called by the Autopilot worker.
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
  LabsEngine,
  LabsEngineDescriptor,
} from './types';

export const DIFFDOCK_INVOKE_URL = 'https://health.api.nvidia.com/v1/biology/mit/diffdock';

function extractAtomLines(pdb: string): string {
  return pdb
    .split('\n')
    .filter((line) => line.startsWith('ATOM'))
    .join('\n');
}

export function createDiffDockEngine(): LabsEngine {
  const descriptor: LabsEngineDescriptor = {
    id: 'diffdock',
    label: 'DiffDock (NVIDIA NIM)',
    model: 'mit/diffdock',
    provenance: 'MIT DiffDock hosted on NVIDIA BioNeMo NIM',
    description:
      'Predicts molecule–protein docking poses. Prototype NVIDIA hosted NIM; needs a PDB and a ligand SDF/MOL2.',
    isConfigured: hasNvidiaBiologyKey(),
    requiredEnv: NVIDIA_BIOLOGY_REQUIRED_ENV,
    tasks: ['dock'],
  };

  return {
    descriptor,
    async health() {
      if (!hasNvidiaBiologyKey()) {
        return { ok: false, available: false, error: nvidiaBiologyUnavailableReason() };
      }
      return { ok: true, available: true };
    },
    async invoke(request: EngineInvokeRequest): Promise<EngineInvokeResult> {
      if (!hasNvidiaBiologyKey()) {
        return { ok: false, engine: 'diffdock', error: nvidiaBiologyUnavailableReason() };
      }

      const body =
        request.payload ??
        (() => {
          const protein = request.pdb ? extractAtomLines(request.pdb) : '';
          const ligand = request.ligand ?? '';
          if (!protein || protein.length < 50) return null;
          if (!ligand || ligand.length < 10) return null;
          return {
            protein,
            ligand,
            ligand_file_type: request.ligandFileType ?? 'sdf',
            num_poses: request.numPoses ?? 5,
            time_divisions: 20,
            steps: 18,
            save_trajectory: false,
            is_staged: false,
          };
        })();

      if (!body) {
        return { ok: false, engine: 'diffdock', error: 'DiffDock requires a protein PDB and a ligand' };
      }

      const nim = await invokeNvidiaBiologyNim(DIFFDOCK_INVOKE_URL, body, { timeoutMs: 180_000 });
      if (!nim.ok) return { ok: false, engine: 'diffdock', error: nim.error };

      const record = asRecord(nim.payload);
      if (record?.status === 'fail') {
        const details = typeof record.details === 'string' ? record.details : 'unknown';
        return { ok: false, engine: 'diffdock', error: `DiffDock failed: ${details}` };
      }
      const positions = Array.isArray(record?.ligand_positions)
        ? record.ligand_positions.filter((p): p is string => typeof p === 'string')
        : [];
      const confidences = Array.isArray(record?.position_confidence)
        ? record.position_confidence.map((c) => (typeof c === 'number' ? c : 0))
        : [];
      if (positions.length === 0) {
        return { ok: false, engine: 'diffdock', error: 'DiffDock returned no poses' };
      }
      const poses = positions
        .map((ligandSdf, i) => ({ ligandSdf, confidence: confidences[i] ?? 0 }))
        .sort((a, b) => b.confidence - a.confidence);
      return {
        ok: true,
        engine: 'diffdock',
        task: 'dock',
        poses,
        raw: nim.payload,
      };
    },
  };
}
