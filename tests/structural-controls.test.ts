import { describe, expect, it } from 'vitest';
import { controlsSchema, staticStructuralSchema } from '../src/schemas.js';
import {
  AUTO_DIRECT_UNKNOWNS,
  generateStaticStructuralSif,
  resolveSolverControls,
} from '../src/structural.js';
import { validateConversion } from '../src/mesh.js';
import { parseReactionForces, parseVtu } from '../src/results.js';

const ref = { format: 'vtu' as const, revision: `sha256:${'a'.repeat(64)}` };

describe('mesh controls', () => {
  it('keeps legacy controls byte-for-byte and converts new fields to SI', () => {
    expect(controlsSchema.parse({ minSize: 1, maxSize: 2, units: 'mm' })).toEqual({
      minSize: 0.001,
      maxSize: 0.002,
      units: 'm',
    });
    expect(
      controlsSchema.parse({
        minSize: 0.5,
        maxSize: 2,
        units: 'mm',
        elementOrder: 2,
        elementShape: 'hexahedral',
        layers: 3,
        refinements: [{ surfaces: [4, 7], size: 0.5 }],
      }),
    ).toEqual({
      minSize: 0.0005,
      maxSize: 0.002,
      units: 'm',
      elementOrder: 2,
      elementShape: 'hexahedral',
      layers: 3,
      refinements: [{ surfaces: [4, 7], size: 0.0005 }],
    });
  });

  it('rejects layers without hexahedra, out-of-range layers and refinement sizes', () => {
    const base = { minSize: 1, maxSize: 2, units: 'mm' } as const;
    expect(controlsSchema.safeParse({ ...base, layers: 2 }).success).toBe(false);
    expect(
      controlsSchema.safeParse({ ...base, elementShape: 'hexahedral', layers: 0 }).success,
    ).toBe(false);
    expect(
      controlsSchema.safeParse({ ...base, elementShape: 'hexahedral', layers: 65 }).success,
    ).toBe(false);
    expect(controlsSchema.safeParse({ ...base, elementOrder: 3 }).success).toBe(false);
    expect(
      controlsSchema.safeParse({ ...base, refinements: [{ surfaces: [1], size: 0.5 }] }).success,
    ).toBe(false);
    expect(
      controlsSchema.safeParse({ ...base, refinements: [{ surfaces: [], size: 1 }] }).success,
    ).toBe(false);
  });
});

describe('structural solver controls', () => {
  const config = (controls?: { linearSystem: 'direct' | 'iterative' }) =>
    staticStructuralSchema.parse({
      physics: 'static-structural',
      materials: [{ group: 1, youngsModulus: { value: 2e11, units: 'Pa' }, poissonRatio: 0.3 }],
      boundaries: [{ group: 2, kind: 'fixed-displacement' }],
      ...(controls ? { controls } : {}),
    });

  it('resolves auto against the unknown count, failing safe to iterative', () => {
    const nodes = AUTO_DIRECT_UNKNOWNS / 3;
    expect(
      resolveSolverControls(undefined, { groups: [], connectedBodies: [], boundaryBodies: {} }),
    ).toBe(undefined);
    const mesh = (nodeCount?: number) => ({
      groups: [],
      connectedBodies: [],
      boundaryBodies: {},
      ...(nodeCount === undefined ? {} : { nodeCount }),
    });
    expect(resolveSolverControls({ linearSystem: 'auto' }, mesh(nodes))).toEqual({
      linearSystem: 'direct',
    });
    expect(resolveSolverControls({ linearSystem: 'auto' }, mesh(nodes + 1))).toEqual({
      linearSystem: 'iterative',
    });
    expect(resolveSolverControls({ linearSystem: 'auto' }, mesh())).toEqual({
      linearSystem: 'iterative',
    });
    expect(resolveSolverControls({ linearSystem: 'direct' }, mesh(1e9))).toEqual({
      linearSystem: 'direct',
    });
  });

  it('leaves legacy cases unchanged and adds solver choice and reactions to new ones', () => {
    const legacy = generateStaticStructuralSif(config());
    expect(legacy).not.toContain('Calculate Loads');
    expect(legacy).not.toContain('Umfpack');
    const direct = generateStaticStructuralSif(config({ linearSystem: 'direct' }));
    expect(direct).toContain('Linear System Solver = Direct');
    expect(direct).toContain('Linear System Direct Method = Big Umfpack');
    expect(direct).toContain('Calculate Loads = True');
    expect(direct).toContain('Displace Mesh = False');
    const iterative = generateStaticStructuralSif(config({ linearSystem: 'iterative' }));
    expect(iterative).toContain('Linear System Iterative Method = BiCGstab');
    expect(iterative).toContain('Calculate Loads = True');
    expect(generateStaticStructuralSif(config({ linearSystem: 'direct' }))).toBe(direct);
  });
});

