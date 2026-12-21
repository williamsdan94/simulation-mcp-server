import { requireThat } from './errors.js';
import type { ArtifactRef, Modal, StaticStructural } from './schemas.js';

type MeshFiles = Record<'mesh.header' | 'mesh.nodes' | 'mesh.elements' | 'mesh.boundary', string>;

type ParsedNode = { id: number; x: number; y: number; z: number };
type ParsedElement = {
  id: number;
  group: number;
  elmerType: number;
  ccxType: 'C3D4' | 'C3D10' | 'C3D8' | 'C3D20';
  vtkType: 10 | 24 | 12 | 25;
  nodes: number[];
};
type ParsedBoundary = {
  id: number;
  group: number;
  parentElem: number;
  elmerType: number;
  nodes: number[];
};

type ParsedMesh = {
  nodes: ParsedNode[];
  nodeById: Map<number, ParsedNode>;
  elements: ParsedElement[];
  elementById: Map<number, ParsedElement>;
  boundaries: ParsedBoundary[];
};

const ELMER_TO_CCX: Record<
  number,
  { ccxType: ParsedElement['ccxType']; vtkType: ParsedElement['vtkType']; nodeCount: number }
> = {
  504: { ccxType: 'C3D4', vtkType: 10, nodeCount: 4 },
  510: { ccxType: 'C3D10', vtkType: 24, nodeCount: 10 },
  808: { ccxType: 'C3D8', vtkType: 12, nodeCount: 8 },
  820: { ccxType: 'C3D20', vtkType: 25, nodeCount: 20 },
};

// CalculiX/Abaqus face corner indices (0-based into the volume element's node list).
const TET_FACES: readonly (readonly number[])[] = [
  [0, 1, 2],
  [0, 1, 3],
  [1, 2, 3],
  [2, 0, 3],
];
const HEX_FACES: readonly (readonly number[])[] = [
  [0, 1, 2, 3],
  [4, 7, 6, 5],
  [0, 4, 5, 1],
  [1, 5, 6, 2],
  [2, 6, 7, 3],
  [3, 7, 4, 0],
];

export function requiresCalculix(config: StaticStructural | Modal): boolean {
  if (config.materials.some((material) => material.model === 'orthotropic-linear-elastic'))
    return true;
  if (config.physics === 'static-structural') {
    if (config.nlgeom) return true;
    if (config.contacts && config.contacts.length > 0) return true;
    if (
      config.materials.some(
        (material) =>
          'plasticity' in material &&
          material.plasticity !== undefined &&
          material.plasticity.length > 0,
      )
    )
      return true;
  }
  return false;
}

export function usesCalculix(config: StaticStructural | Modal): boolean {
  const backend = config.controls?.backend;
  if (backend === 'calculix') return true;
  if (backend === 'elmer') return false;
  return requiresCalculix(config);
}

/**
 * Convert an Elmer volume element's node ordering to CalculiX / VTK ordering.
 * For tet4 (504), tet10 (510), and hex8 (808) the orderings are identical.
 * For hex20 (820), Elmer places the 4 vertical pillar midside nodes at [12..15]
 * and the top-face ring at [16..19]; CalculiX C3D20 and VTK_QUADRATIC_HEXAHEDRON
 * swap those two groups.
 */
function reorderVolumeNodes(elmerType: number, nodes: number[]): number[] {
  if (elmerType !== 820) return nodes;
  return [
    ...nodes.slice(0, 12),
    nodes[16]!,
    nodes[17]!,
    nodes[18]!,
    nodes[19]!,
    nodes[12]!,
    nodes[13]!,
    nodes[14]!,
    nodes[15]!,
  ];
}

