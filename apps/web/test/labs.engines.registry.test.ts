import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBoltz2Engine } from '../src/lib/labs/engines/boltz-2';
import { createDiffDockEngine } from '../src/lib/labs/engines/diffdock';
import { createEvo2Engine } from '../src/lib/labs/engines/evo2';
import { createProteinMpnnEngine } from '../src/lib/labs/engines/proteinmpnn';
import {
  findLabsEngine,
  invokeEngine,
  listEngines,
  listLabsEngines,
} from '../src/lib/labs/engines/registry';
import { createRfd4ProteinaEngine } from '../src/lib/labs/engines/rfd4-proteina';
import { createRfdiffusionEngine } from '../src/lib/labs/engines/rfdiffusion';
import { selectEnginesForPlanner } from '../src/lib/labs/engines/select';
import { BIONEMO_ENGINE_IDS } from '../src/lib/labs/engines/types';

const ORIGINAL_ENV = { ...process.env };

function clearNvidiaKeys(): void {
  delete process.env.NVIDIA_API_KEY;
  delete process.env.NVIDIA_API_KEYS;
}

describe('Labs BioNeMo engine registry', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    clearNvidiaKeys();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('registers the six BioNeMo backends as distinct engine ids', () => {
    const ids = listLabsEngines().map((engine) => engine.id);
    for (const id of BIONEMO_ENGINE_IDS) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('boltz');
    expect(ids).toContain('boltz-2');
  });

  it('keeps the fold selector on fold-capable engines, including boltz-2', () => {
    const foldIds = listEngines().map((engine) => engine.id);
    expect(foldIds).toEqual([
      'nvidia-esmfold',
      'hf-esmfold',
      'esmatlas',
      'boltz-2',
      'chai-1',
      'boltz',
    ]);
    expect(foldIds).not.toContain('proteinmpnn');
    expect(foldIds).not.toContain('diffdock');
  });

  it('marks NVIDIA BioNeMo engines unavailable when no API key is set', async () => {
    const factories = [
      createRfd4ProteinaEngine,
      createBoltz2Engine,
      createProteinMpnnEngine,
      createRfdiffusionEngine,
      createEvo2Engine,
      createDiffDockEngine,
    ];

    for (const create of factories) {
      const engine = create();
      expect(engine.descriptor.isConfigured).toBe(false);
      expect(engine.descriptor.requiredEnv).toContain('NVIDIA_API_KEY');
      const health = await engine.health();
      expect(health.available).toBe(false);
      expect(health.error).toMatch(/NVIDIA_API_KEY not set/);
      const invoked = await engine.invoke({ sequence: 'MKTAYIAKQRQISFVKSHFSRQ' });
      expect(invoked.ok).toBe(false);
      if (!invoked.ok) expect(invoked.error).toMatch(/NVIDIA_API_KEY not set/);
    }
  });

  it('treats NVIDIA_API_KEYS as sufficient configuration', () => {
    process.env.NVIDIA_API_KEYS = 'pool-key-a, pool-key-b';
    expect(createEvo2Engine().descriptor.isConfigured).toBe(true);
    expect(findLabsEngine('diffdock')?.descriptor.isConfigured).toBe(true);
  });

  it('fail-softs invokeEngine when the NVIDIA key is missing', async () => {
    const result = await invokeEngine('proteinmpnn', {
      pdb: 'ATOM      1  N   MET A   1      0.000   0.000   0.000  1.00  0.00           N\n'.repeat(4),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/NVIDIA_API_KEY not set|unavailable|not configured/);
  });

  it('lets the planner select design and docking engines for matching goals', () => {
    process.env.NVIDIA_API_KEY = 'test-key';
    const binder = selectEnginesForPlanner('Design a protein binder against the target enzyme');
    const selected = binder.selected.map((engine) => engine.id);
    expect(binder.tasks).toEqual(expect.arrayContaining(['fold', 'design', 'generate']));
    expect(selected).toEqual(expect.arrayContaining(['rfd4-proteina', 'rfdiffusion', 'proteinmpnn']));

    const docking = selectEnginesForPlanner('Dock a small-molecule ligand and score binding pose');
    expect(docking.selected.map((engine) => engine.id)).toContain('diffdock');
    expect(docking.selected.map((engine) => engine.id)).toContain('boltz-2');

    const dna = selectEnginesForPlanner('Generate a genomic DNA promoter with Evo2');
    expect(dna.selected.map((engine) => engine.id)).toContain('evo2');
  });

  it('does not crash planner selection when NVIDIA engines are unconfigured', () => {
    const selection = selectEnginesForPlanner('Design a stable peptide binder');
    expect(selection.selected.some((engine) => engine.id === 'esmatlas')).toBe(true);
    expect(selection.unavailable.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['rfd4-proteina', 'proteinmpnn', 'rfdiffusion']),
    );
  });
});
