import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { dimensionOfCanonical, toSI } from './units.js';

/** Upper bound for any meshing or solver process timeout (one hour). */
export const MAX_TIMEOUT_MS = 3_600_000;
export const artifactContract = JSON.parse(
  readFileSync(new URL('../contracts/artifact-ref.schema.json', import.meta.url), 'utf8'),
);
// The local schema omits $id so nested ArtifactRefs do not collide in SDK output schemas.
export type ArtifactRef = {
  revision: string;
  uri?: string;
  format: string;
  units?: string;
};
export const artifactSchema = z.fromJSONSchema(artifactContract) as z.ZodType<ArtifactRef>;
export const id = z.string().uuid().describe('Job id returned by prepare_study or run_study.');
const lengthUnits = z.enum(['m', 'mm', 'cm', 'in', 'ft']).default('m').meta({
  description: 'Unit of minSize and maxSize. Converted to metres before meshing.',
});

export const ELEMENT_SHAPES = ['tetrahedral', 'hexahedral'] as const;
export const ELEMENT_TYPES = ['tet4', 'tet10', 'hex8', 'hex20'] as const;
export type ElementType = (typeof ELEMENT_TYPES)[number];
export const elementOrderSchema = z.union([z.literal(1), z.literal(2)]);
export const elementShapeSchema = z.enum(ELEMENT_SHAPES);
export const layersSchema = z.number().int().min(1).max(64);
/** Default through-thickness layers of a swept hexahedral mesh, per element order. */
export const DEFAULT_SWEEP_LAYERS = { 1: 4, 2: 2 } as const;
export function elementTypeOf(shape: (typeof ELEMENT_SHAPES)[number], order: 1 | 2): ElementType {
  return shape === 'hexahedral' ? (order === 2 ? 'hex20' : 'hex8') : order === 2 ? 'tet10' : 'tet4';
}
// Mesh generation controls sent to the Gmsh worker. Fields beyond the sizes are
// optional so meshes recorded before they existed still parse unchanged.
export const controlsSchema = z
  .strictObject({
    minSize: z.number().positive().max(1000),
    maxSize: z.number().positive().max(1000),
    units: lengthUnits,
    elementOrder: elementOrderSchema.optional(),
    elementShape: elementShapeSchema.optional(),
    layers: layersSchema.optional(),
    refinements: z
      .array(
        z.strictObject({
          surfaces: z.array(z.number().int().positive()).min(1),
          size: z.number().positive().max(1000),
        }),
      )
      .optional(),
  })
  .refine((x) => x.minSize <= x.maxSize, 'minSize must not exceed maxSize')
  .refine(
    (x) => x.layers === undefined || x.elementShape === 'hexahedral',
    'layers applies only to hexahedral meshes',
  )
  .refine(
    (x) => (x.refinements ?? []).every((r) => r.size >= x.minSize && r.size <= x.maxSize),
    'Refinement sizes must lie between minSize and maxSize',
  )
  .transform((input) => ({
    minSize: toSI(input.minSize, input.units).value,
    maxSize: toSI(input.maxSize, input.units).value,
    units: 'm' as const,
    ...(input.elementOrder === undefined ? {} : { elementOrder: input.elementOrder }),
    ...(input.elementShape === undefined ? {} : { elementShape: input.elementShape }),
    ...(input.layers === undefined ? {} : { layers: input.layers }),
    ...(input.refinements === undefined
      ? {}
      : {
          refinements: input.refinements.map((r) => ({
            surfaces: r.surfaces,
            size: toSI(r.size, input.units).value,
          })),
        }),
  }));
export type MeshControls = z.infer<typeof controlsSchema>;
export const groupSchema = z.strictObject({
  id: z.number().int().min(1).max(999),
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/),
  dimension: z.union([z.literal(2), z.literal(3)]),
  entities: z.array(z.number().int().positive()).min(1),
});
export type Group = z.infer<typeof groupSchema>;
/**
 * A study quantity. The caller may express it in any compatible engineering
 * unit; the parsed value is stored in the canonical SI unit named here, so the
 * solver never sees an implicit unit and the model never performs the
 * conversion.
 */
export const quantity = <T extends string>(units: T, positive = false) =>
  z
    .strictObject({
      value: z.number().finite(),
      units: z
        .string()
        .min(1)
        .meta({
          description: `Unit of the value. Any compatible engineering unit is accepted and converted to ${units}.`,
        }),
    })
    .transform((input, ctx) => {
      const expected = dimensionOfCanonical(units);
      if (!expected) {
        ctx.addIssue({
          code: 'custom',
          message: `internal error: no dimension for canonical unit ${units}`,
        });
        return z.NEVER;
      }
      let converted;
      try {
        converted = toSI(input.value, input.units);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          message: error instanceof Error ? error.message : String(error),
        });
        return z.NEVER;
      }
      if (converted.dimension !== expected) {
        ctx.addIssue({
          code: 'custom',
          message: `unit '${input.units}' is not compatible with ${units}`,
        });
        return z.NEVER;
      }
      if (positive && converted.value <= 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'value must be greater than zero',
        });
        return z.NEVER;
      }
      return { value: converted.value, units };
    });