function parseMesh(files: MeshFiles): ParsedMesh {
  const nodes: ParsedNode[] = [];
  const nodeById = new Map<number, ParsedNode>();
  for (const line of files['mesh.nodes'].trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    const id = Number(parts[0]);
    const x = Number(parts[2]);
    const y = Number(parts[3]);
    const z = Number(parts[4]);
    requireThat(
      Number.isInteger(id) && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z),
      'bad_mesh',
      'Malformed mesh.nodes row.',
    );
    const node = { id, x, y, z };
    nodes.push(node);
    nodeById.set(id, node);
  }
  const elements: ParsedElement[] = [];
  const elementById = new Map<number, ParsedElement>();
  for (const line of files['mesh.elements'].trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/).map(Number);
    const id = parts[0]!;
    const group = parts[1]!;
    const elmerType = parts[2]!;
    const info = ELMER_TO_CCX[elmerType];
    requireThat(
      info !== undefined && parts.length === 3 + info.nodeCount,
      'bad_mesh',
      `Unsupported Elmer volume element type ${elmerType} for CalculiX.`,
    );
    const elem: ParsedElement = {
      id,
      group,
      elmerType,
      ccxType: info.ccxType,
      vtkType: info.vtkType,
      nodes: reorderVolumeNodes(elmerType, parts.slice(3)),
    };
    elements.push(elem);
    elementById.set(id, elem);
  }
  const boundaries: ParsedBoundary[] = [];
  for (const line of files['mesh.boundary'].trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/).map(Number);
    boundaries.push({
      id: parts[0]!,
      group: parts[1]!,
      parentElem: parts[2]!,
      elmerType: parts[4]!,
      nodes: parts.slice(5),
    });
  }
  return { nodes, nodeById, elements, elementById, boundaries };
}

function crossMag(a: [number, number, number], b: [number, number, number]): number {
  const cx = a[1] * b[2] - a[2] * b[1];
  const cy = a[2] * b[0] - a[0] * b[2];
  const cz = a[0] * b[1] - a[1] * b[0];
  return Math.hypot(cx, cy, cz);
}

/**
 * Compute consistent nodal load weights (integral of N_i dA over the face) for
 * Elmer boundary faces: 303 (tri3), 306 (tri6), 404 (quad4), 408 (quad8).
 */
