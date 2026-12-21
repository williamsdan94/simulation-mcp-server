import { z } from 'zod';
import { OBSERVATION_QUANTITIES, studySchema } from './schemas.js';
import { ERROR_CODES } from './errors.js';

// Discovery is generated from this catalog so capability tokens, help, and
// examples cannot drift apart. Tests assert alignment with the study schema.
export type FieldHelp = {
  field: string;
  units: string;
  required: boolean;
  notes?: string;
};
export type BoundaryHelp = { kind: string; fields: FieldHelp[] };
export type ObservationHelp = {
  quantity: string;
  units: string;
  time: 'unsupported' | 'optional' | 'timestep-aligned' | 'transient-only';
  mode: boolean;
};
export type PhysicsHelp = {
  kind: string;
  available: boolean;
  reason?: string;
  materialModels: string[];
  boundaryKinds: string[];
  quantities: string[];
  controls?: string[];
  materials: FieldHelp[];
  boundaries: BoundaryHelp[];
  regime?: { modes: string[]; notes: string[] };
  notes?: string[];
  observations: ObservationHelp[];
  examples: Record<string, unknown>[];
};

const WORKFLOW = [
  'inspect_model',
  'query_model',
  'validate_study',
  'prepare_study',
  'run_study',
  'inspect_job',
  'list_jobs',
  'query_results',
  'cancel_job',
];

const thermalBoundaries: BoundaryHelp[] = [
  {
    kind: 'temperature',
    fields: [{ field: 'temperature', units: 'K', required: true }],
  },
  {
    kind: 'inward-heat-flux',
    fields: [{ field: 'flux', units: 'W/m2', required: true }],
  },
  { kind: 'insulated', fields: [] },
];
const thermalObservations: ObservationHelp[] = [
  { quantity: 'temperature_min', units: 'K', time: 'optional', mode: false },
  { quantity: 'temperature_max', units: 'K', time: 'optional', mode: false },
  { quantity: 'temperature_mean', units: 'K', time: 'optional', mode: false },
  {
    quantity: 'heat_flux_magnitude_mean',
    units: 'W/m2',
    time: 'optional',
    mode: false,
  },
];

