"""Simulation protocol v1: one JSON request file, one JSON response file.

Only this installed script is executed. STEP paths and outputs are supplied by
the server after immutable staging. No .geo, Python, SIF, or plugins are inputs.
"""

import json
import math
import re
import sys
from pathlib import Path

import gmsh


def require(condition, message):
    if not condition:
        raise ValueError(message)


def inspect(source):
    text = Path(source).read_text(encoding="ascii", errors="replace")
    require(text.lstrip().startswith("ISO-10303-21;"), "Expected STEP Part 21")
    definitions = re.findall(r"#[0-9]+\s*=\s*(.*?);", text, re.DOTALL)
    length_defs = [d for d in definitions if "LENGTH_UNIT" in d]
    conversion_units = set()
    si_units = set()
    conversion_aliases = {
        "in": "in",
        "inch": "in",
        "inches": "in",
        "ft": "ft",
        "foot": "ft",
        "feet": "ft",
        "mil": "mil",
        "thou": "mil",
    }
    for definition in length_defs:
        conversion = re.search(
            r"CONVERSION_BASED_UNIT\s*\(\s*'([^']+)'", definition
        )
        if conversion is not None:
            keyword = conversion[1].strip().lower()
            require(
                keyword in conversion_aliases,
                f"Unsupported conversion-based STEP length unit: {conversion[1]}",
            )
            conversion_units.add(conversion_aliases[keyword])
            continue
        match = re.search(
            r"SI_UNIT\s*\(\s*(\$|\.MILLI\.|\.CENTI\.|\.MICRO\.)\s*,\s*\.METRE\.\s*\)",
            definition,
        )
        if match is not None:
            si_units.add(
                {"$": "m", ".MILLI.": "mm", ".CENTI.": "cm", ".MICRO.": "um"}[match[1]]
            )
    # A conversion-based unit's definition also references a base SI unit; the
    # conversion is the effective one. Prefer it rather than reporting two units.
    units = conversion_units or si_units
    require(
        len(units) == 1,
        "STEP must declare one unambiguous SI or supported imperial length unit",
    )
    unit = next(iter(units))
    gmsh.option.setString("Geometry.OCCTargetUnit", "M")
    gmsh.model.occ.importShapes(source, highestDimOnly=True, format="step")
    gmsh.model.occ.synchronize()
    require(len(gmsh.model.getEntities(3)) > 0, "No solids imported")
    entities = []
    for dim in (2, 3):
        for _, tag in gmsh.model.getEntities(dim):
            adjacent = (
                list(map(int, gmsh.model.getAdjacencies(dim, tag)[0]))
                if dim == 2
                else []
            )
            entities.append(
                {
                    "dimension": dim,
                    "tag": tag,
                    "label": gmsh.model.getEntityName(dim, tag),
                    "bounds": list(gmsh.model.getBoundingBox(dim, tag)),
                    "center": list(gmsh.model.occ.getCenterOfMass(dim, tag)),
                    "measure": gmsh.model.occ.getMass(dim, tag),
                    "measureUnits": "m2" if dim == 2 else "m3",
                    "adjacentVolumes": adjacent,
                }
            )
    return {
        "protocol": 1,
        "gmshVersion": gmsh.__version__,
        "sourceUnits": unit,
        "scaleToMeters": {
            "m": 1,
            "mm": 0.001,
            "cm": 0.01,
            "um": 0.000001,
            "in": 0.0254,
            "ft": 0.3048,
            "mil": 0.0000254,
        }[unit],
        "idScheme": "gmsh-occ-import-v1",
        "frame": {
            "id": "step-world-si",
            "units": "m",
            "origin": [0, 0, 0],
            "axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            "handedness": "right",
        },
        "entities": entities,
        "diagnostics": [
            "OCC target unit M; placement/world axes preserved. Entity tags are valid only for this revision and Gmsh version.",
            "Labels are hints, not engineering selections. No repair or fragmentation is performed.",
        ],
    }