function faceNodalAreaWeights(elmerType: number, coords: [number, number, number][]): number[] {
  const n = coords.length;
  const weights = new Array<number>(n).fill(0);
  const accum = (N: number[], dNdXi: number[], dNdEta: number[], w: number) => {
    const dx: [number, number, number] = [0, 0, 0];
    const dy: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const p = coords[i]!;
      dx[0] += dNdXi[i]! * p[0];
      dx[1] += dNdXi[i]! * p[1];
      dx[2] += dNdXi[i]! * p[2];
      dy[0] += dNdEta[i]! * p[0];
      dy[1] += dNdEta[i]! * p[1];
      dy[2] += dNdEta[i]! * p[2];
    }
    const j = crossMag(dx, dy) * w;
    for (let i = 0; i < n; i++) weights[i] = weights[i]! + N[i]! * j;
  };

  if (elmerType === 303 || elmerType === 306) {
    // 3-point symmetric Gauss rule on reference triangle (exact up to degree 2; area = 1/2).
    const pts: [number, number, number][] = [
      [1 / 6, 1 / 6, 1 / 6],
      [2 / 3, 1 / 6, 1 / 6],
      [1 / 6, 2 / 3, 1 / 6],
    ];
    for (const [r, s, w] of pts) {
      const t = 1 - r - s;
      if (elmerType === 303) {
        accum([t, r, s], [-1, 1, 0], [-1, 0, 1], w);
      } else {
        // 306: corners 0(0,0), 1(1,0), 2(0,1); midsides 3=mid(0,1), 4=mid(1,2), 5=mid(2,0)
        const N = [
          t * (2 * t - 1),
          r * (2 * r - 1),
          s * (2 * s - 1),
          4 * t * r,
          4 * r * s,
          4 * s * t,
        ];
        const dNr = [1 - 4 * t, 4 * r - 1, 0, 4 * (t - r), 4 * s, -4 * s];
        const dNs = [1 - 4 * t, 0, 4 * s - 1, -4 * r, 4 * r, 4 * (t - s)];
        accum(N, dNr, dNs, w);
      }
    }
    return weights;
  }

  if (elmerType === 404 || elmerType === 408) {
    const g2 = [-1 / Math.sqrt(3), 1 / Math.sqrt(3)];
    const g3 = [-Math.sqrt(3 / 5), 0, Math.sqrt(3 / 5)];
    const w3 = [5 / 9, 8 / 9, 5 / 9];
    const pts = elmerType === 404 ? g2 : g3;
    const wts = elmerType === 404 ? [1, 1] : w3;
    for (let a = 0; a < pts.length; a++) {
      for (let b = 0; b < pts.length; b++) {
        const xi = pts[a]!;
        const eta = pts[b]!;
        const w = wts[a]! * wts[b]!;
        if (elmerType === 404) {
          const N = [
            0.25 * (1 - xi) * (1 - eta),
            0.25 * (1 + xi) * (1 - eta),
            0.25 * (1 + xi) * (1 + eta),
            0.25 * (1 - xi) * (1 + eta),
          ];
          const dNxi = [-0.25 * (1 - eta), 0.25 * (1 - eta), 0.25 * (1 + eta), -0.25 * (1 + eta)];
          const dNeta = [-0.25 * (1 - xi), -0.25 * (1 + xi), 0.25 * (1 + xi), 0.25 * (1 - xi)];
          accum(N, dNxi, dNeta, w);
        } else {
          // 408 serendipity quad: corners 0(-1,-1), 1(1,-1), 2(1,1), 3(-1,1),
          // midsides 4(0,-1), 5(1,0), 6(0,1), 7(-1,0)
          const xm = 1 - xi;
          const xp = 1 + xi;
          const em = 1 - eta;
          const ep = 1 + eta;
          const N = [
            0.25 * xm * em * (-xi - eta - 1),
            0.25 * xp * em * (xi - eta - 1),
            0.25 * xp * ep * (xi + eta - 1),
            0.25 * xm * ep * (-xi + eta - 1),
            0.5 * (1 - xi * xi) * em,
            0.5 * xp * (1 - eta * eta),
            0.5 * (1 - xi * xi) * ep,
            0.5 * xm * (1 - eta * eta),
          ];
          const dNxi = [
            0.25 * em * (2 * xi + eta),
            0.25 * em * (2 * xi - eta),
            0.25 * ep * (2 * xi + eta),
            0.25 * ep * (2 * xi - eta),
            -xi * em,
            0.5 * (1 - eta * eta),
            -xi * ep,
            -0.5 * (1 - eta * eta),
          ];
          const dNeta = [
            0.25 * xm * (xi + 2 * eta),
            0.25 * xp * (-xi + 2 * eta),
            0.25 * xp * (xi + 2 * eta),
            0.25 * xm * (-xi + 2 * eta),
            -0.5 * (1 - xi * xi),
            -xp * eta,
            0.5 * (1 - xi * xi),
            -xm * eta,
          ];
          accum(N, dNxi, dNeta, w);
        }
      }
    }
    return weights;
  }

  requireThat(false, 'bad_mesh', `Unsupported boundary element type ${elmerType} for traction.`);
}

export function computeConsistentNodalLoads(
  config: StaticStructural,
  files: MeshFiles,
): Map<number, [number, number, number]> {
  const tractions = new Map<number, [number, number, number]>();
  for (const boundary of config.boundaries) {
    if (boundary.kind === 'uniform-traction') {
      tractions.set(boundary.group, [
        boundary.traction[0].value,
        boundary.traction[1].value,
        boundary.traction[2].value,
      ]);
    }
  }
  const loads = new Map<number, [number, number, number]>();
  if (tractions.size === 0) return loads;
  const mesh = parseMesh(files);
  for (const face of mesh.boundaries) {
    const t = tractions.get(face.group);
    if (!t) continue;
    const coords = face.nodes.map((nid): [number, number, number] => {
      const node = mesh.nodeById.get(nid);
      requireThat(node !== undefined, 'bad_mesh', `Missing node ${nid} referenced by boundary.`);
      return [node.x, node.y, node.z];
    });
    const weights = faceNodalAreaWeights(face.elmerType, coords);
    for (let i = 0; i < face.nodes.length; i++) {
      const nid = face.nodes[i]!;
      const w = weights[i]!;
      const existing = loads.get(nid) ?? [0, 0, 0];
      existing[0] += t[0] * w;
      existing[1] += t[1] * w;
      existing[2] += t[2] * w;
      loads.set(nid, existing);
    }
  }
  return loads;
}

