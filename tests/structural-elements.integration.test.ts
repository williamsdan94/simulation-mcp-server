import { expect, it } from 'vitest';
import { barSelections, fixture, service, waitForJob, waitForRun } from './helpers.js';
import {
  bracketFixture,
  expectClose,
  faceAt,
  faceSelections,
  fileUri,
  maxDisplacement,
  prepareAndRun,
  stripFixture,
  structuralStudy,
} from './structural-helpers.js';

// Cantilever strip 60 x 6 x 2 mm, clamped at x = 0, end shear F on x = L.
const L = 0.06;
const B = 0.006;
const T = 0.002;
const E = 200e9;
const NU = 0.3;
const RHO = 7800;
const F = 10;
const I = (B * T ** 3) / 12;
// Euler-Bernoulli tip deflection plus Timoshenko shear (kappa = 5/6).
const TIP = (F * L ** 3) / (3 * E * I) + (F * L) / ((5 / 6) * (E / (2 * (1 + NU))) * B * T);
// First bending frequency of a clamped-free beam.
const F1 = (1.875104 ** 2 / (2 * Math.PI)) * Math.sqrt((E * I) / (RHO * B * T * L ** 4));

async function strip() {
  const sim = await service({ timeoutMs: 600_000 });
  const inspected = await sim.inspect({ uri: fileUri(stripFixture) });
  const root = `face${faceAt(inspected, 0, 0).tag}`;
  const tip = `face${faceAt(inspected, 0, L).tag}`;
  return { sim, inspected, root, tip };
}

it('quadratic and hexahedral elements fix the bending stiffness of linear tetrahedra', async () => {
  const { sim, inspected, root, tip } = await strip();
  try {
    const solve = async (mesh: Record<string, unknown>) => {
      const result = await prepareAndRun(
        sim,
        structuralStudy(inspected, {
          mesh: { minSize: 0.5, maxSize: 1, units: 'mm', ...mesh },
          fixed: [root],
          traction: { selection: tip, vector: [0, 0, -F / (B * T)] },
          observations: [
            { id: 'reaction', quantity: 'reaction_force_z' },
            { id: 'root_reaction', quantity: 'reaction_force_z', selection: root },
          ],
        }),
      );
      return { ...result, tip: maxDisplacement(result.vtu, 2) };
    };
    const tet4 = await solve({ elementOrder: 1 });
    const tet10 = await solve({ elementOrder: 2 });
    const hex8 = await solve({ elementOrder: 1, elementShape: 'hexahedral' });
    const hex20 = await solve({ elementOrder: 2, elementShape: 'hexahedral' });
    console.info(
      `Cantilever tip (analytic ${TIP}): ${JSON.stringify({ tet4: tet4.tip, tet10: tet10.tip, hex8: hex8.tip, hex20: hex20.tip })}`,
    );
    expect(tet4.mesh.elementType).toBe('tet4');
    expect(tet10.mesh.elementType).toBe('tet10');
    expect(hex8.mesh.elementType).toBe('hex8');
    expect(hex20.mesh.elementType).toBe('hex20');
    // Linear tetrahedra two per thickness lock badly in bending.
    expect(tet4.tip).toBeLessThan(0.7 * TIP);
    expectClose(tet10.tip, TIP, 0.02, 'tet10 tip deflection');
    expectClose(hex20.tip, TIP, 0.02, 'hex20 tip deflection');
    expectClose(hex8.tip, TIP, 0.15, 'hex8 tip deflection');
    for (const result of [tet4, tet10, hex8, hex20]) {
      // Reactions balance the applied load (the support pushes up).
      expectClose(result.summary('reaction_force_z')!.value, F, 1e-4, 'total reaction');
      expectClose(result.summary(`reaction_force_z:${root}`)!.value, F, 1e-4, 'root reaction');
      expect(Math.abs(result.summary('reaction_force_x')!.value)).toBeLessThan(1e-6 * F);
      // Peak von Mises sits at the clamped root and its location is reported.
      const peak = result.summary('von_mises_stress_max')!;
      expect(peak.location![0]).toBeLessThan(0.2 * L);
      const queried = await sim.queryResults(result.run.runId);
      expect(queried.observations).toContainEqual(
        expect.objectContaining({
          id: 'root_reaction',
          status: 'available',
          units: 'N',
          selection: root,
        }),
      );
    }
  } finally {
    await sim.close();
  }
}, 600_000);