ELEMENT_ORDERS = (1, 2)
ELEMENT_SHAPES = ("tetrahedral", "hexahedral")
# Gmsh MSH element types accepted per (shape, order): (volume, boundary).
VOLUME_TYPES = {
    ("tetrahedral", 1): (4, 2),
    ("tetrahedral", 2): (11, 9),
    ("hexahedral", 1): (5, 3),
    ("hexahedral", 2): (17, 16),
}


def validate_controls(controls):
    require(
        controls["units"] == "m"
        and 0 < controls["minSize"] <= controls["maxSize"] <= 1000,
        "Invalid SI mesh controls",
    )
    order = controls.get("elementOrder", 1)
    shape = controls.get("elementShape", "tetrahedral")
    require(order in ELEMENT_ORDERS, "elementOrder must be 1 or 2")
    require(shape in ELEMENT_SHAPES, "elementShape must be tetrahedral or hexahedral")
    layers = controls.get("layers")
    require(
        layers is None or (type(layers) is int and 1 <= layers <= 64),
        "layers must be an integer between 1 and 64",
    )
    require(
        shape == "hexahedral" or layers is None,
        "layers applies only to hexahedral meshes",
    )
    for refinement in controls.get("refinements", []):
        require(
            refinement["surfaces"]
            and controls["minSize"] <= refinement["size"] <= controls["maxSize"],
            "Refinement size must lie between minSize and maxSize",
        )
    return order, shape, layers or 4


def apply_refinements(controls):
    """Local size control: a Distance+Threshold field per selected surface set.

    Inside the selection the target size applies; it grows linearly to maxSize
    over three maxSize lengths. The minimum over all fields is the background size.
    """
    refinements = controls.get("refinements", [])
    if not refinements:
        return
    field = gmsh.model.mesh.field
    thresholds = []
    for refinement in refinements:
        distance = field.add("Distance")
        field.setNumbers(distance, "SurfacesList", refinement["surfaces"])
        field.setNumber(distance, "Sampling", 40)
        threshold = field.add("Threshold")
        field.setNumber(threshold, "InField", distance)
        field.setNumber(threshold, "SizeMin", refinement["size"])
        field.setNumber(threshold, "SizeMax", controls["maxSize"])
        field.setNumber(threshold, "DistMin", 0)
        field.setNumber(threshold, "DistMax", 3 * controls["maxSize"])
        thresholds.append(threshold)
    combined = field.add("Min")
    field.setNumbers(combined, "FieldsList", thresholds)
    field.setAsBackgroundMesh(combined)
    gmsh.option.setNumber("Mesh.MeshSizeExtendFromBoundary", 0)


def register_groups(groups, inventory):
    used, ids, names = set(), set(), set()
    available = {(e["dimension"], e["tag"]) for e in inventory["entities"]}
    for group in groups:
        dim, tag = group["dimension"], group["id"]
        require(
            dim in (2, 3) and type(tag) is int and 1 <= tag <= 999,
            "Invalid physical group",
        )
        require(
            tag not in ids and group["name"] not in names,
            "Group IDs/names must be unique",
        )
        require(
            re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,47}", group["name"]),
            "Unsafe group name",
        )
        ids.add(tag)
        names.add(group["name"])
        require(len(group["entities"]) > 0, "Empty physical group")
        require(
            dim != 3 or len(group["entities"]) == 1,
            "V1 requires one imported solid per volume group",
        )
        for entity in group["entities"]:
            key = (dim, entity)
            require(key in available and key not in used, "Unknown or repeated entity")
            used.add(key)
    require(used == available, "Every solid and surface must be explicitly grouped")


def add_physical_groups(groups):
    for group in groups:
        gmsh.model.addPhysicalGroup(group["dimension"], group["entities"], group["id"])
        gmsh.model.setPhysicalName(group["dimension"], group["id"], group["name"])