/** Optional, caller-supplied material identity; Simulation does not verify it. */
const materialReference = z.strictObject({
  designation: z.string().min(1),
  source: z.strictObject({
    name: z.string().min(1),
    revision: z.string().min(1),
  }),
  basis: z.enum(['typical', 'qualified', 'computed', 'user-supplied', 'advisory']),
});
const absoluteTemperature = quantity('K').refine(({ value }) => value >= 0, {
  message: 'Absolute temperature must not be below 0 K.',
});
const materialReferenceField = materialReference.optional().meta({
  description:
    'Optional caller-supplied material identity and basis. Copy from a reference lookup; Simulation stores it with the study but does not verify it against the cited source.',
});

const thermalFields = {
  materials: z
    .array(
      z.strictObject({
        group: z.number().int().positive(),
        conductivity: quantity('W/(m.K)', true),
        reference: materialReferenceField,
      }),
    )
    .min(1),
  sources: z
    .array(
      z.strictObject({
        group: z.number().int().positive(),
        heat: quantity('W/m3'),
      }),
    )
    .default([]),
  boundaries: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('temperature'),
          temperature: z.strictObject({
            value: z.number().nonnegative(),
            units: z.literal('K'),
          }),
        }),
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('flux'),
          inwardFlux: quantity('W/m2'),
        }),
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('insulated'),
        }),
      ]),
    )
    .min(1),
};
const steadyThermalSchema = z.strictObject({
  physics: z.literal('steady-heat-conduction'),
  ...thermalFields,
});
const transientThermalSchema = z.strictObject({
  physics: z.literal('transient-heat-conduction'),
  ...thermalFields,
  materials: z
    .array(
      z.strictObject({
        group: z.number().int().positive(),
        conductivity: quantity('W/(m.K)', true),
        density: quantity('kg/m3', true),
        heatCapacity: quantity('J/(kg.K)', true),
        reference: materialReferenceField,
      }),
    )
    .min(1),
  boundaries: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('temperature'),
          temperature: z.strictObject({
            value: z.number().nonnegative(),
            units: z.literal('K'),
          }),
        }),
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('flux'),
          inwardFlux: quantity('W/m2'),
        }),
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('insulated'),
        }),
      ]),
    )
    .min(1),
  initialTemperature: z.strictObject({
    value: z.number().nonnegative(),
    units: z.literal('K'),
  }),
  time: z.strictObject({
    timestep: quantity('s', true),
    steps: z.number().int().positive().max(10000),
  }),
});
export const thermalSchema = z.discriminatedUnion('physics', [
  steadyThermalSchema,
  transientThermalSchema,
]);
export type Thermal = z.infer<typeof thermalSchema>;

// Isotropic, linear small-strain elasticity. Keep material and boundary
// semantics independent of solver so a future structural analysis can reuse them.
// Poisson ratio is capped at 0.45: the displacement-based solvers on linear
// tetrahedra lock as nu approaches 0.5, so a near-incompressible request is
// rejected rather than silently over-stiffened.
// Present on cases prepared by this server version. Absent (cases recorded
// before it) keeps the original SIF byte-for-byte so old artifacts still run.
export const LINEAR_SYSTEMS = ['auto', 'direct', 'iterative'] as const;
export const SOLVER_BACKENDS = ['auto', 'elmer', 'calculix'] as const;
export type SolverBackend = (typeof SOLVER_BACKENDS)[number];
const solverControlsSchema = z.strictObject({
  linearSystem: z.enum(LINEAR_SYSTEMS),
  backend: z.enum(SOLVER_BACKENDS).optional(),
  threads: z.number().int().min(1).max(64).optional(),
});
export type SolverControls = z.infer<typeof solverControlsSchema>;
const plasticityPointSchema = z.strictObject({
  yieldStress: quantity('Pa', true),
  plasticStrain: z.number().nonnegative(),
});
const plasticitySchema = z
  .array(plasticityPointSchema)
  .min(1)
  .refine(
    (points) => points[0]!.plasticStrain === 0,
    'First plasticity point must have plasticStrain = 0.',
  )
  .refine(
    (points) => points.every((p, i) => i === 0 || p.plasticStrain > points[i - 1]!.plasticStrain),
    'Plastic strains must be strictly increasing.',
  )
  .refine(
    (points) =>
      points.every((p, i) => i === 0 || p.yieldStress.value >= points[i - 1]!.yieldStress.value),
    'Yield stress must be non-decreasing with plastic strain.',
  );