it('sweeps hexahedra through a bent, perforated sheet and agrees with quadratic tetrahedra', async () => {
  const sim = await service({ timeoutMs: 600_000 });
  try {
    const inspected = await sim.inspect({ uri: fileUri(bracketFixture) });
    const back = faceAt(inspected, 0, 0.0235);
    const top = faceAt(inspected, 2, 0.0015);
    const load = 1e4 * top.measure;
    const solve = (mesh: Record<string, unknown>) =>
      prepareAndRun(
        sim,
        structuralStudy(inspected, {
          mesh: { minSize: 0.3, maxSize: 0.8, units: 'mm', ...mesh },
          fixed: [`face${back.tag}`],
          traction: { selection: `face${top.tag}`, vector: [0, 0, -1e4] },
        }),
      );
    const tet10 = await solve({ elementOrder: 2 });
    const hex20 = await solve({ elementOrder: 2, elementShape: 'hexahedral' });
    const hex8 = await solve({
      elementOrder: 1,
      elementShape: 'hexahedral',
      throughThicknessLayers: 3,
    });
    expect(hex20.prepared.diagnostics.join(' ')).toMatch(
      /sheet thickness 0\.0015 m detected, 2 layer/,
    );
    expect(hex8.prepared.diagnostics.join(' ')).toMatch(/3 layer/);
    const deflection = (result: typeof tet10) =>
      result.summary('displacement_magnitude_max')!.value;
    console.info(
      `Bracket deflection: ${JSON.stringify({ tet10: deflection(tet10), hex20: deflection(hex20), hex8: deflection(hex8) })}`,
    );
    expectClose(deflection(hex20), deflection(tet10), 0.02, 'hex20 vs tet10 deflection');
    for (const result of [tet10, hex20, hex8])
      // Discrete faces approximate the hole, so allow 0.5% on the applied load.
      expectClose(result.summary('reaction_force_z')!.value, load, 0.005, 'bracket reaction');
  } finally {
    await sim.close();
  }
}, 600_000);

it('rejects a hexahedral sweep of a solid that is not a sheet, with an explanation', async () => {
  const sim = await service();
  try {
    const inspected = await sim.inspect({ uri: fileUri(fixture) });
    const selected = barSelections(inspected.inventory);
    const surfaces = selected.groups.filter((group) => group.dimension === 2);
    const queued = await sim.prepareStudy({
      schemaVersion: '1',
      name: 'not a sheet',
      objective: 'A thick bar cannot be swept as a sheet.',
      model: { source: inspected.source, inspection: inspected.inspection },
      selections: selected.groups.map((group) => ({
        name: group.name,
        entities: group.entities.map((tag) => `${group.dimension}:${tag}`),
      })),
      mesh: { minSize: 0.003, maxSize: 0.006, elementOrder: 1, elementShape: 'hexahedral' },
      physics: {
        kind: 'static-structural',
        materials: [
          { selection: 'bar', youngsModulus: { value: E, units: 'Pa' }, poissonRatio: NU },
        ],
        boundaries: surfaces.map((group, index) => ({
          selection: group.name,
          kind: index === 0 ? 'fixed-displacement' : 'free',
        })),
      },
    });
    const job = await waitForJob(sim, queued.jobId);
    expect(job.status).toBe('failed');
    expect(job.error?.message).toMatch(
      /Hexahedral sweep is not possible: expected two opposite skins.*Use elementShape 'tetrahedral'/,
    );
  } finally {
    await sim.close();
  }
}, 120_000);

it('rejects quadratic or hexahedral meshes for physics that do not support them', async () => {
  const sim = await service();
  try {
    const inspected = await sim.inspect({ uri: fileUri(fixture) });
    const selected = barSelections(inspected.inventory);
    const result = await sim.validateStudy({
      schemaVersion: '1',
      name: 'quadratic thermal',
      objective: 'Quadratic elements are structural/modal only.',
      model: { source: inspected.source, inspection: inspected.inspection },
      selections: selected.groups.map((group) => ({
        name: group.name,
        entities: group.entities.map((tag) => `${group.dimension}:${tag}`),
      })),
      mesh: { minSize: 0.003, maxSize: 0.006, elementOrder: 2 },
      solver: { linearSystem: 'direct' },
      physics: {
        kind: 'steady-thermal',
        defaultBoundary: 'insulated',
        materials: [{ selection: 'bar', conductivity: { value: 10, units: 'W/(m.K)' } }],
        boundaries: [
          { selection: 'surface_0', kind: 'temperature', temperature: { value: 300, units: 'K' } },
        ],
      },
    });
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'unsupported_mesh' }));
    expect(result.issues).toContainEqual(expect.objectContaining({ path: '/solver/linearSystem' }));
  } finally {
    await sim.close();
  }
}, 120_000);