function findElementFaceLabel(elem: ParsedElement, boundary: ParsedBoundary): string {
  const cornerCount = boundary.elmerType === 303 || boundary.elmerType === 306 ? 3 : 4;
  const faceCorners = new Set(boundary.nodes.slice(0, cornerCount));
  const table = elem.ccxType === 'C3D4' || elem.ccxType === 'C3D10' ? TET_FACES : HEX_FACES;
  for (let i = 0; i < table.length; i++) {
    const pattern = table[i]!;
    if (
      pattern.length === faceCorners.size &&
      pattern.every((idx) => faceCorners.has(elem.nodes[idx]!))
    )
      return `S${i + 1}`;
  }
  requireThat(
    false,
    'bad_mesh',
    `Could not match boundary face ${boundary.id} to a face of parent element ${elem.id}.`,
  );
}

function characteristicEdgeLength(mesh: ParsedMesh): number {
  const lengths: number[] = [];
  const sample = mesh.elements.slice(0, 64);
  for (const elem of sample) {
    const a = mesh.nodeById.get(elem.nodes[0]!);
    const b = mesh.nodeById.get(elem.nodes[1]!);
    if (a && b) lengths.push(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z));
  }
  lengths.sort((u, v) => u - v);
  const median = lengths[Math.floor(lengths.length / 2)] ?? 1e-2;
  return Math.max(median, 1e-6);
}

function minimumModulus(config: StaticStructural): number {
  let minE = Number.POSITIVE_INFINITY;
  for (const mat of config.materials) {
    if (mat.model === 'orthotropic-linear-elastic') {
      minE = Math.min(minE, mat.E1.value, mat.E2.value, mat.E3.value);
    } else {
      minE = Math.min(minE, mat.youngsModulus.value);
    }
  }
  return Number.isFinite(minE) ? minE : 1e9;
}

function formatNodeSet(name: string, nodeIds: number[]): string {
  const lines = [`*NSET, NSET=${name}`];
  for (let i = 0; i < nodeIds.length; i += 10) {
    lines.push(nodeIds.slice(i, i + 10).join(', '));
  }
  return lines.join('\n');
}

function fmt(value: number): string {
  return Number.isInteger(value) ? `${value}.` : value.toPrecision(10);
}

