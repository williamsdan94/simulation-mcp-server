import { describe, expect, it } from 'vitest';
import {
  calculixFrdToVtu,
  computeConsistentNodalLoads,
  generateCalculixInp,
  parseCalculixFrd,
  parseCalculixModalDat,
  requiresCalculix,
  usesCalculix,
  verifyCalculixSta,
} from '../src/calculix.js';
import { parseReactionForces, parseStaticStructuralVtuMetrics, parseVtu } from '../src/results.js';
import { modalSchema, staticStructuralSchema } from '../src/schemas.js';

const ref = { format: 'text' as const, revision: `sha256:${'b'.repeat(64)}` };

// Single unit hex8 cube [0,1]^3 with fixed x=0 (group 2), traction x=1 (group 3), free rest (group 4).
const hex8Files = {
  'mesh.header': '8 1 6\n2\n808 1\n404 6',
  'mesh.nodes': [
    '1 -1 0 0 0',
    '2 -1 1 0 0',
    '3 -1 1 1 0',
    '4 -1 0 1 0',
    '5 -1 0 0 1',
    '6 -1 1 0 1',
    '7 -1 1 1 1',
    '8 -1 0 1 1',
  ].join('\n'),
  'mesh.elements': '1 1 808 1 2 3 4 5 6 7 8',
  'mesh.boundary': [
    '1 2 1 0 404 1 4 8 5',
    '2 3 1 0 404 2 3 7 6',
    '3 4 1 0 404 1 2 3 4',
    '4 4 1 0 404 5 6 7 8',
    '5 4 1 0 404 1 2 6 5',
    '6 4 1 0 404 4 3 7 8',
  ].join('\n'),
};

describe('CalculiX backend selection', () => {
  const base = {
    physics: 'static-structural' as const,
    materials: [{ group: 1, youngsModulus: { value: 200e9, units: 'Pa' }, poissonRatio: 0.3 }],
    boundaries: [
      { group: 2, kind: 'fixed-displacement' as const },
      { group: 3, kind: 'free' as const },
    ],
  };

  it('defaults to Elmer for linear isotropic and auto-selects CalculiX for nonlinear/orthotropic/contact features', () => {
    const linear = staticStructuralSchema.parse(base);
    expect(requiresCalculix(linear)).toBe(false);
    expect(usesCalculix(linear)).toBe(false);

    const explicitCcx = staticStructuralSchema.parse({
      ...base,
      controls: { linearSystem: 'auto', backend: 'calculix' },
    });
    expect(requiresCalculix(explicitCcx)).toBe(false);
    expect(usesCalculix(explicitCcx)).toBe(true);

    const nlgeom = staticStructuralSchema.parse({ ...base, nlgeom: true });
    expect(requiresCalculix(nlgeom)).toBe(true);
    expect(usesCalculix(nlgeom)).toBe(true);

    const plastic = staticStructuralSchema.parse({
      ...base,
      materials: [
        {
          group: 1,
          youngsModulus: { value: 200e9, units: 'Pa' },
          poissonRatio: 0.3,
          plasticity: [
            { yieldStress: { value: 250, units: 'MPa' }, plasticStrain: 0 },
            { yieldStress: { value: 350, units: 'MPa' }, plasticStrain: 0.1 },
          ],
        },
      ],
    });
    expect(requiresCalculix(plastic)).toBe(true);
    expect(usesCalculix(plastic)).toBe(true);

    const ortho = staticStructuralSchema.parse({
      ...base,
      materials: [
        {
          group: 1,
          model: 'orthotropic-linear-elastic',
          E1: { value: 40, units: 'GPa' },
          E2: { value: 10, units: 'GPa' },
          E3: { value: 10, units: 'GPa' },
          nu12: 0.3,
          nu13: 0.3,
          nu23: 0.3,
          G12: { value: 4, units: 'GPa' },
          G13: { value: 4, units: 'GPa' },
          G23: { value: 4, units: 'GPa' },
          orientation: { a: [1, 0, 0], b: [0, 1, 0] },
        },
      ],
    });
    expect(requiresCalculix(ortho)).toBe(true);
    expect(usesCalculix(ortho)).toBe(true);

    const contact = staticStructuralSchema.parse({
      ...base,
      contacts: [{ kind: 'contact', slaveGroup: 2, masterGroup: 3, friction: 0.3 }],
    });
    expect(requiresCalculix(contact)).toBe(true);
    expect(usesCalculix(contact)).toBe(true);
  });
});

