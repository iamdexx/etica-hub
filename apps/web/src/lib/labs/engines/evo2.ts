/**
 * Evo 2 genomic foundation model via NVIDIA BioNeMo NIM.
 *
 * Hosted generate path (build.nvidia.com/arc/evo2-40b):
 *   POST https://health.api.nvidia.com/v1/biology/arc/evo2-40b/generate
 *
 * evo2-40b is the better documented live generate endpoint. The hosted
 * evo2-7b generate catalog entry has been marked deprecated; 7b remains
 * available as a forward-pass NIM, which Labs does not need for DNA
 * continuation. Override with EVO2_NIM_URL only for a self-hosted NIM.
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

export const EVO2_INVOKE_URL = 'https://health.api.nvidia.com/v1/biology/arc/evo2-40b/generate';

const DNA_ALPHABET = /^[ACGTNacgtn]+$/;

function readInvokeUrl(): string {
  const override = process.env.EVO2_NIM_URL?.trim();
  return override || EVO2_INVOKE_URL;
}

export function createEvo2Engine(): LabsEngine {
  const descriptor: LabsEngineDescriptor = {
    id: 'evo2',
    label: 'Evo 2 40B (NVIDIA NIM)',
    model: 'arc/evo2-40b',
    provenance: 'Arc Institute Evo 2 40B hosted on NVIDIA BioNeMo NIM',
    description:
      'Genomic / DNA foundation model for sequence continuation. Prototype NVIDIA hosted NIM.',
    isConfigured: hasNvidiaBiologyKey(),
    requiredEnv: NVIDIA_BIOLOGY_REQUIRED_ENV,
    tasks: ['generate'],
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
        return { ok: false, engine: 'evo2', error: nvidiaBiologyUnavailableReason() };
      }

      const dna = (request.dna ?? request.sequence ?? '').replace(/\s+/g, '');
      const body =
        request.payload ??
        (DNA_ALPHABET.test(dna)
          ? {
              sequence: dna.toUpperCase(),
              num_tokens: request.numTokens ?? 32,
              temperature: 0.7,
              top_k: 3,
            }
          : null);

      if (!body) {
        return { ok: false, engine: 'evo2', error: 'Evo 2 requires a DNA sequence (ACGTN)' };
      }

      const nim = await invokeNvidiaBiologyNim(readInvokeUrl(), body, { timeoutMs: 120_000 });
      if (!nim.ok) return { ok: false, engine: 'evo2', error: nim.error };

      const record = asRecord(nim.payload);
      const generated = typeof record?.sequence === 'string' ? record.sequence : '';
      if (!generated) {
        return { ok: false, engine: 'evo2', error: 'Evo 2 payload missing sequence' };
      }
      return {
        ok: true,
        engine: 'evo2',
        task: 'generate',
        dna: generated,
        sequence: generated,
        raw: nim.payload,
      };
    },
  };
}