export function generateCalculixInp(config: StaticStructural | Modal, files: MeshFiles): string {
  const mesh = parseMesh(files);
  const lines: string[] = [
    '*HEADING',
    `OttoSim ${config.physics} (CalculiX, SI units: m, Pa, N, kg/m3)`,
    '*NODE',
  ];
  for (const node of mesh.nodes) {
    lines.push(
      `${node.id}, ${node.x.toPrecision(12)}, ${node.y.toPrecision(12)}, ${node.z.toPrecision(12)}`,
    );
  }

  // Group volume elements by volume group ID (each volume group gets ELSET=VOL_<group>).
  const elemsByGroup = new Map<number, ParsedElement[]>();
  for (const elem of mesh.elements) {
    const list = elemsByGroup.get(elem.group) ?? [];
    list.push(elem);
    elemsByGroup.set(elem.group, list);
  }
  for (const group of [...elemsByGroup.keys()].sort((a, b) => a - b)) {
    const list = elemsByGroup.get(group)!;
    const ccxType = list[0]!.ccxType;
    lines.push(`*ELEMENT, TYPE=${ccxType}, ELSET=VOL_${group}`);
    for (const elem of list) {
      if (elem.nodes.length <= 15) {
        lines.push(`${elem.id}, ${elem.nodes.join(', ')}`);
      } else {
        // CalculiX continuation line for 20-node C3D20 elements (max 16 entries per line).
        lines.push(`${elem.id}, ${elem.nodes.slice(0, 15).join(', ')},`);
        lines.push(elem.nodes.slice(15).join(', '));
      }
    }
  }

  // Surface node sets (for *BOUNDARY) and element-face surfaces (for *TIE / *CONTACT PAIR).
  const nodesBySurface = new Map<number, Set<number>>();
  const facesBySurface = new Map<number, ParsedBoundary[]>();
  for (const face of mesh.boundaries) {
    const set = nodesBySurface.get(face.group) ?? new Set<number>();
    for (const nid of face.nodes) set.add(nid);
    nodesBySurface.set(face.group, set);
    const list = facesBySurface.get(face.group) ?? [];
    list.push(face);
    facesBySurface.set(face.group, list);
  }
  for (const group of [...nodesBySurface.keys()].sort((a, b) => a - b)) {
    const sorted = [...nodesBySurface.get(group)!].sort((a, b) => a - b);
    lines.push(formatNodeSet(`SURF_${group}`, sorted));
  }

  const contactSurfaceGroups = new Set<number>();
  if (config.physics === 'static-structural' && config.contacts) {
    for (const contact of config.contacts) {
      contactSurfaceGroups.add(contact.slaveGroup);
      contactSurfaceGroups.add(contact.masterGroup);
    }
  }
  for (const group of [...contactSurfaceGroups].sort((a, b) => a - b)) {
    lines.push(`*SURFACE, NAME=SF_${group}, TYPE=ELEMENT`);
    const faces = facesBySurface.get(group) ?? [];
    requireThat(faces.length > 0, 'bad_mesh', `Contact surface group ${group} has no faces.`);
    for (const face of faces) {
      const parent = mesh.elementById.get(face.parentElem);
      requireThat(
        parent !== undefined,
        'bad_mesh',
        `Missing parent element ${face.parentElem} for boundary face ${face.id}.`,
      );
      lines.push(`${parent.id}, ${findElementFaceLabel(parent, face)}`);
    }
  }

  // Materials and solid sections.
  for (const mat of config.materials) {
    lines.push(`*MATERIAL, NAME=MAT_${mat.group}`);
    if (mat.model === 'orthotropic-linear-elastic') {
      lines.push('*ELASTIC, TYPE=ENGINEERING CONSTANTS');
      lines.push(
        [
          fmt(mat.E1.value),
          fmt(mat.E2.value),
          fmt(mat.E3.value),
          fmt(mat.nu12),
          fmt(mat.nu13),
          fmt(mat.nu23),
          fmt(mat.G12.value),
          fmt(mat.G13.value),
        ].join(', '),
      );
      lines.push(fmt(mat.G23.value));
    } else {
      lines.push('*ELASTIC');
      lines.push(`${fmt(mat.youngsModulus.value)}, ${fmt(mat.poissonRatio)}`);
    }
    if ('plasticity' in mat && mat.plasticity && mat.plasticity.length > 0) {
      lines.push('*PLASTIC');
      for (const point of mat.plasticity) {
        lines.push(`${fmt(point.yieldStress.value)}, ${fmt(point.plasticStrain)}`);
      }
    }
    if (mat.density !== undefined) {
      lines.push('*DENSITY');
      lines.push(fmt(mat.density.value));
    }
    if (mat.model === 'orthotropic-linear-elastic' && mat.orientation) {
      const { a, b } = mat.orientation;
      lines.push(`*ORIENTATION, NAME=ORI_${mat.group}`);
      lines.push([a[0]!, a[1]!, a[2]!, b[0]!, b[1]!, b[2]!].map((v) => fmt(v)).join(', '));
      lines.push(
        `*SOLID SECTION, ELSET=VOL_${mat.group}, MATERIAL=MAT_${mat.group}, ORIENTATION=ORI_${mat.group}`,
      );
    } else {
      lines.push(`*SOLID SECTION, ELSET=VOL_${mat.group}, MATERIAL=MAT_${mat.group}`);
    }
  }

  // Ties and contact pairs (static-structural only).
  if (config.physics === 'static-structural' && config.contacts && config.contacts.length > 0) {
    const defaultK = (10 * minimumModulus(config)) / characteristicEdgeLength(mesh);
    config.contacts.forEach((contact, index) => {
      const id = index + 1;
      if (contact.kind === 'tied') {
        const tol =
          contact.positionTolerance !== undefined
            ? `, POSITION TOLERANCE=${fmt(contact.positionTolerance.value)}`
            : '';
        lines.push(`*TIE, NAME=TIE_${id}${tol}`);
        lines.push(`SF_${contact.slaveGroup}, SF_${contact.masterGroup}`);
      } else {
        lines.push(`*SURFACE INTERACTION, NAME=INT_${id}`);
        const behavior = contact.behavior ?? 'linear';
        if (behavior === 'hard') {
          lines.push('*SURFACE BEHAVIOR, PRESSURE-OVERCLOSURE=HARD');
        } else {
          const K = contact.stiffness ?? defaultK;
          lines.push('*SURFACE BEHAVIOR, PRESSURE-OVERCLOSURE=LINEAR');
          lines.push(`${fmt(K)}, 0.0`);
        }
        if (contact.friction !== undefined && contact.friction > 0) {
          const stickSlope = (contact.stiffness ?? defaultK) / 10;
          lines.push('*FRICTION');
          lines.push(`${fmt(contact.friction)}, ${fmt(stickSlope)}`);
        }
        lines.push(`*CONTACT PAIR, INTERACTION=INT_${id}, TYPE=SURFACE TO SURFACE`);
        lines.push(`SF_${contact.slaveGroup}, SF_${contact.masterGroup}`);
      }
    });
  }

  // Kinematic boundary conditions.
  const bcLines: string[] = [];
  for (const boundary of config.boundaries) {
    if (boundary.kind === 'fixed-displacement') {
      bcLines.push(`SURF_${boundary.group}, 1, 3, 0.0`);
    } else if (boundary.kind === 'prescribed-displacement') {
      bcLines.push(`SURF_${boundary.group}, 1, 1, ${fmt(boundary.displacement[0].value)}`);
      bcLines.push(`SURF_${boundary.group}, 2, 2, ${fmt(boundary.displacement[1].value)}`);
      bcLines.push(`SURF_${boundary.group}, 3, 3, ${fmt(boundary.displacement[2].value)}`);
    }
  }
  if (bcLines.length > 0) {
    lines.push('*BOUNDARY');
    lines.push(...bcLines);
  }

  // Analysis step.
  if (config.physics === 'modal') {
    lines.push('*STEP');
    lines.push('*FREQUENCY');
    lines.push(String(config.modes));
    lines.push('*END STEP');
  } else {
    const hasPlasticity = config.materials.some(
      (m) => 'plasticity' in m && m.plasticity !== undefined && m.plasticity.length > 0,
    );
    const hasContacts = Boolean(config.contacts && config.contacts.length > 0);
    const isNonlinear = Boolean(config.nlgeom || hasPlasticity || hasContacts);
    const stepArgs = [...(config.nlgeom ? ['NLGEOM'] : []), ...(isNonlinear ? ['INC=200'] : [])];
    lines.push(stepArgs.length > 0 ? `*STEP, ${stepArgs.join(', ')}` : '*STEP');
    lines.push('*STATIC');
    if (isNonlinear) {
      lines.push('0.1, 1.0, 1e-5, 0.25');
    }
    const cloads = computeConsistentNodalLoads(config, files);
    if (cloads.size > 0) {
      lines.push('*CLOAD');
      for (const nid of [...cloads.keys()].sort((a, b) => a - b)) {
        const [fx, fy, fz] = cloads.get(nid)!;
        if (Math.abs(fx) > 0) lines.push(`${nid}, 1, ${fx.toPrecision(10)}`);
        if (Math.abs(fy) > 0) lines.push(`${nid}, 2, ${fy.toPrecision(10)}`);
        if (Math.abs(fz) > 0) lines.push(`${nid}, 3, ${fz.toPrecision(10)}`);
      }
    }
    lines.push('*NODE FILE');
    lines.push('U, RF');
    lines.push('*EL FILE');
    lines.push('S');
    lines.push('*END STEP');
  }

  return `${lines.join('\n')}\n`;
}