describe('hexahedral conversion', () => {
  // A unit cube as one hex8 with its six quadrilateral faces in one group.
  const corners = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
    [0, 1, 1],
  ];
  const faces = [
    [1, 4, 3, 2],
    [5, 6, 7, 8],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 4, 8, 7],
    [4, 1, 5, 8],
  ];
  const msh = [
    '$MeshFormat',
    '2.2 0 8',
    '$EndMeshFormat',
    '$Nodes',
    '8',
    ...corners.map((c, i) => `${i + 1} ${c.join(' ')}`),
    '$EndNodes',
    '$Elements',
    '7',
    '1 5 2 1 1 1 2 3 4 5 6 7 8',
    ...faces.map((f, i) => `${i + 2} 3 2 2 ${i + 1} ${f.join(' ')}`),
    '$EndElements',
    '',
  ].join('\n');
  const files = {
    'mesh.header': '8 1 6\n2\n808 1\n404 6',
    'mesh.nodes': corners.map((c, i) => `${i + 1} -1 ${c.join(' ')}`).join('\n'),
    'mesh.elements': '1 1 808 1 2 3 4 5 6 7 8',
    'mesh.boundary': faces.map((f, i) => `${i + 1} 2 1 0 404 ${f.join(' ')}`).join('\n'),
  };
  const groups = [
    { id: 1, name: 'volume', dimension: 3 as const, entities: [1], elements: 1 },
    { id: 2, name: 'skin', dimension: 2 as const, entities: [1, 2, 3, 4, 5, 6], elements: 6 },
  ];

  it('accepts hex8/quad4 meshes only when hexahedra were requested', () => {
    expect(validateConversion(msh, files, groups, 'hex8')).toMatchObject({
      nodeCount: 8,
      elementCount: 1,
      elementType: 'hex8',
    });
    expect(() => validateConversion(msh, files, groups)).toThrow();
    expect(() => validateConversion(msh, files, groups, 'hex20')).toThrow();
  });
});

describe('reaction forces', () => {
  const vtu = (loads: string) =>
    parseVtu(
      `<VTKFile type="UnstructuredGrid"><UnstructuredGrid><Piece NumberOfPoints="4" NumberOfCells="1"><PointData><DataArray Name="displacement loads" NumberOfComponents="3" format="ascii">${loads}</DataArray></PointData><CellData></CellData><Points><DataArray format="ascii">0 0 0 1 0 0 0 1 0 0 0 1</DataArray></Points><Cells><DataArray Name="connectivity" format="ascii">0 1 2 3</DataArray><DataArray Name="offsets" format="ascii">4</DataArray><DataArray Name="types" format="ascii">10</DataArray></Cells></Piece></UnstructuredGrid></VTKFile>`,
    );
  const nodes = '1 -1 0 0 0\n2 -1 1 0 0\n3 -1 0 1 0\n4 -1 0 0 1';
  // Group 2 is the fixed face z = 0 (nodes 1-3), group 3 the loaded node 4's faces.
  const boundary = '1 2 1 0 303 1 2 3\n2 3 1 0 303 1 2 4\n3 3 1 0 303 2 3 4';

  it('sums nodal loads once per node over each constrained surface', () => {
    const result = parseReactionForces(
      vtu('1 0 2 0 0 3 -1 0 4 7 7 7'),
      nodes,
      boundary,
      [{ group: 2, name: 'clamp' }],
      ref,
    );
    const value = (name: string) => result.find((item) => item.name === name)?.value;
    expect(value('reaction_force_x')).toBe(0);
    expect(value('reaction_force_z')).toBe(9);
    expect(value('reaction_force_z:clamp')).toBe(9);
    expect(value('reaction_force_magnitude')).toBe(9);
    expect(result.every((item) => item.units === 'N')).toBe(true);
  });

  it('refuses to attribute loads when node order or values do not match', () => {
    expect(() =>
      parseReactionForces(
        vtu('1 0 2 0 0 3 -1 0 4 7 7 7'),
        nodes.replace('2 -1 1 0 0', '2 -1 5 0 0'),
        boundary,
        [{ group: 2, name: 'clamp' }],
        ref,
      ),
    ).toThrow(/native node order/);
    expect(() =>
      parseReactionForces(vtu('1 0 2 0 0 3'), nodes, boundary, [{ group: 2, name: 'clamp' }], ref),
    ).toThrow();
  });
});

describe('higher-order VTU cells', () => {
  it('reads quadratic tetrahedra and hexahedra by their VTK cell types', () => {
    const points = Array.from({ length: 20 }, (_, i) => `${i} 0 0`).join(' ');
    const cell = (type: number, count: number) =>
      parseVtu(
        `<VTKFile type="UnstructuredGrid"><UnstructuredGrid><Piece NumberOfPoints="20" NumberOfCells="1"><PointData></PointData><CellData></CellData><Points><DataArray format="ascii">${points}</DataArray></Points><Cells><DataArray Name="connectivity" format="ascii">${Array.from({ length: count }, (_, i) => i).join(' ')}</DataArray><DataArray Name="offsets" format="ascii">${count}</DataArray><DataArray Name="types" format="ascii">${type}</DataArray></Cells></Piece></UnstructuredGrid></VTKFile>`,
      );
    expect(cell(24, 10).cellCount).toBe(1);
    expect(cell(12, 8).cellCount).toBe(1);
    expect(cell(25, 20).cellCount).toBe(1);
    expect(() => cell(25, 19)).toThrow();
  });
});
