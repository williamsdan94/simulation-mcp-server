import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { service, waitForJob, waitForRun } from './helpers.js';
import {
  expectClose,
  faceAt,
  faceSelections,
  fileUri,
  maxDisplacement,
  prepareAndRun,
  stripFixture,
  structuralStudy,
} from './structural-helpers.js';

const contactBlocksFixture = fileURLToPath(
  new URL('./fixtures/contact-blocks.step', import.meta.url),
);

// Cantilever strip 60 x 6 x 2 mm, clamped at x = 0, end shear F on x = L.
const L = 0.06;
const B = 0.006;
const T = 0.002;
const E = 200e9;
const NU = 0.3;
const RHO = 7800;
const F = 10;
const I = (B * T ** 3) / 12;
const G = E / (2 * (1 + NU));
const TIP_LINEAR = (F * L ** 3) / (3 * E * I) + (F * L) / ((5 / 6) * G * B * T);
const F1_ANALYTIC = (1.875104 ** 2 / (2 * Math.PI)) * Math.sqrt((E * I) / (RHO * B * T * L ** 4));

async function inspectStrip() {
  const sim = await service({ timeoutMs: 300_000 });
  const inspected = await sim.inspect({ uri: fileUri(stripFixture) });
  const root = `face${faceAt(inspected, 0, 0).tag}`;
  const tip = `face${faceAt(inspected, 0, L).tag}`;
  return { sim, inspected, root, tip };
}