export const PHYSICS_CATALOG: PhysicsHelp[] = [
  {
    kind: 'steady-thermal',
    available: true,
    materialModels: ['isotropic-constant'],
    boundaryKinds: ['temperature', 'inward-heat-flux', 'insulated'],
    quantities: [
      'temperature_min',
      'temperature_max',
      'temperature_mean',
      'heat_flux_magnitude_mean',
    ],
    materials: [{ field: 'conductivity', units: 'W/(m.K)', required: true }],
    boundaries: thermalBoundaries,
    observations: thermalObservations.map((observation) => ({
      ...observation,
      time: 'unsupported' as const,
    })),
    examples: [
      {
        kind: 'steady-thermal',
        defaultBoundary: 'insulated',
        materials: [{ selection: 'solid', conductivity: { value: 10, units: 'W/(m.K)' } }],
        sources: [],
        boundaries: [
          {
            selection: 'hot',
            kind: 'temperature',
            temperature: { value: 400, units: 'K' },
          },
          {
            selection: 'cold',
            kind: 'temperature',
            temperature: { value: 300, units: 'K' },
          },
          { selection: 'sides', kind: 'insulated' },
        ],
      },
    ],
  },
  {
    kind: 'transient-thermal',
    available: true,
    materialModels: ['isotropic-constant'],
    boundaryKinds: ['temperature', 'inward-heat-flux', 'insulated'],
    quantities: [
      'temperature_min',
      'temperature_max',
      'temperature_mean',
      'heat_flux_magnitude_mean',
    ],
    controls: ['uniform-initial-temperature', 'constant-timestep', 'up-to-10000-steps'],
    materials: [
      { field: 'conductivity', units: 'W/(m.K)', required: true },
      { field: 'density', units: 'kg/m3', required: true },
      { field: 'heatCapacity', units: 'J/(kg.K)', required: true },
    ],
    boundaries: thermalBoundaries,
    regime: {
      modes: ['transient'],
      notes: [
        'Fixed timestep and step count; observations may select a timestep-aligned time in seconds.',
      ],
    },
    observations: thermalObservations,
    examples: [
      {
        kind: 'transient-thermal',
        defaultBoundary: 'insulated',
        materials: [
          {
            selection: 'solid',
            conductivity: { value: 10, units: 'W/(m.K)' },
            density: { value: 7800, units: 'kg/m3' },
            heatCapacity: { value: 500, units: 'J/(kg.K)' },
          },
        ],
        sources: [],
        boundaries: [
          {
            selection: 'hot',
            kind: 'temperature',
            temperature: { value: 400, units: 'K' },
          },
          { selection: 'sides', kind: 'insulated' },
        ],
        initialTemperature: { value: 300, units: 'K' },
        time: { timestep: { value: 1, units: 's' }, steps: 10 },
      },
    ],
  },
  {
    kind: 'static-structural',
    available: true,
    materialModels: [
      'isotropic-linear-elastic',
      'isotropic-elasto-plastic',
      'orthotropic-linear-elastic',
    ],
    boundaryKinds: ['fixed-displacement', 'prescribed-displacement', 'uniform-traction', 'free'],
    quantities: [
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
    ],
    controls: [
      'small-strain',
      'large-deflection (nlgeom via CalculiX)',
      'linear-elastic',
      'isotropic-plasticity (via CalculiX)',
      'orthotropic-engineering-constants (via CalculiX)',
      'tied-and-frictional-contact (via CalculiX)',
      'static',
      'elements: tet4, tet10, hex8, hex20',
      'backends: auto, elmer, calculix',
      'linear system: auto, direct, iterative',
    ],
    notes: [
      'solver.backend "auto" (default) uses Elmer for linear isotropic studies and automatically switches to CalculiX (ccx, SPOOLES + OpenMP) when nlgeom, orthotropic-linear-elastic materials, plasticity, or contacts are present; set solver.backend "calculix" or "elmer" explicitly to override, and solver.threads to tune CalculiX OpenMP threads.',
      'mesh.elementOrder 2 gives quadratic elements (tet10, or hex20 with elementShape "hexahedral"); prefer it for bending-dominated parts, where linear tetrahedra are far too stiff.',
      'mesh.elementShape "hexahedral" sweeps hexahedra through a solid of constant thickness (sheet-metal style parts, bends included) with mesh.throughThicknessLayers layers (default 4 for linear, 2 for quadratic). Solids that are not a single constant-thickness sheet fail preparation with an explanation; use tetrahedra for them.',
      'reaction_force_* sum the support forces over every fixed or prescribed-displacement surface (N, model axes); add selection to an observation to restrict it to one such surface. The sum balances the applied loads.',
      'von_mises_stress_max and displacement_magnitude_min/max report the location (metres, model axes) where they occur.',
      'solver.linearSystem "auto" (default) factorizes directly with UMFPACK up to 200000 unknowns and uses BiCGStab + ILU1 beyond that; solver.timeout bounds meshing and solving (default: the server limit, 120 s unless SIMULATION_TIMEOUT_MS is set; max 60 min).',
    ],
    materials: [
      { field: 'youngsModulus', units: 'Pa', required: true },
      {
        field: 'poissonRatio',
        units: '1',
        required: true,
        notes: '(-1, 0.45)',
      },
    ],
    boundaries: [
      { kind: 'fixed-displacement', fields: [] },
      {
        kind: 'prescribed-displacement',
        fields: [
          {
            field: 'displacement',
            units: 'm',
            required: true,
            notes: '[x, y, z]',
          },
        ],
      },
      {
        kind: 'uniform-traction',
        fields: [
          {
            field: 'traction',
            units: 'N/m2',
            required: true,
            notes: '[x, y, z]',
          },
        ],
      },
      { kind: 'free', fields: [] },
    ],
    observations: [
      {
        quantity: 'displacement_magnitude_min',
        units: 'm',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'displacement_magnitude_max',
        units: 'm',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'displacement_magnitude_mean',
        units: 'm',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'stress_xx_min',
        units: 'Pa',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'stress_xx_max',
        units: 'Pa',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'stress_xx_mean',
        units: 'Pa',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'von_mises_stress_max',
        units: 'Pa',
        time: 'unsupported',
        mode: false,
      },
      ...[
        'reaction_force_x',
        'reaction_force_y',
        'reaction_force_z',
        'reaction_force_magnitude',
      ].map((quantity) => ({ quantity, units: 'N', time: 'unsupported' as const, mode: false })),
    ],
    examples: [
      {
        kind: 'static-structural',
        materials: [
          {
            selection: 'solid',
            youngsModulus: { value: 210000000000, units: 'Pa' },
            poissonRatio: 0.3,
          },
        ],
        boundaries: [
          { selection: 'fixed', kind: 'fixed-displacement' },
          {
            selection: 'pulled',
            kind: 'uniform-traction',
            traction: [
              { value: 0, units: 'N/m2' },
              { value: 0, units: 'N/m2' },
              { value: 1000000, units: 'N/m2' },
            ],
          },
          { selection: 'free_sides', kind: 'free' },
        ],
      },
    ],
  },
  {
    kind: 'modal',
    available: true,
    materialModels: [
      'isotropic-linear-elastic-with-density',
      'orthotropic-linear-elastic-with-density',
    ],
    boundaryKinds: ['fixed-displacement', 'free'],
    quantities: ['eigenfrequency'],
    controls: [
      'undamped',
      'unloaded',
      'up-to-20-modes',
      'elements: tet4, tet10, hex8, hex20',
      'backends: auto, elmer, calculix',
      'linear system: auto, direct, iterative',
    ],
    materials: [
      { field: 'youngsModulus', units: 'Pa', required: true },
      {
        field: 'poissonRatio',
        units: '1',
        required: true,
        notes: '(-1, 0.45)',
      },
      { field: 'density', units: 'kg/m3', required: true },
    ],
    boundaries: [
      { kind: 'fixed-displacement', fields: [] },
      { kind: 'free', fields: [] },
    ],
    regime: {
      modes: ['modes: 1..20'],
      notes: ['Undamped, unloaded eigenfrequencies only.'],
    },
    observations: [
      {
        quantity: 'eigenfrequency',
        units: 'Hz',
        time: 'unsupported',
        mode: true,
      },
    ],
    examples: [
      {
        kind: 'modal',
        materials: [
          {
            selection: 'solid',
            youngsModulus: { value: 210000000000, units: 'Pa' },
            poissonRatio: 0.3,
            density: { value: 7800, units: 'kg/m3' },
          },
        ],
        boundaries: [
          { selection: 'fixed', kind: 'fixed-displacement' },
          { selection: 'free_sides', kind: 'free' },
        ],
        modes: 6,
      },
    ],
  },
  {
    kind: 'dc-conduction',
    available: true,
    materialModels: ['isotropic-constant-electrical-conductivity'],
    boundaryKinds: ['potential', 'insulated'],
    quantities: ['potential_min', 'potential_max', 'potential_mean'],
    controls: ['steady-state', 'uncoupled'],
    materials: [{ field: 'electricalConductivity', units: 'S/m', required: true }],
    boundaries: [
      {
        kind: 'potential',
        fields: [{ field: 'potential', units: 'V', required: true }],
      },
      { kind: 'insulated', fields: [] },
    ],
    observations: [
      {
        quantity: 'potential_min',
        units: 'V',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'potential_max',
        units: 'V',
        time: 'unsupported',
        mode: false,
      },
      {
        quantity: 'potential_mean',
        units: 'V',
        time: 'unsupported',
        mode: false,
      },
    ],
    examples: [
      {
        kind: 'dc-conduction',
        materials: [
          {
            selection: 'solid',
            electricalConductivity: { value: 1000000, units: 'S/m' },
          },
        ],
        boundaries: [
          {
            selection: 'positive',
            kind: 'potential',
            potential: { value: 10, units: 'V' },
          },
          {
            selection: 'ground',
            kind: 'potential',
            potential: { value: 0, units: 'V' },
          },
          { selection: 'sides', kind: 'insulated' },
        ],
      },
    ],
  },
  {
    kind: 'laminar-flow',
    available: true,
    materialModels: ['incompressible-Newtonian-constant-density-viscosity'],
    boundaryKinds: ['pressure', 'no-slip'],
    quantities: ['velocity_magnitude_max', 'velocity_x_max', 'pressure_min', 'pressure_max'],
    controls: [
      'steady-or-transient',
      'first-order-BDF',
      'quiescent-transient-initial-condition',
      'laminar-only',
    ],
    materials: [
      { field: 'density', units: 'kg/m3', required: true },
      { field: 'dynamicViscosity', units: 'Pa.s', required: true },
    ],
    boundaries: [
      {
        kind: 'pressure',
        fields: [{ field: 'pressure', units: 'Pa', required: true }],
      },
      { kind: 'no-slip', fields: [] },
    ],
    regime: {
      modes: ['steady', 'transient'],
      notes: [
        'Transient requires first-order BDF, a constant timestep, and explicit quiescent initial velocity as three quantities, e.g. [{ value: 0, units: "m/s" }] x3.',
      ],
    },
    notes: [
      'Steady flow rejects observation `time`; transient observations may set a timestep-aligned `time` in seconds.',
      'A `no-slip` boundary takes no fields; a `pressure` boundary requires `pressure` in Pa.',
    ],
    observations: [
      {
        quantity: 'velocity_magnitude_max',
        units: 'm/s',
        time: 'transient-only',
        mode: false,
      },
      {
        quantity: 'velocity_x_max',
        units: 'm/s',
        time: 'transient-only',
        mode: false,
      },
      {
        quantity: 'pressure_min',
        units: 'Pa',
        time: 'transient-only',
        mode: false,
      },
      {
        quantity: 'pressure_max',
        units: 'Pa',
        time: 'transient-only',
        mode: false,
      },
    ],
    examples: [
      {
        kind: 'laminar-flow',
        materials: [
          {
            selection: 'fluid',
            density: { value: 1000, units: 'kg/m3' },
            dynamicViscosity: { value: 0.001, units: 'Pa.s' },
          },
        ],
        boundaries: [
          {
            selection: 'inlet',
            kind: 'pressure',
            pressure: { value: 100, units: 'Pa' },
          },
          {
            selection: 'outlet',
            kind: 'pressure',
            pressure: { value: 0, units: 'Pa' },
          },
          { selection: 'walls', kind: 'no-slip' },
        ],
        regime: { mode: 'steady' },
      },
      {
        kind: 'laminar-flow',
        materials: [
          {
            selection: 'fluid',
            density: { value: 1000, units: 'kg/m3' },
            dynamicViscosity: { value: 0.001, units: 'Pa.s' },
          },
        ],
        boundaries: [
          {
            selection: 'inlet',
            kind: 'pressure',
            pressure: { value: 100, units: 'Pa' },
          },
          {
            selection: 'outlet',
            kind: 'pressure',
            pressure: { value: 0, units: 'Pa' },
          },
          { selection: 'walls', kind: 'no-slip' },
        ],
        regime: {
          mode: 'transient',
          initialVelocity: [
            { value: 0, units: 'm/s' },
            { value: 0, units: 'm/s' },
            { value: 0, units: 'm/s' },
          ],
          time: { timestep: { value: 0.01, units: 's' }, steps: 20 },
        },
      },
    ],
  },
];

