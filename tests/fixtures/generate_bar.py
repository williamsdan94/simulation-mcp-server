"""MIT-licensed, deterministic OCC STEP bar fixtures, generated on demand.

Requires the Gmsh Python API. The geometry is one axis-aligned solid with a declared millimetre
length unit, and all six faces are physically selected in tests; the inch variant is the *same
coordinates* under a declared inch unit, which is what its test is about.

Run through `just fixture`; nothing written here is committed. A stored STEP file cannot be
reviewed in a diff, and nothing would regenerate it.
"""

import re
from pathlib import Path

import gmsh

# The bar's longest dimension first. The two fixtures are separate specifications rather than one
# shape in two units: the millimetre bar is 100 x 10 x 10 mm, and the inch bar is 4 x 0.5 x 0.5
# inches (0.1016 m long, 1 in^3), which is what its test asserts.
BARS = {
    "MM": ((100.0, 10.0, 10.0), "100 x 10 x 10 mm"),
    "INCH": ((4.0, 0.5, 0.5), "4 x 0.5 x 0.5 in"),
}
MILLIMETRE_SI = "SI_UNIT(.MILLI.,.METRE.)"
MM_LENGTH_UNIT = f"LENGTH_UNIT() NAMED_UNIT(*) {MILLIMETRE_SI}"

# Gmsh's STEP writer omits unit metadata, so the millimetre file declares its coordinates' unit
# with an injected entity. The id sits above anything Gmsh numbers.
MILLIMETRE_INJECTION = f"#999990 = ( {MM_LENGTH_UNIT} );"

# The inch file instead rewrites the length unit Gmsh itself wrote, because a second *declared*
# unit alongside it is ambiguous: the reader then sees millimetres. The appended entities take
# ids above the file's own highest, and the complex record is ordered the way a real exporter
# writes it — the other order segfaults OCCT's reader.
DATA_END = re.compile(r"\nENDSEC;\nEND-ISO-10303-21;")


def highest_entity_id(text: str) -> int:
    """Return the highest `#id` in a STEP file.

    Args:
        text: the STEP file's text.

    Returns:
        The highest entity id, or 0 when the file has none.
    """
    return max((int(found) for found in re.findall(r"#(\d+)", text)), default=0)


def declare_length_unit(path: Path, unit: str) -> None:
    """Rewrite one written file's length unit without touching its coordinates.

    Args:
        path: the file just written by Gmsh.
        unit: `MM` to inject a millimetre declaration, `INCH` to rewrite Gmsh's own unit.
    """
    text = path.read_text()
    if unit == "MM":
        path.write_text(text.replace("DATA;", f"DATA;\n{MILLIMETRE_INJECTION}", 1))
        return

    highest = highest_entity_id(text)
    conversion, exponents, millimetres = highest + 1, highest + 2, highest + 3
    text = text.replace(
        MM_LENGTH_UNIT,
        f"CONVERSION_BASED_UNIT('INCH',#{conversion}) LENGTH_UNIT() NAMED_UNIT(#{exponents})",
    )
    appended = (
        f"#{conversion} = MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#{millimetres});\n"
        f"#{exponents} = DIMENSIONAL_EXPONENTS(1.,0.,0.,0.,0.,0.,0.);\n"
        f"#{millimetres} = ( {MM_LENGTH_UNIT} );\n"
    )
    match = DATA_END.search(text)
    if match is None:
        raise RuntimeError(f"could not find the data section's end in {path}")
    path.write_text(text[: match.start() + 1] + appended + text[match.start() + 1 :])


def write(path: Path, unit: str) -> None:
    """Write one bar and declare its length unit.

    Args:
        path: the file to write.
        unit: `MM` or `INCH`, selecting the bar's dimensions and its declared unit.
    """
    size, described = BARS[unit]
    gmsh.initialize()
    try:
        gmsh.model.add("analytic_conduction_bar")
        gmsh.model.occ.addBox(0, 0, 0, *size)
        gmsh.model.occ.synchronize()
        gmsh.write(str(path))
    finally:
        gmsh.finalize()
    declare_length_unit(path, unit)
    print(f"  {path.name}: {described}")