const orientationSchema = z.strictObject({
  a: z.array(z.number()).length(3),
  b: z.array(z.number()).length(3),
});
const isotropicStructuralMaterialSchema = z.strictObject({
  group: z.number().int().positive(),
  model: z.literal('isotropic-linear-elastic').optional(),
  youngsModulus: quantity('Pa', true),
  poissonRatio: z.number().gt(-1).lt(0.45),
  density: quantity('kg/m3', true).optional(),
  plasticity: plasticitySchema.optional(),
  reference: materialReferenceField,
});
const orthotropicStructuralMaterialSchema = z.strictObject({
  group: z.number().int().positive(),
  model: z.literal('orthotropic-linear-elastic'),
  E1: quantity('Pa', true),
  E2: quantity('Pa', true),
  E3: quantity('Pa', true),
  nu12: z.number().gt(-1).lt(0.5),
  nu13: z.number().gt(-1).lt(0.5),
  nu23: z.number().gt(-1).lt(0.5),
  G12: quantity('Pa', true),
  G13: quantity('Pa', true),
  G23: quantity('Pa', true),
  orientation: orientationSchema.optional(),
  density: quantity('kg/m3', true).optional(),
  reference: materialReferenceField,
});
const structuralMaterialSchema = z.union([
  isotropicStructuralMaterialSchema,
  orthotropicStructuralMaterialSchema,
]);
const caseContactSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tied'),
    slaveGroup: z.number().int().positive(),
    masterGroup: z.number().int().positive(),
    positionTolerance: quantity('m', true).optional(),
  }),
  z.strictObject({
    kind: z.literal('contact'),
    slaveGroup: z.number().int().positive(),
    masterGroup: z.number().int().positive(),
    behavior: z.enum(['linear', 'hard']).optional(),
    stiffness: z.number().positive().optional(),
    friction: z.number().nonnegative().max(10).optional(),
  }),
]);
const structuralBoundarySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('fixed-displacement'),
  }),
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('prescribed-displacement'),
    displacement: z.tuple([quantity('m'), quantity('m'), quantity('m')]),
  }),
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('uniform-traction'),
    traction: z.tuple([quantity('N/m2'), quantity('N/m2'), quantity('N/m2')]),
  }),
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('free'),
  }),
]);
export const staticStructuralSchema = z.strictObject({
  physics: z.literal('static-structural'),
  materials: z.array(structuralMaterialSchema).min(1),
  boundaries: z.array(structuralBoundarySchema).min(1),
  nlgeom: z.boolean().optional(),
  contacts: z.array(caseContactSchema).optional(),
  controls: solverControlsSchema.optional(),
});
export type StaticStructural = z.infer<typeof staticStructuralSchema>;
const isotropicModalMaterialSchema = z.strictObject({
  group: z.number().int().positive(),
  model: z.literal('isotropic-linear-elastic').optional(),
  youngsModulus: quantity('Pa', true),
  poissonRatio: z.number().gt(-1).lt(0.45),
  density: quantity('kg/m3', true),
  reference: materialReferenceField,
});
const orthotropicModalMaterialSchema = z.strictObject({
  group: z.number().int().positive(),
  model: z.literal('orthotropic-linear-elastic'),
  E1: quantity('Pa', true),
  E2: quantity('Pa', true),
  E3: quantity('Pa', true),
  nu12: z.number().gt(-1).lt(0.5),
  nu13: z.number().gt(-1).lt(0.5),
  nu23: z.number().gt(-1).lt(0.5),
  G12: quantity('Pa', true),
  G13: quantity('Pa', true),
  G23: quantity('Pa', true),
  orientation: orientationSchema.optional(),
  density: quantity('kg/m3', true),
  reference: materialReferenceField,
});
export const modalSchema = z.strictObject({
  physics: z.literal('modal'),
  materials: z
    .array(z.union([isotropicModalMaterialSchema, orthotropicModalMaterialSchema]))
    .min(1),
  boundaries: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('fixed-displacement'),
        }),
        z.strictObject({
          group: z.number().int().positive(),
          kind: z.literal('free'),
        }),
      ]),
    )
    .min(1),
  modes: z.number().int().positive().max(20),
  controls: solverControlsSchema.optional(),
});
export type Modal = z.infer<typeof modalSchema>;
const dcBoundarySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('potential'),
    potential: quantity('V'),
  }),
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('insulated'),
  }),
]);
export const dcConductionSchema = z.strictObject({
  physics: z.literal('dc-conduction'),
  materials: z
    .array(
      z.strictObject({
        group: z.number().int().positive(),
        electricalConductivity: quantity('S/m', true),
        reference: materialReferenceField,
      }),
    )
    .min(1),
  boundaries: z.array(dcBoundarySchema).min(1),
});
export type DcConduction = z.infer<typeof dcConductionSchema>;
const flowMaterial = z.strictObject({
  group: z.number().int().positive(),
  density: quantity('kg/m3', true),
  dynamicViscosity: quantity('Pa.s', true),
  reference: materialReferenceField,
});
const flowBoundary = z.discriminatedUnion('kind', [
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('pressure'),
    pressure: quantity('Pa'),
  }),
  z.strictObject({
    group: z.number().int().positive(),
    kind: z.literal('no-slip'),
  }),
]);
const flowRegime = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('steady') }),
  z.strictObject({
    mode: z.literal('transient'),
    initialVelocity: z.tuple([quantity('m/s'), quantity('m/s'), quantity('m/s')]),
    time: z.strictObject({
      timestep: quantity('s', true),
      steps: z.number().int().positive().max(1000),
    }),
  }),
]);
export const laminarFlowConfigSchema = z.strictObject({
  physics: z.literal('laminar-flow'),
  materials: z.array(flowMaterial).min(1),
  boundaries: z.array(flowBoundary).min(1),
  regime: flowRegime,
});
export type LaminarFlowConfig = z.infer<typeof laminarFlowConfigSchema>;
const triple = z.tuple([z.number(), z.number(), z.number()]);
// Inventory documents use tuples internally. Advertised output schemas use
// fixed-length arrays instead: Zod renders tuples as draft 2020-12
// `prefixItems` + `items: false`, which draft-07 validators (common in MCP
// clients) read as "no items allowed" and so reject every inspect_model result.
const fixedNumbers = (length: number) => z.array(z.number()).length(length);
function inventoryShape<V3 extends z.ZodType, V6 extends z.ZodType, A extends z.ZodType>(
  vector: V3,
  box: V6,
  axes: A,
) {
  return z.strictObject({
    protocol: z.literal(1),
    gmshVersion: z.string(),
    sourceUnits: z.enum(['m', 'mm', 'cm', 'um', 'in', 'ft', 'mil']),
    scaleToMeters: z.number().positive(),
    idScheme: z.literal('gmsh-occ-import-v1'),
    frame: z.strictObject({
      id: z.literal('step-world-si'),
      units: z.literal('m'),
      origin: vector,
      axes,
      handedness: z.literal('right'),
    }),
    entities: z.array(
      z.strictObject({
        dimension: z.union([z.literal(2), z.literal(3)]),
        tag: z.number().int().positive(),
        label: z.string(),
        bounds: box,
        center: vector,
        measure: z.number().positive(),
        measureUnits: z.enum(['m2', 'm3']),
        adjacentVolumes: z.array(z.number().int()),
      }),
    ),
    diagnostics: z.array(z.string()),
  });
}
export const inventorySchema = inventoryShape(
  triple,
  z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
  z.tuple([triple, triple, triple]),
);
/** Wire form of {@link inventorySchema} for advertised tool output schemas. */
export const inventoryWireSchema = inventoryShape(
  fixedNumbers(3),
  fixedNumbers(6),
  z.array(fixedNumbers(3)).length(3),
);
export type Inventory = z.infer<typeof inventorySchema>;
export const workerMeshSchema = z.strictObject({
  protocol: z.literal(1),
  inventory: inventorySchema,
  groups: z.array(groupSchema.extend({ elements: z.number().int().positive() })),
  nodeCount: z.number().int().positive(),
  elementCount: z.number().int().positive(),
  minimumQuality: z.number().positive(),
  elementType: z.enum(ELEMENT_TYPES),
  diagnostics: z.array(z.string()),
});
export const meshSchema = z.strictObject({
  kind: z.literal('simulation-mesh-v1'),
  source: artifactSchema,
  inventory: artifactSchema,
  controls: controlsSchema,
  groups: z.array(groupSchema.extend({ elements: z.number().int().positive() })),
  gmsh: artifactSchema,
  files: z.strictObject({
    'mesh.header': artifactSchema,
    'mesh.nodes': artifactSchema,
    'mesh.elements': artifactSchema,
    'mesh.boundary': artifactSchema,
  }),
  gmshVersion: z.string(),
  elmerGridVersion: z.string(),
  minimumQuality: z.number().positive(),
  // Absent on meshes recorded before element types were selectable (tet4).
  elementType: z.enum(ELEMENT_TYPES).optional(),
  nodeCount: z.number().int().positive(),
  elementCount: z.number().int().positive(),
  connectedBodies: z.array(z.array(z.number().int().positive())),
  boundaryBodies: z.record(z.string(), z.array(z.number().int().positive())),
  diagnostics: z.array(z.string()),
  logs: z.array(artifactSchema),
});
export type Mesh = z.infer<typeof meshSchema>;
export const caseSchema = z.strictObject({
  kind: z.literal('simulation-case-v1'),
  mesh: artifactSchema,
  config: z.union([
    thermalSchema,
    staticStructuralSchema,
    modalSchema,
    dcConductionSchema,
    laminarFlowConfigSchema,
  ]),
  sif: artifactSchema,
  execution: z
    .strictObject({ timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS) })
    .optional(),
});
export type Case = z.infer<typeof caseSchema>;