it('qualifies quadratic modal frequencies against the cantilever beam', async () => {
  const { sim, inspected, root } = await strip();
  try {
    const frequencies: Record<string, number> = {};
    for (const [label, mesh] of [
      ['tet10', { elementOrder: 2 }],
      ['hex20', { elementOrder: 2, elementShape: 'hexahedral' }],
    ] as const) {
      const queued = await sim.prepareStudy({
        schemaVersion: '1',
        name: 'quadratic modal',
        objective: 'First bending mode of a cantilever strip.',
        model: { source: inspected.source, inspection: inspected.inspection },
        selections: faceSelections(inspected),
        mesh: { minSize: 0.5, maxSize: 1, units: 'mm', ...mesh },
        solver: { linearSystem: 'direct' },
        physics: {
          kind: 'modal',
          materials: [
            {
              selection: 'body',
              youngsModulus: { value: E, units: 'Pa' },
              poissonRatio: NU,
              density: { value: RHO, units: 'kg/m3' },
            },
          ],
          boundaries: faceSelections(inspected)
            .filter((selection) => selection.name !== 'body')
            .map((selection) => ({
              selection: selection.name,
              kind: selection.name === root ? 'fixed-displacement' : 'free',
            })),
          modes: 2,
        },
        observations: [{ id: 'f1', quantity: 'eigenfrequency', mode: 1 }],
      });
      const prepared = await waitForJob(sim, queued.jobId);
      expect(prepared.status, JSON.stringify(prepared.error)).toBe('succeeded');
      if (prepared.kind !== 'prepare') throw new Error('Expected a preparation job');
      const run = await waitForRun(sim, (await sim.runStudy(prepared.prepared!)).runId);
      expect(run.status, JSON.stringify(run.error)).toBe('succeeded');
      frequencies[label] = run.summaries.find(
        (item) => item.name === 'eigenfrequency_mode_1',
      )!.value;
    }
    console.info(`Cantilever f1 (analytic ${F1}): ${JSON.stringify(frequencies)}`);
    expectClose(frequencies.tet10!, F1, 0.02, 'tet10 f1');
    expectClose(frequencies.hex20!, F1, 0.02, 'hex20 f1');
  } finally {
    await sim.close();
  }
}, 600_000);

it('honours the linear-system choice, study timeout and local refinement', async () => {
  const { sim, inspected, root, tip } = await strip();
  try {
    const base = {
      fixed: [root],
      traction: { selection: tip, vector: [0, 0, -F / (B * T)] as [number, number, number] },
    };
    const direct = await prepareAndRun(
      sim,
      structuralStudy(inspected, {
        ...base,
        mesh: { minSize: 0.5, maxSize: 1.5, units: 'mm', elementOrder: 2 },
        solver: { linearSystem: 'direct', timeout: { value: 5, units: 'min' } },
      }),
    );
    const iterative = await prepareAndRun(
      sim,
      structuralStudy(inspected, {
        ...base,
        mesh: { minSize: 0.5, maxSize: 1.5, units: 'mm', elementOrder: 2 },
        solver: { linearSystem: 'iterative' },
      }),
    );
    expect(direct.run.execution?.timeoutMs).toBe(300_000);
    expect(iterative.run.execution?.timeoutMs).toBe(600_000);
    expect((await sim.artifacts.verify(direct.run.sif)).toString()).toMatch(/Big Umfpack/);
    expect((await sim.artifacts.verify(iterative.run.sif)).toString()).toMatch(/BiCGstab/);
    expectClose(maxDisplacement(iterative.vtu, 2), maxDisplacement(direct.vtu, 2), 1e-6, 'solvers');

    // Refining the clamped face adds nodes there without changing the rest.
    const refined = await prepareAndRun(
      sim,
      structuralStudy(inspected, {
        ...base,
        mesh: {
          minSize: 0.2,
          maxSize: 1.5,
          units: 'mm',
          elementOrder: 2,
          refinements: [{ selection: root, size: 0.25 }],
        },
      }),
    );
    expect(refined.mesh.nodeCount).toBeGreaterThan(1.5 * direct.mesh.nodeCount);
    const nearRoot = (vtu: typeof direct.vtu) => {
      let count = 0;
      for (let i = 0; i < vtu.pointCount; i++) if (vtu.points[3 * i]! < 0.001) count++;
      return count;
    };
    expect(nearRoot(refined.vtu)).toBeGreaterThan(4 * nearRoot(direct.vtu));

    // A timeout too short for meshing ends the preparation as a timeout.
    const queued = await sim.prepareStudy(
      structuralStudy(inspected, {
        ...base,
        mesh: { minSize: 0.5, maxSize: 1.5, units: 'mm', elementOrder: 1 },
        solver: { timeout: { value: 1, units: 'ms' } },
      }),
    );
    const timedOut = await waitForJob(sim, queued.jobId);
    expect(timedOut.status).toBe('timeout');
  } finally {
    await sim.close();
  }
}, 600_000);