# Sheet-metal fixtures for the quadratic/hexahedral structural tests, in millimetres.
STRIP = (60.0, 6.0, 2.0)  # cantilever strip: length, width, thickness
BRACKET = {  # bent L bracket: leg length, width, thickness, inner bend radius, hole radius
    "leg": 20.0,
    "width": 15.0,
    "thickness": 1.5,
    "inner_radius": 2.0,
    "hole_radius": 2.5,
}


def write_strip(path: Path) -> None:
    """A flat strip for the cantilever bending benchmark (60 x 6 x 2 mm)."""
    gmsh.initialize()
    try:
        gmsh.model.add("cantilever_strip")
        gmsh.model.occ.addBox(0, 0, 0, *STRIP)
        gmsh.model.occ.synchronize()
        gmsh.write(str(path))
    finally:
        gmsh.finalize()
    declare_length_unit(path, "MM")
    print(f"  {path.name}: {' x '.join(f'{v:g}' for v in STRIP)} mm strip")


def write_bracket(path: Path) -> None:
    """A bent sheet L bracket with a bend radius and a hole in the horizontal leg.

    The XZ profile is extruded along +Y. Horizontal leg: z in [0, t], x from 0 to the
    bend; the bend centre is (leg, inner + t); vertical leg outer face at x = leg + inner + t.
    """
    leg, width, t = BRACKET["leg"], BRACKET["width"], BRACKET["thickness"]
    inner, hole = BRACKET["inner_radius"], BRACKET["hole_radius"]
    outer = inner + t
    gmsh.initialize()
    try:
        gmsh.model.add("bent_bracket")
        occ = gmsh.model.occ
        p = [
            occ.addPoint(0, 0, 0),
            occ.addPoint(leg, 0, 0),
            occ.addPoint(leg + outer, 0, outer),
            occ.addPoint(leg + outer, 0, outer + leg),
            occ.addPoint(leg + inner, 0, outer + leg),
            occ.addPoint(leg + inner, 0, outer),
            occ.addPoint(leg, 0, t),
            occ.addPoint(0, 0, t),
        ]
        center = occ.addPoint(leg, 0, outer)
        curves = [
            occ.addLine(p[0], p[1]),
            occ.addCircleArc(p[1], center, p[2]),
            occ.addLine(p[2], p[3]),
            occ.addLine(p[3], p[4]),
            occ.addLine(p[4], p[5]),
            occ.addCircleArc(p[5], center, p[6]),
            occ.addLine(p[6], p[7]),
            occ.addLine(p[7], p[0]),
        ]
        profile = occ.addPlaneSurface([occ.addCurveLoop(curves)])
        body = [e for e in occ.extrude([(2, profile)], 0, width, 0) if e[0] == 3]
        cutter = occ.addCylinder(leg / 2, width / 2, -1, 0, 0, t + 2, hole)
        occ.cut(body, [(3, cutter)])
        occ.synchronize()
        gmsh.write(str(path))
    finally:
        gmsh.finalize()
    declare_length_unit(path, "MM")
    print(f"  {path.name}: bent L bracket, t = {t:g} mm, inner radius {inner:g} mm")


def write_contact_blocks(path: Path) -> None:
    """Two stacked blocks for frictional contact tests (20x20x10 mm base + 16x16x10 mm top)."""
    gmsh.initialize()
    try:
        gmsh.model.add("contact_blocks")
        gmsh.model.occ.addBox(0.0, 0.0, 0.0, 20.0, 20.0, 10.0)
        gmsh.model.occ.addBox(2.0, 2.0, 10.0, 16.0, 16.0, 10.0)
        gmsh.model.occ.synchronize()
        gmsh.write(str(path))
    finally:
        gmsh.finalize()
    declare_length_unit(path, "MM")
    print(f"  {path.name}: 20x20x10 mm + 16x16x10 mm stacked contact blocks")


directory = Path(__file__).parent
write(directory / "bar.step", "MM")
write(directory / "bar-inch.step", "INCH")
write_strip(directory / "strip.step")
write_bracket(directory / "bracket.step")
write_contact_blocks(directory / "contact-blocks.step")
print(f"wrote bar.step, bar-inch.step, strip.step and bracket.step in {directory}")