export function verifyCalculixSta(staText: string): { increments: number; totalTime: number } {
  const rows = staText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+\s+\d+\s+/.test(line));
  requireThat(rows.length > 0, 'solver_failed', 'CalculiX .sta file has no completed increments.');
  const last = rows.at(-1)!.split(/\s+/);
  // Columns: STEP INC ATT ITRS CONT_EL TOTAL_TIME STEP_TIME INC_TIME
  const totalTime = Number(last[5]);
  requireThat(
    Number.isFinite(totalTime) && totalTime >= 1.0 - 1e-5,
    'solver_failed',
    `CalculiX did not reach full load (final total time ${last[5] ?? 'unknown'} < 1.0).`,
  );
  return { increments: rows.length, totalTime };
}

type FrdFields = {
  disp: Map<number, [number, number, number]>;
  stress: Map<number, [number, number, number, number, number, number]>;
  forc: Map<number, [number, number, number]>;
};

export function parseCalculixFrd(frdText: string): FrdFields {
  const disp = new Map<number, [number, number, number]>();
  const stress = new Map<number, [number, number, number, number, number, number]>();
  const forc = new Map<number, [number, number, number]>();
  let section: 'disp' | 'stress' | 'forc' | null = null;
  for (const rawLine of frdText.split(/\r?\n/)) {
    if (rawLine.startsWith(' -4')) {
      const name = rawLine.slice(5, 13).trim();
      section =
        name === 'DISP' ? 'disp' : name === 'STRESS' ? 'stress' : name === 'FORC' ? 'forc' : null;
      continue;
    }
    if (rawLine.startsWith(' -3')) {
      section = null;
      continue;
    }
    if (section && rawLine.startsWith(' -1')) {
      const nid = Number(rawLine.slice(3, 13).trim());
      if (!Number.isInteger(nid)) continue;
      const count = section === 'stress' ? 6 : 3;
      const values: number[] = [];
      for (let i = 0; i < count; i++) {
        const v = Number(rawLine.slice(13 + 12 * i, 25 + 12 * i));
        requireThat(
          Number.isFinite(v),
          'malformed_results',
          `Nonfinite CalculiX ${section} value at node ${nid}.`,
        );
        values.push(v);
      }
      if (section === 'disp') disp.set(nid, [values[0]!, values[1]!, values[2]!]);
      else if (section === 'forc') forc.set(nid, [values[0]!, values[1]!, values[2]!]);
      else
        stress.set(nid, [values[0]!, values[1]!, values[2]!, values[3]!, values[4]!, values[5]!]);
    }
  }
  requireThat(disp.size > 0, 'malformed_results', 'CalculiX .frd output is missing DISP results.');
  requireThat(
    stress.size > 0,
    'malformed_results',
    'CalculiX .frd output is missing STRESS results.',
  );
  return { disp, stress, forc };
}

