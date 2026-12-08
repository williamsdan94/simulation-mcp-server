import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { parseVtu, pointField } from '../src/results.js';
import { meshSchema, preparedStudySchema } from '../src/schemas.js';
import type { Simulation } from '../src/service.js';
import { waitForJob, waitForRun } from './helpers.js';

export const stripFixture = fileURLToPath(new URL('./fixtures/strip.step', import.meta.url));
export const bracketFixture = fileURLToPath(new URL('./fixtures/bracket.step', import.meta.url));

export type Inspected = Awaited<ReturnType<Simulation['inspect']>>;
type Entity = Inspected['inventory']['entities'][number];

/** One selection per inspected entity: 'body' for the solid, 'face<tag>' for surfaces. */
export function faceSelections(inspected: Inspected) {
  return inspected.inventory.entities.map((entity) => ({
    name: entity.dimension === 3 ? 'body' : `face${entity.tag}`,
    entities: [`${entity.dimension}:${entity.tag}`],
  }));
}

/** The single planar face whose bounding box is flat on `axis` at `value` (metres) and has the largest area. */
export function faceAt(inspected: Inspected, axis: 0 | 1 | 2, value: number): Entity {
  const faces = inspected.inventory.entities.filter(
    (entity) =>
      entity.dimension === 2 &&
      Math.abs(entity.bounds[axis] - value) < 1e-6 &&
      Math.abs(entity.bounds[axis + 3]! - value) < 1e-6,
  );
  const face = faces.sort((a, b) => b.measure - a.measure)[0];
  if (!face) throw new Error(`No planar face at axis ${axis} = ${value}`);
  return face;
}

export function structuralStudy(
  inspected: Inspected,
  options: {
    mesh: Record<string, unknown>;
    fixed: string[];
    traction?: { selection: string; vector: [number, number, number] };
    solver?: Record<string, unknown>;
    observations?: Record<string, unknown>[];
    youngsModulus?: number;
    poissonRatio?: number;
  },
) {
  const selections = faceSelections(inspected);
  return {
    schemaVersion: '1',
    name: 'structural element qualification',
    objective: 'Qualify element types against analytic and cross-element results.',
    model: { source: inspected.source, inspection: inspected.inspection },
    selections,
    mesh: options.mesh,
    ...(options.solver ? { solver: options.solver } : {}),
    physics: {
      kind: 'static-structural',
      materials: [
        {
          selection: 'body',
          youngsModulus: { value: options.youngsModulus ?? 200e9, units: 'Pa' },
          poissonRatio: options.poissonRatio ?? 0.3,
        },
      ],
      boundaries: selections
        .filter((selection) => selection.name !== 'body')
        .map((selection) =>
          options.fixed.includes(selection.name)
            ? { selection: selection.name, kind: 'fixed-displacement' }
            : options.traction?.selection === selection.name
              ? {
                  selection: selection.name,
                  kind: 'uniform-traction',
                  traction: options.traction.vector.map((value) => ({ value, units: 'Pa' })),
                }
              : { selection: selection.name, kind: 'free' },
        ),
    },
    observations: options.observations ?? [],
    acceptanceCriteria: [],
    assumptions: [],
  };
}

export async function prepareAndRun(sim: Simulation, study: unknown) {
  const queued = await sim.prepareStudy(study);
  const prepared = await waitForJob(sim, queued.jobId);
  if (prepared.status !== 'succeeded' || prepared.kind !== 'prepare')
    throw new Error(`Preparation failed: ${JSON.stringify(prepared.error)}`);
  const started = await sim.runStudy(prepared.prepared!);
  const run = await waitForRun(sim, started.runId);
  if (run.status !== 'succeeded') throw new Error(`Solve failed: ${JSON.stringify(run.error)}`);
  const document = await sim.artifacts.json(prepared.prepared!, preparedStudySchema);
  const mesh = await sim.artifacts.json(document.mesh, meshSchema);
  const vtu = parseVtu((await sim.artifacts.verify(run.results[0]!.artifact)).toString());
  const summary = (name: string) => run.summaries.find((item) => item.name === name);
  return { prepared, run, mesh, vtu, summary };
}

/** Largest |displacement component| along `axis` over all nodes. */
export function maxDisplacement(vtu: ReturnType<typeof parseVtu>, axis: 0 | 1 | 2) {
  const values = pointField(vtu, 'displacement').values;
  let max = 0;
  for (let i = 0; i < vtu.pointCount; i++) max = Math.max(max, Math.abs(values[3 * i + axis]!));
  return max;
}

export function expectClose(actual: number, expected: number, relative: number, label: string) {
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(
    Math.abs(expected) * relative,
  );
}

export const fileUri = (path: string) => pathToFileURL(path).href;