const STUDY_SHAPE = {
  required: ['schemaVersion', 'name', 'objective', 'model', 'selections', 'mesh', 'physics'],
  optional: ['observations', 'acceptanceCriteria', 'assumptions', 'displayUnits', 'solver'],
  notes: [
    'schemaVersion is "1".',
    'model needs { source, inspection } artifact references returned by inspect_model.',
    'selections use dimension-qualified entity IDs (3:tag, 2:tag) and must cover every inspected entity exactly once.',
    'mesh is { minSize, maxSize, units?, elementOrder: 1 | 2, elementShape?: "tetrahedral" | "hexahedral", throughThicknessLayers?, refinements?: [{ selection, size }] }; units defaults to m and accepts mm, cm, in or ft. elementOrder 2 and hexahedral shape are for static-structural and modal only; refinements name surface selections meshed at size near them.',
    'solver is optional { linearSystem?: "auto" | "direct" | "iterative", timeout?: { value, units } }; linearSystem applies to static-structural and modal, timeout (max 1 h) to every physics.',
    'Quantities accept compatible engineering units such as mm, in, psi, ksi, lbf, degC and degF; the server converts them to SI.',
    'Each physics material may include optional reference { designation, source: { name, revision }, basis }. This caller-supplied identity is stored with the study but not verified by Simulation.',
    'Each observation is { id, quantity, time?, mode?, selection? }; id must be unique, quantity comes from the physics entry; selection restricts reaction_force_* to one fixed or prescribed surface selection.',
    'acceptanceCriteria compare an observation id against a threshold in a compatible unit; both are converted to SI.',
    'displayUnits optionally chooses result units, e.g. { length: "in", pressure: "ksi" }; observations are returned in those units.',
  ],
  example: {
    schemaVersion: '1',
    name: 'Bar conduction',
    objective: 'Estimate the steady temperature field.',
    model: {
      source: {
        revision: 'sha256:<64 hex>',
        uri: 'file:///path/bar.step',
        format: 'step',
        units: 'mm',
      },
      inspection: {
        revision: 'sha256:<64 hex>',
        uri: 'file:///path/inspection.json',
        format: 'json',
      },
    },
    selections: [
      { name: 'bar', entities: ['3:1'] },
      { name: 'hot_end', entities: ['2:2'] },
      { name: 'cold_end', entities: ['2:3'] },
      { name: 'sides', entities: ['2:4', '2:5', '2:6', '2:7'] },
    ],
    mesh: { minSize: 0.003, maxSize: 0.006, elementOrder: 1 },
    observations: [{ id: 'max_temperature', quantity: 'temperature_max' }],
    acceptanceCriteria: [],
    assumptions: [],
  },
};