describe('CalculiX deck generation and parsing', () => {
  it('generates consistent nodal loads and valid .inp cards for static and modal studies', () => {
    const config = staticStructuralSchema.parse({
      physics: 'static-structural',
      materials: [
        {
          group: 1,
          youngsModulus: { value: 200e9, units: 'Pa' },
          poissonRatio: 0.3,
          plasticity: [
            { yieldStress: { value: 250e6, units: 'Pa' }, plasticStrain: 0 },
            { yieldStress: { value: 300e6, units: 'Pa' }, plasticStrain: 0.05 },
          ],
        },
      ],
      boundaries: [
        { group: 2, kind: 'fixed-displacement' },
        {
          group: 3,
          kind: 'uniform-traction',
          traction: [
            { value: 1000, units: 'Pa' },
            { value: 0, units: 'Pa' },
            { value: 0, units: 'Pa' },
          ],
        },
        { group: 4, kind: 'free' },
      ],
      nlgeom: true,
    });
    const loads = computeConsistentNodalLoads(config, hex8Files);
    let totalFx = 0;
    for (const [fx] of loads.values()) totalFx += fx;
    expect(totalFx).toBeCloseTo(1000, 6);

    const inp = generateCalculixInp(config, hex8Files);
    expect(inp).toContain('*ELEMENT, TYPE=C3D8, ELSET=VOL_1');
    expect(inp).toContain('*PLASTIC');
    expect(inp).toContain('*STEP, NLGEOM, INC=200');
    expect(inp).toContain('*CLOAD');
    expect(inp).toContain('U, RF');

    const modal = modalSchema.parse({
      physics: 'modal',
      materials: [
        {
          group: 1,
          youngsModulus: { value: 200e9, units: 'Pa' },
          poissonRatio: 0.3,
          density: { value: 7850, units: 'kg/m3' },
        },
      ],
      boundaries: [
        { group: 2, kind: 'fixed-displacement' },
        { group: 3, kind: 'free' },
        { group: 4, kind: 'free' },
      ],
      modes: 3,
      controls: { linearSystem: 'auto', backend: 'calculix' },
    });
    const modalInp = generateCalculixInp(modal, hex8Files);
    expect(modalInp).toContain('*DENSITY');
    expect(modalInp).toContain('*FREQUENCY\n3');
  });

  it('parses .sta convergence, .dat eigenfrequencies, and converts .frd to OttoSim VTU', () => {
    const sta = [
      'SUMMARY OF JOB INFORMATION',
      'STEP INC ATT ITRS CONT_EL TOTAL TIME STEP TIME INC TIME',
      '   1   1   1    2       0  0.5000000 0.5000000 0.5000000',
      '   1   2   1    2       0  1.0000000 1.0000000 0.5000000',
    ].join('\n');
    expect(verifyCalculixSta(sta)).toEqual({ increments: 2, totalTime: 1.0 });
    expect(() =>
      verifyCalculixSta('   1   1   1    2       0  0.4000000 0.4000000 0.4000000'),
    ).toThrow(/full load/);

    const dat = [
      '     E I G E N V A L U E   O U T P U T',
      '      1   0.1601367E+08   0.4001708E+04   0.6368916E+03   0.0000000E+00',
      '      2   0.2939735E+08   0.5421933E+04   0.8629274E+03   0.0000000E+00',
      '     P A R T I C I P A T I O N   F A C T O R S',
    ].join('\n');
    const modes = parseCalculixModalDat(dat, ref, 2);
    expect(modes).toHaveLength(2);
    expect(modes[0]!.name).toBe('eigenfrequency_mode_1');
    expect(modes[0]!.value).toBeCloseTo(636.8916, 3);
    expect(modes[1]!.value).toBeCloseTo(862.9274, 3);

    const fmtVal = (v: number) => {
      const s = v.toExponential(5).toUpperCase();
      return (v >= 0 ? ' ' : '') + s.padStart(11, ' ');
    };
    const row = (id: number, vals: number[]) =>
      ` -1${String(id).padStart(10, ' ')}${vals.map(fmtVal).join('')}`;
    const frd = [
      ' -4  DISP        4    1',
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) =>
        row(id, [id === 2 || id === 3 || id === 6 || id === 7 ? 1e-6 : 0, 0, 0]),
      ),
      ' -3',
      ' -4  STRESS      6    1',
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) => row(id, [1000, 0, 0, 0, 0, 0])),
      ' -3',
      ' -4  FORC        4    1',
      ...[1, 4, 5, 8].map((id) => row(id, [-250, 0, 0])),
      ...[2, 3, 6, 7].map((id) => row(id, [250, 0, 0])),
      ' -3',
    ].join('\n');
    expect(parseCalculixFrd(frd).disp.size).toBe(8);

    const config = staticStructuralSchema.parse({
      physics: 'static-structural',
      materials: [{ group: 1, youngsModulus: { value: 200e9, units: 'Pa' }, poissonRatio: 0.3 }],
      boundaries: [
        { group: 2, kind: 'fixed-displacement' },
        {
          group: 3,
          kind: 'uniform-traction',
          traction: [
            { value: 1000, units: 'Pa' },
            { value: 0, units: 'Pa' },
            { value: 0, units: 'Pa' },
          ],
        },
        { group: 4, kind: 'free' },
      ],
      controls: { linearSystem: 'auto', backend: 'calculix' },
    });
    const vtuText = calculixFrdToVtu(frd, hex8Files, config);
    const parsed = parseVtu(vtuText, { name: 'displacement', components: 3 });
    const metrics = parseStaticStructuralVtuMetrics(
      parsed,
      { ...ref, format: 'vtu' },
      { locations: true },
    );
    expect(metrics.find((m) => m.name === 'von_mises_stress_max')?.value).toBeCloseTo(1000, 3);
    const rxns = parseReactionForces(
      parsed,
      hex8Files['mesh.nodes'],
      hex8Files['mesh.boundary'],
      [{ group: 2, name: 'fixed' }],
      { ...ref, format: 'vtu' },
    );
    expect(rxns.find((r) => r.name === 'reaction_force_x')?.value).toBeCloseTo(-1000, 3);
  });
});
