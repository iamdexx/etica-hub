/**
 * ProteinMPNN sequence-design engine via NVIDIA BioNeMo NIM.
 *
 * Hosted invoke (build.nvidia.com/ipd/proteinmpnn):
 *   POST https://health.api.nvidia.com/v1/biology/ipd/proteinmpnn/predict
 *
 * Takes a backbone PDB and returns designed amino-acid sequences.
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

export const PROTEINMPNN_INVOKE_URL =
  'https://health.api.nvidia.com/v1/biology/ipd/proteinmpnn/predict';

function extractAtomLines(pdb: string): string {
  return pdb
    .split('\n')
    .filter((line) => line.startsWith('ATOM') || line.startsWith('TER') || line.startsWith('END'))
    .join('\n');
}

function parseMfasta(mfasta: string): string[] {
  const sequences: string[] = [];
  for (const entry of mfasta.split('>').filter(Boolean)) {
    const lines = entry.trim().split('\n');
    const sequence = lines.slice(1).join('').replace(/\s+/g, '').toUpperCase();
    if (sequence.length >= 5) sequences.push(sequence);
  }
  return sequences;
}

export function createProteinMpnnEngine(): LabsEngine {
  const descriptor: LabsEngineDescriptor = {
    id: 'proteinmpnn',
    label: 'ProteinMPNN (NVIDIA NIM)',
    model: 'ipd/proteinmpnn',
    provenance: 'Institute for Protein Design ProteinMPNN hosted on NVIDIA BioNeMo NIM (open weights: MIT)',
    description:
      'Inverse folding: design amino-acid sequences for a given backbone. Prototype NVIDIA hosted NIM.',
    isConfigured: hasNvidiaBiologyKey(),
    requiredEnv: NVIDIA_BIOLOGY_REQUIRED_ENV,
    tasks: ['design'],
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
        return { ok: false, engine: 'proteinmpnn', error: nvidiaBiologyUnavailableReason() };
      }

      const body =
        request.payload ??
        (() => {
          const pdb = request.pdb ? extractAtomLines(request.pdb) : '';
          if (!pdb || pdb.length < 50) return null;
          const next: Record<string, unknown> = {
            input_pdb: pdb,
            ca_only: false,
            use_soluble_model: true,
            sampling_temp: [request.samplingTemp ?? 0.1],
            num_seq_per_target: request.numSequences ?? 4,
          };
          if (request.chains?.length) next.input_pdb_chains = request.chains;
          return next;
        })();

      if (!body) {
        return { ok: false, engine: 'proteinmpnn', error: 'ProteinMPNN requires a backbone PDB' };
      }

      const nim = await invokeNvidiaBiologyNim(PROTEINMPNN_INVOKE_URL, body, { timeoutMs: 120_000 });
      if (!nim.ok) return { ok: false, engine: 'proteinmpnn', error: nim.error };

      const record = asRecord(nim.payload);
      const mfasta = typeof record?.mfasta === 'string' ? record.mfasta : '';
      const sequences = mfasta
        ? parseMfasta(mfasta)
        : Array.isArray(record?.sequences)
          ? record.sequences.filter((s): s is string => typeof s === 'string')
          : [];
      if (sequences.length === 0) {
        return { ok: false, engine: 'proteinmpnn', error: 'ProteinMPNN produced no sequences' };
      }
      return {
        ok: true,
        engine: 'proteinmpnn',
        task: 'design',
        sequences,
        sequence: sequences[0],
        raw: nim.payload,
      };
    },
  };
}