def mesh(request, inventory):
    controls = request["controls"]
    order, shape, layers = validate_controls(controls)
    groups = request["groups"]
    require(len(groups) > 0, "Explicit groups required")
    register_groups(groups, inventory)
    gmsh.option.setNumber("Mesh.MeshSizeMin", controls["minSize"])
    gmsh.option.setNumber("Mesh.MeshSizeMax", controls["maxSize"])
    gmsh.option.setNumber("Mesh.MshFileVersion", 2.2)
    gmsh.option.setNumber("Mesh.Binary", 0)
    gmsh.option.setNumber("Mesh.SaveAll", 0)
    gmsh.option.setNumber("General.NumThreads", 1)
    apply_refinements(controls)
    diagnostics = []
    if shape == "hexahedral":
        diagnostics = sweep_hexahedra(controls, order, layers, groups)
    else:
        add_physical_groups(groups)
        gmsh.option.setNumber("Mesh.ElementOrder", order)
        # Quadratic nodes are placed on the CAD geometry (curved boundaries).
        gmsh.option.setNumber("Mesh.SecondOrderLinear", 0)
        gmsh.model.mesh.generate(3)
    volume_type, boundary_type = VOLUME_TYPES[(shape, order)]
    types, tags, _ = gmsh.model.mesh.getElements(3)
    require(
        list(types) == [volume_type],
        f"Expected only {shape} order-{order} volume elements (Gmsh type {volume_type})",
    )
    for group in groups:
        if group["dimension"] != 2:
            continue
        for entity in group["entities"]:
            surface_types = gmsh.model.mesh.getElements(2, entity)[0]
            require(
                list(surface_types) == [boundary_type],
                f"Surface {entity} has unexpected boundary element types",
            )
    quality = list(gmsh.model.mesh.getElementQualities(tags[0], "minSICN"))
    require(
        quality and min(quality) > 0 and all(math.isfinite(q) for q in quality),
        "Invalid mesh quality (inverted or degenerate elements)",
    )
    mapped = []
    for group in groups:
        count = sum(
            sum(
                len(t)
                for t in gmsh.model.mesh.getElements(group["dimension"], entity)[1]
            )
            for entity in group["entities"]
        )
        require(count > 0, f"Empty mesh group {group['name']}")
        mapped.append({**group, "elements": count})
    gmsh.write(request["output"])
    return {
        "protocol": 1,
        "inventory": inventory,
        "groups": mapped,
        "nodeCount": len(gmsh.model.mesh.getNodes()[0]),
        "elementCount": len(tags[0]),
        "minimumQuality": min(quality),
        "elementType": f"{'tet' if shape == 'tetrahedral' else 'hex'}{gmsh.model.mesh.getElementProperties(volume_type)[3]}",
        "diagnostics": diagnostics,
    }


# --- Swept hexahedral meshing of constant-thickness sheet solids -------------
#
# A sheet solid has two "skins" (offset surfaces a constant thickness apart) and
# side walls of that thickness. The source skin is quad-meshed in 2D, then every
# skin node is swept along its inward surface normal through the thickness in
# equal layers. This covers flat, bent, rolled and perforated sheet parts without
# any part-specific logic; anything else is rejected with a clear error.


class SweepError(ValueError):
    pass


def sweep_require(condition, message):
    if not condition:
        raise SweepError(
            "Hexahedral sweep is not possible: "
            + message
            + " Use elementShape 'tetrahedral' (elementOrder 2 recommended) for this geometry."
        )


def _sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _add(a, b, s=1.0):
    return (a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2])


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _norm(a):
    return math.sqrt(_dot(a, a))


def _unit(a):
    n = _norm(a)
    return (a[0] / n, a[1] / n, a[2] / n) if n > 0 else None


def _triples(flat):
    return [tuple(flat[i : i + 3]) for i in range(0, len(flat), 3)]


def _closest(face, points):
    """Closest points on a face for many points: (points, uv pairs)."""
    if not points:
        return [], []
    coords, params = gmsh.model.getClosestPoint(
        2, face, [c for p in points for c in p]
    )
    return _triples(coords), [tuple(params[i : i + 2]) for i in range(0, len(params), 2)]


def _normals(face, params):
    if not params:
        return []
    return _triples(gmsh.model.getNormal(face, [c for p in params for c in p]))