const selectionName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/);
export const entityId = z.string().regex(/^[23]:[1-9][0-9]*$/);
// Single source of truth for observation quantities, reused by the study
// schema and by the capability/help catalog so discovery cannot drift.
export const OBSERVATION_QUANTITIES = [
  'temperature_min',
  'temperature_max',
  'temperature_mean',
  'heat_flux_magnitude_mean',
  'displacement_magnitude_min',
  'displacement_magnitude_max',
  'displacement_magnitude_mean',
  'stress_xx_min',
  'stress_xx_max',
  'stress_xx_mean',
  'von_mises_stress_max',
  'reaction_force_x',
  'reaction_force_y',
  'reaction_force_z',
  'reaction_force_magnitude',
  'eigenfrequency',
  'potential_min',
  'potential_max',
  'potential_mean',
  'velocity_magnitude_max',
  'velocity_x_max',
  'pressure_min',
  'pressure_max',
] as const;
export type ObservationQuantity = (typeof OBSERVATION_QUANTITIES)[number];
const thermalSelection = z.strictObject({
  name: selectionName,
  entities: z.array(entityId).min(1),
});
export const studySchema = z.strictObject({
  schemaVersion: z.literal('1'),
  name: z.string().min(1).max(120),
  objective: z.string().min(1).max(1000),
  model: z.strictObject({ source: artifactSchema, inspection: artifactSchema }),
  selections: z.array(thermalSelection).min(1),
  mesh: z
    .strictObject({
      minSize: z.number().positive().max(1000),
      maxSize: z.number().positive().max(1000),
      units: lengthUnits.optional(),
      elementOrder: elementOrderSchema.meta({
        description:
          'Element order: 1 = linear (tet4/hex8), 2 = quadratic (tet10/hex20). Quadratic elements are much more accurate in bending and are available for static-structural and modal studies.',
      }),
      elementShape: elementShapeSchema.optional().meta({
        description:
          "Element shape, default 'tetrahedral'. 'hexahedral' sweeps a quad mesh of one skin through the thickness of a constant-thickness sheet part (flat, bent or perforated); other geometry is rejected with an explanation. Static-structural and modal only.",
      }),
      throughThicknessLayers: layersSchema.optional().meta({
        description:
          'Hexahedral only: element layers through the sheet thickness (default 4 for linear, 2 for quadratic elements).',
      }),
      refinements: z
        .array(
          z.strictObject({
            selection: selectionName.meta({
              description: 'A surface selection to refine around.',
            }),
            size: z.number().positive().max(1000).meta({
              description:
                'Target element size on and near the selection, in mesh units; between minSize and maxSize. Grows to maxSize over three maxSize lengths.',
            }),
          }),
        )
        .optional()
        .meta({ description: 'Local mesh refinement on selected surfaces.' }),
    })
    .transform((input) => {
      const unit = input.units ?? 'm';
      return {
        minSize: toSI(input.minSize, unit).value,
        maxSize: toSI(input.maxSize, unit).value,
        units: 'm' as const,
        elementOrder: input.elementOrder,
        ...(input.elementShape === undefined ? {} : { elementShape: input.elementShape }),
        ...(input.throughThicknessLayers === undefined
          ? {}
          : { throughThicknessLayers: input.throughThicknessLayers }),
        ...(input.refinements === undefined
          ? {}
          : {
              refinements: input.refinements.map((refinement) => ({
                selection: refinement.selection,
                size: toSI(refinement.size, unit).value,
              })),
            }),
      };
    })
    .refine((mesh) => mesh.minSize <= mesh.maxSize, 'minSize must not exceed maxSize')
    .refine(
      (mesh) =>
        (mesh.refinements ?? []).every(
          (refinement) => refinement.size >= mesh.minSize && refinement.size <= mesh.maxSize,
        ),
      'Refinement sizes must lie between minSize and maxSize',
    )
    .refine(
      (mesh) => mesh.throughThicknessLayers === undefined || mesh.elementShape === 'hexahedral',
      'throughThicknessLayers applies only to elementShape hexahedral',
    ),
  solver: z
    .strictObject({
      backend: z.enum(SOLVER_BACKENDS).optional().meta({
        description:
          "Static-structural and modal only. 'auto' (default) uses Elmer for linear isotropic studies and CalculiX when nlgeom, orthotropic materials, plasticity, or contacts are present; set 'calculix' or 'elmer' explicitly to override.",
      }),
      threads: z.number().int().min(1).max(64).optional().meta({
        description:
          'CalculiX only: OpenMP thread count (OMP_NUM_THREADS). Defaults to min(8, available CPUs).',
      }),
      linearSystem: z.enum(LINEAR_SYSTEMS).optional().meta({
        description:
          "Static-structural and modal only. 'direct' factorizes with UMFPACK (robust; memory grows quickly with size), 'iterative' uses BiCGStab with ILU(1), 'auto' (default) picks direct up to 200000 unknowns and iterative above.",
      }),
      timeout: quantity('s', true)
        .refine(({ value }) => value * 1000 <= MAX_TIMEOUT_MS, {
          message: 'timeout must not exceed 3600 s',
        })
        .optional()
        .meta({
          description:
            "Wall-clock limit for each meshing and solver process of this study, e.g. { value: 600, units: 's' }. Defaults to the server's configured limit (SIMULATION_TIMEOUT_MS, 120 s unless set); at most 3600 s.",
        }),
    })
    .optional(),
  displayUnits: z
    .strictObject({
      length: z.enum(['m', 'mm', 'cm', 'in', 'ft']).optional(),
      pressure: z.enum(['Pa', 'kPa', 'MPa', 'psi', 'ksi']).optional(),
      temperature: z.enum(['K', 'degC', 'degF']).optional(),
      force: z.enum(['N', 'kN', 'lbf', 'kip']).optional(),
      speed: z.enum(['m/s', 'mm/s', 'in/s', 'ft/s']).optional(),
      heatFlux: z.enum(['W/m2', 'W/mm2', 'Btu/(h.ft2)']).optional(),
      potential: z.enum(['V', 'mV']).optional(),
    })
    .optional(),
  physics: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('steady-thermal'),
      defaultBoundary: z.literal('insulated'),
      materials: z
        .array(
          z.strictObject({
            selection: selectionName,
            conductivity: quantity('W/(m.K)', true),
            reference: materialReferenceField,
          }),
        )
        .min(1),
      sources: z
        .array(
          z.strictObject({
            selection: selectionName,
            volumetricHeat: quantity('W/m3'),
          }),
        )
        .default([]),
      boundaries: z.array(
        z.discriminatedUnion('kind', [
          z.strictObject({
            selection: selectionName,
            kind: z.literal('temperature'),
            temperature: absoluteTemperature,
          }),
          z.strictObject({
            selection: selectionName,
            kind: z.literal('inward-heat-flux'),
            flux: quantity('W/m2'),
          }),
          z.strictObject({
            selection: selectionName,
            kind: z.literal('insulated'),
          }),
        ]),
      ),
    }),
    z.strictObject({
      kind: z.literal('transient-thermal'),
      defaultBoundary: z.literal('insulated'),
      materials: z
        .array(
          z.strictObject({
            selection: selectionName,
            conductivity: quantity('W/(m.K)', true),
            density: quantity('kg/m3', true),
            heatCapacity: quantity('J/(kg.K)', true),
            reference: materialReferenceField,
          }),
        )
        .min(1),
      sources: z
        .array(
          z.strictObject({
            selection: selectionName,
            volumetricHeat: quantity('W/m3'),
          }),
        )
        .default([]),
      boundaries: z.array(
        z.discriminatedUnion('kind', [
          z.strictObject({
            selection: selectionName,
            kind: z.literal('temperature'),
            temperature: absoluteTemperature,
          }),
          z.strictObject({
            selection: selectionName,
            kind: z.literal('inward-heat-flux'),
            flux: quantity('W/m2'),
          }),
          z.strictObject({
            selection: selectionName,
            kind: z.literal('insulated'),
          }),
        ]),
      ),
      initialTemperature: absoluteTemperature,
      time: z.strictObject({
        timestep: quantity('s', true),
        steps: z.number().int().positive().max(10000),
      }),
    }),
    z.strictObject({
      kind: z.literal('static-structural'),
      materials: z
        .array(
          z.union([
            z.strictObject({
              selection: selectionName,
              model: z.literal('isotropic-linear-elastic').optional(),
              youngsModulus: quantity('Pa', true),
              poissonRatio: z.number().gt(-1).lt(0.45),
              density: quantity('kg/m3', true).optional(),
              plasticity: plasticitySchema.optional(),
              reference: materialReferenceField,
            }),
            z.strictObject({
              selection: selectionName,
              model: z.literal('orthotropic-linear-elastic'),
              E1: quantity('Pa', true),
              E2: quantity('Pa', true),
              E3: quantity('Pa', true),
              nu12: z.number().gt(-1).lt(0.5),
              nu13: z.number().gt(-1).lt(0.5),
              nu23: z.number().gt(-1).lt(0.5),
              G12: quantity('Pa', true),
              G13: quantity('Pa', true),
              G23: quantity('Pa', true),
              orientation: orientationSchema.optional(),
              density: quantity('kg/m3', true).optional(),
              reference: materialReferenceField,
            }),
          ]),
        )
        .min(1),
      boundaries: z
        .array(
          z.discriminatedUnion('kind', [
            z.strictObject({
              selection: selectionName,
              kind: z.literal('fixed-displacement'),
            }),
            z.strictObject({
              selection: selectionName,
              kind: z.literal('prescribed-displacement'),
              displacement: z.tuple([quantity('m'), quantity('m'), quantity('m')]),
            }),
            z.strictObject({
              selection: selectionName,
              kind: z.literal('uniform-traction'),
              traction: z.tuple([quantity('N/m2'), quantity('N/m2'), quantity('N/m2')]),
            }),
            z.strictObject({
              selection: selectionName,
              kind: z.literal('free'),
            }),
          ]),
        )
        .min(1),
      nlgeom: z.boolean().optional(),
      contacts: z
        .array(
          z.discriminatedUnion('kind', [
            z.strictObject({
              kind: z.literal('tied'),
              slave: selectionName,
              master: selectionName,
              positionTolerance: quantity('m', true).optional(),
            }),
            z.strictObject({
              kind: z.literal('contact'),
              slave: selectionName,
              master: selectionName,
              behavior: z.enum(['linear', 'hard']).optional(),
              stiffness: z.number().positive().optional(),
              friction: z.number().nonnegative().max(10).optional(),
            }),
          ]),
        )
        .optional(),
    }),
    z.strictObject({
      kind: z.literal('modal'),
      materials: z
        .array(
          z.union([
            z.strictObject({
              selection: selectionName,
              model: z.literal('isotropic-linear-elastic').optional(),
              youngsModulus: quantity('Pa', true),
              poissonRatio: z.number().gt(-1).lt(0.45),
              density: quantity('kg/m3', true),
              reference: materialReferenceField,
            }),
            z.strictObject({
              selection: selectionName,
              model: z.literal('orthotropic-linear-elastic'),
              E1: quantity('Pa', true),
              E2: quantity('Pa', true),
              E3: quantity('Pa', true),
              nu12: z.number().gt(-1).lt(0.5),
              nu13: z.number().gt(-1).lt(0.5),
              nu23: z.number().gt(-1).lt(0.5),
              G12: quantity('Pa', true),
              G13: quantity('Pa', true),
              G23: quantity('Pa', true),
              orientation: orientationSchema.optional(),
              density: quantity('kg/m3', true),
              reference: materialReferenceField,
            }),
          ]),
        )
        .min(1),
      boundaries: z
        .array(
          z.discriminatedUnion('kind', [
            z.strictObject({
              selection: selectionName,
              kind: z.literal('fixed-displacement'),
            }),
            z.strictObject({
              selection: selectionName,
              kind: z.literal('free'),
            }),
          ]),
        )
        .min(1),
      modes: z.number().int().positive().max(20),
    }),
    z.strictObject({
      kind: z.literal('dc-conduction'),
      materials: z
        .array(
          z.strictObject({
            selection: selectionName,
            electricalConductivity: quantity('S/m', true),
            reference: materialReferenceField,
          }),
        )
        .min(1),
      boundaries: z
        .array(
          z.discriminatedUnion('kind', [
            z.strictObject({
              selection: selectionName,
              kind: z.literal('potential'),
              potential: quantity('V'),
            }),
            z.strictObject({
              selection: selectionName,
              kind: z.literal('insulated'),
            }),
          ]),
        )
        .min(1),
    }),
    z.strictObject({
      kind: z.literal('laminar-flow'),
      materials: z
        .array(
          z.strictObject({
            selection: selectionName,
            density: quantity('kg/m3', true),
            dynamicViscosity: quantity('Pa.s', true),
            reference: materialReferenceField,
          }),
        )
        .min(1),
      boundaries: z
        .array(
          z.discriminatedUnion('kind', [
            z.strictObject({
              selection: selectionName,
              kind: z.literal('pressure'),
              pressure: quantity('Pa'),
            }),
            z.strictObject({
              selection: selectionName,
              kind: z.literal('no-slip'),
            }),
          ]),
        )
        .min(1),
      regime: flowRegime,
    }),
  ]),
  observations: z
    .array(
      z.strictObject({
        id: selectionName,
        quantity: z.enum(OBSERVATION_QUANTITIES),
        time: quantity('s', true).optional(),
        mode: z.number().int().positive().max(20).optional(),
        selection: selectionName.optional().meta({
          description:
            'Reaction forces only: a fixed- or prescribed-displacement surface selection. Omit for the total over all of them.',
        }),
      }),
    )
    .default([]),
  acceptanceCriteria: z
    .array(
      z.strictObject({
        observationId: selectionName,
        operator: z.enum(['<', '<=', '>', '>=']),
        threshold: z.strictObject({
          value: z.number(),
          units: z.string().min(1),
        }),
      }),
    )
    .default([]),
  assumptions: z
    .array(
      z.strictObject({
        statement: z.string().min(1),
        provenance: z.string().min(1),
      }),
    )
    .default([]),
});
export type Study = z.infer<typeof studySchema>;
// The physics block of a study, exported so discovery examples can be validated
// against the exact schema the service accepts.
export const physicsSchema = studySchema.shape.physics;
export const preparedStudySchema = z.strictObject({
  kind: z.literal('simulation-prepared-study-v1'),
  study: studySchema,
  mesh: artifactSchema,
  case: artifactSchema,
  diagnostics: z.array(z.string()),
});
export type PreparedStudy = z.infer<typeof preparedStudySchema>;
export const jobId = id;
export const summarySchema = z.strictObject({
  name: z.string(),
  value: z.number(),
  units: z.string(),
  method: z.string(),
  source: artifactSchema,
  time: z.strictObject({ value: z.number().nonnegative(), units: z.literal('s') }).optional(),
  location: z
    .array(z.number())
    .length(3)
    .optional()
    .describe('Undeformed model coordinates (m, step-world-si) of the reported extreme value.'),
});
export const resultSchema = z.strictObject({
  artifact: artifactSchema,
  pointCount: z.number().int().positive(),
  cellCount: z.number().int().positive(),
  fields: z.array(
    z.strictObject({
      name: z.string(),
      components: z.number().int().positive(),
      association: z.string(),
      units: z.string().optional(),
    }),
  ),
  frame: z.string(),
  coordinateUnits: z.literal('m'),
  time: z.strictObject({ value: z.number().nonnegative(), units: z.literal('s') }).optional(),
});
/** Statuses a job never leaves. `preparing`/`running` are the only live ones. */
export const TERMINAL_JOB_STATUSES = [
  'succeeded',
  'failed',
  'timeout',
  'cancelled',
  'interrupted',
] as const;

