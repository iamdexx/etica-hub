/**
 * RFdiffusion backbone / binder generation via NVIDIA BioNeMo NIM.
 *
 * Hosted invoke (build.nvidia.com/ipd/rfdiffusion):
 *   POST https://health.api.nvidia.com/v1/biology/ipd/rfdiffusion/generate
 *
 * `contigs` is required by the NIM schema. Unconditional monomer design
 * can omit `input_pdb` and pass a length contig such as `60-80`.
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
import { looksLikePdb } from './types';

export const RFDIFFUSION_INVOKE_URL =
  'https://health.api.nvidia.com/v1/biology/ipd/rfdiffusion/generate';

function defaultContigs(request: EngineInvokeRequest): string {
  if (request.contigs?.trim()) return request.contigs.trim();
  const length = request.length && request.length > 0 ? Math.min(200, Math.max(20, request.length)) : 80;
  return `${length}-${length}`;
}

export function createRfdiffusionEngine(): LabsEngine {
  const descriptor: LabsEngineDescriptor = {
    id: 'rfdiffusion',
    label: 'RFdiffusion (NVIDIA NIM)',
    model: 'ipd/rfdiffusion',
    provenance: 'Institute for Protein Design RFdiffusion hosted on NVIDIA BioNeMo NIM',
    description:
      'Generative protein backbones and binder design. Prototype NVIDIA hosted NIM; pair with ProteinMPNN for sequences.',
    isConfigured: hasNvidiaBiologyKey(),
    requiredEnv: NVIDIA_BIOLOGY_REQUIRED_ENV,
    tasks: ['design', 'generate'],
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
        return { ok: false, engine: 'rfdiffusion', error: nvidiaBiologyUnavailableReason() };
      }

      const body =
        request.payload ??
        ({
          contigs: defaultContigs(request),
          diffusion_steps: 15,
          ...(request.pdb ? { input_pdb: request.pdb } : {}),
          ...(request.hotspotRes?.length ? { hotspot_res: request.hotspotRes } : {}),
        } satisfies Record<string, unknown>);

      const nim = await invokeNvidiaBiologyNim(RFDIFFUSION_INVOKE_URL, body, { timeoutMs: 180_000 });
      if (!nim.ok) return { ok: false, engine: 'rfdiffusion', error: nim.error };

      const record = asRecord(nim.payload);
      const pdb = typeof record?.output_pdb === 'string' ? record.output_pdb : '';
      if (!pdb || !looksLikePdb(pdb)) {
        return { ok: false, engine: 'rfdiffusion', error: 'RFdiffusion payload missing PDB' };
      }
      return {
        ok: true,
        engine: 'rfdiffusion',
        task: request.task === 'design' ? 'design' : 'generate',
        pdb,
        raw: nim.payload,
      };
    },
  };
}