/**
 * Convert a CalculiX .frd result into an ASCII VTU with the exact field names,
 * SI units, and native node order expected by OttoSim's parseVtu,
 * parseStaticStructuralVtuMetrics, and parseReactionForces.
 */
export function calculixFrdToVtu(
  frdText: string,
  files: MeshFiles,
  config: StaticStructural,
): string {
  const mesh = parseMesh(files);
  const { disp, stress, forc } = parseCalculixFrd(frdText);
  const cloads = computeConsistentNodalLoads(config, files);

  const nodeIndex = new Map<number, number>();
  mesh.nodes.forEach((node, i) => nodeIndex.set(node.id, i));

  const points: string[] = [];
  const dispArr: string[] = [];
  const loadsArr: string[] = [];
  const sxx: string[] = [];
  const syy: string[] = [];
  const szz: string[] = [];
  const sxy: string[] = [];
  const syz: string[] = [];
  const sxz: string[] = [];
  const vmArr: string[] = [];

  for (const node of mesh.nodes) {
    points.push(`${node.x} ${node.y} ${node.z}`);
    const u = disp.get(node.id);
    requireThat(u !== undefined, 'malformed_results', `Missing displacement for node ${node.id}.`);
    dispArr.push(`${u[0]} ${u[1]} ${u[2]}`);

    const rf = forc.get(node.id) ?? [0, 0, 0];
    const ext = cloads.get(node.id) ?? [0, 0, 0];
    // K*u - f_ext matches Elmer's "displacement loads" on constrained nodes.
    loadsArr.push(`${rf[0] - ext[0]} ${rf[1] - ext[1]} ${rf[2] - ext[2]}`);

    const s = stress.get(node.id) ?? [0, 0, 0, 0, 0, 0];
    sxx.push(String(s[0]));
    syy.push(String(s[1]));
    szz.push(String(s[2]));
    sxy.push(String(s[3]));
    syz.push(String(s[4]));
    sxz.push(String(s[5]));
    const vm = Math.sqrt(
      0.5 * ((s[0] - s[1]) ** 2 + (s[1] - s[2]) ** 2 + (s[2] - s[0]) ** 2) +
        3 * (s[3] ** 2 + s[4] ** 2 + s[5] ** 2),
    );
    vmArr.push(String(vm));
  }

  const connectivity: number[] = [];
  const offsets: number[] = [];
  const types: number[] = [];
  let offset = 0;
  for (const elem of mesh.elements) {
    for (const nid of elem.nodes) {
      const idx = nodeIndex.get(nid);
      requireThat(idx !== undefined, 'bad_mesh', `Missing node index for ${nid}.`);
      connectivity.push(idx);
    }
    offset += elem.nodes.length;
    offsets.push(offset);
    types.push(elem.vtkType);
  }

  return [
    '<?xml version="1.0"?>',
    '<VTKFile type="UnstructuredGrid" version="0.1" byte_order="LittleEndian">',
    '  <UnstructuredGrid>',
    `    <Piece NumberOfPoints="${mesh.nodes.length}" NumberOfCells="${mesh.elements.length}">`,
    '      <PointData>',
    `        <DataArray type="Float64" Name="displacement" NumberOfComponents="3" format="ascii">${dispArr.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="displacement loads" NumberOfComponents="3" format="ascii">${loadsArr.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="stress_xx" NumberOfComponents="1" format="ascii">${sxx.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="stress_yy" NumberOfComponents="1" format="ascii">${syy.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="stress_zz" NumberOfComponents="1" format="ascii">${szz.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="stress_xy" NumberOfComponents="1" format="ascii">${sxy.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="stress_yz" NumberOfComponents="1" format="ascii">${syz.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="stress_xz" NumberOfComponents="1" format="ascii">${sxz.join(' ')}</DataArray>`,
    `        <DataArray type="Float64" Name="vonmises" NumberOfComponents="1" format="ascii">${vmArr.join(' ')}</DataArray>`,
    '      </PointData>',
    '      <CellData/>',
    '      <Points>',
    `        <DataArray type="Float64" NumberOfComponents="3" format="ascii">${points.join(' ')}</DataArray>`,
    '      </Points>',
    '      <Cells>',
    `        <DataArray type="Int32" Name="connectivity" format="ascii">${connectivity.join(' ')}</DataArray>`,
    `        <DataArray type="Int32" Name="offsets" format="ascii">${offsets.join(' ')}</DataArray>`,
    `        <DataArray type="UInt8" Name="types" format="ascii">${types.join(' ')}</DataArray>`,
    '      </Cells>',
    '    </Piece>',
    '  </UnstructuredGrid>',
    '</VTKFile>',
    '',
  ].join('\n');
}