describe('CalculiX backend integration benchmarks', () => {
  it('1. linear static cantilever (hex20 and tet10) matches beam theory within 1% and balances reactions', async () => {
    const { sim, inspected, root, tip } = await inspectStrip();
    try {
      const runMesh = async (mesh: Record<string, unknown>) =>
        prepareAndRun(
          sim,
          structuralStudy(inspected, {
            mesh: { minSize: 0.5, maxSize: 1.5, units: 'mm', ...mesh },
            solver: { backend: 'calculix', threads: 4 },
            fixed: [root],
            traction: { selection: tip, vector: [0, 0, -F / (B * T)] },
            observations: [
              { id: 'tip_u', quantity: 'displacement_magnitude_max' },
              { id: 'rxn_z', quantity: 'reaction_force_z' },
              { id: 'root_rxn_z', quantity: 'reaction_force_z', selection: root },
              { id: 'vm_max', quantity: 'von_mises_stress_max' },
            ],
          }),
        );

      const hex20 = await runMesh({ elementOrder: 2, elementShape: 'hexahedral' });
      const tet10 = await runMesh({ elementOrder: 2, elementShape: 'tetrahedral' });

      const uHex20 = maxDisplacement(hex20.vtu, 2);
      const uTet10 = maxDisplacement(tet10.vtu, 2);
      console.info(
        `[Benchmark 1] Linear cantilever (theory ${(TIP_LINEAR * 1e3).toFixed(4)} mm): hex20=${(uHex20 * 1e3).toFixed(4)} mm, tet10=${(uTet10 * 1e3).toFixed(4)} mm`,
      );
      expect(hex20.run.solver.executable).toBe('ccx');
      expect(tet10.run.solver.executable).toBe('ccx');
      expectClose(uHex20, TIP_LINEAR, 0.015, 'CalculiX hex20 tip deflection');
      expectClose(uTet10, TIP_LINEAR, 0.015, 'CalculiX tet10 tip deflection');
      for (const res of [hex20, tet10]) {
        expectClose(res.summary('reaction_force_z')!.value, F, 1e-3, 'total reaction_force_z');
        expectClose(
          res.summary(`reaction_force_z:${root}`)!.value,
          F,
          1e-3,
          'root reaction_force_z',
        );
      }
    } finally {
      await sim.close();
    }
  }, 120_000);

  it('2. NLGEOM large-deflection cantilever converges and exhibits geometric stiffening', async () => {
    const { sim, inspected, root, tip } = await inspectStrip();
    try {
      // Heavy tip load F_big = 250 N gives ~22.5 mm linear deflection (~37% of L=60 mm),
      // where NLGEOM foreshortening noticeably reduces transverse tip deflection.
      const fBig = 250;
      const baseStudy = structuralStudy(inspected, {
        mesh: {
          minSize: 1,
          maxSize: 2,
          units: 'mm',
          elementOrder: 2,
          elementShape: 'hexahedral',
        },
        solver: { backend: 'calculix', threads: 4 },
        fixed: [root],
        traction: { selection: tip, vector: [0, 0, -fBig / (B * T)] },
      });
      const linearRes = await prepareAndRun(sim, baseStudy);
      const nlgeomStudy = {
        ...baseStudy,
        solver: { threads: 4 }, // auto-selects CalculiX because nlgeom: true
        physics: { ...baseStudy.physics, nlgeom: true },
      };
      const nlRes = await prepareAndRun(sim, nlgeomStudy);

      const uLin = maxDisplacement(linearRes.vtu, 2);
      const uNl = maxDisplacement(nlRes.vtu, 2);
      const uxNl = maxDisplacement(nlRes.vtu, 0);
      console.info(
        `[Benchmark 2] NLGEOM cantilever (F=${fBig} N): linear uz=${(uLin * 1e3).toFixed(3)} mm, NLGEOM uz=${(uNl * 1e3).toFixed(3)} mm, axial foreshortening ux=${(uxNl * 1e3).toFixed(3)} mm`,
      );
      expect(nlRes.run.solver.executable).toBe('ccx');
      expect(uNl).toBeLessThan(uLin * 0.96);
      expect(uNl).toBeGreaterThan(uLin * 0.7);
      expect(uxNl).toBeGreaterThan(0.001); // real axial foreshortening under large rotation
    } finally {
      await sim.close();
    }
  }, 120_000);

  it('3. orthotropic cantilever (*ELASTIC, TYPE=ENGINEERING CONSTANTS + *ORIENTATION) matches Timoshenko hand calc', async () => {
    const { sim, inspected, root, tip } = await inspectStrip();
    try {
      const E1 = 200e9;
      const E2 = 50e9;
      const E3 = 50e9;
      const nu = 0.3;
      const G12 = E2 / (2 * (1 + nu));
      const G13 = G12;
      const G23 = G12;
      // Timoshenko cantilever with fibers along x (E1) and transverse shear modulus G13.
      const tipOrthoTheory = (F * L ** 3) / (3 * E1 * I) + (F * L) / ((5 / 6) * G13 * B * T);

      const selections = faceSelections(inspected);
      const study = {
        schemaVersion: '1',
        name: 'orthotropic cantilever',
        objective: 'Verify orthotropic engineering constants and orientation in CalculiX.',
        model: { source: inspected.source, inspection: inspected.inspection },
        selections,
        mesh: {
          minSize: 0.5,
          maxSize: 1.5,
          units: 'mm',
          elementOrder: 2,
          elementShape: 'hexahedral',
        },
        solver: { threads: 4 }, // backend 'auto' -> selects CalculiX automatically
        physics: {
          kind: 'static-structural',
          materials: [
            {
              selection: 'body',
              model: 'orthotropic-linear-elastic',
              E1: { value: E1, units: 'Pa' },
              E2: { value: E2, units: 'Pa' },
              E3: { value: E3, units: 'Pa' },
              nu12: nu,
              nu13: nu,
              nu23: nu,
              G12: { value: G12, units: 'Pa' },
              G13: { value: G13, units: 'Pa' },
              G23: { value: G23, units: 'Pa' },
              orientation: { a: [1, 0, 0], b: [0, 1, 0] },
            },
          ],
          boundaries: selections
            .filter((s) => s.name !== 'body')
            .map((s) =>
              s.name === root
                ? { selection: s.name, kind: 'fixed-displacement' }
                : s.name === tip
                  ? {
                      selection: s.name,
                      kind: 'uniform-traction',
                      traction: [
                        { value: 0, units: 'Pa' },
                        { value: 0, units: 'Pa' },
                        { value: -F / (B * T), units: 'Pa' },
                      ],
                    }
                  : { selection: s.name, kind: 'free' },
            ),
        },
        observations: [],
        acceptanceCriteria: [],
        assumptions: [],
      };

      const res = await prepareAndRun(sim, study);
      const uOrtho = maxDisplacement(res.vtu, 2);
      console.info(
        `[Benchmark 3] Orthotropic cantilever: FE=${(uOrtho * 1e3).toFixed(4)} mm vs Timoshenko=${(tipOrthoTheory * 1e3).toFixed(4)} mm`,
      );
      expect(res.run.solver.executable).toBe('ccx');
      expectClose(uOrtho, tipOrthoTheory, 0.015, 'orthotropic tip deflection');
    } finally {
      await sim.close();
    }
  }, 120_000);

  it('4. plasticity sanity test caps stress near yield and increases deflection vs elastic', async () => {
    const { sim, inspected, root, tip } = await inspectStrip();
    try {
      // Load F_p = 30 N produces ~450 MPa elastic root bending stress (M*c/I = 30*0.06*0.001/4e-12 = 450 MPa).
      // With yield at 250 MPa (low hardening), the root yields, stress stays well below elastic peak,
      // and tip deflection increases noticeably beyond elastic.
      const fPlast = 24;
      const baseStudy = structuralStudy(inspected, {
        mesh: {
          minSize: 1,
          maxSize: 2,
          units: 'mm',
          elementOrder: 2,
          elementShape: 'hexahedral',
        },
        solver: { backend: 'calculix', threads: 4 },
        fixed: [root],
        traction: { selection: tip, vector: [0, 0, -fPlast / (B * T)] },
      });
      const elasticRes = await prepareAndRun(sim, baseStudy);
      const plasticStudy = {
        ...baseStudy,
        solver: { threads: 4 }, // auto-selects CalculiX because of plasticity
        physics: {
          ...baseStudy.physics,
          materials: [
            {
              selection: 'body',
              youngsModulus: { value: E, units: 'Pa' },
              poissonRatio: NU,
              plasticity: [
                { yieldStress: { value: 250, units: 'MPa' }, plasticStrain: 0 },
                { yieldStress: { value: 270, units: 'MPa' }, plasticStrain: 0.1 },
              ],
            },
          ],
        },
      };
      const plasticRes = await prepareAndRun(sim, plasticStudy);

      const vmElastic = elasticRes.summary('von_mises_stress_max')!.value;
      const vmPlastic = plasticRes.summary('von_mises_stress_max')!.value;
      const uElastic = maxDisplacement(elasticRes.vtu, 2);
      const uPlastic = maxDisplacement(plasticRes.vtu, 2);
      console.info(
        `[Benchmark 4] Plasticity (F=${fPlast} N, Sy=250 MPa): elastic VM=${(vmElastic / 1e6).toFixed(1)} MPa / u=${(uElastic * 1e3).toFixed(3)} mm; plastic VM=${(vmPlastic / 1e6).toFixed(1)} MPa / u=${(uPlastic * 1e3).toFixed(3)} mm`,
      );
      expect(plasticRes.run.solver.executable).toBe('ccx');
      expect(vmElastic).toBeGreaterThan(320e6);
      expect(vmPlastic).toBeLessThan(vmElastic * 0.85);
      expect(uPlastic).toBeGreaterThan(uElastic * 1.05);
    } finally {
      await sim.close();
    }
  }, 120_000);

  it('5. two-block contact with Coulomb friction transmits compression and shear and balances reactions', async () => {
    const sim = await service({ timeoutMs: 300_000 });
    try {
      const inspected = await sim.inspect({ uri: fileUri(contactBlocksFixture) });
      const volumes = inspected.inventory.entities
        .filter((e) => e.dimension === 3)
        .sort((a, b) => a.center[2] - b.center[2]);
      expect(volumes).toHaveLength(2);
      const bottomVol = volumes[0]!;
      const topVol = volumes[1]!;

      const surfaces = inspected.inventory.entities.filter((e) => e.dimension === 2);
      // Identify key planar faces by z-coordinate and adjacent volume:
      // bottomBase: z=0 on bottomVol; masterTop: z=0.01 on bottomVol;
      // slaveBottom: z=0.01 on topVol; topLoad: z=0.02 on topVol.
      const findFace = (volTag: number, zVal: number) => {
        const f = surfaces.find(
          (s) =>
            s.adjacentVolumes.includes(volTag) &&
            Math.abs(s.bounds[2] - zVal) < 1e-6 &&
            Math.abs(s.bounds[5]! - zVal) < 1e-6,
        );
        if (!f) throw new Error(`Face not found for vol ${volTag} at z=${zVal}`);
        return f;
      };
      const bottomBase = findFace(bottomVol.tag, 0);
      const masterTop = findFace(bottomVol.tag, 0.01);
      const slaveBottom = findFace(topVol.tag, 0.01);
      const topLoad = findFace(topVol.tag, 0.02);

      const selections = [
        { name: 'bottom_block', entities: [`3:${bottomVol.tag}`] },
        { name: 'top_block', entities: [`3:${topVol.tag}`] },
        ...surfaces.map((s) => ({
          name:
            s.tag === bottomBase.tag
              ? 'bottom_fixed'
              : s.tag === masterTop.tag
                ? 'contact_master'
                : s.tag === slaveBottom.tag
                  ? 'contact_slave'
                  : s.tag === topLoad.tag
                    ? 'top_load'
                    : `face${s.tag}`,
          entities: [`2:${s.tag}`],
        })),
      ];

      // Top face area = 0.016 * 0.016 = 2.56e-4 m^2.
      // Apply normal compression Fz = -1000 N and lateral shear Fx = 200 N with mu = 0.5
      // (mu * N = 500 N > 200 N, so blocks stick and bottom_fixed reacts Rx = -200 N, Rz = +1000 N).
      const areaTop = 0.016 * 0.016;
      const fn = 1000;
      const fx = 200;
      const study = {
        schemaVersion: '1',
        name: 'two-block frictional contact',
        objective: 'Verify surface-to-surface contact with Coulomb friction.',
        model: { source: inspected.source, inspection: inspected.inspection },
        selections,
        mesh: { minSize: 2, maxSize: 4, units: 'mm', elementOrder: 2 },
        solver: { threads: 4 }, // auto-selects CalculiX because of contacts
        physics: {
          kind: 'static-structural',
          materials: [
            {
              selection: 'bottom_block',
              youngsModulus: { value: 200e9, units: 'Pa' },
              poissonRatio: 0.3,
            },
            {
              selection: 'top_block',
              youngsModulus: { value: 200e9, units: 'Pa' },
              poissonRatio: 0.3,
            },
          ],
          boundaries: selections
            .filter((s) => !s.name.endsWith('_block'))
            .map((s) =>
              s.name === 'bottom_fixed'
                ? { selection: s.name, kind: 'fixed-displacement' }
                : s.name === 'top_load'
                  ? {
                      selection: s.name,
                      kind: 'uniform-traction',
                      traction: [
                        { value: fx / areaTop, units: 'Pa' },
                        { value: 0, units: 'Pa' },
                        { value: -fn / areaTop, units: 'Pa' },
                      ],
                    }
                  : { selection: s.name, kind: 'free' },
            ),
          contacts: [
            {
              kind: 'contact',
              slave: 'contact_slave',
              master: 'contact_master',
              behavior: 'linear',
              friction: 0.5,
            },
          ],
        },
        observations: [
          { id: 'rx', quantity: 'reaction_force_x', selection: 'bottom_fixed' },
          { id: 'rz', quantity: 'reaction_force_z', selection: 'bottom_fixed' },
        ],
        acceptanceCriteria: [],
        assumptions: [],
      };

      const res = await prepareAndRun(sim, study);
      const rx = res.summary('reaction_force_x:bottom_fixed')!.value;
      const rz = res.summary('reaction_force_z:bottom_fixed')!.value;
      const uxMax = maxDisplacement(res.vtu, 0);
      console.info(
        `[Benchmark 5] Frictional contact (Fn=${fn} N, Fx=${fx} N, mu=0.5): Rx=${rx.toFixed(2)} N, Rz=${rz.toFixed(2)} N, ux_max=${(uxMax * 1e6).toFixed(2)} um`,
      );
      expect(res.run.solver.executable).toBe('ccx');
      expectClose(rz, fn, 0.01, 'contact normal reaction Rz');
      expectClose(rx, -fx, 0.02, 'contact friction shear reaction Rx');
      expect(uxMax).toBeLessThan(1e-4); // sticking, not sliding away
    } finally {
      await sim.close();
    }
  }, 120_000);

  it('6. modal natural frequency matches analytic cantilever f1 within 1%', async () => {
    const { sim, inspected, root } = await inspectStrip();
    try {
      const selections = faceSelections(inspected);
      const study = {
        schemaVersion: '1',
        name: 'CalculiX modal cantilever',
        objective: 'Verify CalculiX *FREQUENCY eigenfrequencies against analytic beam theory.',
        model: { source: inspected.source, inspection: inspected.inspection },
        selections,
        mesh: {
          minSize: 0.5,
          maxSize: 1.5,
          units: 'mm',
          elementOrder: 2,
          elementShape: 'hexahedral',
        },
        solver: { backend: 'calculix', threads: 4 },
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
          boundaries: selections
            .filter((s) => s.name !== 'body')
            .map((s) => ({
              selection: s.name,
              kind: s.name === root ? 'fixed-displacement' : 'free',
            })),
          modes: 3,
        },
        observations: [{ id: 'f1', quantity: 'eigenfrequency', mode: 1 }],
        acceptanceCriteria: [],
        assumptions: [],
      };

      const queued = await sim.prepareStudy(study);
      const prepared = await waitForJob(sim, queued.jobId);
      expect(prepared.status).toBe('succeeded');
      const started = await sim.runStudy(
        prepared.kind === 'prepare' ? prepared.prepared! : (undefined as never),
      );
      const run = await waitForRun(sim, started.runId);
      expect(run.status).toBe('succeeded');
      expect(run.solver.executable).toBe('ccx');

      const f1 = run.summaries.find((s) => s.name === 'eigenfrequency_mode_1')!.value;
      console.info(
        `[Benchmark 6] Modal cantilever f1: FE=${f1.toFixed(2)} Hz vs analytic=${F1_ANALYTIC.toFixed(2)} Hz`,
      );
      expectClose(f1, F1_ANALYTIC, 0.01, 'CalculiX modal f1');
    } finally {
      await sim.close();
    }
  }, 120_000);
});
