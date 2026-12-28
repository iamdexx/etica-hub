/**
 * Planner-facing engine selection.
 *
 * The Autopilot planner stays model-agnostic: it names a research goal,
 * this helper maps the goal onto registry tasks, and unavailable NVIDIA
 * backends are dropped instead of crashing the run. Missing keys never
 * throw — they simply leave those engines out of `selected`.
 */

import { listLabsEngines } from './registry';
import type { EngineTask, LabsEngineDescriptor, LabsEngineId } from './types';

export type PlannerEngineSelection = {
  tasks: EngineTask[];
  selected: LabsEngineDescriptor[];
  unavailable: Array<{ id: LabsEngineId; reason: string }>;
};

const DNA_HINT = /\b(dna|genome|genomic|nucleotide|plasmid|promoter|crispr|rna-seq|evo\s*2)\b/i;
const DOCK_HINT = /\b(dock|docking|ligand|small[- ]molecule|drug|inhibitor|binding pose|affinity)\b/i;
const BINDER_HINT = /\b(binder|antibody|nanobody|enzyme|scaffold|motif|cdr|rfdiffusion|proteina)\b/i;
const DESIGN_HINT = /\b(design|redesign|inverse fold|proteinmpnn|sequence design|backbone)\b/i;

export function inferPlannerTasks(prompt: string): EngineTask[] {
  const tasks = new Set<EngineTask>(['fold']);
  if (DNA_HINT.test(prompt)) tasks.add('generate');
  if (DOCK_HINT.test(prompt)) tasks.add('dock');
  if (BINDER_HINT.test(prompt) || DESIGN_HINT.test(prompt)) {
    tasks.add('design');
    tasks.add('generate');
  }
  return [...tasks];
}

function reasonUnavailable(engine: LabsEngineDescriptor): string {
  if (engine.requiredEnv.length === 0) return 'unavailable';
  return `not configured (set ${engine.requiredEnv.join(' or ')})`;
}

/**
 * Choose registry backends for a planner prompt. Fold engines stay in
 * the default set so Autopilot can still fold even when a design model
 * is offline. NVIDIA engines without a key are reported in `unavailable`.
 */
export function selectEnginesForPlanner(
  prompt: string,
  options: { availableOnly?: boolean } = {},
): PlannerEngineSelection {
  const availableOnly = options.availableOnly ?? true;
  const tasks = inferPlannerTasks(prompt);
  const catalog = listLabsEngines();
  const unavailable: PlannerEngineSelection['unavailable'] = [];
  const selected: LabsEngineDescriptor[] = [];

  for (const engine of catalog) {
    const matches = engine.tasks.some((task) => tasks.includes(task));
    if (!matches) continue;
    if (!engine.isConfigured) {
      unavailable.push({ id: engine.id, reason: reasonUnavailable(engine) });
      if (availableOnly) continue;
    }
    selected.push(engine);
  }

  return { tasks, selected, unavailable };
}