def _face_samples(face, count=5):
    """A few points inside a face (not on its boundary), spread over its parameter range."""
    (u0, v0), (u1, v1) = gmsh.model.getParametrizationBounds(2, face)
    grid = 7
    candidates = [
        (u0 + (u1 - u0) * (i + 0.5) / grid, v0 + (v1 - v0) * (j + 0.5) / grid)
        for i in range(grid)
        for j in range(grid)
    ]
    inside = [
        uv for uv in candidates if gmsh.model.isInside(2, face, list(uv), parametric=True)
    ]
    if not inside:
        center = tuple(gmsh.model.occ.getCenterOfMass(2, face))
        inside = [_closest(face, [center])[1][0]]
    step = max(1, len(inside) // count)
    chosen = inside[::step][:count]
    points = _triples(gmsh.model.getValue(2, face, [c for uv in chosen for c in uv]))
    return points, _normals(face, chosen)


def detect_sheet(volume, faces, diagonal):
    """Return (thickness, source faces, opposite faces, side faces, inward signs)."""
    eps = 1e-4 * diagonal
    probes = {}
    thickness = {}
    for face in faces:
        points, normals = _face_samples(face)
        signs, distances = [], []
        for point, normal in zip(points, normals):
            normal = _unit(normal)
            if normal is None:
                continue
            if gmsh.model.isInside(3, volume, list(_add(point, normal, eps))):
                sign = 1
            elif gmsh.model.isInside(3, volume, list(_add(point, normal, -eps))):
                sign = -1
            else:
                continue
            signs.append(sign)
            inward = tuple(sign * c for c in normal)
            best = None
            for other in faces:
                if other == face:
                    continue
                (q,), (uv,) = _closest(other, [point])
                if not gmsh.model.isInside(2, other, list(uv), parametric=True):
                    continue
                gap = _sub(q, point)
                distance = _norm(gap)
                if distance <= eps or _dot(gap, inward) <= 0:
                    continue
                if _norm(_cross(_unit(gap), inward)) > 0.02:
                    continue
                if best is None or distance < best:
                    best = distance
            if best is not None:
                distances.append(best)
        if signs:
            probes[face] = (None, None, 1 if sum(signs) >= 0 else -1)
        if distances and len(distances) * 2 >= len(signs):
            distances.sort()
            thickness[face] = distances[len(distances) // 2]
    sweep_require(thickness, "no pair of offset (parallel) skin faces was found.")
    areas = {face: gmsh.model.occ.getMass(2, face) for face in faces}
    largest = max(thickness, key=lambda face: areas[face])
    t = thickness[largest]
    sweep_require(
        t < 0.25 * diagonal,
        "the part is not thin compared with its size (no sheet-like skin pair).",
    )
    sheet = {face for face, value in thickness.items() if abs(value - t) <= 0.01 * t}
    # Skins are the connected components of sheet faces that share curves.
    parent = {face: face for face in sheet}

    def find(face):
        while parent[face] != face:
            parent[face] = parent[parent[face]]
            face = parent[face]
        return face

    owners = {}
    for face in sheet:
        for curve in gmsh.model.getAdjacencies(2, face)[1]:
            owners.setdefault(abs(int(curve)), []).append(face)
    for shared in owners.values():
        for other in shared[1:]:
            a, b = find(shared[0]), find(other)
            if a != b:
                parent[max(a, b)] = min(a, b)
    components = {}
    for face in sheet:
        components.setdefault(find(face), []).append(face)
    skins = sorted(
        (sorted(component) for component in components.values()),
        key=lambda component: (-sum(areas[f] for f in component), component[0]),
    )
    sweep_require(
        len(skins) == 2,
        f"expected two opposite skins of constant thickness {t:.6g} m but found {len(skins)} skin region(s).",
    )
    source, opposite = skins
    sides = sorted(set(faces) - set(source) - set(opposite))
    signs = {face: probes[face][2] for face in source}
    return t, source, opposite, sides, signs


def _local_edges(element_type, corners):
    """Corner index pairs of the higher-order edge nodes, from Gmsh's reference element."""
    _, _, _, count, local, _ = gmsh.model.mesh.getElementProperties(element_type)
    dim = len(local) // count
    points = [tuple(local[i * dim : (i + 1) * dim]) for i in range(count)]
    pairs = []
    for node in range(corners, count):
        match = None
        for a in range(corners):
            for b in range(a + 1, corners):
                mid = tuple((points[a][k] + points[b][k]) / 2 for k in range(dim))
                if all(abs(mid[k] - points[node][k]) < 1e-9 for k in range(dim)):
                    match = (a, b)
        require(match is not None, "Unexpected higher-order reference element")
        pairs.append(match)
    return pairs


def sweep_hexahedra(controls, order, layers, groups):
    volumes = [tag for _, tag in gmsh.model.getEntities(3)]
    sweep_require(len(volumes) == 1, "it supports exactly one solid body.")
    volume = volumes[0]
    faces = sorted(abs(int(f)) for f in gmsh.model.getAdjacencies(3, volume)[1])
    bounds = gmsh.model.getBoundingBox(3, volume)
    diagonal = _norm(_sub(bounds[3:], bounds[:3]))
    t, source, opposite, sides, signs = detect_sheet(volume, faces, diagonal)
    # Quad-mesh the source skin: blossom recombination with a few 2D algorithms,
    # then quad subdivision at twice the size if a triangle still survives.
    gmsh.option.setNumber("Mesh.ElementOrder", 1)
    gmsh.option.setNumber("Mesh.RecombinationAlgorithm", 1)
    for face in source:
        gmsh.model.mesh.setRecombine(2, face)

    def source_quads():
        quads = []
        for face in source:
            types, _, nodes = gmsh.model.mesh.getElements(2, face)
            if list(types) != [3]:
                return None
            flat = [int(n) for n in nodes[0]]
            quads += [(face, flat[i : i + 4]) for i in range(0, len(flat), 4)]
        return quads

    quads = None
    for algorithm in (6, 5, 8):
        gmsh.model.mesh.clear()
        gmsh.option.setNumber("Mesh.Algorithm", algorithm)
        try:
            gmsh.model.mesh.generate(2)
        except Exception:
            continue
        quads = source_quads()
        if quads is not None:
            break
    if quads is None:
        gmsh.model.mesh.clear()
        gmsh.option.setNumber("Mesh.Algorithm", 6)
        gmsh.option.setNumber("Mesh.MeshSizeMin", 2 * controls["minSize"])
        gmsh.option.setNumber("Mesh.MeshSizeMax", 2 * controls["maxSize"])
        gmsh.option.setNumber("Mesh.SubdivisionAlgorithm", 1)
        gmsh.model.mesh.generate(2)
        quads = source_quads()
    sweep_require(quads, "the source skin could not be meshed with quadrilaterals only.")
    node_tags, node_coords, _ = gmsh.model.mesh.getNodes()
    position = dict(zip((int(n) for n in node_tags), _triples(node_coords)))
    # Skin points: quad corners, plus edge midpoints (snapped to the skin) for order 2.
    skin = {}  # key -> {"point", "normals": [inward unit normals]}
    face_points = {}
    for face, corners in quads:
        for node in corners:
            face_points.setdefault(face, {}).setdefault(("n", node), position[node])
        if order == 2:
            for a, b in zip(corners, corners[1:] + corners[:1]):
                key = ("e",) + tuple(sorted((a, b)))
                mid = tuple((position[a][k] + position[b][k]) / 2 for k in range(3))
                face_points.setdefault(face, {}).setdefault(key, mid)
    for face, points in face_points.items():
        keys = list(points)
        snapped, params = _closest(face, [points[k] for k in keys])
        normals = _normals(face, params)
        for key, point, normal in zip(keys, snapped, normals):
            unit = _unit(normal)
            sweep_require(unit is not None, f"surface {face} has a degenerate normal.")
            entry = skin.setdefault(key, {"point": point if key[0] == "e" else position[key[1]], "normals": []})
            entry["normals"].append(tuple(signs[face] * c for c in unit))
    for key, entry in skin.items():
        direction = _unit(tuple(sum(n[k] for n in entry["normals"]) for k in range(3)))
        sweep_require(direction is not None, "skin normals cancel at a sharp fold.")
        cosine = min(_dot(direction, n) for n in entry["normals"])
        sweep_require(cosine > 0.5, "skin faces meet at a sharp fold (over 60 degrees).")
        entry["step"] = tuple(c * t / cosine for c in direction)
    # Through-thickness levels: integer layers, plus half layers on corner lines for order 2.
    steps = [i / (2 if order == 2 else 1) for i in range((2 if order == 2 else 1) * layers + 1)]
    tags = {}
    coords = []

    def node_at(key, level):
        ident = (key, level)
        if ident not in tags:
            entry = skin[key]
            tags[ident] = len(tags) + 1
            coords.extend(_add(entry["point"], entry["step"], level / layers))
        return tags[ident]

    hex_pairs = _local_edges(17, 8) if order == 2 else []
    quad_pairs = _local_edges(16, 4) if order == 2 else []

    def edge_key(a, b):
        return ("e",) + tuple(sorted((a, b)))

    def ordered(corners):
        # Right-handed bottom face relative to the sweep direction (positive Jacobian).
        p = [skin[("n", n)]["point"] for n in corners]
        normal = _cross(_sub(p[1], p[0]), _sub(p[3], p[0]))
        sweep = skin[("n", corners[0])]["step"]
        return corners if _dot(normal, sweep) > 0 else [corners[0], corners[3], corners[2], corners[1]]

    def hexahedron(corners, k):
        bottom = [node_at(("n", n), k) for n in corners]
        top = [node_at(("n", n), k + 1) for n in corners]
        nodes = bottom + top
        if order == 2:
            vertical = {
                (i, i + 4): node_at(("n", corners[i]), k + 0.5) for i in range(4)
            }
            for a, b in hex_pairs:
                if (a, b) in vertical:
                    nodes.append(vertical[(a, b)])
                else:
                    level = k if b < 4 else k + 1
                    nodes.append(node_at(edge_key(corners[a % 4], corners[b % 4]), level))
        return nodes

    elements = []
    for face, corners in quads:
        corners = ordered(corners)
        for k in range(layers):
            elements.append(hexahedron(corners, k))

    def boundary_quad(points):
        # points: four (key, level) corners in cyclic order, plus edge-node resolver.
        nodes = [node_at(*p) for p in points]
        if order == 2:
            for a, b in quad_pairs:
                (ka, la), (kb, lb) = points[a], points[b]
                if la == lb:
                    nodes.append(node_at(edge_key(ka[1], kb[1]), la))
                else:
                    nodes.append(node_at(ka, (la + lb) / 2) if ka == kb else None)
        require(all(n is not None for n in nodes), "Malformed swept boundary element")
        return nodes

    surface_elements = {face: [] for face in faces}
    for face, corners in quads:
        surface_elements[face].append(
            boundary_quad([(("n", n), 0) for n in reversed(corners)])
        )
    # Opposite skin and side walls are classified geometrically.
    top_quads = [
        boundary_quad([(("n", n), layers) for n in corners]) for _, corners in quads
    ]
    edge_use = {}
    for _, corners in quads:
        for a, b in zip(corners, corners[1:] + corners[:1]):
            edge_use.setdefault(tuple(sorted((a, b))), []).append((a, b))
    side_quads = []
    for uses in edge_use.values():
        if len(uses) != 1:
            continue
        a, b = uses[0]
        for k in range(layers):
            side_quads.append(
                boundary_quad(
                    [(("n", a), k), (("n", b), k), (("n", b), k + 1), (("n", a), k + 1)]
                )
            )
    all_coords = _triples(coords)

    def center(nodes):
        corner = [all_coords[n - 1] for n in nodes[:4]]
        return tuple(sum(p[k] for p in corner) / 4 for k in range(3))

    tolerance = 0.02 * t

    def classify(elements_, candidates, label):
        # Pick the nearest CAD surface by element centre, then require every
        # corner node of the element to lie on that surface.
        if not elements_:
            return
        # getClosestPoint projects on the untrimmed surface, so a candidate only
        # counts when the projection lies inside the trimmed face.
        centers = [center(nodes) for nodes in elements_]
        options = [[] for _ in centers]
        for face in candidates:
            closest, params = _closest(face, centers)
            for i, (c, q, uv) in enumerate(zip(centers, closest, params)):
                options[i].append((_norm(_sub(c, q)), face, uv))
        best = []
        for i, choices in enumerate(options):
            choices.sort(key=lambda item: item[0])
            pick = next(
                (
                    (distance, face)
                    for distance, face, uv in choices
                    if distance <= 0.25 * t
                    and gmsh.model.isInside(2, face, list(uv), parametric=True)
                ),
                None,
            )
            sweep_require(
                pick is not None,
                f"a swept {label} face at {centers[i]} matches no CAD surface.",
            )
            best.append(pick)
        by_face = {}
        for nodes, (_, face) in zip(elements_, best):
            by_face.setdefault(face, []).append(nodes)
        worst = 0.0
        for face, items in by_face.items():
            corners = sorted({n for nodes in items for n in nodes[:4]})
            closest, _ = _closest(face, [all_coords[n - 1] for n in corners])
            for n, q in zip(corners, closest):
                worst = max(worst, _norm(_sub(all_coords[n - 1], q)))
            surface_elements[face].extend(items)
        sweep_require(
            worst <= tolerance,
            f"swept {label} nodes deviate up to {worst:.3g} m from the CAD surfaces (thickness {t:.6g} m); the part is not a constant-thickness sheet with side walls normal to its skins.",
        )

    classify(top_quads, opposite, "opposite-skin")
    classify(side_quads, sides, "side-wall")
    empty = [face for face, items in surface_elements.items() if not items]
    sweep_require(not empty, f"surfaces {empty} received no swept boundary elements.")
    # Rebuild the result as a discrete model with the original entity tags so
    # physical groups and MSH output follow the same path as tetrahedral meshes.
    gmsh.model.add("swept-hexahedra")
    gmsh.model.addDiscreteEntity(3, volume)
    for face in faces:
        gmsh.model.addDiscreteEntity(2, face)
    gmsh.model.mesh.addNodes(3, volume, list(range(1, len(tags) + 1)), coords)
    next_tag = 1
    volume_type, boundary_type = VOLUME_TYPES[("hexahedral", order)]
    gmsh.model.mesh.addElementsByType(
        volume,
        volume_type,
        list(range(next_tag, next_tag + len(elements))),
        [n for e in elements for n in e],
    )
    next_tag += len(elements)
    for face in faces:
        items = surface_elements[face]
        gmsh.model.mesh.addElementsByType(
            face,
            boundary_type,
            list(range(next_tag, next_tag + len(items))),
            [n for e in items for n in e],
        )
        next_tag += len(items)
    add_physical_groups(groups)
    return [
        f"Swept hexahedra: sheet thickness {t:.6g} m detected, {layers} layer(s) through the thickness; source skin surfaces {source}, opposite skin {opposite}.",
    ]


def main():
    request = json.loads(Path(sys.argv[1]).read_text())
    require(
        request.get("protocol") == 1
        and request.get("operation") in ("inspect", "mesh"),
        "Unsupported worker protocol",
    )
    gmsh.initialize([])
    try:
        gmsh.option.setNumber("General.Terminal", 1)
        inventory = inspect(request["source"])
        if request["operation"] == "mesh":
            require(
                inventory == request["expectedInventory"],
                "Stale importer/topology inventory",
            )
            result = mesh(request, inventory)
        else:
            result = inventory
        Path(sys.argv[2]).write_text(json.dumps(result, allow_nan=False))
    finally:
        gmsh.finalize()


if __name__ == "__main__":
    main()
