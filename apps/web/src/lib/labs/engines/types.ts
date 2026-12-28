/**
 * Shared types for the Labs engine registry.
 *
 * Fold engines take an amino-acid sequence and return a PDB string. The
 * registry also hosts design, docking, and generation backends so the
 * Autopilot planner can pick a model by task instead of assuming every
 * engine is a folder. The fold cascade still composes fold-capable
 * engines into an ordered failover list.
 */

export type FoldEngineId =
  | 'hf-esmfold'
  | 'nvidia-esmfold'
  | 'esmatlas'
  | 'chai-1'
  | 'boltz'
  | 'boltz-2';

export type BioNemoEngineId =
  | 'rfd4-proteina'
  | 'boltz-2'
  | 'proteinmpnn'
  | 'rfdiffusion'
  | 'evo2'
  | 'diffdock';

export type LabsEngineId = FoldEngineId | BioNemoEngineId;

export type EngineTask = 'fold' | 'design' | 'dock' | 'generate';

export type FoldEngineDescriptor = {
  /** Stable, URL-safe identifier used in API params and UI keys. */
  id: LabsEngineId;
  /** Short, human-readable name shown in the engine selector. */
  label: string;
  /** Underlying model family (used to inform users about provenance). */
  model: string;
  /** Free-form description shown as a tooltip / helper text. */
  description: string;
  /**
   * True when the engine has all credentials/config it needs to run.
   * Engines without `isConfigured` are skipped silently in the cascade
   * and rendered as "requires <ENV_VAR>" in the UI.
   */
  isConfigured: boolean;
  /**
   * Names of env vars that need to be set to enable this engine. Surfaced
   * in the UI when `isConfigured === false` so operators know what to add.
   */
  requiredEnv: readonly string[];
  /** Tasks this backend can serve. Fold-only engines default to `['fold']`. */
  tasks?: readonly EngineTask[];
  /** Human-readable model provenance (lab, license, host). */
  provenance?: string;
};

export type LabsEngineDescriptor = FoldEngineDescriptor & {
  tasks: readonly EngineTask[];
  provenance: string;
};

export type FoldEngineAttempt = {
  engine: LabsEngineId;
  ok: boolean;
  /** Brief failure reason — never leaks tokens or full upstream HTML. */
  error?: string;
  /** Total wall-clock spent on this engine, in milliseconds. */
  durationMs: number;
};

export type FoldSuccess = {
  ok: true;
  pdb: string;
  sequence: string;
  engine: LabsEngineId;
  /** Per-engine attempts captured along the cascade, including success. */
  attempts: FoldEngineAttempt[];
};

export type FoldFailure = {
  ok: false;
  /** User-facing summary; safe to surface in the UI. */
  error: string;
  /** Per-engine attempts captured along the cascade. */
  attempts: FoldEngineAttempt[];
};

export type FoldOutcome = FoldSuccess | FoldFailure;

export type EngineHealth = {
  ok: boolean;
  available: boolean;
  error?: string;
};

export type EngineInvokeRequest = {
  task?: EngineTask;
  sequence?: string;
  pdb?: string;
  ligand?: string;
  ligandFileType?: 'sdf' | 'mol2' | 'txt';
  smiles?: string;
  dna?: string;
  length?: number;
  contigs?: string;
  hotspotRes?: string[];
  chains?: string[];
  samplingTemp?: number;
  numSequences?: number;
  numPoses?: number;
  numTokens?: number;
  /** Pass-through NVIDIA NIM body when the caller already built one. */
  payload?: Record<string, unknown>;
};

export type EngineInvokeSuccess = {
  ok: true;
  engine: LabsEngineId;
  task: EngineTask;
  pdb?: string;
  sequence?: string;
  sequences?: string[];
  dna?: string;
  poses?: Array<{ ligandSdf: string; confidence: number }>;
  affinity?: unknown;
  raw?: unknown;
};

export type EngineInvokeFailure = {
  ok: false;
  engine: LabsEngineId | string;
  error: string;
};

export type EngineInvokeResult = EngineInvokeSuccess | EngineInvokeFailure;

export interface FoldEngine {
  descriptor: FoldEngineDescriptor;
  /**
   * Attempt to fold a single amino-acid sequence. Implementations should
   * resolve in <= 60s on the happy path and never throw — failures are
   * reported as `{ ok: false, error }`.
   */
  fold(sequence: string): Promise<{ ok: true; pdb: string } | { ok: false; error: string }>;
}

export interface LabsEngine {
  descriptor: LabsEngineDescriptor;
  /**
   * Availability check. Must never throw: a missing NVIDIA key reports
   * unavailable so Autopilot can skip the backend and keep planning.
   */
  health(): Promise<EngineHealth>;
  /**
   * Task-specific invoke. Fold engines accept `{ sequence }`; design,
   * docking, and generation engines accept the matching fields.
   */
  invoke(request: EngineInvokeRequest): Promise<EngineInvokeResult>;
  fold?(sequence: string): Promise<{ ok: true; pdb: string } | { ok: false; error: string }>;
}

export function looksLikePdb(payload: string): boolean {
  return payload.includes('ATOM') || payload.includes('HEADER') || payload.includes('MODEL');
}

export function looksLikeStructure(payload: string): boolean {
  return looksLikePdb(payload) || payload.includes('_atom_site') || payload.includes('data_');
}

export const FOLD_ENGINE_IDS: readonly FoldEngineId[] = [
  'hf-esmfold',
  'nvidia-esmfold',
  'esmatlas',
  'chai-1',
  'boltz',
  'boltz-2',
];

export const BIONEMO_ENGINE_IDS: readonly BioNemoEngineId[] = [
  'rfd4-proteina',
  'boltz-2',
  'proteinmpnn',
  'rfdiffusion',
  'evo2',
  'diffdock',
];

export function isFoldEngineId(value: string): value is FoldEngineId {
  return (FOLD_ENGINE_IDS as readonly string[]).includes(value);
}

export function isLabsEngineId(value: string): value is LabsEngineId {
  return (
    isFoldEngineId(value) ||
    value === 'rfd4-proteina' ||
    value === 'proteinmpnn' ||
    value === 'rfdiffusion' ||
    value === 'evo2' ||
    value === 'diffdock'
  );
}