export function parseCalculixModalDat(datText: string, source: ArtifactRef, modes: number) {
  const headerIdx = datText.indexOf('E I G E N V A L U E   O U T P U T');
  requireThat(
    headerIdx !== -1,
    'malformed_results',
    'CalculiX .dat output is missing EIGENVALUE OUTPUT table.',
  );
  const tail = datText.slice(headerIdx);
  const parsed: { mode: number; eigenvalue: number; frequencyHz: number }[] = [];
  for (const line of tail.split(/\r?\n/)) {
    const match = line
      .trim()
      .match(/^(\d+)\s+([+\-\d.EeDd]+)\s+([+\-\d.EeDd]+)\s+([+\-\d.EeDd]+)\s+([+\-\d.EeDd]+)$/);
    if (!match) {
      if (parsed.length > 0 && line.trim().startsWith('P A R T I C I P A T I O N')) break;
      continue;
    }
    const mode = Number(match[1]);
    const eigenvalue = Number(match[2]!.replace(/[dD]/g, 'e'));
    const frequencyHz = Number(match[4]!.replace(/[dD]/g, 'e'));
    parsed.push({ mode, eigenvalue, frequencyHz });
  }
  requireThat(
    parsed.length >= modes,
    'malformed_results',
    `Expected ${modes} CalculiX modal eigenvalues, found ${parsed.length}.`,
  );
  return parsed.slice(0, modes).map((item, index) => {
    requireThat(
      item.mode === index + 1 &&
        Number.isFinite(item.eigenvalue) &&
        item.eigenvalue > 0 &&
        Number.isFinite(item.frequencyHz) &&
        item.frequencyHz > 0,
      'malformed_results',
      `CalculiX modal eigenvalue ${index + 1} must be positive and finite.`,
    );
    return {
      name: `eigenfrequency_mode_${index + 1}`,
      value: item.frequencyHz,
      units: 'Hz',
      method: `CalculiX *FREQUENCY mode ${index + 1}; sqrt(lambda)/(2*pi)`,
      source,
    };
  });
}