export function isTerminalJobStatus(status: string): boolean {
  return (TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
}

// Shared by the persisted solve record (`runSchema`) and the MCP job output
// (`jobSchema`) so the two cannot drift.
export const solveJobFields = {
  kind: z.literal('solve'),
  status: z.enum([
    'preparing',
    'running',
    'succeeded',
    'failed',
    'timeout',
    'cancelled',
    'interrupted',
  ]),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  source: artifactSchema,
  mesh: artifactSchema,
  case: artifactSchema,
  sif: artifactSchema,
  prepared: artifactSchema.optional(),
  solver: z.strictObject({
    executable: z.enum(['ElmerSolver', 'ccx']),
    version: z.string(),
  }),
  execution: z
    .strictObject({
      exitCode: z.number().nullable(),
      signal: z.string().nullable(),
      termination: z.string(),
      timeoutMs: z.number().int().positive(),
    })
    .optional(),
  logs: z.array(artifactSchema),
  outputs: z.array(artifactSchema),
  results: z.array(resultSchema),
  summaries: z.array(summarySchema),
  convergence: z.string(),
  diagnostics: z.array(z.string()),
  error: z.strictObject({ code: z.string(), message: z.string() }).optional(),
};
export const jobSchema = z.strictObject({ jobId, ...solveJobFields });
export type SolveJob = z.infer<typeof jobSchema>;
export type Summary = z.infer<typeof summarySchema>;
export const preparationJobSchema = z.strictObject({
  jobId,
  kind: z.literal('prepare'),
  status: z.enum(['preparing', 'succeeded', 'failed', 'timeout', 'cancelled', 'interrupted']),
  createdAt: z.string(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  study: artifactSchema,
  prepared: artifactSchema.optional(),
  artifacts: z.array(artifactSchema),
  diagnostics: z.array(z.string()),
  error: z.strictObject({ code: z.string(), message: z.string() }).optional(),
});
export const operationJobSchema = z.discriminatedUnion('kind', [jobSchema, preparationJobSchema]);