export const capabilities = {
  schemaVersion: '1' as const,
  physics: PHYSICS_CATALOG.map((entry) => ({
    kind: entry.kind,
    available: entry.available,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    materialModels: entry.materialModels,
    boundaryKinds: entry.boundaryKinds,
    quantities: entry.quantities,
    ...(entry.controls === undefined ? {} : { controls: entry.controls }),
  })),
  workflow: WORKFLOW,
  // The study document shape, so a tools-only client can build one without the
  // simulation://help resource.
  study: STUDY_SHAPE,
};

const HELP_RULES = [
  'Call get_capabilities first; only physics marked available are accepted by prepare_study.',
  'Call inspect_model with a file: URI to obtain source and inspection artifact references; pass both into the study model block.',
  'Define selections with dimension-qualified entity IDs (3:tag for solids, 2:tag for surfaces). Every inspected entity must be assigned exactly once and each solid selection must contain one solid.',
  'Assign exactly one material per solid selection and one explicit condition per surface selection; thermal surfaces default to insulated unless overridden.',
  'Quantities may be supplied in compatible engineering units (including inches, psi, ksi, lbf and °F); the server converts to SI. Mesh sizes default to metres and accept mm, cm, in or ft.',
  'Every observation needs a unique id and a quantity from the physics entry. Transient quantities may set time in seconds (timestep-aligned); modal eigenfrequency requires mode.',
  'Thermal studies require defaultBoundary: "insulated"; optional sources use volumetricHeat in W/m3.',
  'Run prepare_study, wait with inspect_job({ jobId, waitMs }) until the prepared artifact appears, then run_study and wait again; read evidence with query_results. A single bounded wait replaces repeated polling, and work stops if the client cancels the request. Jobs survive client disconnects, not server shutdown.',
  'Treat results as computed facts. Apply materials, loads, tolerances, and requirements separately before engineering judgment.',
];

