/**
 * RFD4-Proteina generative protein design via NVIDIA BioNeMo NIM.
 *
 * Hosted invoke (build.nvidia.com/ipd/rfd4-proteina):
 *   POST https://health.api.nvidia.com/v1/biology/ipd/rfd4-proteina/generative
 *
 * Tasks: generation, motif_scaffolding, enzyme_design, small_molecule_binder,
 * antibody_design, partial_diffusion, inverse_folding.
 *
 * De novo monomers follow the public Example 1 request: an annotated
 * poly-glycine mmCIF whose residue count sets the design length. Callers
 * with a real target should pass a full NIM `payload`.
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

export const RFD4_INVOKE_URL =
  'https://health.api.nvidia.com/v1/biology/ipd/rfd4-proteina/generative';

const RFD4_TASKS = new Set([
  'generation',
  'motif_scaffolding',
  'enzyme_design',
  'small_molecule_binder',
  'antibody_design',
  'partial_diffusion',
  'inverse_folding',
]);

/** Placeholder backbone from the public RFD4-Proteina "generation from noise" example. */
export function buildUnconditionalMonomerCif(length: number): string {
  const residues = Math.min(1024, Math.max(8, Math.round(length)));
  const lines = [
    'data_structure',
    '#',
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.type_symbol',
    '_atom_site.label_atom_id',
    '_atom_site.label_alt_id',
    '_atom_site.label_comp_id',
    '_atom_site.label_asym_id',
    '_atom_site.label_entity_id',
    '_atom_site.label_seq_id',
    '_atom_site.pdbx_PDB_ins_code',
    '_atom_site.auth_seq_id',
    '_atom_site.auth_comp_id',
    '_atom_site.auth_asym_id',
    '_atom_site.auth_atom_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.pdbx_PDB_model_num',
    '_atom_site.id',
  ];
  let atomId = 1;
  for (let i = 1; i <= residues; i += 1) {
    const x = (i - 1) * 3.8;
    const atoms: Array<[string, string, number]> = [
      ['N', 'N', x],
      ['C', 'CA', x + 1.5],
      ['C', 'C', x + 3.0],
      ['O', 'O', x + 3.6],
    ];
    for (const [symbol, name, cx] of atoms) {
      lines.push(
        `ATOM ${symbol} ${name} . GLY A 1 ${i} . ${i} GLY A ${name} ${cx.toFixed(1)} 0.0 0.0 1 ${atomId}`,
      );
      atomId += 1;
    }
  }
  lines.push('#');
  return `${lines.join('\n')}\n`;
}

function defaultPayload(request: EngineInvokeRequest): Record<string, unknown> {
  const length = request.length ?? request.sequence?.length ?? 80;
  const task =
    typeof request.payload?.task === 'string' && RFD4_TASKS.has(request.payload.task)
      ? request.payload.task
      : 'generation';
  return {
    task,
    input: {
      format: 'annotated_cif',
      example_id: 'labs-monomer',
      file: {
        filename: 'monomer.cif',
        content: buildUnconditionalMonomerCif(length),
      },
    },
    sampling: {
      recycle_strategy: 'thinking_low',
      num_replicates: 1,
    },
    output: {
      structure_format: 'mmcif',
      include_sequence: true,
    },
  };
}

function extractDesign(payload: unknown): { sequence?: string; structure?: string } | null {
  const record = asRecord(payload);
  if (!record || !Array.isArray(record.designs) || record.designs.length === 0) return null;
  const first = record.designs[0];
  if (!first || typeof first !== 'object') return null;
  const design = first as Record<string, unknown>;
  const sequence = typeof design.sequence === 'string' ? design.sequence : undefined;
  let structure: string | undefined;
  if (design.structure && typeof design.structure === 'object') {
    const content = (design.structure as Record<string, unknown>).content;
    if (typeof content === 'string') structure = content;
  }
  if (!sequence && !structure) return null;
  return { sequence, structure };
}

export function createRfd4ProteinaEngine(): LabsEngine {
  const descriptor: LabsEngineDescriptor = {
    id: 'rfd4-proteina',
    label: 'RFD4-Proteina (NVIDIA NIM)',
    model: 'ipd/rfd4-proteina',
    provenance:
      'IPD / NVIDIA RFD4-Proteina hosted on NVIDIA BioNeMo NIM (open weights: BSD-3-Clause)',
    description:
      'Generative protein, enzyme, binder, and antibody design. Prototype NVIDIA hosted NIM.',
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
        return { ok: false, engine: 'rfd4-proteina', error: nvidiaBiologyUnavailableReason() };
      }

      const body = request.payload ?? defaultPayload(request);
      const nim = await invokeNvidiaBiologyNim(RFD4_INVOKE_URL, body, {
        timeoutMs: 180_000,
        pollBudgetMs: 120_000,
      });
      if (!nim.ok) return { ok: false, engine: 'rfd4-proteina', error: nim.error };

      const design = extractDesign(nim.payload);
      if (!design) {
        return { ok: false, engine: 'rfd4-proteina', error: 'RFD4-Proteina payload missing designs' };
      }
      return {
        ok: true,
        engine: 'rfd4-proteina',
        task: request.task === 'generate' ? 'generate' : 'design',
        sequence: design.sequence,
        pdb: design.structure,
        raw: nim.payload,
      };
    },
  };
}