export function helpDocument() {
  return {
    schemaVersion: '1',
    surface:
      '10 workflow tools: get_capabilities → inspect_model → query_model → validate_study → prepare_study → run_study → inspect_job → list_jobs → query_results → cancel_job',
    rules: HELP_RULES,
    workflow: WORKFLOW,
    study: { ...STUDY_SHAPE, schema: z.toJSONSchema(studySchema, { io: 'input' }) },
    physics: PHYSICS_CATALOG.map((entry) => ({
      kind: entry.kind,
      available: entry.available,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      materialModels: entry.materialModels,
      materials: entry.materials,
      boundaries: entry.boundaries,
      ...(entry.regime === undefined ? {} : { regime: entry.regime }),
      notes: entry.notes ?? [],
      controls: entry.controls ?? [],
      observations: entry.observations,
      examples: entry.examples,
    })),
    enums: {
      boundary_kinds: [...new Set(PHYSICS_CATALOG.flatMap((entry) => entry.boundaryKinds))],
      observation_quantities: OBSERVATION_QUANTITIES,
      error_codes: ERROR_CODES,
    },
  };
}

export const HELP_URI = 'simulation://help';
export const WORKFLOW_URI = 'simulation://workflow';
export const WORKFLOW_TEXT =
  'get_capabilities → inspect_model → query_model → validate_study → prepare_study → inspect_job (waitMs) → run_study → inspect_job (waitMs) → query_results. Cancel with cancel_job; recover jobs with list_jobs. Steady/transient thermal, static linear-elastic structural, bounded modal frequency, steady DC conduction, and steady/transient laminar-flow analyses are implemented; other physics are unavailable. Supply all engineering conditions explicitly; no material lookup, load inference, CAD repair or certification. Fetch simulation://help for the machine-readable study schema. Local shared filesystem; jobs survive client disconnects, not server shutdown.';
